// scripts/backend/vault-demo.ts — end-to-end AutoCompoundVault (spec §3) demo
// against the local Monad solonet: the REAL staking precompile, chain id 20143.
//
//   bun run vault-demo
//
// The onboarding path for every wallet:
// every user step is a plain transaction.
// The vault contract is the DELEGATOR itself, every user
// step is a plain transaction.
//
// Flow (docs/autocompound-spec.md §7):
//   1. derive the user's canonical vault address + deploy it via the CREATE2
//      factory (the admin pays the deploy gas — the backend does the same)
//   2. create + fund a fresh user EOA; user delegates MON THROUGH the vault
//      (vault.delegate{value} — value flows user → vault → staking in one tx)
//   3. wait for the VAULT's stake to activate, then for rewards to accrue
//   4. user enables auto-compound on the vault (configure(true, 60))
//   5. keeper calls compoundFor(1) ON THE VAULT → the real precompile compounds
//      the vault's rewards into the vault's stake (sender-scoped proof)
//   6. wait for activation, verify the VAULT's stake grew
//   7. probes:
//      a. plain transfer to the vault lands via receive() (deposits work)
//      b. keeper compound while disabled reverts (pause/resume round trip)
//      c. full unstake round trip: undelegate → wait the withdrawal delay →
//         withdraw (MON lands in the vault) → withdrawTo (back to the user)
//
// Env overrides:
//   VAULT_FUND_MON      funding amount (default 20)
//   VAULT_STAKE_MON     stake amount   (default 2)
//   VAULT_TIMEOUT_MIN   max minutes per wait (default 15)
//   VAULT_KEEP_DELEGATED=1  skip the final unstake — leave the vault enrolled
//                           for the keeper (prints the enrollment entry)
//   VALIDATOR_ID            validator id (default 1 — solonet's single validator;
//                           testnet: 282 = cortex-validator-testnet)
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
} from "../common";
import { autoCompoundVaultAbi } from "../common";
import { createProvider } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";
import { deriveVaultAddress, vaultDeployData } from "./vault-address";

const VALIDATOR_ID = BigInt(process.env.VALIDATOR_ID ?? "1"); // solonet default 1
const FUND_AMOUNT = parseEther(process.env.VAULT_FUND_MON ?? "20");
const STAKE_AMOUNT = parseEther(process.env.VAULT_STAKE_MON ?? "2");
const STEP_TIMEOUT_MS = Number(process.env.VAULT_TIMEOUT_MIN ?? 15) * 60_000;
const POLL_MS = 5_000;
const PROGRESS_MS = 30_000;

const fmt = (wei: bigint) => `${wei} wei (${formatEther(wei)} MON)`;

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

async function getWithdrawal(provider: Provider, delegator: Address, withdrawId: number) {
  const { data } = await provider.client.call({
    to: STAKING_PRECOMPILE,
    data: encodeFunctionData({
      abi: monadStakingAbi,
      functionName: "getWithdrawalRequest",
      args: [VALIDATOR_ID, delegator, withdrawId],
    }),
  });
  if (!data) throw new Error("precompile getWithdrawalRequest: empty result");
  const [amount, , withdrawEpoch] = decodeFunctionResult({
    abi: monadStakingAbi,
    functionName: "getWithdrawalRequest",
    data,
  }) as [bigint, bigint, bigint];
  return { amount, withdrawEpoch };
}

