// scripts/backend/staking-demo.ts — end-to-end native staking demo against the
// local Monad solonet (docs: docs/autocompound-spec.md §9).
//
//   bun run staking-demo
//
// Flow (user steps from the project plan):
//   1. create a fresh user account and fund it with MON (admin = funded solonet dev account),
//      then wait ~4 blocks: Monad's txpool checks balances 3 blocks back, so txs from a
//      freshly funded account are dropped with "Signer had insufficient balance" otherwise
//   2. query hold (wallet) balance
//   3. delegate (stake) MON to the solonet validator (id 1)
//   4. check hold balance + on-chain stake state (pending → active)
//   5. wait and check accrued staking rewards
//   6. claim rewards, check hold balance
//   7. undelegate everything, check balances + withdrawal request
//   8. wait the withdrawal delay, withdraw, final balance check
//
// Env overrides:
//   STAKING_DEMO_FUND_MON      funding amount (default 5 MON)
//   STAKING_DEMO_STAKE_MON     stake amount   (default 2 MON)
//   STAKING_DEMO_TIMEOUT_MIN   max minutes to wait for an epoch boundary (default 90)
//   VALIDATOR_ID               validator id (default 1 — solonet's single validator;
//                              testnet: 282 = cortex-validator-testnet)
import {
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  parseEther,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  handleTx,
  l,
  monadStakingAbi,
  Network,
  STAKING_GAS,
  STAKING_PRECOMPILE,
  wait,
  waitForBalanceVisibility,
  type Actor,
  type Provider,
} from "../common";
import { createProvider } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

const VALIDATOR_ID = BigInt(process.env.VALIDATOR_ID ?? "1"); // solonet default 1
const FUND_AMOUNT = parseEther(process.env.STAKING_DEMO_FUND_MON ?? "5");
const STAKE_AMOUNT = parseEther(process.env.STAKING_DEMO_STAKE_MON ?? "2");
const STEP_TIMEOUT_MS = Number(process.env.STAKING_DEMO_TIMEOUT_MIN ?? 90) * 60_000;
const POLL_MS = 5_000;
const PROGRESS_MS = 30_000;

const fmt = (wei: bigint) => `${wei} wei (${formatEther(wei)} MON)`;

// ── precompile access ─────────────────────────────────────────────────────────

async function callStaking(
  provider: Provider,
  functionName: "getEpoch" | "getDelegator" | "getWithdrawalRequest" | "getValidator",
  args: unknown[],
): Promise<unknown> {
  // viem's client.call returns { data: Hex | undefined }, not the raw hex string
  const { data } = await provider.client.call({
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({ abi: monadStakingAbi, functionName, args } as never),
  });
  if (!data || data.length <= 2) {
    throw new Error(`precompile ${functionName}: empty result (no such account / validator?)`);
  }
  return decodeFunctionResult({ abi: monadStakingAbi, functionName, data } as never);
}

/** Writes go through the repo's tx pipeline (nonce tracking, Monad gas handling). */
async function sendStaking(
  provider: Provider,
  actor: Actor,
  functionName: (typeof monadStakingAbi)[number]["name"],
  args: unknown[],
  opts: { value?: bigint } = {},
) {
  const call = {
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({ abi: monadStakingAbi, functionName, args } as never),
    value: opts.value,
  };
  try {
    return await handleTx(provider, call, { executor: actor }, { abi: monadStakingAbi });
  } catch (error) {
    // eth_estimateGas may be unavailable for the precompile on some builds —
    // retry once with fixed gas (autocompound-spec §1.1). Fees are still
    // estimated normally: fee estimation does not touch the precompile, and a
    // hardcoded cap can sit below the node's base fee ("Transaction fee too
    // low" — e.g. 10 gwei vs ~102 gwei on solonet).
    const gas = STAKING_GAS[functionName as keyof typeof STAKING_GAS];
    if (!gas) throw error;
    l(`  (estimate failed: ${(error as Error).message.split("\n")[0]} — retrying with fixed gas ${gas})`);
    return handleTx(provider, call, { executor: actor, gas }, { abi: monadStakingAbi });
  }
}

async function getEpoch(provider: Provider): Promise<{ epoch: bigint; inDelay: boolean }> {
  const [epoch, inDelay] = (await callStaking(provider, "getEpoch", [])) as [bigint, boolean];
  return { epoch, inDelay };
}

