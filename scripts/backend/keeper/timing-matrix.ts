// keeper/timing-matrix.ts — empirical epoch-timing matrix for the precompile's
// compound() (docs/autocompound-spec.md §9 open item: "n+1 vs n+2 activation").
//
//   bun run timing-matrix
//
// The question the keeper policy (keeper/policy.ts gate 1) is built on:
//   a compound submitted in epoch n activates the compounded stake
//     · at the next boundary (n+1)   when submitted before the staking snapshot
//     · at the boundary after (n+2)  when submitted after the snapshot
//
// Measured on solonet (2026-12-16, live probe): `inDelay` is FALSE right after
// the epoch boundary and flips TRUE ~half-way through the epoch (the staking
// snapshot for the next boundary is taken at the flip) — i.e. the delay window
// sits at the END of the epoch, right before the next boundary. The keeper
// reads the precompile flag directly, so its gate is unaffected; this script
// re-derived its position map around the observed structure.
//
// Positions (epoch length 100, delay window = last ~50, solonet fast-epoch cfg):
//   B_postBoundary  offset ≥10  just after the boundary        → expect n+1
//   C1_preFlip      offset ≥35  first half, before the flip    → expect n+1
//   C2_raceFlip     offset ≥42  race with the inDelay flip     → n+1 pre-flip, n+2 post-flip
//   A_inDelay       offset ≥58  inside the delay window        → expect n+2
//   E_preBoundary   offset ≥85  late in delay, near boundary   → expect n+2 (lands pre-boundary)
//   D_postBoundary2 offset ≤6   just after the NEXT boundary   → expect n+1
//
// Each position is classified post-hoc by the epoch/inDelay AT THE TX BLOCK
// (eth_call with blockNumber = tx block — no polling races), and the expected
// target is derived from that classification, then confirmed by watching the
// activation boundary.
//
// One fresh delegator; between positions the script waits until the previous
// compound's pending stake has activated (independent observations).
// Results: console table + cache/timing-matrix.json.
import {
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  parseEther,
  type Address,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  handleTx,
  l,
  monadStakingAbi,
  Network,
  STAKING_PRECOMPILE,
  wait,
  waitForBalanceVisibility,
  type Actor,
  type Provider,
} from "../../common";
import { createProvider } from "../../common";
import { loadAdminSigner } from "../signer.node";
import { getRpc } from "../utils";

const VALIDATOR_ID = 1n;
const FUND_AMOUNT = parseEther(process.env.MATRIX_FUND_MON ?? "30");
const STAKE_AMOUNT = parseEther(process.env.MATRIX_STAKE_MON ?? "20");
const POLL_MS = 1_200; // ~1 block per poll at the observed block rate
const STEP_TIMEOUT_MS = 8 * 60_000;

const fmt = (wei: bigint) => `${formatEther(wei)} MON`;

// ── precompile reads ───────────────────────────────────────────────────────────

async function getEpochAt(
  provider: Provider,
  blockNumber?: bigint,
): Promise<{ epoch: bigint; inDelay: boolean }> {
  const { data } = await provider.client.call({
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({ abi: monadStakingAbi, functionName: "getEpoch", args: [] }),
    ...(blockNumber !== undefined ? { blockNumber } : {}),
  });
  if (!data) throw new Error("precompile getEpoch: empty result");
  const [epoch, inDelay] = decodeFunctionResult({
    abi: monadStakingAbi,
    functionName: "getEpoch",
    data,
  }) as [bigint, boolean];
  return { epoch, inDelay };
}

async function getDelegator(provider: Provider, delegator: Address) {
  const { data } = await provider.client.call({
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({
      abi: monadStakingAbi,
      functionName: "getDelegator",
      args: [VALIDATOR_ID, delegator],
    }),
  });
  if (!data) throw new Error("precompile getDelegator: empty result");
  const [stake, , unclaimed, delta, nextDelta, deltaEpoch, nextDeltaEpoch] =
    decodeFunctionResult({
      abi: monadStakingAbi,
      functionName: "getDelegator",
      data,
    }) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  return { stake, unclaimedRewards: unclaimed, deltaStake: delta, nextDeltaStake: nextDelta, deltaEpoch, nextDeltaEpoch };
}

