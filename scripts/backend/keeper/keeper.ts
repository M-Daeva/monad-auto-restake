// keeper/keeper.ts — the AutoCompound keeper (docs/autocompound-spec.md §4).
// Permissionless: reads the enrollment set, applies the policy gates
// (keeper/policy.ts), submits compoundFor() for qualifying (delegator, validator)
// pairs, records AutoCompoundExecuted events, and persists a resumable state.
//
//   bun run keeper
//
// V1 funding is off-chain (spec §5): after each success the keeper logs the
// fee-claim line a validator's billing statement would consume. No on-chain
// escrow yet (CompoundFunding = V2).
//
// Env:
//   KEEPER_ENROLLMENT       path to the enrollment JSON (default below)
//   KEEPER_STATE            path to the keeper state JSON (default below)
//   KEEPER_INTERVAL_MS      poll interval (default 10_000)
//   KEEPER_MAX_COMPOUNDS    exit after N successful compounds (default 0 = unlimited)
//   KEEPER_RESERVE_MON      never spend the keeper below this balance (default 1)
//   KEEPER_MARGIN_BLOCKS    don't submit closer than this to the boundary (default 5)
//   KEEPER_COMPOUND_GAS     gas limit for compoundFor (default 600_000; measured
//                           558,974 on solonet: precompile compound 289,325 fixed
//                           + wrapper overhead)
//   KEEPER_EPOCH_LENGTH     override the per-chain epoch length (defaults below)
//   KEEPER_EPOCH_DELAY      override the per-chain delay-window length
//
//   Restake interval: each pair's min-interval gate is driven by the user's
//   on-chain restakeIntervalSeconds (AutoCompound v2, read through the
//   delegation) × the measured block cadence. 0 = keeper default (one
//   compound per epoch).
//
//   Enrollment JSON: { "pairs": [{ "delegator": "0x…", "validatorId": 1 }] }
//   Vault pairs (spec §7 fallback): { "pairs": [{ "delegator": "0x…owner",
//   "vault": "0x…", "validatorId": 1 }] } — the keeper calls compoundFor on the
//   VAULT (the vault is the delegator), reads config from the vault, and keeps
//   per-(vault, validator) state. Plain pairs keep the 7702 path unchanged.
import fs from "node:fs";
import path from "node:path";
import {
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  parseEther,
  type Address,
} from "viem";
import {
  handleTx,
  l,
  monadStakingAbi,
  Network,
  STAKING_PRECOMPILE,
  wait,
  type Provider,
} from "../../common";
import { autoCompoundAbi } from "../../common";
import { createProvider } from "../../common";
import { loadAdminSigner } from "../signer.node";
import { getRpc } from "../utils";
import { decide, DEFAULT_POLICY, type PairState } from "./policy";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEFAULT_ENROLLMENT = path.join(ROOT, "scripts/backend/keeper-enrollment.json");
const DEFAULT_STATE = path.join(ROOT, "scripts/backend/keeper-state.json");

const ENROLLMENT_PATH = process.env.KEEPER_ENROLLMENT ?? DEFAULT_ENROLLMENT;
const STATE_PATH = process.env.KEEPER_STATE ?? DEFAULT_STATE;
const INTERVAL_MS = Number(process.env.KEEPER_INTERVAL_MS ?? 10_000);
const MAX_COMPOUNDS = Number(process.env.KEEPER_MAX_COMPOUNDS ?? 0);
const RESERVE = parseEther(process.env.KEEPER_RESERVE_MON ?? "1");
const MARGIN_BLOCKS = Number(process.env.KEEPER_MARGIN_BLOCKS ?? DEFAULT_POLICY.marginBlocks);
const COMPOUND_GAS = BigInt(process.env.KEEPER_COMPOUND_GAS ?? 600_000);

// per-chain epoch geometry (localnet fast-epoch override: KNOWLEDGE.md §4;
// mainnet values: autocompound-spec.md §1.1)
const EPOCH_GEOMETRY: Record<number, { length: number; delay: number }> = {
  20143: { length: 100, delay: 50 }, // solonet
  10143: { length: 50_000, delay: 5_000 }, // testnet
  143: { length: 50_000, delay: 5_000 }, // mainnet
};
const EPOCH_LENGTH = Number(process.env.KEEPER_EPOCH_LENGTH ?? 0);
const EPOCH_DELAY = Number(process.env.KEEPER_EPOCH_DELAY ?? 0);

