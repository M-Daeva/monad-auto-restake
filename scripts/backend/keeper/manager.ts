// keeper/manager.ts — the keeper-fleet reconciler (D17, decided 2026-12-22;
// DISCUSSION.md §6.1). One process; runs under pm2 itself (ecosystem.config.cjs
// / ecosystem.local.config.cjs — pm2 is used EVEN FOR LOCALNET TESTS, the
// user's requirement). Every loop it:
//
//   0. derives the enrollment set from on-chain vault state (D20, keeper/
//      derive.ts, throttled per vault by KEEPER_DERIVE_INTERVAL_MS): every
//      registered vault contributes its delegation pairs while
//      autoCompoundEnabled is true on-chain — the owner's own txs are the
//      enrollment authorization, no wallet signature;
//   1. estimates max_pairs_per_keeper from the measured compound round-trip
//      times (compound_log.duration_ms → EMA → epoch seconds ÷ round trip ×
//      utilization, clamped) — the "how many pairs per keeper" answer is a
//      MEASUREMENT, not a guess;
//   2. allocates each unassigned pair (derived, keeper = NULL) to the hot
//      keeper with the fewest pairs; when every hot keeper is at capacity the
//      pair lands on the ALREADY RUNNING cold keeper (it becomes hot) and a
//      NEW cold keeper is spawned in the background — a failed spawn only
//      degrades the cold invariant, never service;
//   3. dissolves a hot keeper when
//          sum(pairs over hot keepers) < KEEPER_DELETE_THRESHOLD × max × (hot − 1)
//      — the smallest hot keeper is dissolved and its pairs redistributed
//      lowest-first (keeper/fleet.ts — pure logic, unit-tested);
//   4. reconciles the pm2 process list against the keepers table (spawn
//      missing keepers, delete stray ones) and tops up keeper balances on
//      localnet (the admin funds fleet keys automatically).
//
// Keeper keys: derived from a dedicated fleet mnemonic (KEEPER_MNEMONIC,
// viem path m/44'/60'/0'/0/<n>), hot by definition and minimally funded.
// On localnet the hardhat dev mnemonic is the default (its keys are public
// dev accounts); on testnet/mainnet KEEPER_MNEMONIC is REQUIRED and keys must
// be funded manually (the manager never sends funds off-localnet).
//
//   bun run keeper-manager
//
// Env:
//   KEEPER_DB                 SQLite path (default below; shared with server + keepers)
//   KEEPER_NETWORK            MonadLocalnet | MonadTestnet | Monad (default MonadLocalnet)
//   KEEPER_MNEMONIC           fleet mnemonic (required except on localnet, where
//                             the hardhat dev mnemonic is the default)
//   KEEPER_MAX_PAIRS          fixed pairs-per-keeper override (default 0 = estimate
//                             from measured compound round trips)
//   KEEPER_MAX_PAIRS_FLOOR    estimator clamp floor (default 100)
//   KEEPER_MAX_PAIRS_CEIL     estimator clamp ceiling (default 4_000)
//   KEEPER_UTILIZATION        estimator safety margin (default 0.5)
//   KEEPER_DELETE_THRESHOLD   dissolve threshold (default 0.75)
//   KEEPER_PM2_PREFIX         keeper pm2 app name prefix (default "restake-keeper")
//   KEEPER_FUND_TOPUP_MON     localnet keeper balance floor (default 20)
//   KEEPER_FUND_AMOUNT_MON    localnet top-up amount (default 100)
//   KEEPER_LOG_RETAIN_DAYS    raw compound_log retention window (default 30);
//                             older rows are aggregated into compound_summary
//                             (per validator per epoch — the billing statement
//                             that survives pruning) and deleted. The latest
//                             done row per pair always survives (interval gate).
//   KEEPER_PRUNE_BATCH        rows per prune batch (default 5_000)
//   KEEPER_PRUNE_BUDGET       batches per retention pass (default 4)
//   KEEPER_PRUNE_INTERVAL_MS  how often the pass runs (default 3_600_000)
//   KEEPER_DERIVE_INTERVAL_MS per-vault enrollment derivation throttle
//                             (default 30_000 — delegation sets change rarely;
//                             the first derivation of a vault is immediate)
//   MANAGER_INTERVAL_MS       reconcile interval (default 10_000)
//   MONAD_*_RPC_URLS          RPC list (passed through to keepers)
import path from "node:path";
import pm2 from "pm2";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { bytesToHex, formatEther, parseEther, type Address, type Hex } from "viem";
import { createProviderFromList, handleTx, l, Network, wait, waitForBalanceVisibility } from "../../common";
import { loadAdminSigner } from "../signer.node";
import { getRpcList } from "../utils";
import { openDb, type KeeperDb, type KeeperRow } from "./db";
import { onChainReads, syncVaultPairs } from "./derive";
import { FALLBACK_BPS, geometryFor, measureCadence } from "./geometry";
import { HARDIHAT_MNEMONIC, keeperName } from "./keys";
import {
  allocateNewPair,
  coldKeepersWithPairs,
  dissolveTarget,
  estimateMaxPairs,
  redistribute,
  redistributionTargets,
  roundTripEma,
  type KeeperLoad,
} from "./fleet";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEFAULT_DB = path.join(ROOT, "scripts/backend/keeper-db.sqlite");

