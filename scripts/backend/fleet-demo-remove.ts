// fleet-demo-remove.ts — the OPPOSITE of fleet-demo: pick a random enrolled
// pair and remove it, exercising the fleet-shrink path (the keeper manager's
// dissolve rule — DISCUSSION.md §6.1). Localnet only, pm2 stack up:
//
//   bun run fleet-demo-remove
//
// Flow:
//   1. GET /enrollment → pick a RANDOM pair (FLEET_REMOVE_DELEGATOR targets a
//      specific delegator instead).
//   2. If the pair owner's key is available (FLEET_USER_KEY of the fleet-demo
//      run that created the pair, or FLEET_REMOVE_KEY), do the HONEST flow
//      (D20): undelegate the vault's full active stake on-chain (owner-only;
//      skip with FLEET_SKIP_UNDELEGATE=1) — the manager's derivation drops
//      the pair once the validator leaves the vault's on-chain delegation
//      list. Poll GET /enrollment for the drop.
//   3. If the pair survives (the precompile may keep a zero-stake delegation
//      record, or the owner key is unknown — pairs enrolled from the UI
//      wallet), fall back to direct DB removal — a test-harness shortcut,
//      clearly logged. The manager reacts identically either way: the pair
//      count is what drives dissolving.
//
// Watching a keeper actually be DELETED (dissolve) needs the fleet below the
// trigger: sum(pairs) < KEEPER_DELETE_THRESHOLD × max_pairs × (hot − 1). With
// default knobs (max ≥ 100) a handful of localnet pairs never dissolves —
// run the manager with test knobs first:
//
//   pm2 delete restake-manager
//   KEEPER_MAX_PAIRS=1 KEEPER_DELETE_THRESHOLD=2 pm2 start ecosystem.local.config.cjs --only restake-manager --update-env
//   FLEET_USER_KEY=<key A> bun run fleet-demo          # pair 1 → hot keeper A
//   FLEET_USER_KEY=<key B> bun run fleet-demo          # pair 2 → cold keeper absorbs (2 hot)
//   FLEET_USER_KEY=<key A> bun run fleet-demo-remove   # A empties → sum < 2×1×1 → A dissolves
//
// Env:
//   FLEET_SERVER_URL        backend base URL (default http://127.0.0.1:8790)
//   FLEET_REMOVE_DELEGATOR  remove THIS delegator's pair instead of a random one
//   FLEET_REMOVE_KEY        the pair owner's private key (enables the honest path;
//                           falls back to FLEET_USER_KEY)
//   FLEET_SKIP_UNDELEGATE=1 skip the on-chain undelegate step
//   KEEPER_DB               DB path for the harness fallback (default below)
import path from "node:path";
import {
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  autoCompoundVaultAbi,
  createProvider,
  handleTx,
  l,
  monadStakingAbi,
  Network,
  STAKING_PRECOMPILE,
  type Provider,
} from "../common";
import { openDb } from "./keeper/db";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SERVER_URL = process.env.FLEET_SERVER_URL ?? "http://127.0.0.1:8790";
const TARGET = process.env.FLEET_REMOVE_DELEGATOR?.trim().toLowerCase();
const KEY = (process.env.FLEET_REMOVE_KEY ?? process.env.FLEET_USER_KEY)?.trim() as Hex | undefined;
const SKIP_UNDELEGATE = process.env.FLEET_SKIP_UNDELEGATE === "1";

interface Pair {
  delegator: Address;
  vault: Address;
  validatorId: number;
}

/** The vault's active stake with a validator (0 = nothing active). */
async function readActiveStake(
  provider: Provider,
  vault: Address,
  validatorId: number,
): Promise<bigint> {
  try {
    const { data } = await provider.client.call({
      to: STAKING_PRECOMPILE,
      data: encodeFunctionData({
        abi: monadStakingAbi,
        functionName: "getDelegator",
        args: [BigInt(validatorId), vault],
      }),
    });
    if (!data) return 0n;
    const [stake] = decodeFunctionResult({
      abi: monadStakingAbi,
      functionName: "getDelegator",
      data,
    }) as unknown as [bigint, bigint, bigint];
    return stake;
  } catch {
    return 0n; // unknown delegator/validator — nothing to undelegate
  }
}

