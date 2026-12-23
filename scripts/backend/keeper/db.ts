// keeper/db.ts — SQLite persistence for the keeper network (D17; replaces the
// keeper-enrollment.json / keeper-state.json files — no migration, localnet
// and testnet data loss on the switch is accepted).
//
// Driver: bun:sqlite (Bun runtime — production) with a node:sqlite fallback so
// the vitest suite runs under Node too (scripts/tests/keeper-db.test.ts).
// Both expose the same sync prepare/run/get/all shape; this module normalizes
// the differences.
//
// Tables:
//   pairs         — the enrollment set: one row per (delegator, vault, validator).
//                   `keeper` = the assigned keeper process name; NULL = unassigned
//                   (the keeper manager allocates). Written by the UI backend.
//   keepers       — the keeper fleet registry: pm2 process name, HD key index,
//                   role (cold/hot). `ever_hot` distinguishes a keeper that has
//                   handled pairs from a never-used cold keeper (the fleet
//                   dissolve rule counts only hot keepers).
//   compound_log  — one row per compound attempt, claimed ATOMICALLY via
//                   UNIQUE(pair_id, bucket): only the keeper whose INSERT wins
//                   proceeds (double-compound is impossible). Status
//                   in-flight → done/failed; `duration_ms` feeds the manager's
//                   pairs-per-keeper estimator, and the denormalized
//                   delegator/vault/validator columns make the log a
//                   per-validator billing statement (funding V2) that survives
//                   pair removal.
//   meta          — small key/value store (epoch anchor etc.).
//
// `bucket` is the per-pair claim window: `epoch:<n>` for the default
// once-per-epoch interval, `win:<floor(block / minIntervalBlocks)>` for
// sub-epoch restake intervals (D12) — the design note's (pair, epoch) key
// would block a pair's second compound within an epoch, so the key is the
// interval window instead.
import { createRequire } from "node:module";

const require_ = createRequire(import.meta.url);

// ── driver normalization (bun:sqlite / node:sqlite) ──────────────────────────

interface StmtLike {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface KeeperDb {
  addPair(pair: { delegator: string; vault: string; validatorId: number }): void;
  removePair(delegator: string, vault: string, validatorId: number): void;
  listPairs(keeper?: string): PairRow[];
  assignPair(pairId: number, keeper: string): void;
  unassignPair(pairId: number): void;
  listKeepers(): KeeperRow[];
  upsertKeeper(keeper: KeeperRow): void;
  deleteKeeper(name: string): void;
  claimCompound(args: {
    pairId: number;
    delegator: string;
    vault: string;
    validatorId: number;
    bucket: string;
    epoch: bigint;
    keeper: string;
    /** take over an in-flight claim older than this many ms (crash recovery) */
    staleMs: number;
  }): ClaimOutcome;
  finishCompound(
    id: number,
    result: { txHash: string; gasCostWei: bigint; durationMs: number; block: bigint },
  ): void;
  failCompound(id: number, error: string): void;
  hasFreshInFlight(pairId: number, staleMs: number): boolean;
  lastDoneBlock(pairId: number): bigint;
  recentDurations(limit: number): number[];
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  close(): void;
}

export interface PairRow {
  id: number;
  delegator: string;
  vault: string;
  validatorId: number;
  keeper: string | null;
  enrolledAt: number;
}

export interface KeeperRow {
  name: string;
  keyIndex: number;
  role: "cold" | "hot";
  everHot: boolean;
  spawnedAt: number;
}

export type ClaimOutcome =
  | { outcome: "won"; id: number }
  | { outcome: "in-flight"; id: number }
  | { outcome: "settled"; status: "done" | "failed" };

interface DriverLike {
  exec(sql: string): void;
  prepare(sql: string): StmtLike;
  close(): void;
}

/**
 * Normalizes the two drivers' one real API divergence: bun:sqlite `.get()`
 * returns NULL for a missing row, node:sqlite returns undefined. Everything
 * downstream must see `undefined` for "no row" — a `!== undefined` check that
 * is true under Bun and false under Node is the bug this wrapper exists to
 * prevent (it did fire: hasFreshInFlight blocked every claim under Bun while
 * all DB tests passed under Node).
 */
function normalize(stmt: StmtLike): StmtLike {
  return {
    run: (...params) => stmt.run(...params),
    get: (...params) => stmt.get(...params) ?? undefined,
    all: (...params) => stmt.all(...params),
  };
}

function loadDriver(): { Database: new (path: string) => DriverLike } {
  try {
    const mod = require_("bun:sqlite") as {
      Database: new (path: string, opts?: { create?: boolean }) => DriverLike;
    };
    return {
      Database: class {
        private db: DriverLike;
        constructor(path: string) {
          this.db = new mod.Database(path, { create: true });
        }
        exec(sql: string) {
          this.db.exec(sql);
        }
        prepare(sql: string) {
          return normalize(this.db.prepare(sql));
        }
        close() {
          this.db.close();
        }
      },
    };
  } catch {
    /* not Bun — try node:sqlite (Node ≥ 23) */
  }
  try {
    const mod = require_("node:sqlite") as { DatabaseSync: new (path: string) => DriverLike };
    return {
      Database: class {
        private db: DriverLike;
        constructor(path: string) {
          this.db = new mod.DatabaseSync(path);
        }
        exec(sql: string) {
          this.db.exec(sql);
        }
        prepare(sql: string) {
          return normalize(this.db.prepare(sql));
        }
        close() {
          this.db.close();
        }
      },
    };
  } catch {
    /* neither driver */
  }
  throw new Error("no sqlite driver available — run under Bun (bun:sqlite) or Node ≥ 23 (node:sqlite)");
}

// ── schema ───────────────────────────────────────────────────────────────────

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delegator TEXT NOT NULL,
  vault TEXT NOT NULL,
  validator_id INTEGER NOT NULL,
  keeper TEXT,
  enrolled_at INTEGER NOT NULL,
  UNIQUE(delegator, vault, validator_id)
);
CREATE INDEX IF NOT EXISTS idx_pairs_keeper ON pairs(keeper);