async function getDelegator(provider: Provider, delegator: Address) {
  const [stake, acc, unclaimed, delta, nextDelta, deltaEpoch, nextDeltaEpoch] =
    (await callStaking(provider, "getDelegator", [VALIDATOR_ID, delegator])) as [
      bigint, bigint, bigint, bigint, bigint, bigint, bigint,
    ];
  return { stake, accRewardPerToken: acc, unclaimedRewards: unclaimed,
    deltaStake: delta, nextDeltaStake: nextDelta, deltaEpoch, nextDeltaEpoch };
}

async function getWithdrawal(provider: Provider, delegator: Address, withdrawId: number) {
  const [amount, acc, epoch] = (await callStaking(
    provider, "getWithdrawalRequest", [VALIDATOR_ID, delegator, withdrawId],
  )) as [bigint, bigint, bigint];
  return { amount, accRewardPerToken: acc, withdrawEpoch: epoch };
}

async function getHold(provider: Provider, address: Address): Promise<bigint> {
  return provider.client.getBalance({ address });
}

// ── polling ───────────────────────────────────────────────────────────────────

async function pollUntil(
  label: string,
  check: () => Promise<boolean>,
  progress: () => Promise<string>,
  timeoutMs: number = STEP_TIMEOUT_MS,
): Promise<void> {
  const start = Date.now();
  l(`⏳ ${label}`);
  let lastLog = 0;
  for (;;) {
    if (await check()) {
      l(`✅ ${label}`);
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`${label}: timed out after ${Math.round(timeoutMs / 60_000)} min — ` +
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
  const admin = await loadAdminSigner(); // ADMIN_PRIVATE_KEY on localnet — solonet dev account
  const provider = createProvider(Network.MonadLocalnet, getRpc(Network.MonadLocalnet), admin);
  const user = privateKeyToAccount(generatePrivateKey());
  let gasSpent = 0n;

  l("\n═══ Monad localnet staking demo ═══\n");

  // 0. sanity: chain + epoch
  const chainId = await provider.client.getChainId();
  if (chainId !== 20143) throw new Error(`expected chain id 20143 (solonet), got ${chainId}`);
  const block = await provider.client.getBlockNumber();
  const startEpoch = await getEpoch(provider);
  l(`chain id ${chainId} · block #${block} · epoch ${startEpoch.epoch}` +
    (startEpoch.inDelay ? " (in delay period)" : ""));

  // 1. create the user (fresh key) and fund it from the admin dev account
  l(`\n1. user account  ${user.address}  (fresh random key)`);
  l(`   admin funder  ${admin.address}`);
  const fundReceipt = await handleTx(
    provider,
    { to: user.address, data: "0x" as Hex, value: FUND_AMOUNT },
    { executor: admin },
  );
  gasSpent += fundReceipt.gasUsed * fundReceipt.effectiveGasPrice;
  l(`   funded with ${fmt(FUND_AMOUNT)}`);
  // Monad's txpool validates balances against the state from 3 blocks back
  // (delayed execution): the user's txs are dropped with "Signer had
  // insufficient balance" until the funding is visible there (~4 blocks).
  const waitedBlocks = await waitForBalanceVisibility(provider.client, fundReceipt.blockNumber);
  l(`   (waited ${waitedBlocks} blocks for funding visibility)`);

  // 2. hold balance
  const holdAfterFund = await getHold(provider, user.address);
  l(`2. hold balance: ${fmt(holdAfterFund)}`);

  // 2b. wait for the boot-time validator registration: solonet's staking-cli
  //     task registers validator 1 ~10-30 blocks after the chain starts, so a
  //     demo run right after `localnet.sh start` can outrace it — delegate
  //     would revert with "unknown validator" (0x756e6b6e6f776e2076616c696461746f72).
  await pollUntil(
    "waiting for validator registration",
    async () => {
      try {
        await callStaking(provider, "getValidator", [VALIDATOR_ID]);
        return true;
      } catch {
        return false;
      }
    },
    async () => "validator 1 not registered yet (localnet boot still in progress?)",
  );

  // 3. stake (delegate) — msg.value becomes pending stake, activates next epoch
  l(`\n3. delegating ${fmt(STAKE_AMOUNT)} to validator #${VALIDATOR_ID} …`);
  const delegateReceipt = await sendStaking(provider, user, "delegate", [VALIDATOR_ID], {
    value: STAKE_AMOUNT,
  });
  gasSpent += delegateReceipt.gasUsed * delegateReceipt.effectiveGasPrice;

  // 4. hold + stake state right after delegating (stake is still pending: deltaStake)
  const holdAfterStake = await getHold(provider, user.address);
  const pending = await getDelegator(provider, user.address);
  l(`4. hold balance: ${fmt(holdAfterStake)}  (↓ ${fmt(FUND_AMOUNT - holdAfterStake)}: stake + gas)`);
  l(`   on-chain:    active stake ${fmt(pending.stake)} · pending delta ${fmt(pending.deltaStake)}` +
    ` (activates at epoch ${pending.deltaEpoch})`);

  // 5. wait for the stake to activate (epoch boundary — ~35-70s with the
  //    fast-epoch override in monad-solonet's network.toml, ~1h on defaults)
  await pollUntil(
    `waiting for stake activation (epoch ${pending.deltaEpoch})`,
    async () => {
      const d = await getDelegator(provider, user.address);
      return d.stake === STAKE_AMOUNT && d.deltaStake === 0n && d.nextDeltaStake === 0n;
    },
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""}`;
    },
  );
  l(`   active stake: ${fmt(STAKE_AMOUNT)}`);

  // 6. wait for staking rewards (devnet block reward: 18 MON/block from epoch 3)
  l("\n5. waiting for rewards to accrue …");
  await pollUntil(
    "rewards accruing",
    async () => (await getDelegator(provider, user.address)).unclaimedRewards > 0n,
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      const d = await getDelegator(provider, user.address);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} · unclaimed ${fmt(d.unclaimedRewards)}`;
    },
  );
  const beforeClaim = await getDelegator(provider, user.address);
  l(`   unclaimed rewards: ${fmt(beforeClaim.unclaimedRewards)}`);

  // 7. claim rewards → MON lands in the wallet
  l("\n6. claiming rewards …");
  const holdBeforeClaim = await getHold(provider, user.address);
  const claimReceipt = await sendStaking(provider, user, "claimRewards", [VALIDATOR_ID]);
  gasSpent += claimReceipt.gasUsed * claimReceipt.effectiveGasPrice;
  const holdAfterClaim = await getHold(provider, user.address);
  l(`   hold balance: ${fmt(holdBeforeClaim)} → ${fmt(holdAfterClaim)}` +
    `  (rewards received: ${fmt(holdAfterClaim - holdBeforeClaim)})`);
  l(`   (received > unclaimed above: rewards kept accruing during the claim tx's
      ~3-block execution — this is only the first installment)`);

  // 8. undelegate everything — this does NOT return funds to the wallet:
  //    it creates a withdrawal request, claimable after the withdrawal delay.
  l("\n7. undelegating all active stake …");
  const undelegateReceipt = await sendStaking(provider, user, "undelegate", [
    VALIDATOR_ID, STAKE_AMOUNT, 0,
  ]);
  gasSpent += undelegateReceipt.gasUsed * undelegateReceipt.effectiveGasPrice;
  const holdAfterUndelegate = await getHold(provider, user.address);
  const request = await getWithdrawal(provider, user.address, 0);
  l(`   hold balance: ${fmt(holdAfterUndelegate)} (unchanged — funds are in the withdrawal request)`);
  l(`   withdrawal request #0: ${fmt(request.amount)}, withdrawable after epoch ${request.withdrawEpoch}`);
  l(`   (the request keeps earning rewards until withdrawn — the bulk of the run's
      rewards is paid out by withdraw, not claim)`);

  // 9. wait the withdrawal delay, then withdraw → funds back in the wallet
  await pollUntil(
    `waiting for withdrawal epoch (epoch > ${request.withdrawEpoch})`,
    async () => (await getEpoch(provider)).epoch > request.withdrawEpoch,
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} (target: > ${request.withdrawEpoch})`;
    },
  );
  l("\n8. withdrawing …");
  const withdrawReceipt = await sendStaking(provider, user, "withdraw", [VALIDATOR_ID, 0]);
  gasSpent += withdrawReceipt.gasUsed * withdrawReceipt.effectiveGasPrice;

  // 10. final state
  const holdFinal = await getHold(provider, user.address);
  const finalState = await getDelegator(provider, user.address);
  const netRewards = holdFinal - FUND_AMOUNT;
  l("\n═══ summary ═══");
  l(`hold balance:  ${fmt(holdFinal)}`);
  l(`active stake:  ${fmt(finalState.stake)} (pending: ${fmt(finalState.deltaStake)})`);
  l(`total gas:     ${fmt(gasSpent)}`);
  l(`net rewards:   ${fmt(netRewards)}  (= total rewards collected (claim + withdraw) − total gas)`);
  l(`expected:      hold ≈ ${fmt(FUND_AMOUNT)} + rewards − gas, stake = 0\n`);
}

main().catch((error) => {
  console.error("\n❌ staking demo failed:", error);
  process.exit(1);
});
