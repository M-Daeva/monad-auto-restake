// fleet-demo.ts — live localnet test of the keeper FLEET (D17): enroll a real
// pair and watch the manager + keeper fleet pick it up over pm2. This is the
// repeatable localnet verification of the scaling stack — run it with the
// chain AND the pm2 stack up:
//
//   bash scripts/localnet.sh start
//   pm2 start ecosystem.local.config.cjs
//   bun run fleet-demo
//   pm2 logs   # manager derives the pair → assigns → cold keeper absorbs
//              # (new cold spawned) → compound
//
// The script does what the UI does for one user: faucet → vault deploy (server,
// admin pays gas — this REGISTERS the vault) → delegate 10 MON through the
// vault → configure(true, 0). That is the WHOLE enrollment (D20): the manager
// derives the pair from the vault's on-chain state — no signature, no second
// wallet interaction. The script then polls GET /enrollment until the manager
// picks it up. Then it exits — the fleet does the rest.
//
// Env:
//   FLEET_SERVER_URL   backend base URL (default http://127.0.0.1:8790 — the
//                      port .env sets for local dev)
//   FLEET_USER_KEY     reuse a user key across runs (default: fresh key)
//   FLEET_VALIDATOR_ID validator to delegate to (default 1 — solonet's validator)
import {
  encodeFunctionData,
  parseEther,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createProvider, handleTx, l, Network, autoCompoundVaultAbi } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";
import { deriveVaultAddress } from "./vault-address";

const SERVER_URL = process.env.FLEET_SERVER_URL ?? "http://127.0.0.1:8790";
const VALIDATOR_ID = Number(process.env.FLEET_VALIDATOR_ID ?? 1);
const STAKE_MON = 10;

async function main() {
  const network = Network.MonadLocalnet;
  const admin = await loadAdminSigner();
  const provider = createProvider(network, getRpc(network), admin);
  const chainId = await provider.client.getChainId();
  if (chainId !== 20143) throw new Error(`fleet-demo targets solonet (20143), got ${chainId}`);

  const userKey = (process.env.FLEET_USER_KEY?.trim() ?? generatePrivateKey()) as Hex;
  const user = privateKeyToAccount(userKey);
  const vault = deriveVaultAddress(user.address);

  l(`\n═══ keeper fleet live test ═══`);
  l(`user ${user.address} · vault ${vault} · validator ${VALIDATOR_ID} · server ${SERVER_URL}\n`);

  // 1. faucet (the server drips 30 MON from the admin — cooldown per address)
  l(`1. faucet …`);
  const faucet = await fetch(`${SERVER_URL}/faucet`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: user.address }),
  });
  if (!faucet.ok) throw new Error(`faucet: ${faucet.status} ${await faucet.text()}`);

  // 2. vault deploy via the server (admin pays gas, idempotent)
  l(`2. vault deploy …`);
  const deploy = await fetch(`${SERVER_URL}/vault/deploy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ owner: user.address }),
  });
  const deployed = (await deploy.json()) as { vault: Address; alreadyDeployed: boolean; txHash: string | null };
  if (!deploy.ok) throw new Error(`vault deploy: ${deploy.status} ${JSON.stringify(deployed)}`);
  l(`   vault ${deployed.vault}${deployed.alreadyDeployed ? " (already deployed)" : ` · deploy tx ${deployed.txHash}`}`);

  // 3. delegate 10 MON through the vault (plain wallet tx — the vault is the delegator)
  l(`3. delegate ${STAKE_MON} MON through the vault …`);
  const delegateReceipt = await handleTx(
    provider,
    {
      to: vault,
      data: encodeFunctionData({ abi: autoCompoundVaultAbi, functionName: "delegate", args: [BigInt(VALIDATOR_ID)] }),
      value: parseEther(String(STAKE_MON)),
    },
    { executor: user },
    { abi: autoCompoundVaultAbi },
  );
  l(`   delegated — tx ${delegateReceipt.transactionHash} (activates next epoch boundary)`);

  // 4. enable auto-compounding (one-shot configure)
  l(`4. configure(true, 0) — keeper default interval …`);
  const configureReceipt = await handleTx(
    provider,
    {
      to: vault,
      data: encodeFunctionData({ abi: autoCompoundVaultAbi, functionName: "configure", args: [true, 0n] }),
    },
    { executor: user },
    { abi: autoCompoundVaultAbi },
  );
  l(`   enabled — tx ${configureReceipt.transactionHash}`);

  // 5. enrollment is DERIVED (D20): the manager reads the vault's on-chain
  // state (enabled + delegations) and writes the pair itself — poll until it
  // lands (first derivation is immediate, manager reconcile ≤ 10 s)
  l(`5. enrollment (derived from chain state by the manager) …`);
  const deadline = Date.now() + 45_000;
  let pairCount = 0;
  while (Date.now() < deadline) {
    const enroll = await fetch(`${SERVER_URL}/enrollment`);
    if (!enroll.ok) throw new Error(`GET /enrollment: ${enroll.status} ${await enroll.text()}`);
    const pairs = (await enroll.json()) as { pairs: { vault: string; validatorId: number }[] };
    pairCount = pairs.pairs.length;
    if (pairCount > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  if (pairCount === 0) {
    throw new Error(
      "enrollment pair did not appear within 45 s — is the keeper manager running (pm2 start ecosystem.local.config.cjs)?",
    );
  }
  l(`   enrolled — ${pairCount} pair(s) in the keeper DB (unassigned until the manager picks it up)`);

  l(`\n═══ done — now watch the fleet ═══`);
  l(`   pm2 logs restake-manager    # "assigned 0x… → restake-keeper-1 … cold keeper consumed, spawning a new one"`);
  l(`   pm2 logs restake-keeper-1   # gates → atomic claim → "▶ compound …" after stake activation + rewards`);
  l(`   pm2 list                    # a fresh cold keeper appears; the hot one compounds\n`);
}

main().catch((error) => {
  console.error("\n❌ fleet-demo failed:", error);
  process.exit(1);
});