const DB_PATH = process.env.KEEPER_DB ?? DEFAULT_DB;
const NETWORK = (process.env.KEEPER_NETWORK as Network) ?? Network.MonadLocalnet;
const MNEMONIC = process.env.KEEPER_MNEMONIC?.trim() ||
  (NETWORK === Network.MonadLocalnet ? HARDIHAT_MNEMONIC : "");
const FIXED_MAX_PAIRS = Number(process.env.KEEPER_MAX_PAIRS ?? 0);
const MAX_PAIRS_FLOOR = Number(process.env.KEEPER_MAX_PAIRS_FLOOR ?? 100);
const MAX_PAIRS_CEIL = Number(process.env.KEEPER_MAX_PAIRS_CEIL ?? 4_000);
const UTILIZATION = Number(process.env.KEEPER_UTILIZATION ?? 0.5);
const DELETE_THRESHOLD = Number(process.env.KEEPER_DELETE_THRESHOLD ?? 0.75);
const PM2_PREFIX = process.env.KEEPER_PM2_PREFIX ?? "restake-keeper";
const FUND_TOPUP_MON = Number(process.env.KEEPER_FUND_TOPUP_MON ?? 20);
const FUND_AMOUNT_MON = Number(process.env.KEEPER_FUND_AMOUNT_MON ?? 100);
const INTERVAL_MS = Number(process.env.MANAGER_INTERVAL_MS ?? 10_000);
const DERIVE_INTERVAL_MS = Number(process.env.KEEPER_DERIVE_INTERVAL_MS ?? 30_000);
const EPOCH_GEOMETRY_OVERRIDE = Number(process.env.KEEPER_EPOCH_LENGTH ?? 0);
// retention (D18): raw compound_log rows older than this age into
// compound_summary aggregates and are deleted (the latest done row per pair
// always survives — it anchors the interval gate)
const LOG_RETAIN_DAYS = Number(process.env.KEEPER_LOG_RETAIN_DAYS ?? 30);
const PRUNE_BATCH = Number(process.env.KEEPER_PRUNE_BATCH ?? 5_000);
const PRUNE_BUDGET = Number(process.env.KEEPER_PRUNE_BUDGET ?? 4);
const PRUNE_INTERVAL_MS = Number(process.env.KEEPER_PRUNE_INTERVAL_MS ?? 3_600_000);

/** HD key for keeper index n (the fleet mnemonic, NOT the admin seed);
 * viem path m/44'/60'/0'/0/<n> — the design note's derivation. */