// ── epoch-boundary tracking ────────────────────────────────────────────────────

interface Sample {
  block: bigint;
  epoch: bigint;
  inDelay: boolean;
  /** blocks since the first observation of the current epoch (anchor) */
  offset: bigint;
}

let anchorEpoch = 0n;
let anchorBlock = 0n;

async function sample(provider: Provider): Promise<Sample> {
  const block = await provider.client.getBlockNumber();
  const { epoch, inDelay } = await getEpochAt(provider);
  if (epoch !== anchorEpoch) {
    anchorEpoch = epoch;
    anchorBlock = block; // first observation of the new epoch ≈ the boundary (±1 block)
  }
  return { block, epoch, inDelay, offset: block - anchorBlock };
}

async function waitFor(
  provider: Provider,
  label: string,
  cond: (s: Sample) => boolean | Promise<boolean>,
): Promise<Sample> {
  const start = Date.now();
  l(`⏳ ${label}`);
  for (;;) {
    const s = await sample(provider);
    if (await cond(s)) {
      l(`   ${label}: block #${s.block} · epoch ${s.epoch}${s.inDelay ? " (delay)" : ""} · offset ${s.offset}`);
      return s;
    }
    if (Date.now() - start > STEP_TIMEOUT_MS) {
      throw new Error(`${label}: timed out — is the chain producing blocks?`);
    }
    await wait(POLL_MS);
  }
}

// ── main ──────────────────────────────────────────────────────────────────────

interface Position {
  name: string;
  /** wait condition on the epoch sample, described in words */
  cond: (s: Sample) => boolean;
  label: string;
}

const POSITIONS: Position[] = [
  {
    name: "B_postBoundary",
    label: "right after the boundary (outside delay)",
    cond: (s) => !s.inDelay && s.offset >= 10n,
  },
  {
    name: "C1_preFlip",
    label: "first half, approaching the inDelay flip",
    cond: (s) => !s.inDelay && s.offset >= 35n,
  },
  {
    name: "C2_raceFlip",
    label: "race with the inDelay flip (staking snapshot)",
    cond: (s) => !s.inDelay && s.offset >= 42n,
  },
  {
    name: "A_inDelay",
    label: "inside the delay window",
    cond: (s) => s.inDelay && s.offset >= 58n,
  },
  {
    name: "E_preBoundary",
    label: "late in the delay window, near the boundary",
    cond: (s) => s.inDelay && s.offset >= 85n,
  },
  {
    name: "D_postBoundary2",
    label: "just after the NEXT boundary",
    cond: (s) => !s.inDelay && s.offset <= 6n,
  },
];

interface Row {
  name: string;
  label: string;
  txBlock: bigint;
  /** epoch and inDelay AT THE TX BLOCK (eth_call blockNumber — exact) */
  epochAtTx: bigint;
  inDelayAtTx: boolean;
  offsetAtTx: bigint;
  unclaimedBefore: bigint;
  unclaimedAfter: bigint;
  deltaEpoch: bigint;
  deltaStake: bigint;
  /** precompile target − epoch at tx: 1 = n+1, 2 = n+2, 0 = no delta recorded */
  target: bigint;
  stakeBefore: bigint;
  stakeAfter: bigint;
  /** epoch at which the stake actually activated (0 = never observed) */
  activatedAt: bigint;
  /** true when the intermediate boundary passed WITHOUT activation (n+2 proof) */
  skippedIntermediate: boolean;
  /** immediate post-tx read vs a few blocks later (delta-visibility quirk) */
  deltaEpochImmediate: bigint;
  deltaEpochLater: bigint;
  gasUsed: bigint;
  verdict: string;
}

