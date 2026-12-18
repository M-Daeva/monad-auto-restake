// scripts/backend/gas-measure.ts — measures real gas consumption of the staking
// precompile ops against the local Monad solonet, to close the spec gap
// (autocompound-spec.md §1.1 quotes mainnet-doc figures; only compound was
// locally confirmed — open question DISCUSSION.md §7.3).
//
//   bun run gas-measure
//
// Flow: fund a fresh user → delegate → (activation) → rewards → claim → more
// rewards → compound → undelegate → (withdrawal epoch) → withdraw. Each write
// records BOTH numbers:
//   • estimate = eth_estimateGas — the gas the op actually executes
//   • charged  = receipt.gasUsed — what Monad bills (it charges the gas LIMIT,
//     not gas used, and the pipeline's +7.5% margin is already inside it)
// plus the fee (charged × effectiveGasPrice).
//
// Env overrides:
//   GAS_MEASURE_NETWORK      MonadLocalnet | MonadTestnet | Monad (default MonadLocalnet)
//   GAS_MEASURE_VALIDATOR_ID the validator id to measure against (default 1)
//   GAS_MEASURE_FUND_MON     funding amount (default 5 MON)
//   GAS_MEASURE_STAKE_MON    stake amount   (default 2 MON)
//   GAS_MEASURE_TIMEOUT_MIN  max minutes per wait (default 90)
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
  actorAddress,
  handleTx,
  l,
  monadStakingAbi,
  NETWORK_CONFIG,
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

const VALIDATOR_ID =
  BigInt(process.env.GAS_MEASURE_VALIDATOR_ID ?? 0) || 1n; // solonet auto-registers its single validator as id 1
const NETWORK = (process.env.GAS_MEASURE_NETWORK as Network) ?? Network.MonadLocalnet;
const FUND_AMOUNT = parseEther(process.env.GAS_MEASURE_FUND_MON ?? "5");
const STAKE_AMOUNT = parseEther(process.env.GAS_MEASURE_STAKE_MON ?? "2");
const STEP_TIMEOUT_MS = Number(process.env.GAS_MEASURE_TIMEOUT_MIN ?? 90) * 60_000;
const POLL_MS = 5_000;
const PROGRESS_MS = 30_000;

const fmt = (wei: bigint) => `${formatEther(wei)} MON (${wei} wei)`;

interface GasRow {
  op: string;
  /** eth_estimateGas — actual execution gas (undefined if the precompile refuses estimate) */
  estimate: bigint | undefined;
  /** charged gas limit = receipt.gasUsed (Monad bills the LIMIT, margin included) */
  charged: bigint;
  /** charged × effectiveGasPrice */
  fee: bigint;
  block: bigint;
}

// ── precompile access (same helpers as staking-demo.ts) ──────────────────────