function keeperAccount(mnemonic: string, index: number) {
  return mnemonicToAccount(mnemonic, { addressIndex: index });
}

/** The private key of the HD account (Hex — passed to the keeper pm2 env). */
function keeperPrivateKey(mnemonic: string, index: number): Hex {
  const key = keeperAccount(mnemonic, index).getHdKey().privateKey;
  if (!key) throw new Error(`no private key for keeper index ${index}`);
  return bytesToHex(key);
}

// ── pm2 (promisified) ─────────────────────────────────────────────────────────

function pm2Connect(): Promise<void> {
  return new Promise((resolve, reject) => pm2.connect((err) => (err ? reject(err) : resolve())));
}
function pm2Start(options: Parameters<typeof pm2.start>[0]): Promise<void> {
  return new Promise((resolve, reject) =>
    pm2.start(options, (err) => (err ? reject(err) : resolve())),
  );
}
function pm2Delete(name: string): Promise<void> {
  return new Promise((resolve) => pm2.delete(name, () => resolve())); // missing app is fine
}
function pm2List(): Promise<{ name: string }[]> {
  return new Promise((resolve, reject) =>
    pm2.list((err, list) => (err ? reject(err) : resolve(list))),
  );
}

/** Spawns one keeper process under pm2 with its HD-derived key. */
async function spawnKeeper(
  keeper: KeeperRow,
  privateKey: Hex,
  rpcUrls: string[],
) {
  const rpcEnvName = `${NETWORK.replace(/([a-z\d])([A-Z])/g, "$1_$2").toUpperCase()}_RPC_URLS`;
  const env: Record<string, string> = {
    KEEPER_DB: DB_PATH,
    KEEPER_NETWORK: NETWORK,
    KEEPER_ID: keeper.name,
    KEEPER_ROLE: keeper.role,
    KEEPER_PRIVATE_KEY: privateKey,
    [rpcEnvName]: rpcUrls.join(","),
  };
  // children load the rest of their config from the same env file
  if (process.env.ENV_FILE) env.ENV_FILE = process.env.ENV_FILE;

  await pm2Start({
    name: keeper.name,
    script: "bun",
    args: "run keeper",
    cwd: ROOT,
    autorestart: true,
    restart_delay: 3_000,
    kill_timeout: 5_000,
    env,
  });
  l(`spawned keeper ${keeper.name} (${keeper.role}, key #${keeper.keyIndex}) under pm2`);
}

// ── main loop ─────────────────────────────────────────────────────────────────

async function main() {
  if (!MNEMONIC) {
    throw new Error(
      "KEEPER_MNEMONIC is required outside localnet — set the dedicated keeper-fleet " +
        "mnemonic (NOT the admin seed) in the env file",
    );
  }
  const db: KeeperDb = openDb(DB_PATH);
  const admin = await loadAdminSigner();
  const provider = createProviderFromList(NETWORK, getRpcList(NETWORK), admin);
  const chainId = await provider.client.getChainId();
  const geometry = geometryFor(chainId);
  const epochLength = EPOCH_GEOMETRY_OVERRIDE || geometry.length;
  const fallbackBps = FALLBACK_BPS[chainId] ?? 1;

  l(`\n═══ keeper manager ═══`);
  l(`chain id ${chainId} · epoch ${epochLength} blocks · db ${DB_PATH}`);
  l(`rpc failover: ${getRpcList(NETWORK).join(", ")}`);
  l(`pm2 prefix ${PM2_PREFIX} · delete threshold ${DELETE_THRESHOLD} · utilization ${UTILIZATION}`);
  l(FIXED_MAX_PAIRS
    ? `max pairs per keeper: FIXED at ${FIXED_MAX_PAIRS}`
    : `max pairs per keeper: MEASURED (round-trip EMA × utilization, clamped ${MAX_PAIRS_FLOOR}..${MAX_PAIRS_CEIL})`);
  l(NETWORK === Network.MonadLocalnet
    ? `localnet: keepers funded automatically (top-up to ${FUND_AMOUNT_MON} MON below ${FUND_TOPUP_MON} MON)`
    : `keeper funding is MANUAL on ${NETWORK} (the manager never sends funds off-localnet)\n`);

  let cadence: { anchor: { block: bigint; ts: bigint }; bps: number } | null = null;
  // one mutable deps object per manager run — reconcile() updates it in place
  const deps: ReconcileDeps = {
    chainId,
    epochLength,
    fallbackBps,
    cadenceRef: () => cadence,
    setCadence: (c) => (cadence = c),
    lastKeys: new Map<string, Hex>(), // keeper name → private key (no re-derive per loop)
    lastMaxPairs: null,
    lastPruneAt: 0,
    lastDerive: new Map<string, number>(), // vault → last derivation ms
  };

  for (;;) {
    try {
      await pm2Connect();
      await reconcile(db, provider, deps);
    } catch (error) {
      l(`reconcile failed (will retry): ${(error as Error).message.split("\n")[0]}`);
    }
    await wait(INTERVAL_MS);
  }
}

