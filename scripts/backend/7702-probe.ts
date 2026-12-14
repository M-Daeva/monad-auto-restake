// scripts/backend/7702-probe.ts — focused EIP-7702 probe against the local Monad
// solonet (chain id 20143). Answers DISCUSSION.md §7.2: are type-0x04
// authorization txs supported locally, and does the delegation stick?
//
//   bun run 7702-probe
//
// Matrix tested (each with a fresh EOA):
//   A. self-submission  — user submits their own authorization
//   B. third-party submission — keeper(admin) submits the user's authorization
//   C. revocation — empty-designator authorization, submitted by a third party
//   D. 10 MON floor — user self-tx that would draw the balance below 10 MON
//   E. plain ETH transfer to a delegated EOA (no receive() in the target)
//   F. self-submission with nonce + 1 (works around the tx-nonce interplay if A fails)
import {
  createWalletClient,
  http,
  parseEther,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, signAuthorization } from "viem/accounts";
import { l, Network, waitForBalanceVisibility } from "../common";
import { autoCompoundBytecode } from "../common";
import { createProvider } from "../common";
import { handleTx } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

async function main() {
  const admin = await loadAdminSigner();
  const provider = createProvider(Network.MonadLocalnet, getRpc(Network.MonadLocalnet), admin);
  const rpcUrl = getRpc(Network.MonadLocalnet);
  const adminWallet = createWalletClient({
    account: admin,
    chain: provider.chain,
    transport: http(rpcUrl),
  });
  const { client } = provider;

  const chainId = await client.getChainId();
  if (chainId !== 20143) throw new Error(`expected chain id 20143 (solonet), got ${chainId}`);
  l(`chain id ${chainId} · block #${await client.getBlockNumber()}\n`);

  // deploy a delegation target (AutoCompound itself; no staking involved here)
  const deployReceipt = await handleTx(provider, { data: autoCompoundBytecode }, { executor: admin });
  const target = deployReceipt.contractAddress!;
  l(`delegation target (AutoCompound): ${target}`);

  async function freshUser(label: string, fund = parseEther("20")) {
    const key = generatePrivateKey();
    const user = privateKeyToAccount(key);
    const userWallet = createWalletClient({ account: user, chain: provider.chain, transport: http(rpcUrl) });
    const fundReceipt = await handleTx(
      provider,
      { to: user.address, data: "0x" as Hex, value: fund },
      { executor: admin },
    );
    await waitForBalanceVisibility(client, fundReceipt.blockNumber);
    l(`\n── ${label}: ${user.address} (funded ${fund} wei)`);
    return { key, user, userWallet };
  }

  const getCode = async (who: Address) => (await client.getCode({ address: who })) ?? "0x";

  async function submitAuthTx(
    submitter: typeof adminWallet,
    auth: { contractAddress: Address; nonce: number },
    userKey: Hex,
    submitterLabel: string,
  ): Promise<{ receipt: TransactionReceipt; type: string }> {
    const signed = await signAuthorization({
      contractAddress: auth.contractAddress,
      chainId: 20143,
      nonce: auth.nonce,
      privateKey: userKey,
    });
    const hash = await submitter.sendTransaction({
      to: admin.address,
      value: 0n,
      data: "0x",
      authorizationList: [signed],
    });
    const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1 });
    const tx = await client.getTransaction({ hash });
    l(`   ${submitterLabel}: tx ${hash.slice(0, 10)}… type ${tx.type} (0x4 = EIP-7702) · status ${receipt.status}`);
    return { receipt, type: tx.type };
  }

  const nonceOf = async (who: Address) =>
    client.getTransactionCount({ address: who, blockTag: "pending" });

  // ── A. self-submission ──────────────────────────────────────────────────────
  {
    const { key, user, userWallet } = await freshUser("A. self-submission");
    await submitAuthTx(userWallet, { contractAddress: target, nonce: await nonceOf(user.address) }, key, "user submits own auth");
    const code = await getCode(user.address);
    l(`   getCode: ${code === "0x" ? "EMPTY — delegation did not stick" : `${code.length} hex chars (= 0xef0100 ‖ target designator) — DELEGATED ✓`}`);
  }

  // ── B. third-party submission ───────────────────────────────────────────────
  {
    const { key, user } = await freshUser("B. third-party submission");
    await submitAuthTx(adminWallet, { contractAddress: target, nonce: await nonceOf(user.address) }, key, "admin submits user's auth");
    const code = await getCode(user.address);
    l(`   getCode: ${code === "0x" ? "EMPTY — delegation did not stick" : `${code.length} hex chars (= 0xef0100 ‖ target designator) — DELEGATED ✓`}`);
  }

  // ── C. revocation (empty designator, third-party submission) ────────────────
  {
    const { key, user } = await freshUser("C. revocation via empty designator");
    await submitAuthTx(adminWallet, { contractAddress: target, nonce: await nonceOf(user.address) }, key, "admin attaches");
    l(`   attached: ${(await getCode(user.address)).length} bytes`);
    await submitAuthTx(
      adminWallet,
      { contractAddress: "0x0000000000000000000000000000000000000000", nonce: await nonceOf(user.address) },
      key,
      "admin revokes (empty designator)",
    );
    const code = await getCode(user.address);
    l(`   getCode: ${code === "0x" ? "EMPTY — revoked ✓" : `${code.length} hex chars (= 0xef0100 ‖ target designator) — revocation FAILED`}`);
  }

  // ── D. 10 MON floor ─────────────────────────────────────────────────────────
  {
    const { key, user } = await freshUser("D. 10 MON floor");
    await submitAuthTx(adminWallet, { contractAddress: target, nonce: await nonceOf(user.address) }, key, "admin attaches");
    const balance = await client.getBalance({ address: user.address });
    const drain = balance - parseEther("3"); // would leave ~3 MON < 10
    l(`   user sends ${drain} wei to admin (would leave ~3 MON < 10) …`);
    try {
      await handleTx(provider, { to: admin.address, data: "0x" as Hex, value: drain }, { executor: user });
      l(`   self-tx SUCCEEDED — floor NOT enforced on this build`);
    } catch (error) {
      l(`   self-tx REJECTED: ${(error as Error).message.split("\n")[0]}`);
      l(`   → 10 MON floor IS enforced ✓`);
    }
  }

  // ── E. plain ETH transfer to a delegated EOA ────────────────────────────────
  {
    const { key, user } = await freshUser("E. ETH transfer to delegated EOA");
    await submitAuthTx(adminWallet, { contractAddress: target, nonce: await nonceOf(user.address) }, key, "admin attaches");
    try {
      await handleTx(
        provider,
        { to: user.address, data: "0x" as Hex, value: parseEther("0.01") },
        { executor: admin },
      );
      l(`   transfer SUCCEEDED — deposits to delegated EOAs are NOT blocked`);
    } catch (error) {
      l(`   transfer REVERTED: ${(error as Error).message.split("\n")[0]}`);
      l(`   → while delegated, plain ETH deposits revert (no receive() in the target)`);
    }
  }

  // ── F. self-submission with nonce + 1 ───────────────────────────────────────
  {
    const { key, user, userWallet } = await freshUser("F. self-submission, nonce + 1");
    await submitAuthTx(userWallet, { contractAddress: target, nonce: (await nonceOf(user.address)) + 1 }, key, "user submits own auth (nonce+1)");
    const code = await getCode(user.address);
    l(`   getCode: ${code === "0x" ? "EMPTY — delegation did not stick" : `${code.length} hex chars (= 0xef0100 ‖ target designator) — DELEGATED ✓`}`);
  }

  l("\n═══ probe done ═══\n");
}

main().catch((error) => {
  console.error("\n❌ 7702 probe failed:", error);
  process.exit(1);
});