/** Writes through the repo's tx pipeline (nonce tracking, Monad gas handling). */
async function sendVault(
  provider: Provider,
  actor: Actor,
  vault: Address,
  functionName:
    | "delegate"
    | "undelegate"
    | "withdraw"
    | "compoundFor"
    | "configure"
    | "setAutoCompoundEnabled"
    | "withdrawTo",
  args: unknown[],
  opts: { value?: bigint } = {},
) {
  return handleTx(
    provider,
    {
      to: vault,
      data: encodeFunctionData({ abi: autoCompoundVaultAbi, functionName, args } as never),
      value: opts.value,
    },
    { executor: actor },
    { abi: autoCompoundVaultAbi },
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
  const userKey = generatePrivateKey();
  const user = privateKeyToAccount(userKey);
  const userWallet = createWalletClient({
    account: user,
    chain: provider.chain,
    transport: http(rpcUrl),
  });
  let gasSpent = 0n;

  l("\n═══ Monad localnet AutoCompoundVault (spec §3) demo ═══\n");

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

  // 1. derive + deploy the user's canonical vault (CREATE2, admin pays gas)
  l("\n1. deploying the user's canonical vault …");
  const vault = deriveVaultAddress(user.address);
  l(`   owner:  ${user.address}  (fresh random key)`);
  l(`   vault:  ${vault}  (derived from the owner — same address on every chain)`);
  const deployData = vaultDeployData(user.address);
  const deployReceipt = await handleTx(provider, deployData, { executor: admin });
  gasSpent += deployReceipt.gasUsed * deployReceipt.effectiveGasPrice;
  l(gasLine(deployReceipt));
  const vaultCode = (await provider.client.getCode({ address: vault })) ?? "0x";
  if (vaultCode === "0x") throw new Error("vault deployment failed: no code at the derived address");
  l(`   ✓ code at ${vault} (${(vaultCode.length - 2) / 2} bytes runtime — the factory computed`);
  l(`     the same address on-chain, which independently verifies the derivation)`);

  // 2. fund the user (gas + stake + deposit probe)
  l(`\n2. funding the user …`);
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

  // 2b. probe: plain transfer to the vault lands via receive() (deposits work)
  l(`\n2b. probe: plain transfer to the vault …`);
  const depositReceipt = await handleTx(
    provider,
    { to: vault, data: "0x" as Hex, value: parseEther("0.5") },
    { executor: user },
  );
  gasSpent += depositReceipt.gasUsed * depositReceipt.effectiveGasPrice;
  l(`   ✓ receive() accepted it — vault balance ${fmt(await provider.client.getBalance({ address: vault }))}`);

  // 3. delegate THROUGH the vault (value flows user → vault → staking in one tx)
  l(`\n3. delegating ${fmt(STAKE_AMOUNT)} to validator #${VALIDATOR_ID} through the vault …`);
  const delegateReceipt = await sendVault(provider, user, vault, "delegate", [VALIDATOR_ID], {
    value: STAKE_AMOUNT,
  });
  gasSpent += delegateReceipt.gasUsed * delegateReceipt.effectiveGasPrice;
  l(gasLine(delegateReceipt));
  l(`   vault balance after delegate: ${fmt(await provider.client.getBalance({ address: vault }))}`);
  await pollUntil(
    "waiting for the VAULT's stake to activate",
    async () => {
      const d = await getDelegator(provider, vault);
      return d.stake === STAKE_AMOUNT && d.deltaStake === 0n && d.nextDeltaStake === 0n;
    },
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""}`;
    },
  );

  // 4. wait for rewards (the compound target — they accrue to the VAULT)
  l("\n4. waiting for staking rewards to accrue …");
  await pollUntil(
    "rewards accruing",
    async () => (await getDelegator(provider, vault)).unclaimedRewards > 0n,
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      const d = await getDelegator(provider, vault);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} · unclaimed ${fmt(d.unclaimedRewards)}`;
    },
  );
  const before = await getDelegator(provider, vault);
  l(`   vault stake ${fmt(before.stake)} · unclaimed rewards ${fmt(before.unclaimedRewards)}`);

  // 5. user enables auto-compound on the vault (plain owner tx — any wallet)
  l("\n5. user enables auto-compound (configure(true, 60)) …");
  const enableReceipt = await sendVault(provider, user, vault, "configure", [true, 60n]);
  gasSpent += enableReceipt.gasUsed * enableReceipt.effectiveGasPrice;
  l(`   ✓ autoCompoundEnabled = true · restakeIntervalSeconds = 60`);
  l(gasLine(enableReceipt));

  // 6. the keeper compounds FOR the vault — the real precompile resolves the
  //    delegator by msg.sender = the vault
  l("\n6. keeper calls compoundFor(1) on the vault …");
  const compoundReceipt = await sendVault(provider, admin, vault, "compoundFor", [VALIDATOR_ID]);
  gasSpent += compoundReceipt.gasUsed * compoundReceipt.effectiveGasPrice;
  l(`   ✓ tx succeeded — charged gas limit ${compoundReceipt.gasUsed} (keeper →`);
  l(`     vault → precompile compound)`);
  l(gasLine(compoundReceipt));
  for (const log of compoundReceipt.logs) {
    try {
      const ev = decodeEventLog({ abi: autoCompoundVaultAbi, ...log });
      if (ev.eventName === "AutoCompoundExecuted") {
        const { delegator, validatorId } = ev.args as { delegator: Address; validatorId: bigint };
        l(`   ✓ event AutoCompoundExecuted(delegator=${delegator}, validatorId=${validatorId})`);
      }
    } catch {
      // precompile logs / other events — not ours
    }
  }

  // 7. verify the compound landed in the VAULT's stake (sender-scoped proof)
  l("\n7. waiting for the compounded rewards to activate …");
  await pollUntil(
    "compounded rewards activating",
    async () => {
      const d = await getDelegator(provider, vault);
      return d.stake > before.stake && d.nextDeltaStake === 0n;
    },
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      const d = await getDelegator(provider, vault);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} · stake ${fmt(d.stake)} · pending ${fmt(d.nextDeltaStake)}`;
    },
  );
  const after = await getDelegator(provider, vault);
  l(`   ✓ vault stake ${fmt(before.stake)} → ${fmt(after.stake)}` +
    `  (+${fmt(after.stake - before.stake)}: rewards compounded by the keeper, into the VAULT's stake)`);

  // 8a. probe: pause → keeper compound reverts → resume
  l("\n8a. probe: pause/resume round trip …");
  await sendVault(provider, user, vault, "setAutoCompoundEnabled", [false]);
  l(`   paused — keeper compound now expected to revert …`);
  try {
    await sendVault(provider, admin, vault, "compoundFor", [VALIDATOR_ID]);
    l(`   ✗ UNEXPECTED: compoundFor succeeded while disabled`);
  } catch (error) {
    l(`   ✓ reverted as designed: ${(error as Error).message.split("\n")[0].slice(0, 90)}`);
  }
  await sendVault(provider, user, vault, "setAutoCompoundEnabled", [true]);
  l(`   resumed`);

  if (process.env.VAULT_KEEP_DELEGATED === "1") {
    l("\n8b. SKIPPED (VAULT_KEEP_DELEGATED=1) — vault left enabled for the keeper.");
    l(`   enrollment is DERIVED from chain state (D20) — just register the vault`);
    l(`   (no signature) and the manager derives the pair from enabled + delegations:`);
    l(`   curl -X POST http://127.0.0.1:8790/vault/register \\`);
    l(`        -H 'content-type: application/json' \\`);
    l(`        -d '{"owner": "${user.address}"}'`);
    l(`   → the manager derives the pair into the keeper DB (keeper-db.sqlite) and`);
    l(`   assigns it to the fleet (pm2 start ecosystem.local.config.cjs first)\n`);
    process.exit(0);
  }

  // 8b. full unstake round trip through the vault:
  //     undelegate → wait the withdrawal delay → withdraw (MON lands in the
  //     vault) → withdrawTo (back to the user's EOA)
  const active = await getDelegator(provider, vault);
  l(`\n8b. undelegating all active stake (${fmt(active.stake)}) through the vault …`);
  const undelegateReceipt = await sendVault(provider, user, vault, "undelegate", [
    VALIDATOR_ID,
    active.stake,
    0,
  ]);
  gasSpent += undelegateReceipt.gasUsed * undelegateReceipt.effectiveGasPrice;
  const request = await getWithdrawal(provider, vault, 0);
  l(`   withdrawal request #0: ${fmt(request.amount)}, withdrawable after epoch ${request.withdrawEpoch}`);
  l(`   user balance: ${fmt(await provider.client.getBalance({ address: user.address }))} (unchanged — funds are in the request)`);

  await pollUntil(
    `waiting for the withdrawal epoch (epoch > ${request.withdrawEpoch})`,
    async () => (await getEpoch(provider)).epoch > request.withdrawEpoch,
    async () => {
      const { epoch, inDelay } = await getEpoch(provider);
      return `epoch ${epoch}${inDelay ? " (delay)" : ""} (target: > ${request.withdrawEpoch})`;
    },
  );
  l("\n8c. withdrawing — MON lands in the VAULT …");
  const withdrawReceipt = await sendVault(provider, user, vault, "withdraw", [VALIDATOR_ID, 0]);
  gasSpent += withdrawReceipt.gasUsed * withdrawReceipt.effectiveGasPrice;
  l(`   vault balance after withdraw: ${fmt(await provider.client.getBalance({ address: vault }))}`);

  l("\n8d. withdrawTo — the owner pulls the vault balance back to the EOA …");
  const vaultBalance = await provider.client.getBalance({ address: vault });
  const userBefore = await provider.client.getBalance({ address: user.address });
  const pullReceipt = await sendVault(provider, user, vault, "withdrawTo", [vaultBalance]);
  gasSpent += pullReceipt.gasUsed * pullReceipt.effectiveGasPrice;
  const userAfter = await provider.client.getBalance({ address: user.address });
  l(`   ✓ user balance ${fmt(userBefore)} → ${fmt(userAfter)}  (+${fmt(userAfter - userBefore)})`);
  l(`   vault balance: ${fmt(await provider.client.getBalance({ address: vault }))}`);

  // summary
  l("\n═══ summary ═══");
  l(`vault:      ${vault}`);
  l(`owner:      ${user.address}`);
  l(`round trip: deploy → deposit → delegate → keeper compound → pause/resume →`);
  l(`            undelegate → withdraw → withdrawTo (full principal + rewards back)`);
  l(`plain txs:  every user step was a plain transaction — any extension wallet works`);
  l(`total gas:  ${fmt(gasSpent)}  (demo's own txs; the keeper's compoundFor is not a user cost)`);
  l(`keeper:     compoundFor executed against the REAL precompile in the VAULT's`);
  l(`            context (sender-scoped compounding without touching the user's EOA)\n`);
}

main().catch((error) => {
  console.error("\n❌ vault demo failed:", error);
  process.exit(1);
});