interface ReconcileDeps {
  chainId: number;
  epochLength: number;
  fallbackBps: number;
  cadenceRef: () => { anchor: { block: bigint; ts: bigint }; bps: number } | null;
  setCadence: (c: { anchor: { block: bigint; ts: bigint }; bps: number }) => void;
  lastKeys: Map<string, Hex>;
  /** last measured max-pairs estimate (null = not yet computed) — change logging */
  lastMaxPairs: number | null;
  /** wall clock of the last retention pass (0 = run on the first reconcile) */
  lastPruneAt: number;
  /** vault → wall clock of its last enrollment derivation (D20 throttle) */
  lastDerive: Map<string, number>;
}

async function reconcile(
  db: KeeperDb,
  provider: ReturnType<typeof createProviderFromList>,
  deps: ReconcileDeps,
) {
  const { chainId, epochLength, fallbackBps } = deps;
  const admin = provider.signer;

  // ── 0. derive the enrollment set from on-chain vault state (D20) ─────────
  // Every registered vault contributes its delegation pairs while the owner's
  // autoCompoundEnabled is true ON-CHAIN — the owner's own txs are the
  // authorization (the old EIP-712-signed POST /enrollment is gone). Throttled
  // per vault: delegation sets change rarely, and each sync is ~4 chain reads.
  const reads = onChainReads(provider);
  for (const v of db.listVaults()) {
    if (Date.now() - (deps.lastDerive.get(v.vault) ?? 0) < DERIVE_INTERVAL_MS) continue;
    deps.lastDerive.set(v.vault, Date.now());
    try {
      const result = await syncVaultPairs(db, v.vault as Address, reads);
      if (result.added > 0 || result.removed > 0) {
        l(`derived ${v.vault.slice(0, 12)}…: +${result.added} pair(s), −${result.removed} (chain state)`);
      }
    } catch (error) {
      l(`derive ${v.vault.slice(0, 12)}… failed (will retry): ${(error as Error).message.split("\n")[0]}`);
    }
  }

  // ── 1. pairs-per-keeper estimate from measured round trips ────────────────
  const block = await provider.client.getBlockNumber();
  const blockTs = (await provider.client.getBlock()).timestamp;
  deps.setCadence(measureCadence(block, blockTs, deps.cadenceRef(), fallbackBps));
  const cadence = deps.cadenceRef()!;

  const ema = roundTripEma(db.recentDurations(50));
  const maxPairs = FIXED_MAX_PAIRS > 0
    ? FIXED_MAX_PAIRS
    : estimateMaxPairs({
        epochSeconds: epochLength / cadence.bps,
        roundTripMs: ema ?? 2_000, // no measurements yet → assume a 2 s round trip
        utilization: UTILIZATION,
        floor: MAX_PAIRS_FLOOR,
        ceiling: MAX_PAIRS_CEIL,
      });
  // the estimator is observable: log when the measured capacity moves
  if (FIXED_MAX_PAIRS === 0) {
    const previous = deps.lastMaxPairs;
    if (previous === null || Math.abs(maxPairs - previous) / previous > 0.1) {
      l(`measured capacity: max ${maxPairs} pairs/keeper (round-trip EMA ${ema ? Math.round(ema) : "—"} ms, cadence ${cadence.bps.toFixed(2)} bps)`);
      deps.lastMaxPairs = maxPairs;
    }
  }

  // ── 2. current fleet state ─────────────────────────────────────────────────
  const keepers = db.listKeepers();
  const pairs = db.listPairs();
  const countByKeeper = (name: string) => pairs.filter((p) => p.keeper === name).length;
  const loads: KeeperLoad[] = keepers.map((k) => ({
    name: k.name,
    everHot: k.everHot,
    pairs: countByKeeper(k.name),
  }));

  // ── 2b. self-heal: a keeper with assigned pairs IS hot by definition — any
  // row that says otherwise is bookkeeping divergence (crash mid-allocation,
  // or the 2026-12-23 redistribution bug). Mark it hot; the cold invariant
  // check below then spawns a replacement cold keeper. ─────────────────────
  for (const diverged of coldKeepersWithPairs(loads)) {
    const row = keepers.find((k) => k.name === diverged.name)!;
    db.upsertKeeper({ ...row, role: "hot", everHot: true });
    diverged.everHot = true;
    l(`healed ${diverged.name}: marked hot (it holds ${diverged.pairs} pair(s) but was recorded cold)`);
  }

  // ── 3. the cold invariant: exactly one never-used cold keeper, running ────
  if (!loads.some((k) => !k.everHot)) {
    const cold = await spawnColdKeeper(db, deps.lastKeys);
    loads.push({ name: cold.name, everHot: false, pairs: 0 });
  }

  // ── 4. allocate unassigned pairs (derived, keeper = NULL) ─────────────────
  const unassigned = pairs.filter((p) => p.keeper === null);
  for (const pair of unassigned) {
    const decision = allocateNewPair(loads, maxPairs);
    db.assignPair(pair.id, decision.target.name);
    decision.target.pairs += 1;
    l(`assigned ${pair.delegator.slice(0, 12)}… → ${decision.target.name} (${decision.target.pairs} pairs)` +
      (decision.consumedCold ? " — cold keeper consumed, spawning a new one" : ""));

    if (decision.consumedCold) {
      // the cold keeper just became hot; replace it with a fresh cold keeper
      // NOW so the next growth step never waits on a spawn
      const row = db.listKeepers().find((k) => k.name === decision.target.name)!;
      db.upsertKeeper({ ...row, role: "hot", everHot: true });
      decision.target.everHot = true;
      const cold = await spawnColdKeeper(db, deps.lastKeys);
      loads.push({ name: cold.name, everHot: false, pairs: 0 });
    }
  }

  // ── 5. dissolve a hot keeper when the fleet fits into one fewer ───────────
  // Pairs redistribute across the remaining HOT keepers only — never the cold
  // keeper (it must stay empty until the at-capacity absorption rule uses it).
  const victim = dissolveTarget(loads, maxPairs, DELETE_THRESHOLD);
  if (victim) {
    const remaining = redistributionTargets(loads, victim);
    const additions = redistribute(victim.pairs, remaining);
    const victimsPairs = pairs.filter((p) => p.keeper === victim.name);
    let cursor = 0;
    additions.forEach((additionsForKeeper, i) => {
      for (let n = 0; n < additionsForKeeper; n++) {
        db.assignPair(victimsPairs[cursor++].id, remaining[i].name);
      }
    });
    db.deleteKeeper(victim.name);
    await pm2Delete(victim.name);
    deps.lastKeys.delete(victim.name);
    l(`dissolved ${victim.name} (${victim.pairs} pairs → ${remaining.map((r) => r.name).join(", ")})`);
    loads.splice(loads.findIndex((l) => l.name === victim.name), 1);
  }

  // ── 6. reconcile the pm2 process list against the keepers table ───────────
  const pm2Names = new Set((await pm2List()).map((p) => p.name));
  const managed = new Set<string>();
  for (const keeper of db.listKeepers()) {
    managed.add(keeper.name);
    if (!pm2Names.has(keeper.name)) {
      const key = deps.lastKeys.get(keeper.name) ?? keeperPrivateKey(MNEMONIC, keeper.keyIndex);
      deps.lastKeys.set(keeper.name, key);
      await spawnKeeper(keeper, key, getRpcList(NETWORK));
    }
  }
  for (const name of pm2Names) {
    if (name.startsWith(`${PM2_PREFIX}-`) && !managed.has(name)) {
      await pm2Delete(name); // stale keeper from a previous run
      l(`deleted stale pm2 process ${name}`);
    }
  }

  // ── 7. localnet funding: keep every fleet key topped up ───────────────────
  if (NETWORK === Network.MonadLocalnet) {
    for (const keeper of db.listKeepers()) {
      const key = deps.lastKeys.get(keeper.name) ?? keeperPrivateKey(MNEMONIC, keeper.keyIndex);
      deps.lastKeys.set(keeper.name, key);
      const address = privateKeyToAccount(key).address;
      const balance = await provider.client.getBalance({ address });
      if (balance < parseEther(String(FUND_TOPUP_MON))) {
        const receipt = await handleTx(
          provider,
          { to: address, data: "0x", value: parseEther(String(FUND_AMOUNT_MON)) },
          { executor: admin },
        );
        await waitForBalanceVisibility(provider.client, BigInt(receipt.blockNumber));
        l(`funded ${keeper.name} (${address}) +${FUND_AMOUNT_MON} MON (had ${formatEther(balance)})`);
      }
    }
  }

  // ── 8. retention (D18): age raw compound_log rows into summary aggregates ──
  if (Date.now() - deps.lastPruneAt >= PRUNE_INTERVAL_MS) {
    deps.lastPruneAt = Date.now();
    const cutoffMs = Date.now() - LOG_RETAIN_DAYS * 86_400_000;
    let total = 0;
    for (let b = 0; b < PRUNE_BUDGET; b++) {
      const result = db.pruneCompoundLog({ cutoffMs, batch: PRUNE_BATCH });
      total += result.pruned;
      if (result.remaining < PRUNE_BATCH) break; // exhausted the candidates
    }
    if (total > 0) {
      l(`retention: pruned ${total} compound_log rows older than ${LOG_RETAIN_DAYS} days (aggregated into compound_summary)`);
    }
  }
}

function nextKeyIndex(db: KeeperDb): number {
  const keys = db.listKeepers().map((k) => k.keyIndex);
  // start at 1: with the localnet default (hardhat dev mnemonic) index 0 IS
  // the admin dev account — a keeper sharing the admin key would race on
  // nonces. Index 0 stays reserved for the admin everywhere.
  return keys.length === 0 ? 1 : Math.max(...keys) + 1;
}

/** Creates (upserts) and spawns a fresh cold keeper under pm2; returns its row. */
async function spawnColdKeeper(db: KeeperDb, lastKeys: Map<string, Hex>): Promise<KeeperRow> {
  const index = nextKeyIndex(db);
  const name = keeperName(PM2_PREFIX, index);
  const keeper: KeeperRow = { name, keyIndex: index, role: "cold", everHot: false, spawnedAt: Date.now() };
  db.upsertKeeper(keeper);
  const key = keeperPrivateKey(MNEMONIC, index);
  lastKeys.set(name, key);
  await spawnKeeper(keeper, key, getRpcList(NETWORK));
  return keeper;
}

main().catch((error) => {
  console.error("\n❌ keeper manager failed:", error);
  process.exit(1);
});