async function callStaking(
  provider: Provider,
  functionName: "getEpoch" | "getDelegator" | "getWithdrawalRequest" | "getValidator",
  args: unknown[],
): Promise<unknown> {
  const { data } = await provider.client.call({
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({ abi: monadStakingAbi, functionName, args } as never),
  });
  if (!data || data.length <= 2) {
    throw new Error(`precompile ${functionName}: empty result (no such account / validator?)`);
  }
  return decodeFunctionResult({ abi: monadStakingAbi, functionName, data } as never);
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

/** Send one precompile write and record estimate + charged limit + fee. */
async function measure(
  provider: Provider,
  actor: Actor,
  op: string,
  functionName: (typeof monadStakingAbi)[number]["name"],
  args: unknown[],
  opts: { value?: bigint } = {},
): Promise<GasRow> {
  const call = {
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({ abi: monadStakingAbi, functionName, args } as never),
    value: opts.value,
  };
  let estimate: bigint | undefined;
  try {
    estimate = await provider.client.estimateGas({ account: actorAddress(actor), ...call });
  } catch {
    // estimate unavailable for the precompile on some builds — charged limit still recorded
  }
  let receipt;
  try {
    receipt = await handleTx(provider, call, { executor: actor }, { abi: monadStakingAbi });
  } catch (error) {
    // same fallback as staking-demo.ts: fixed gas from the spec table
    const gas = STAKING_GAS[functionName as keyof typeof STAKING_GAS];
    if (!gas) throw error;
    l(`  (estimate failed: ${(error as Error).message.split("\n")[0]} — retrying with fixed gas ${gas})`);
    receipt = await handleTx(provider, call, { executor: actor, gas }, { abi: monadStakingAbi });
  }
  const row: GasRow = {
    op,
    estimate,
    charged: receipt.gasUsed,
    fee: receipt.gasUsed * receipt.effectiveGasPrice,
    block: receipt.blockNumber,
  };
  l(`  ✓ ${op}: estimate ${estimate ?? "n/a"} · charged ${row.charged} · fee ${fmt(row.fee)} · block #${row.block}`);
  return row;
}

// ── polling ───────────────────────────────────────────────────────────────────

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
  const admin = await loadAdminSigner(); // ADMIN_PRIVATE_KEY on localnet — solonet dev account
  const provider = createProvider(NETWORK, getRpc(NETWORK), admin);
  const user = privateKeyToAccount(generatePrivateKey());
  const rows: GasRow[] = [];

  l(`\n═══ Monad ${NETWORK} gas measurement (real staking precompile) ═══\n`);

  // 0. sanity: chain + validator registration
  const chainId = await provider.client.getChainId();
  const expected = NETWORK === Network.MonadLocalnet ? 20143 : NETWORK_CONFIG[NETWORK].chain.id;
  if (chainId !== expected) throw new Error(`expected chain id ${expected} (${NETWORK}), got ${chainId}`);
  const startEpoch = await getEpoch(provider);
  l(`chain id ${chainId} · epoch ${startEpoch.epoch}` +
    (startEpoch.inDelay ? " (in delay period)" : ""));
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

  // 1. fresh user, funded from the admin dev account, balance-visibility wait
  l(`\n1. user account  ${user.address}  (fresh random key)`);
  const fundReceipt = await handleTx(
    provider,
    { to: user.address, data: "0x" as Hex, value: FUND_AMOUNT },
    { executor: admin },
  );
  await waitForBalanceVisibility(provider.client, fundReceipt.blockNumber);

  // 2. delegate — measured
  l(`\n2. delegating ${fmt(STAKE_AMOUNT)} to validator #${VALIDATOR_ID} …`);
  rows.push(await measure(provider, user, "delegate", "delegate", [VALIDATOR_ID], {
    value: STAKE_AMOUNT,
  }));

  // 3. wait for activation, then rewards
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
  await pollUntil(
    "waiting for rewards to accrue",
    async () => (await getDelegator(provider, user.address)).unclaimedRewards > 0n,
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      const d = await getDelegator(provider, user.address);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} · unclaimed ${fmt(d.unclaimedRewards)}`;
    },
  );

  // 4. claim — measured
  l("\n4. claiming rewards …");
  rows.push(await measure(provider, user, "claimRewards", "claimRewards", [VALIDATOR_ID]));

  // 5. compound — measured (doc figure exists; confirms it in one run)
  //    needs fresh unclaimed rewards (accrue per block on solonet — ~1 block wait)
  await pollUntil(
    "waiting for rewards to re-accrue (compound target)",
    async () => (await getDelegator(provider, user.address)).unclaimedRewards > 0n,
    async () => {
      const d = await getDelegator(provider, user.address);
      return `unclaimed ${fmt(d.unclaimedRewards)}`;
    },
  );
  l("\n5. compounding (direct precompile call, the op AutoCompound wraps) …");
  rows.push(await measure(provider, user, "compound", "compound", [VALIDATOR_ID]));

  // 6. undelegate — measured (creates withdrawal request #0)
  l("\n6. undelegating all active stake …");
  rows.push(await measure(provider, user, "undelegate", "undelegate", [VALIDATOR_ID, STAKE_AMOUNT, 0]));
  const request = await getWithdrawal(provider, user.address, 0);
  l(`   withdrawal request #0: ${fmt(request.amount)}, withdrawable after epoch ${request.withdrawEpoch}`);

  // 7. wait the withdrawal delay, then withdraw — measured
  await pollUntil(
    `waiting for withdrawal epoch (epoch > ${request.withdrawEpoch})`,
    async () => (await getEpoch(provider)).epoch > request.withdrawEpoch,
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} (target: > ${request.withdrawEpoch})`;
    },
  );
  l("\n7. withdrawing …");
  rows.push(await measure(provider, user, "withdraw", "withdraw", [VALIDATOR_ID, 0]));

  // 8. summary — measured vs the mainnet-doc figures (spec §1.1)
  l("\n═══ gas summary (solonet, real precompile) ═══");
  for (const row of rows) {
    l(`  ${row.op.padEnd(13)} estimate ${String(row.estimate ?? "n/a").padStart(8)}` +
      ` · charged ${String(row.charged).padStart(8)}` +
      ` (+${((Number(row.charged) / Number(row.estimate ?? 1n)) * 100 - 100).toFixed(2)}%)` +
      ` · fee ${fmt(row.fee)}`);
  }
  l("\n  mainnet docs (spec §1.1): delegate 260,850 · compound 289,325 · claimRewards 155,375");
  l("                          undelegate / withdraw — not documented upstream\n");
}

main().catch((error) => {
  console.error("\n❌ gas measurement failed:", error);
  process.exit(1);
});
