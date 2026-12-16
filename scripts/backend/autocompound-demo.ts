// scripts/backend/autocompound-demo.ts — end-to-end AutoCompound (EIP-7702) demo
// against the local Monad solonet: the REAL staking precompile, chain id 20143.
//
//   bun run autocompound-demo
//
// Flow (docs/autocompound-spec.md §7, §9):
//   1. deploy AutoCompound (the delegation target) from the admin dev account
//   2. create a fresh user EOA, fund it (default 20 MON — above the 10 MON floor
//      that may apply to delegated EOAs), wait for txpool balance visibility
//   3. user delegates MON to the solonet validator (id 1) and waits for activation
//   4. wait for staking rewards to accrue (unclaimed > 0)
//   5. user signs an EIP-7702 authorization (chain 20143 → AutoCompound) and
//      submits it in a type-0x04 tx — SELF-submission first; if the delegation
//      didn't stick (nonce rule), fall back to keeper(admin)-submission
//   6. user enables auto-compound (self-signed tx through the delegated code)
//   7. keeper calls compoundFor(1) on the user's EOA → the REAL precompile
//      compounds the user's rewards into the user's stake (sender-scoped!)
//   8. wait for activation, verify stake grew by the compounded rewards
//   9. probes (logged, non-fatal):
//      a. plain ETH transfer to a delegated EOA (does delegated code block deposits?)
//      b. 10 MON floor on self-transactions (user tries to drain below 10 MON)
//      c. revocation: empty-designator authorization → code cleared → drain works
//
// Env overrides:
//   AUTOCMP_FUND_MON      funding amount (default 20)
//   AUTOCMP_STAKE_MON     stake amount   (default 2)
//   AUTOCMP_TIMEOUT_MIN   max minutes per wait (default 15)
import {
  createWalletClient,
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  http,
  parseEther,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, signAuthorization } from "viem/accounts";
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
} from "../common";
import { autoCompoundAbi, autoCompoundBytecode } from "../common";
import { createProvider } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

const VALIDATOR_ID = 1n; // solonet auto-registers its single validator as id 1
const FUND_AMOUNT = parseEther(process.env.AUTOCMP_FUND_MON ?? "20");
const STAKE_AMOUNT = parseEther(process.env.AUTOCMP_STAKE_MON ?? "2");
const STEP_TIMEOUT_MS = Number(process.env.AUTOCMP_TIMEOUT_MIN ?? 15) * 60_000;
const POLL_MS = 5_000;
const PROGRESS_MS = 30_000;

const fmt = (wei: bigint) => `${wei} wei (${formatEther(wei)} MON)`;

/** Per-tx fee line: Monad charges the gas LIMIT (not gas used), so this is
 * receipt.gasUsed × effectiveGasPrice with the pipeline's +7.5% limit margin
 * (10,750 bps) already inside receipt.gasUsed. */
const gasLine = (r: { gasUsed: bigint; effectiveGasPrice: bigint }) =>
  `   gas: ${r.gasUsed} limit × ${formatEther(r.effectiveGasPrice)} MON = ${fmt(r.gasUsed * r.effectiveGasPrice)}`;

// ── precompile reads (eth_call = plain CALL; the precompile rejects STATICCALL) ──

async function getEpoch(provider: Provider): Promise<{ epoch: bigint; inDelay: boolean }> {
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
  const [stake, acc, unclaimed, delta, nextDelta, deltaEpoch, nextDeltaEpoch] =
    decodeFunctionResult({
      abi: monadStakingAbi,
      functionName: "getDelegator",
      data,
    }) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  return {
    stake,
    accRewardPerToken: acc,
    unclaimedRewards: unclaimed,
    deltaStake: delta,
    nextDeltaStake: nextDelta,
    deltaEpoch,
    nextDeltaEpoch,
  };
}

/** Writes go through the repo's tx pipeline (nonce tracking, Monad gas handling). */
async function sendStaking(
  provider: Provider,
  actor: Actor,
  functionName: "delegate" | "compound" | "claimRewards",
  args: unknown[],
  opts: { value?: bigint } = {},
) {
  return handleTx(
    provider,
    {
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({ abi: monadStakingAbi, functionName, args } as never),
      value: opts.value,
    },
    { executor: actor },
    { abi: monadStakingAbi },
  );
}