CREATE TABLE IF NOT EXISTS keepers (
  name TEXT PRIMARY KEY,
  key_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  ever_hot INTEGER NOT NULL DEFAULT 0,
  spawned_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS compound_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- NOT a foreign key on purpose: pair removal must never be blocked by the
  -- history, and the denormalized columns below keep the log a valid billing
  -- statement (funding V2) after the pair row is gone.
  pair_id INTEGER NOT NULL,
  delegator TEXT NOT NULL,
  vault TEXT NOT NULL,
  validator_id INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  epoch TEXT NOT NULL,
  block TEXT,
  keeper TEXT NOT NULL,
  status TEXT NOT NULL,
  tx_hash TEXT,
  gas_cost_wei TEXT,
  duration_ms INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT,
  UNIQUE(pair_id, bucket)
);
CREATE INDEX IF NOT EXISTS idx_compound_pair ON compound_log(pair_id, id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// ── implementation ───────────────────────────────────────────────────────────

export function openDb(path: string): KeeperDb {
  const { Database } = loadDriver();
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);

  const toPairRow = (r: Record<string, unknown>): PairRow => ({
    id: Number(r.id),
    delegator: String(r.delegator),
    vault: String(r.vault),
    validatorId: Number(r.validator_id),
    keeper: (r.keeper as string | null) ?? null,
    enrolledAt: Number(r.enrolled_at),
  });

  const toKeeperRow = (r: Record<string, unknown>): KeeperRow => ({
    name: String(r.name),
    keyIndex: Number(r.key_index),
    role: String(r.role) === "cold" ? "cold" : "hot",
    everHot: Number(r.ever_hot) === 1,
    spawnedAt: Number(r.spawned_at),
  });

  return {
    addPair({ delegator, vault, validatorId }) {
      db.prepare(
        `INSERT OR IGNORE INTO pairs (delegator, vault, validator_id, enrolled_at)
         VALUES (?, ?, ?, ?)`,
      ).run(delegator.toLowerCase(), vault.toLowerCase(), validatorId, Date.now());
    },

    removePair(delegator, vault, validatorId) {
      db.prepare(
        `DELETE FROM pairs WHERE delegator = ? AND vault = ? AND validator_id = ?`,
      ).run(delegator.toLowerCase(), vault.toLowerCase(), validatorId);
    },

    listPairs(keeper) {
      const rows =
        keeper === undefined
          ? db.prepare(`SELECT * FROM pairs ORDER BY id`).all()
          : db.prepare(`SELECT * FROM pairs WHERE keeper = ? ORDER BY id`).all(keeper);
      return (rows as Record<string, unknown>[]).map(toPairRow);
    },

    assignPair(pairId, keeper) {
      db.prepare(`UPDATE pairs SET keeper = ? WHERE id = ?`).run(keeper, pairId);
    },

    unassignPair(pairId) {
      db.prepare(`UPDATE pairs SET keeper = NULL WHERE id = ?`).run(pairId);
    },

    listKeepers() {
      return (db.prepare(`SELECT * FROM keepers ORDER BY key_index`).all() as Record<string, unknown>[]).map(
        toKeeperRow,
      );
    },

    upsertKeeper(keeper) {
      db.prepare(
        `INSERT INTO keepers (name, key_index, role, ever_hot, spawned_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET role = excluded.role, ever_hot = excluded.ever_hot`,
      ).run(
        keeper.name,
        keeper.keyIndex,
        keeper.role,
        keeper.everHot ? 1 : 0,
        keeper.spawnedAt,
      );
    },

    deleteKeeper(name) {
      db.prepare(`DELETE FROM keepers WHERE name = ?`).run(name);
    },

    claimCompound({ pairId, delegator, vault, validatorId, bucket, epoch, keeper, staleMs }) {
      const now = Date.now();
      // the atomic claim: only the keeper whose INSERT wins proceeds
      const inserted = db.prepare(
        `INSERT OR IGNORE INTO compound_log
           (pair_id, delegator, vault, validator_id, bucket, epoch, keeper, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'in-flight', ?)`,
      ).run(
        pairId,
        delegator.toLowerCase(),
        vault.toLowerCase(),
        validatorId,
        bucket,
        epoch.toString(),
        keeper,
        now,
      );
      if (inserted.changes === 1) return { outcome: "won", id: Number(inserted.lastInsertRowid) };

      // lost the claim — either another keeper is on it or it is settled
      const row = db.prepare(
        `SELECT id, status, started_at FROM compound_log WHERE pair_id = ? AND bucket = ?`,
      ).get(pairId, bucket) as Record<string, unknown> | undefined;
      if (!row) return { outcome: "won", id: -1 }; // unreachable: the insert ignored an existing row
      const id = Number(row.id);
      if (row.status === "in-flight") {
        // crash recovery: take over a claim its keeper abandoned mid-flight
        if (now - Number(row.started_at) > staleMs) {
          const taken = db.prepare(
            `UPDATE compound_log SET keeper = ?, started_at = ? WHERE id = ? AND status = 'in-flight' AND started_at < ?`,
          ).run(keeper, now, id, now - staleMs);
          if (taken.changes === 1) return { outcome: "won", id };
        }
        return { outcome: "in-flight", id };
      }
      return { outcome: "settled", status: row.status as "done" | "failed" };
    },

    finishCompound(id, { txHash, gasCostWei, durationMs, block }) {
      db.prepare(
        `UPDATE compound_log
         SET status = 'done', tx_hash = ?, gas_cost_wei = ?, duration_ms = ?, finished_at = ?,
             error = NULL, block = ?
         WHERE id = ?`,
      ).run(txHash, gasCostWei.toString(), durationMs, Date.now(), block.toString(), id);
    },

    failCompound(id, error) {
      db.prepare(
        `UPDATE compound_log SET status = 'failed', finished_at = ?, error = ? WHERE id = ?`,
      ).run(Date.now(), error.slice(0, 500), id);
    },

    hasFreshInFlight(pairId, staleMs) {
      const row = db.prepare(
        `SELECT id FROM compound_log
         WHERE pair_id = ? AND status = 'in-flight' AND started_at > ?
         LIMIT 1`,
      ).get(pairId, Date.now() - staleMs);
      return row != null; // normalized: undefined for "no row" on both drivers
    },

    lastDoneBlock(pairId) {
      const row = db.prepare(
        `SELECT block FROM compound_log
         WHERE pair_id = ? AND status = 'done' AND block IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      ).get(pairId) as Record<string, unknown> | undefined;
      return row && typeof row.block === "string" ? BigInt(row.block) : 0n;
    },

    recentDurations(limit) {
      const rows = db.prepare(
        `SELECT duration_ms FROM compound_log
         WHERE status = 'done' AND duration_ms IS NOT NULL
         ORDER BY id DESC LIMIT ?`,
      ).all(limit) as Record<string, unknown>[];
      return rows.map((r) => Number(r.duration_ms));
    },

    getMeta(key) {
      const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
        | Record<string, unknown>
        | undefined;
      return row ? String(row.value) : null;
    },

    setMeta(key, value) {
      db.prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(key, value);
    },

    close() {
      db.close();
    },
  };
}