async function compoundNow(
  provider: Provider,
  user: Actor,
  pos: Position,
  pre: Sample,
): Promise<{ row: Omit<Row, "stakeAfter" | "activatedAt" | "skippedIntermediate" | "verdict">; receipt: Awaited<ReturnType<typeof handleTx>> }> {
  const userAddr = typeof user === "string" ? user : user.address;
  const before = await getDelegator(provider, userAddr);
  if (before.unclaimedRewards <= 0n) {
    throw new Error(`${pos.name}: no unclaimed rewards to compound (stake ${fmt(before.stake)})`);
  }
  const receipt = await handleTx(
    provider,
    {
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({ abi: monadStakingAbi, functionName: "compound", args: [VALIDATOR_ID] } as never),
    },
    { executor: user },
    { abi: monadStakingAbi },
  );
  const txBlock = BigInt(receipt.blockNumber);
  const immediate = await getDelegator(provider, userAddr);
  // a few blocks later — the delta may not be visible in the very same block
  await wait(2_000);
  const later = await getDelegator(provider, userAddr);
  // exact classification: epoch/inDelay AT the tx's block
  const atTx = await getEpochAt(provider, txBlock);
  return {
    row: {
      name: pos.name,
      label: pos.label,
      txBlock,
      epochAtTx: atTx.epoch,
      inDelayAtTx: atTx.inDelay,
      offsetAtTx: pre.offset,
      unclaimedBefore: before.unclaimedRewards,
      unclaimedAfter: later.unclaimedRewards,
      deltaEpoch: later.deltaEpoch,
      deltaStake: later.deltaStake,
      target: later.deltaEpoch - atTx.epoch,
      stakeBefore: before.stake,
      deltaEpochImmediate: immediate.deltaEpoch,
      deltaEpochLater: later.deltaEpoch,
      gasUsed: receipt.gasUsed,
    },
    receipt,
  };
}

/** Watch the boundary at epochAtTx + target and confirm (or refute) activation. */
async function awaitActivation(
  provider: Provider,
  userAddr: Address,
  r: Row,
  epochAtTx: bigint,
  target: bigint,
): Promise<{ stakeAfter: bigint; activatedAt: bigint; skippedIntermediate: boolean }> {
  const predicted = target === 1n || target === 2n ? epochAtTx + target : 0n;
  let skippedIntermediate = false;
  let stakeAfter = r.stakeBefore;

  // 1. if an intermediate boundary is predicted to NOT activate (n+2),
  //    watch it pass, then verify DURING epochAtTx+1 (a few blocks in, so the
  //    boundary snapshot has landed) that the stake has not activated yet.
  if (target === 2n) {
    const start = Date.now();
    for (;;) {
      const s = await sample(provider);
      if (s.epoch >= epochAtTx + 1n && s.offset >= 5n) break;
      if (Date.now() - start > STEP_TIMEOUT_MS) {
        throw new Error(`${r.name}: intermediate boundary never passed (epoch stuck at ${s.epoch})`);
      }
      await wait(POLL_MS);
    }
    const d = await getDelegator(provider, userAddr);
    if (d.stake === r.stakeBefore && (d.deltaStake > 0n || d.nextDeltaStake > 0n)) {
      skippedIntermediate = true;
      l(`   ✓ intermediate boundary (into ep ${epochAtTx + 1n}) passed WITHOUT activation (still pending: delta ${fmt(d.deltaStake + d.nextDeltaStake)})`);
    } else {
      l(`   ⚠ activated EARLY during epoch ${epochAtTx + 1n} (stake ${fmt(d.stake)}) — prediction n+2 wrong`);
    }
  }

  // 2. wait for the predicted activation epoch to show the grown stake
  const expected = predicted || epochAtTx + 2n;
  const start = Date.now();
  let activatedAt = 0n;
  for (;;) {
    const s = await sample(provider);
    const d = await getDelegator(provider, userAddr);
    const pending = d.deltaStake + d.nextDeltaStake;
    if (d.stake > r.stakeBefore && pending === 0n) {
      stakeAfter = d.stake;
      activatedAt = s.epoch;
      break;
    }
    if (s.epoch > expected) {
      l(`   ⚠ activation not observed by epoch ${expected} (stake ${fmt(d.stake)}, pending ${fmt(pending)}) — continuing`);
      break;
    }
    if (Date.now() - start > STEP_TIMEOUT_MS) {
      throw new Error(`${r.name}: activation never observed`);
    }
    await wait(POLL_MS);
  }

  return { stakeAfter, activatedAt, skippedIntermediate };
}