// fallback block cadence (blocks/second) while the live measurement warms up:
// solonet ~3 bps (KNOWLEDGE.md §4), testnet/mainnet ~1 bps nominal
const FALLBACK_BPS: Record<number, number> = { 20143: 3, 10143: 1, 143: 1 };

/** Measured block cadence: re-anchors every ≥30 blocks, clamped to sane bounds.
 * Keeps the last measured value between re-anchors (starts at the fallback). */
function measureCadence(
  block: bigint,
  blockTs: bigint,
  state: { anchor: { block: bigint; ts: bigint }; bps: number } | null,
  fallbackBps: number,
): { anchor: { block: bigint; ts: bigint }; bps: number } {
  if (state && block > state.anchor.block + 30n && blockTs > state.anchor.ts) {
    const bps = Number(block - state.anchor.block) / Number(blockTs - state.anchor.ts);
    return { bps: Math.min(10, Math.max(0.1, bps)), anchor: { block, ts: blockTs } };
  }
  return state ?? { anchor: { block, ts: blockTs }, bps: fallbackBps };
}

interface Enrollment {
  /** delegator = the user's EOA (owner). vault = optional per-user vault
   * (spec §7): when present, the vault is the call target and the staking
   * delegator; when absent, the pair is a 7702-delegated EOA. */
  pairs: { delegator: Address; vault?: Address; validatorId: number }[];
}

interface State {
  epoch: bigint;
  epochStartBlock: bigint;
  lastCompoundBlock: Record<string, bigint>;
  history: {
    delegator: Address;
    validatorId: bigint;
    epoch: bigint;
    block: bigint;
    txHash: string;
    gasUsed: bigint;
  }[];
}

// ── chain reads ───────────────────────────────────────────────────────────────

async function readEpoch(provider: Provider): Promise<{ epoch: bigint; inDelay: boolean }> {
  const { data } = await provider.client.call({
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({ abi: monadStakingAbi, functionName: "getEpoch", args: [] }),
  });
  if (!data) throw new Error("precompile getEpoch: empty result");
  const [epoch, inDelay] = decodeFunctionResult({
    abi: monadStakingAbi,
    functionName: "getEpoch",
    data,
  }) as [bigint, boolean];
  return { epoch, inDelay };
}

async function readDelegator(provider: Provider, delegator: Address, validatorId: bigint) {
  try {
    const { data } = await provider.client.call({
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({
        abi: monadStakingAbi,
        functionName: "getDelegator",
        args: [validatorId, delegator],
      }),
    });
    if (!data) return null;
    const [stake, , unclaimed] = decodeFunctionResult({
      abi: monadStakingAbi,
      functionName: "getDelegator",
      data,
    }) as unknown as [bigint, bigint, bigint];
    return { stake, unclaimed };
  } catch {
    return null; // unknown delegator/validator — treated as no active stake
  }
}

/** Reads through the delegated code (plain CALL, like the precompile requires). */
async function readThroughDelegation(
  provider: Provider,
  delegator: Address,
  functionName: "autoCompoundEnabled" | "validatorExcluded",
  args: unknown[],
): Promise<boolean> {
  try {
    const { data } = await provider.client.call({
      to: delegator,
      data: encodeFunctionData({ abi: autoCompoundAbi, functionName, args } as never),
    });
    if (!data) return false;
    // single-output decodeFunctionResult returns the BARE value, not an array
    const value = decodeFunctionResult({
      abi: autoCompoundAbi,
      functionName,
      data,
    } as never) as boolean;
    return value;
  } catch {
    return false; // no code / wrong implementation → not enrolled
  }
}

/** Reads the user's restake interval (seconds) through the delegated code. */
async function readRestakeInterval(provider: Provider, delegator: Address): Promise<bigint> {
  try {
    const { data } = await provider.client.call({
      to: delegator,
      data: encodeFunctionData({ abi: autoCompoundAbi, functionName: "restakeIntervalSeconds", args: [] }),
    });
    if (!data) return 0n;
    // single-output decodeFunctionResult returns the BARE value, not an array
    return decodeFunctionResult({
      abi: autoCompoundAbi,
      functionName: "restakeIntervalSeconds",
      data,
    }) as bigint;
  } catch {
    return 0n; // no code / v1 implementation → keeper default
  }
}