async function main() {
  const network = Network.MonadLocalnet;
  const admin = await loadAdminSigner();
  const provider = createProvider(network, getRpc(network), admin);
  const chainId = await provider.client.getChainId();
  if (chainId !== 20143) {
    throw new Error(`fleet-demo-remove targets solonet (20143), got ${chainId}`);
  }

  // 1. pick a pair: random, or the targeted delegator's
  const res = await fetch(`${SERVER_URL}/enrollment`);
  if (!res.ok) throw new Error(`GET /enrollment: ${res.status} ${await res.text()}`);
  const { pairs } = (await res.json()) as { pairs: Pair[] };
  if (pairs.length === 0) {
    l(`\n═══ keeper fleet remove test ═══`);
    l(`no enrolled pairs — nothing to remove (run fleet-demo first)\n`);
    process.exit(0);
  }

  const pair = TARGET
    ? pairs.find((p) => p.delegator.toLowerCase() === TARGET)
    : pairs[Math.floor(Math.random() * pairs.length)];
  if (!pair) {
    throw new Error(
      `no enrolled pair for delegator ${TARGET} (enrolled: ${pairs.map((p) => p.delegator).join(", ")})`,
    );
  }

  const account = KEY ? privateKeyToAccount(KEY) : null;
  const haveKey = account !== null && account.address.toLowerCase() === pair.delegator.toLowerCase();

  l(`\n═══ keeper fleet remove test ═══`);
  l(`pair: delegator ${pair.delegator} · vault ${pair.vault} · validator ${pair.validatorId}`);
  l(`mode: ${haveKey ? "honest (owner key → on-chain undelegate → derived drop)" : "harness (no owner key → direct DB removal)"}\n`);

  // 2. honest path: undelegate the vault's full active stake (owner-only)
  if (haveKey && !SKIP_UNDELEGATE) {
    const stake = await readActiveStake(provider, pair.vault, pair.validatorId);
    if (stake === 0n) {
      l(`1. undelegate: no active stake — skipping`);
    } else {
      l(`1. undelegate ${formatEther(stake)} MON through the vault …`);
      try {
        const receipt = await handleTx(
          provider,
          {
            to: pair.vault,
            data: encodeFunctionData({
              abi: autoCompoundVaultAbi,
              functionName: "undelegate",
              args: [BigInt(pair.validatorId), stake, 0], // withdrawId is uint8 → number in viem
            }),
          },
          { executor: account! },
          { abi: autoCompoundVaultAbi },
        );
        l(`   undelegated — tx ${receipt.transactionHash} (withdrawal claimable next epoch)`);
      } catch (error) {
        // the precompile reverts undelegating a not-yet-ACTIVE delegation
        // (stake activates one epoch after delegation) — the enrollment
        // removal below is what drives the keeper dissolve, so continue
        l(`   undelegate failed (continuing with removal): ${(error as Error).message.split("\n")[0]}`);
      }
    }
  } else if (haveKey && SKIP_UNDELEGATE) {
    l(`1. undelegate: skipped (FLEET_SKIP_UNDELEGATE=1)`);
  }

  // 3. remove the pair from the enrollment set (D20): the manager's derivation
  // drops the pair once the validator leaves the vault's on-chain delegation
  // list — poll for it (derivation throttle ≤ KEEPER_DERIVE_INTERVAL_MS)
  const isGone = async (): Promise<number> => {
    const res = await fetch(`${SERVER_URL}/enrollment`);
    if (!res.ok) throw new Error(`GET /enrollment: ${res.status} ${await res.text()}`);
    const { pairs } = (await res.json()) as { pairs: Pair[] };
    return pairs.filter(
      (p) => p.delegator === pair.delegator && p.vault === pair.vault && p.validatorId === pair.validatorId,
    ).length;
  };

  if (haveKey) {
    l(`2. enrollment remove (derived — waiting for the manager) …`);
    const deadline = Date.now() + 45_000;
    while ((await isGone()) > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
    if ((await isGone()) === 0) {
      l(`   removed — the on-chain undelegate dropped the pair from the derived set`);
    } else {
      l(`   pair still enrolled after 45 s (the precompile may keep a zero-stake`);
      l(`   delegation record) — falling back to direct DB removal`);
      const dbPath = process.env.KEEPER_DB ?? path.join(ROOT, "scripts/backend/keeper-db.sqlite");
      const db = openDb(dbPath);
      db.removePair(pair.delegator, pair.vault, pair.validatorId);
      db.close();
      l(`   pair row deleted directly from ${dbPath} (harness shortcut — the manager reacts identically)`);
    }
  } else {
    const dbPath = process.env.KEEPER_DB ?? path.join(ROOT, "scripts/backend/keeper-db.sqlite");
    const db = openDb(dbPath);
    db.removePair(pair.delegator, pair.vault, pair.validatorId);
    db.close();
    l(`1. pair row deleted directly from ${dbPath} (harness shortcut — the manager reacts identically)`);
  }

  l(`\n═══ done — watch the fleet shrink ═══`);
  l(`   pm2 logs restake-manager  # "dissolved restake-keeper-N (… pairs → …)" once the`);
  l(`                             # trigger is met: sum < threshold × max × (hot − 1)`);
  l(`   pm2 list                  # the dissolved keeper's pm2 process disappears`);
  l(`   (a handful of pairs never dissolves under DEFAULT knobs — see the header`);
  l(`    for the KEEPER_MAX_PAIRS=1 test-knob setup)\n`);
}

main().catch((error) => {
  console.error("\n❌ fleet-demo-remove failed:", error);
  process.exit(1);
});