async function pollUntil(
  label: string,
  check: () => Promise<boolean>,
  progress: () => Promise<string>,
): Promise<void> {
  const start = Date.now();
  l(`⏳ ${label}`);
  let lastLog = 0;
  for (;;) {
    if (await check()) {
      l(`✅ ${label}`);
      return;
    }
    if (Date.now() - start > STEP_TIMEOUT_MS) {
      throw new Error(`${label}: timed out after ${Math.round(STEP_TIMEOUT_MS / 60_000)} min — ` +
        "is the chain producing blocks? (scripts/localnet.sh status)");
    }
    if (Date.now() - lastLog > PROGRESS_MS) {
      lastLog = Date.now();
      l(`   … ${label}: ${await progress()}`);
    }
    await wait(POLL_MS);
  }
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const admin = await loadAdminSigner();
  const provider = createProvider(Network.MonadLocalnet, getRpc(Network.MonadLocalnet), admin);
  const rpcUrl = getRpc(Network.MonadLocalnet);
  const adminWallet = createWalletClient({
    account: admin,
    chain: provider.chain,
    transport: http(rpcUrl),
  });
  const userKey = generatePrivateKey();
  const user = privateKeyToAccount(userKey);
  const userWallet = createWalletClient({
    account: user,
    chain: provider.chain,
    transport: http(rpcUrl),
  });
  let gasSpent = 0n;

  l("\n═══ Monad localnet AutoCompound (EIP-7702) demo ═══\n");

  // 0. sanity: chain + validator registration
  const chainId = await provider.client.getChainId();
  if (chainId !== 20143) throw new Error(`expected chain id 20143 (solonet), got ${chainId}`);
  const block = await provider.client.getBlockNumber();
  const startEpoch = await getEpoch(provider);
  l(`chain id ${chainId} · block #${block} · epoch ${startEpoch.epoch}` +
    (startEpoch.inDelay ? " (in delay period)" : ""));
  await pollUntil(
    "waiting for validator registration",
    async () => {
      try {
        await provider.client.call({
          to: STAKING_PRECOMPILE,
          data: encodeFunctionData({
            abi: monadStakingAbi,
            functionName: "getValidator",
            args: [VALIDATOR_ID],
          }),
        });
        return true;
      } catch {
        return false;
      }
    },
    async () => "validator 1 not registered yet (localnet boot still in progress?)",
  );

  // 1. deploy the AutoCompound delegation target
  l("\n1. deploying AutoCompound (delegation target) …");
  const deployReceipt = await handleTx(provider, { data: autoCompoundBytecode }, { executor: admin });
  gasSpent += deployReceipt.gasUsed * deployReceipt.effectiveGasPrice;
  const autoCompound = deployReceipt.contractAddress!;
  l(`   AutoCompound at ${autoCompound}`);
  l(gasLine(deployReceipt));

  // 2. create the user and fund it (20 MON default: stays above the 10 MON floor)
  l(`\n2. user account  ${user.address}  (fresh random key)`);
  l(`   admin funder  ${admin.address}`);
  const fundReceipt = await handleTx(
    provider,
    { to: user.address, data: "0x" as Hex, value: FUND_AMOUNT },
    { executor: admin },
  );
  gasSpent += fundReceipt.gasUsed * fundReceipt.effectiveGasPrice;
  l(`   funded with ${fmt(FUND_AMOUNT)}`);
  l(gasLine(fundReceipt));
  await waitForBalanceVisibility(provider.client, fundReceipt.blockNumber);
  l(`   hold balance: ${fmt(await provider.client.getBalance({ address: user.address }))}`);

  // 3. delegate to validator 1, wait for activation
  l(`\n3. delegating ${fmt(STAKE_AMOUNT)} to validator #${VALIDATOR_ID} …`);
  const delegateReceipt = await sendStaking(provider, user, "delegate", [VALIDATOR_ID], {
    value: STAKE_AMOUNT,
  });
  gasSpent += delegateReceipt.gasUsed * delegateReceipt.effectiveGasPrice;
  l(gasLine(delegateReceipt));
  await pollUntil(
    "waiting for stake activation",
    async () => {
      const d = await getDelegator(provider, user.address);
      return d.stake === STAKE_AMOUNT && d.deltaStake === 0n && d.nextDeltaStake === 0n;
    },
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""}`;
    },
  );

  // 4. wait for rewards (the compound target)
  l("\n4. waiting for staking rewards to accrue …");
  await pollUntil(
    "rewards accruing",
    async () => (await getDelegator(provider, user.address)).unclaimedRewards > 0n,
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      const d = await getDelegator(provider, user.address);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} · unclaimed ${fmt(d.unclaimedRewards)}`;
    },
  );
  const before = await getDelegator(provider, user.address);
  l(`   stake ${fmt(before.stake)} · unclaimed rewards ${fmt(before.unclaimedRewards)}`);

  // 5. EIP-7702: sign the authorization and submit a type-0x04 tx.
  //    The authorization target must NOT be the user's own address: the
  //    delegation takes effect before the tx call runs, and empty calldata
  //    would hit the (absent) fallback and revert the whole tx.
  l("\n5. EIP-7702 delegation (chain id 20143 → AutoCompound) …");

  async function getCodeOfUser() {
    return (await provider.client.getCode({ address: user.address })) ?? "0x";
  }

  async function submitAuth(
    from: typeof adminWallet | typeof userWallet,
    label: string,
  ): Promise<{ hash: Hex; type: string }> {
    // Self-submission: the tx consumes the sender's nonce first, so the
    // authorization must be signed with nonce + 1 (verified on solonet by
    // 7702-probe.ts: nonce = current → auth skipped; nonce+1 → applied).
    // Third-party submission (authority ≠ sender) uses the current nonce.
    const current = await provider.client.getTransactionCount({
      address: user.address,
      blockTag: "pending",
    });
    const authNonce = from === userWallet ? current + 1 : current;
    l(`   authorization signed with nonce ${authNonce} (${label})`);
    const auth = await signAuthorization({
      contractAddress: autoCompound,
      chainId: 20143,
      nonce: authNonce,
      privateKey: userKey,
    });
    const hash = await from.sendTransaction({
      to: admin.address,
      value: 0n,
      data: "0x",
      authorizationList: [auth],
    });
    await provider.client.waitForTransactionReceipt({ hash, confirmations: 1 });
    const tx = await provider.client.getTransaction({ hash });
    l(`   tx ${hash.slice(0, 10)}… type ${tx.type} (0x4 = EIP-7702) via ${label}`);
    return { hash, type: tx.type };
  }

  // 5a. self-submission first (the wallet flow)
  let { type } = await submitAuth(userWallet, "user (self-submission)");
  if ((await getCodeOfUser()) === "0x") {
    l(`   ⚠ tx accepted (type ${type}) but the delegation did NOT stick — self-submission`);
    l(`   nonce interplay suspected (EIP-7702: the tx consumes the sender's nonce first).`);
    l(`   Retrying with keeper(admin)-submission and a fresh authorization nonce …`);
    // 5b. fallback: anyone may submit the user's authorization (keeper flow)
    ({ type } = await submitAuth(adminWallet, "keeper (admin-submission)"));
  }
  const code = await getCodeOfUser();
  if (code === "0x") {
    throw new Error(
      `delegation did NOT take effect after BOTH self- and admin-submission of type-${type} txs — ` +
        "type-0x04 txs appear unsupported on this chain/build (open question DISCUSSION.md §7.2)",
    );
  }
  l(`   ✓ delegated; user EOA code: ${code}` +
    (code.startsWith("0xef0100") ? " = 0xef0100 ‖ target (EIP-7702 delegation designator)" : ""));

  // 6. user enables auto-compound — self-signed tx through the delegated code
  l("\n6. user enables auto-compound (self-signed tx) …");
  const enableReceipt = await handleTx(
    provider,
    {
      to: user.address,
      data: encodeFunctionData({
        abi: autoCompoundAbi,
        functionName: "setAutoCompoundEnabled",
        args: [true],
      }),
    },
    { executor: user },
    { abi: autoCompoundAbi },
  );
  gasSpent += enableReceipt.gasUsed * enableReceipt.effectiveGasPrice;
  l(`   ✓ autoCompoundEnabled = true`);
  l(gasLine(enableReceipt));

  // 7. the keeper compounds FOR the user — through the user's own account context
  l("\n7. keeper calls compoundFor(1) on the user's EOA …");
  const compoundReceipt = await handleTx(
    provider,
    {
      to: user.address,
      data: encodeFunctionData({
        abi: autoCompoundAbi,
        functionName: "compoundFor",
        args: [VALIDATOR_ID],
      }),
    },
    { executor: admin },
    { abi: autoCompoundAbi },
  );
  gasSpent += compoundReceipt.gasUsed * compoundReceipt.effectiveGasPrice;
  l(`   ✓ tx succeeded — charged gas limit ${compoundReceipt.gasUsed}` +
    ` (wrapper: 7702 execution + AutoCompound + event; the precompile compound` +
    ` alone charges 337,724 on solonet — see bun run gas-measure)`);
  l(gasLine(compoundReceipt));
  for (const log of compoundReceipt.logs) {
    try {
      const ev = decodeEventLog({ abi: autoCompoundAbi, ...log });
      if (ev.eventName === "AutoCompoundExecuted") {
        const { delegator, validatorId } = ev.args as { delegator: Address; validatorId: bigint };
        l(`   ✓ event AutoCompoundExecuted(delegator=${delegator}, validatorId=${validatorId})`);
      }
    } catch {
      // precompile logs / other events — not ours
    }
  }

  // 8. verify the compound landed in the USER's stake (sender-scoped proof)
  l("\n8. waiting for the compounded rewards to activate …");
  await pollUntil(
    "compounded rewards activating",
    async () => {
      const d = await getDelegator(provider, user.address);
      return d.stake > before.stake && d.nextDeltaStake === 0n;
    },
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      const d = await getDelegator(provider, user.address);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} · stake ${fmt(d.stake)} · pending ${fmt(d.nextDeltaStake)}`;
    },
  );
  const after = await getDelegator(provider, user.address);
  l(`   ✓ user stake ${fmt(before.stake)} → ${fmt(after.stake)}` +
    `  (+${fmt(after.stake - before.stake)}: rewards compounded by the keeper, into the USER's stake)`);

  // ── 9. probes ───────────────────────────────────────────────────────────────

  // a. can a delegated EOA receive plain ETH transfers? (no receive() in the code)
  l("\n9a. probe: plain ETH transfer to the delegated EOA …");
  const probeAmount = parseEther("0.01");
  try {
    const tx = await handleTx(
      provider,
      { to: user.address, data: "0x" as Hex, value: probeAmount },
      { executor: admin },
    );
    l(`   transfer SUCCEEDED (gas ${tx.gasUsed}) — transfers to delegated EOAs are NOT blocked on this chain`);
  } catch (error) {
    l(`   transfer REVERTED: ${(error as Error).message.split("\n")[0]}`);
    l(`   ⚠ while delegated, the EOA rejects plain ETH deposits — consider a payable`);
    l(`   receive() in AutoCompound (INV-1 unaffected: funds only ever move INTO the EOA).`);
    l(`   Decision pending in DISCUSSION.md.`);
  }

  // b. 10 MON floor: can a self-tx draw the balance below 10 MON while delegated?
  const balanceNow = await provider.client.getBalance({ address: user.address });
  if (balanceNow > parseEther("10.5")) {
    const drainAmount = balanceNow - parseEther("3"); // would leave ~3 MON < 10
    l("\n9b. probe: 10 MON floor — user self-sends all but ~3 MON …");
    try {
      const tx = await handleTx(
        provider,
        { to: admin.address, data: "0x" as Hex, value: drainAmount },
        { executor: user },
      );
      l(`   self-tx SUCCEEDED (gas ${tx.gasUsed}) — the 10 MON floor is NOT enforced on this chain/build`);
    } catch (error) {
      l(`   self-tx REJECTED: ${(error as Error).message.split("\n")[0]}`);
      l(`   ✓ the 10 MON floor IS enforced here — delegated users cannot drain below it`);
      l(`   (matches the mainnet EIP-7702 docs; keeper txs are unaffected)`);
    }
  } else {
    l("\n9b. probe skipped: balance already near/below 10 MON.");
  }

  // c. revocation: empty-designator authorization (INV-4), submitted by the keeper
  //    AUTOCMP_KEEP_DELEGATED=1 skips this — leaves the user enrolled for the keeper
  if (process.env.AUTOCMP_KEEP_DELEGATED === "1") {
    l("\n9c. SKIPPED (AUTOCMP_KEEP_DELEGATED=1) — user left delegated & enabled for the keeper.");
    l(`   enrollment entry: { "delegator": "${user.address}", "validatorId": ${VALIDATOR_ID} }`);
    l(`   (scripts/backend/keeper-enrollment.json · then: bun run keeper)\n`);
    process.exit(0);
  }
  l("\n9c. revocation: empty-designator authorization …");
  const revokeNonce = await provider.client.getTransactionCount({
    address: user.address,
    blockTag: "pending",
  });
  const revokeAuth = await signAuthorization({
    contractAddress: "0x0000000000000000000000000000000000000000",
    chainId: 20143,
    nonce: revokeNonce,
    privateKey: userKey,
  });
  const revokeHash = await adminWallet.sendTransaction({
    to: admin.address,
    value: 0n,
    data: "0x",
    authorizationList: [revokeAuth],
  });
  const revokeReceipt = await provider.client.waitForTransactionReceipt({
    hash: revokeHash,
    confirmations: 1,
  });
  const codeAfter = (await provider.client.getCode({ address: user.address })) ?? "0x";
  l(`   ✓ code after revocation: ${codeAfter === "0x" ? "empty (delegation cleared)" : codeAfter.length + " bytes"}`);

  // Monad's delayed execution (EXECUTION_DELAY = 3 blocks) applies to the 10 MON
  // floor check too: a self-tx that drops the balance below the floor reverts
  // ON-CHAIN until the revocation has aged into the delayed state (~4 blocks).
  // (Observed: revocation at block 2955, drain at 2957 reverted; same drain
  // succeeds once aged — same rule as freshly-funded accounts.)
  const waited = await waitForBalanceVisibility(provider.client, revokeReceipt.blockNumber);
  l(`   (waited ${waited} blocks for the revocation to age into the delayed state)`);

  // after revocation the floor (if any) lifts — the user can drain everything
  const finalBalance = await provider.client.getBalance({ address: user.address });
  if (finalBalance > 0n) {
    l(`   draining remaining ${fmt(finalBalance)} after revocation (floor lifted) …`);
    const drainReceipt = await handleTx(
      provider,
      { to: admin.address, data: "0x" as Hex, value: finalBalance - parseEther("0.5") },
      { executor: user },
    );
    gasSpent += drainReceipt.gasUsed * drainReceipt.effectiveGasPrice;
    l(gasLine(drainReceipt));
    l(`   ✓ drained — full control restored after revocation`);
  }

  // summary
  const finalStake = await getDelegator(provider, user.address);
  l("\n═══ summary ═══");
  l(`AutoCompound:   ${autoCompound}`);
  l(`user:           ${user.address}`);
  l(`delegated:      revoked at the end (round trip proven)`);
  l(`user stake:     ${fmt(finalStake.stake)} (delegated to validator #${VALIDATOR_ID}, still staked)`);
  l(`keeper txs:     compoundFor worked against the REAL precompile (sender-scoped ✓)`);
  l(`total gas:      ${fmt(gasSpent)}`);
  l(`               = sum of the 6 txs the demo itself sent (deploy, fund, delegate,`);
  l(`                 enable, compoundFor, drain), each gas-limit × the chain's base fee.`);
  l(`                 The keeper's compoundFor alone: see step 7. Not a per-user cost.\n`);
}

main().catch((error) => {
  console.error("\n❌ autocompound demo failed:", error);
  process.exit(1);
});