// ── state persistence ─────────────────────────────────────────────────────────

function loadState(): State {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return {
      epoch: BigInt(raw.epoch ?? 0),
      epochStartBlock: BigInt(raw.epochStartBlock ?? 0),
      lastCompoundBlock: raw.lastCompoundBlock ?? {},
      history: raw.history ?? [],
    };
  } catch {
    return { epoch: 0n, epochStartBlock: 0n, lastCompoundBlock: {}, history: [] };
  }
}

function saveState(state: State) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify(
      {
        epoch: state.epoch.toString(),
        epochStartBlock: state.epochStartBlock.toString(),
        lastCompoundBlock: Object.fromEntries(
          Object.entries(state.lastCompoundBlock).map(([k, v]) => [k, v.toString()]),
        ),
        history: state.history.map((h) => ({
          ...h,
          validatorId: h.validatorId.toString(),
          epoch: h.epoch.toString(),
          block: h.block.toString(),
          gasUsed: h.gasUsed.toString(),
        })),
      },
      null,
      2,
    ),
  );
}

const pairKey = (delegator: Address, validatorId: bigint) =>
  `${delegator.toLowerCase()}-${validatorId}`;

// ── main loop ─────────────────────────────────────────────────────────────────

async function main() {
  const keeper = await loadAdminSigner();
  const provider = createProvider(Network.MonadLocalnet, getRpc(Network.MonadLocalnet), keeper);
  const chainId = await provider.client.getChainId();

  const geometry = EPOCH_GEOMETRY[chainId];
  if (!geometry) throw new Error(`no epoch geometry for chain id ${chainId}`);
  const epochLength = EPOCH_LENGTH || geometry.length;
  const epochDelay = EPOCH_DELAY || geometry.delay;

  // reloaded every loop: the UI backend (server.ts /enrollment) edits this file live.
  // An empty set is fine — pairs arrive as users opt in through the UI.
  const readEnrollment = (): Enrollment => {
    const enrollment: Enrollment = JSON.parse(fs.readFileSync(ENROLLMENT_PATH, "utf8"));
    if (enrollment.pairs.length === 0) {
      l(`enrollment empty — waiting for pairs (the UI adds them via /enrollment)`);
    }
    return enrollment;
  };
  const state = loadState();

  l(`\n═══ AutoCompound keeper ═══`);
  l(`chain id ${chainId} · epoch ${epochLength} blocks (delay ${epochDelay}) · margin ${MARGIN_BLOCKS} blocks`);
  l(`enrollment: live reload from ${ENROLLMENT_PATH}`);
  l(`keeper: ${keeper.address} · reserve ${formatEther(RESERVE)} MON · interval ${INTERVAL_MS / 1000}s\n`);

  let compounds = 0;
  const inFlight = new Set<string>();
  const fallbackBps = FALLBACK_BPS[chainId] ?? 1;
  let cadence: { anchor: { block: bigint; ts: bigint }; bps: number } | null = null;

  for (;;) {
    const block = await provider.client.getBlockNumber();
    const blockTs = (await provider.client.getBlock()).timestamp;
    cadence = measureCadence(block, blockTs, cadence, fallbackBps);
    const { epoch, inDelay } = await readEpoch(provider);

    // track the epoch boundary: on a fresh epoch, (re)anchor the start block
    if (epoch !== state.epoch || block - state.epochStartBlock >= BigInt(epochLength)) {
      state.epoch = epoch;
      state.epochStartBlock = block;
      saveState(state);
    }

    const epochInfo = {
      epoch,
      inDelay,
      epochStartBlock: state.epochStartBlock,
      block,
      epochLength,
      delayLength: epochDelay,
    };
    const fees = await provider.client.estimateFeesPerGas();
    const gasCost = COMPOUND_GAS * fees.maxFeePerGas;
    const keeperBalance = await provider.client.getBalance({ address: keeper.address });
    const enrollment = readEnrollment();

    for (const { delegator, vault, validatorId: rawId } of enrollment.pairs) {
      const validatorId = BigInt(rawId);
      // vault pair → call + read the VAULT (the vault is the staking delegator);
      // plain pair → 7702-delegated EOA (unchanged behavior)
      const target = vault ?? delegator;
      const key = pairKey(target, validatorId);
      if (inFlight.has(key)) continue; // gate 4

      const code = (await provider.client.getCode({ address: target })) ?? "0x";
      const d = await readDelegator(provider, target, validatorId);
      const intervalSeconds = await readRestakeInterval(provider, target);
      const minIntervalBlocks =
        intervalSeconds > 0n
          ? BigInt(Math.max(2, Math.ceil(Number(intervalSeconds) * cadence.bps)))
          : 0n; // 0 = keeper default (one compound per epoch)
      const pair: PairState = {
        delegator: target,
        validatorId,
        delegated: code !== "0x",
        autoCompoundEnabled: await readThroughDelegation(provider, target, "autoCompoundEnabled", []),
        validatorExcluded: await readThroughDelegation(provider, target, "validatorExcluded", [validatorId]),
        activeStake: d?.stake ?? 0n,
        unclaimedRewards: d?.unclaimed ?? 0n,
        lastCompoundBlock: BigInt(state.lastCompoundBlock[key] ?? 0),
        minIntervalBlocks,
        inFlight: false,
      };

      const decision = decide(pair, epochInfo, {
        gasCost,
        dust: 1_000_000_000n, // 1 gwei
        keeperBalance,
        reserve: RESERVE,
      }, { ...DEFAULT_POLICY, marginBlocks: MARGIN_BLOCKS });

      if (decision.action === "skip") {
        l(`skip ${key.slice(0, 12)}…: ${decision.reason}` +
          ` (epoch ${epoch}${inDelay ? " delay" : ""} · unclaimed ${formatEther(pair.unclaimedRewards)} MON)`);
        continue;
      }

      // gate passed → submit compoundFor
      inFlight.add(key);
      l(`▶ compound ${key.slice(0, 12)}… (unclaimed ${formatEther(pair.unclaimedRewards)} MON, gasCost ~${formatEther(gasCost)} MON)`);
      try {
        // no fixed gas: the pipeline estimates (tighter limit; Monad charges the LIMIT).
        // COMPOUND_GAS is only the economics-gate bound above.
        const receipt = await handleTx(
          provider,
          {
            to: target,
            data: encodeFunctionData({
              abi: autoCompoundAbi,
              functionName: "compoundFor",
              args: [validatorId],
            }),
          },
          { executor: keeper },
          { abi: autoCompoundAbi },
        );

        let eventSeen = false;
        for (const log of receipt.logs) {
          try {
            const ev = decodeEventLog({ abi: autoCompoundAbi, ...log });
            if (ev.eventName === "AutoCompoundExecuted") eventSeen = true;
          } catch {
            /* not ours */
          }
        }
        if (!eventSeen) throw new Error("no AutoCompoundExecuted event in receipt");

        state.lastCompoundBlock[key] = BigInt(receipt.blockNumber);
        state.history.push({
          delegator,
          validatorId,
          epoch,
          block: BigInt(receipt.blockNumber),
          txHash: receipt.transactionHash,
          gasUsed: receipt.gasUsed,
        });
        saveState(state);
        compounds += 1;
        l(`✓ compounded ${key.slice(0, 12)}… block #${receipt.blockNumber} · gas ${receipt.gasUsed}`);
        l(`  FEE-CLAIM (V1, off-chain): validator ${validatorId} owes keeper for` +
          ` delegator ${delegator} (${vault ? `vault ${vault}` : "7702 EOA"}) · epoch ${epoch} · ` +
          `gas ${receipt.gasUsed} × ${formatEther(fees.maxFeePerGas)} MON`);
      } catch (error) {
        l(`  compound failed (skip this round): ${(error as Error).message.split("\n")[0]}`);
      } finally {
        inFlight.delete(key);
      }

      if (MAX_COMPOUNDS > 0 && compounds >= MAX_COMPOUNDS) {
        l(`\n═══ keeper done: ${compounds} compound(s) ═══\n`);
        process.exit(0);
      }
    }

    await wait(INTERVAL_MS);
  }
}

main().catch((error) => {
  console.error("\n❌ keeper failed:", error);
  process.exit(1);
});