async function main() {
  const admin = await loadAdminSigner();
  const provider = createProvider(Network.MonadLocalnet, getRpc(Network.MonadLocalnet), admin);
  const userKey = generatePrivateKey();
  const user = privateKeyToAccount(userKey);

  l("\n═══ Epoch-timing matrix: compound() n+1 vs n+2 activation ═══\n");
  const chainId = await provider.client.getChainId();
  if (chainId !== 20143) throw new Error(`expected chain id 20143 (solonet), got ${chainId}`);
  l(`chain id ${chainId} · fast epochs (length 100, delay ~50 at the END of the epoch) · poll ${POLL_MS}ms`);

  // wait for validator registration (fresh boots take ~2 min)
  await waitFor(
    provider,
    "waiting for validator registration",
    async () => {
      try {
        await provider.client.call({
          to: STAKING_PRECOMPILE,
          data: encodeFunctionData({ abi: monadStakingAbi, functionName: "getValidator", args: [VALIDATOR_ID] }),
        });
        return true;
      } catch {
        return false;
      }
    },
  );
  const s0 = await sample(provider);
  l(`validator registered · block #${s0.block} · epoch ${s0.epoch}${s0.inDelay ? " (delay)" : ""}`);

  // fresh user: fund → delegate → activation
  l(`\nuser: ${user.address} (fresh random key)`);
  const fundReceipt = await handleTx(
    provider,
    { to: user.address, data: "0x", value: FUND_AMOUNT },
    { executor: admin },
  );
  await waitForBalanceVisibility(provider.client, fundReceipt.blockNumber);
  l(`   funded ${fmt(FUND_AMOUNT)} (delegate ${fmt(STAKE_AMOUNT)}, ${fmt(FUND_AMOUNT - STAKE_AMOUNT)} kept for gas)`);

  const delegateReceipt = await handleTx(
    provider,
    {
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({ abi: monadStakingAbi, functionName: "delegate", args: [VALIDATOR_ID] } as never),
      value: STAKE_AMOUNT,
    },
    { executor: user },
    { abi: monadStakingAbi },
  );
  const atDelegate = await getEpochAt(provider, BigInt(delegateReceipt.blockNumber));
  const d0 = await getDelegator(provider, user.address);
  l(`   delegated ${fmt(STAKE_AMOUNT)} (gas ${delegateReceipt.gasUsed} limit) in epoch ${atDelegate.epoch}` +
    `${atDelegate.inDelay ? " (delay)" : ""} — deltaEpoch ${d0.deltaEpoch}` +
    (d0.deltaEpoch > 0n ? `, target +${d0.deltaEpoch - atDelegate.epoch}` : " (in-window quirk)"));

  await waitFor(
    provider,
    "waiting for initial stake activation",
    async () => {
      const d = await getDelegator(provider, user.address);
      return d.stake === STAKE_AMOUNT && d.deltaStake === 0n && d.nextDeltaStake === 0n;
    },
  );

  // run the six positions
  const rows: Row[] = [];
  for (const pos of POSITIONS) {
    l(`\n── ${pos.name}: ${pos.label} ──`);
    const pre = await waitFor(provider, pos.name, pos.cond);
    const { row } = await compoundNow(provider, user, pos, pre);
    l(`   tx #${row.txBlock} · epochAtTx ${row.epochAtTx}${row.inDelayAtTx ? " (delay)" : ""} · offset ${row.offsetAtTx}`);
    l(`   unclaimed ${fmt(row.unclaimedBefore)} → ${fmt(row.unclaimedAfter)} · gas ${row.gasUsed}`);
    l(`   deltaEpoch ${row.deltaEpoch} (immediate ${row.deltaEpochImmediate}, later ${row.deltaEpochLater})` +
      (row.target === 1n || row.target === 2n
        ? ` · target +${row.target} = n+${row.target}`
        : " · deltaEpoch 0 — in-window quirk (activation epoch is the ground truth)"));

    const { stakeAfter, activatedAt, skippedIntermediate } = await awaitActivation(
      provider, user.address, row as Row, row.epochAtTx, row.target,
    );

    // The inDelay flag at the tx block is the ground-truth predictor:
    // false → n+1, true → n+2. The precompile's deltaEpoch (target) is a
    // secondary observation (it can read 0 inside the delay window — quirk).
    const expected = row.inDelayAtTx ? row.epochAtTx + 2n : row.epochAtTx + 1n;
    const n = activatedAt - row.epochAtTx;
    let verdict: string;
    if (activatedAt === expected) {
      verdict = `n+${n} ✓ (${row.inDelayAtTx ? "in delay window" : "outside delay"})`;
    } else {
      verdict = `✗ expected n+${expected - row.epochAtTx} (inDelay=${row.inDelayAtTx}) but activated at epoch ${activatedAt}`;
    }

    rows.push({ ...row, stakeAfter, activatedAt, skippedIntermediate, verdict });
    l(`   activated at epoch ${activatedAt} · stake ${fmt(row.stakeBefore)} → ${fmt(stakeAfter)}`);
    l(`   verdict: ${verdict}`);
  }

  // summary table
  l("\n═══ RESULTS ═══");
  l("pos              tx block  ep@tx  delay  target  activated  stake growth                     verdict");
  for (const r of rows) {
    l(
      `${r.name.padEnd(16)} #${r.txBlock.toString().padEnd(7)} ${r.epochAtTx.toString().padEnd(5)} ` +
      `${String(r.inDelayAtTx).padEnd(6)} +${r.target.toString().padEnd(6)} ep ${r.activatedAt.toString().padEnd(4)} ` +
      `${fmt(r.stakeBefore)} → ${fmt(r.stakeAfter).padEnd(25)} ${r.verdict}`,
    );
  }

  const json = rows.map((r) => ({
    name: r.name,
    label: r.label,
    txBlock: r.txBlock.toString(),
    epochAtTx: r.epochAtTx.toString(),
    inDelayAtTx: r.inDelayAtTx,
    offsetAtTx: r.offsetAtTx.toString(),
    unclaimedBefore: r.unclaimedBefore.toString(),
    unclaimedAfter: r.unclaimedAfter.toString(),
    deltaEpochImmediate: r.deltaEpochImmediate.toString(),
    deltaEpochLater: r.deltaEpochLater.toString(),
    deltaStake: r.deltaStake.toString(),
    target: r.target.toString(),
    stakeBefore: r.stakeBefore.toString(),
    stakeAfter: r.stakeAfter.toString(),
    activatedAt: r.activatedAt.toString(),
    skippedIntermediate: r.skippedIntermediate,
    gasUsed: r.gasUsed.toString(),
    verdict: r.verdict,
  }));
  const outPath = new URL("../../../cache/timing-matrix.json", import.meta.url).pathname;
  const { writeFileSync, mkdirSync } = await import("node:fs");
  mkdirSync(new URL("../../../cache/", import.meta.url).pathname, { recursive: true });
  writeFileSync(outPath, JSON.stringify(json, null, 2));
  l(`\nJSON: ${outPath}\n`);
}

main().catch((error) => {
  console.error("\n❌ timing matrix failed:", error);
  process.exit(1);
});
