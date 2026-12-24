// keeper-db.test.ts — the keeper SQLite layer (D17). Runs under Bun
// (bun:sqlite) or Node (node:sqlite fallback) — the driver is picked inside
// openDb. Covers: schema, pair CRUD, keeper registry, the ATOMIC compound
// claim (the heart of the multi-keeper design), stale in-flight takeover,
// finish/fail, billing columns and the estimator input.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type KeeperDb } from "../backend/keeper/db";

const DELEGATOR = "0x1111111111111111111111111111111111111111";
const VAULT = "0x2222222222222222222222222222222222222222";

let dir: string;
let db: KeeperDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restake-db-"));
  db = openDb(join(dir, "keeper-db.sqlite"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("pairs", () => {
  it("addPair is idempotent (UNIQUE triple), removePair deletes the row", () => {
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 1 });
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 1 });
    expect(db.listPairs()).toHaveLength(1);

    const pair = db.listPairs()[0];
    expect(pair.delegator).toBe(DELEGATOR.toLowerCase());
    expect(pair.keeper).toBeNull(); // unassigned until the manager allocates

    db.removePair(DELEGATOR, VAULT, 1);
    expect(db.listPairs()).toHaveLength(0);
  });

  it("the same vault with a different validator is a different pair", () => {
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 1 });
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 2 });
    expect(db.listPairs()).toHaveLength(2);
  });

  it("assignPair / unassignPair move pairs between keepers", () => {
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 1 });
    const id = db.listPairs()[0].id;
    db.assignPair(id, "restake-keeper-1");
    expect(db.listPairs("restake-keeper-1")).toHaveLength(1);
    expect(db.listPairs("restake-keeper-2")).toHaveLength(0);
    db.unassignPair(id);
    expect(db.listPairs("restake-keeper-1")).toHaveLength(0);
    expect(db.listPairs()).toHaveLength(1);
  });
});

describe("keepers registry", () => {
  it("upsertKeeper inserts and updates; deleteKeeper removes", () => {
    db.upsertKeeper({ name: "restake-keeper-0", keyIndex: 0, role: "cold", everHot: false, spawnedAt: 1 });
    expect(db.listKeepers()).toEqual([
      { name: "restake-keeper-0", keyIndex: 0, role: "cold", everHot: false, spawnedAt: 1 },
    ]);
    db.upsertKeeper({ name: "restake-keeper-0", keyIndex: 0, role: "hot", everHot: true, spawnedAt: 1 });
    expect(db.listKeepers()[0]).toMatchObject({ role: "hot", everHot: true });
    db.deleteKeeper("restake-keeper-0");
    expect(db.listKeepers()).toHaveLength(0);
  });
});

describe("vaults registry (D20)", () => {
  it("addVault is idempotent and listVaults returns rows oldest-first", () => {
    db.addVault(VAULT);
    db.addVault(VAULT);
    db.addVault(DELEGATOR);
    const vaults = db.listVaults();
    expect(vaults).toHaveLength(2);
    expect(vaults[0].vault).toBe(VAULT.toLowerCase());
    expect(vaults[1].vault).toBe(DELEGATOR.toLowerCase());
    expect(vaults[0].firstSeen).toBeGreaterThan(0);
  });
});

describe("atomic compound claim", () => {
  const claimArgs = (over: Partial<Parameters<KeeperDb["claimCompound"]>[0]> = {}) => ({
    pairId: 1,
    delegator: DELEGATOR,
    vault: VAULT,
    validatorId: 1,
    bucket: "epoch:5",
    epoch: 5n,
    keeper: "restake-keeper-1",
    staleMs: 300_000,
    ...over,
  });

  beforeEach(() => {
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 1 });
  });

  it("the first claim wins; a second keeper loses to in-flight", () => {
    const first = db.claimCompound(claimArgs());
    expect(first.outcome).toBe("won");

    const second = db.claimCompound(claimArgs({ keeper: "restake-keeper-2" }));
    expect(second).toEqual({ outcome: "in-flight", id: (first as { id: number }).id });
  });

  it("a settled done claim blocks the window; a different bucket does not", () => {
    const first = db.claimCompound(claimArgs());
    if (first.outcome !== "won") throw new Error("expected won");
    db.finishCompound(first.id, {
      txHash: "0x" + "ab".repeat(32),
      gasCostWei: 123n,
      durationMs: 1500,
      block: 42n,
    });

    const sameWindow = db.claimCompound(claimArgs({ keeper: "restake-keeper-2" }));
    expect(sameWindow).toEqual({ outcome: "settled", status: "done" });

    // sub-epoch restake intervals (D12): the next window claims fresh
    const nextWindow = db.claimCompound(claimArgs({ bucket: "win:6" }));
    expect(nextWindow.outcome).toBe("won");
  });

  it("a stale in-flight claim is taken over (crash recovery)", () => {
    const first = db.claimCompound(claimArgs());
    if (first.outcome !== "won") throw new Error("expected won");

    // simulate a keeper that died mid-flight: age the claim past staleMs
    // (staleMs = -1 makes EVERY in-flight claim stale)
    const takeover = db.claimCompound(claimArgs({ keeper: "restake-keeper-2", staleMs: -1 }));
    expect(takeover.outcome).toBe("won");
    expect((takeover as { id: number }).id).toBe((first as { id: number }).id);
  });

  it("failed claims block the window (no gas wasted on a deterministic revert)", () => {
    const first = db.claimCompound(claimArgs());
    if (first.outcome !== "won") throw new Error("expected won");
    db.failCompound(first.id, "reverted: no active stake");

    const again = db.claimCompound(claimArgs());
    expect(again).toEqual({ outcome: "settled", status: "failed" });
  });

  it("hasFreshInFlight reports another keeper's live claim", () => {
    expect(db.hasFreshInFlight(1, 300_000)).toBe(false);
    const claim = db.claimCompound(claimArgs());
    if (claim.outcome !== "won") throw new Error("expected won");
    expect(db.hasFreshInFlight(1, 300_000)).toBe(true);
    // settled claims are not in-flight
    db.finishCompound(claim.id, { txHash: "0x" + "ab".repeat(32), gasCostWei: 1n, durationMs: 10, block: 1n });
    expect(db.hasFreshInFlight(1, 300_000)).toBe(false);
  });

  it("finishCompound persists billing columns and the block; lastDoneBlock reads it back", () => {
    const first = db.claimCompound(claimArgs());
    if (first.outcome !== "won") throw new Error("expected won");
    db.finishCompound(first.id, {
      txHash: "0x" + "cd".repeat(32),
      gasCostWei: 559_047n,
      durationMs: 2100,
      block: 42n,
    });
    expect(db.lastDoneBlock(1)).toBe(42n);
    // the denormalized billing row survives pair removal (funding V2)
    db.removePair(DELEGATOR, VAULT, 1);
    expect(db.listPairs()).toHaveLength(0);
  });

  it("recentDurations feeds the pairs-per-keeper estimator (oldest→newest)", () => {
    const claim = db.claimCompound(claimArgs({ bucket: "epoch:1", epoch: 1n }));
    if (claim.outcome !== "won") throw new Error("expected won");
    db.finishCompound(claim.id, { txHash: "0x" + "ef".repeat(32), gasCostWei: 1n, durationMs: 1000, block: 1n });
    const claim2 = db.claimCompound(claimArgs({ bucket: "epoch:2", epoch: 2n }));
    if (claim2.outcome !== "won") throw new Error("expected won");
    db.finishCompound(claim2.id, { txHash: "0x" + "ff".repeat(32), gasCostWei: 1n, durationMs: 3000, block: 2n });

    const durations = db.recentDurations(10);
    expect(durations).toEqual([3000, 1000]);
  });
});

describe("meta", () => {
  it("setMeta / getMeta persist the epoch anchor across restarts", () => {
    expect(db.getMeta("epoch_start_block")).toBeNull();
    db.setMeta("epoch_start_block", "12800");
    expect(db.getMeta("epoch_start_block")).toBe("12800");
    db.setMeta("epoch_start_block", "12900");
    expect(db.getMeta("epoch_start_block")).toBe("12900");
  });
});

describe("retention (D18 — pruneCompoundLog)", () => {
  /** claims + finishes rows, then ages them by hand (started_at is set at
   * claim time; the test rewrites the column to simulate old data). */
  const makeRows = () => {
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 1 });
    const pairId = db.listPairs()[0].id;
    const finish = (bucket: string, epoch: number, gas: bigint, dur: number) => {
      const claim = db.claimCompound({
        pairId,
        delegator: DELEGATOR,
        vault: VAULT,
        validatorId: 1,
        bucket,
        epoch: BigInt(epoch),
        keeper: "restake-keeper-1",
        staleMs: 300_000,
      });
      if (claim.outcome !== "won") throw new Error("expected won");
      db.finishCompound(claim.id, {
        txHash: "0x" + epoch.toString(16).padStart(64, "0"),
        gasCostWei: gas,
        durationMs: dur,
        block: BigInt(epoch * 100),
      });
      return claim.id;
    };
    const age = (id: number, days: number) => {
      // reach through to the raw driver to simulate old rows
      db._raw
        .prepare(`UPDATE compound_log SET started_at = ? WHERE id = ?`)
        .run(Date.now() - days * 86_400_000, id);
    };
    const id1 = finish("epoch:1", 1, 1_000n, 500);
    const id2 = finish("epoch:2", 2, 2_000n, 600);
    const id3 = finish("epoch:3", 3, 4_000n, 700);
    age(id1, 60); // 60 days old
    age(id2, 45); // 45 days old
    // id3 stays fresh
    return { pairId, id3 };
  };

  it("aggregates old rows into compound_summary and deletes them, keeping fresh rows", () => {
    const { id3 } = makeRows();
    const result = db.pruneCompoundLog({ cutoffMs: Date.now() - 30 * 86_400_000, batch: 10 });
    expect(result.pruned).toBe(2);
    expect(result.remaining).toBe(2);

    // the fresh row survives and anchors the interval gate
    const pairId = db.listPairs()[0].id;
    expect(db.lastDoneBlock(pairId)).toBe(300n); // id3's block (epoch 3 × 100)

    // the billing statement: per (validator, epoch) with summed gas/duration
    expect(db.listCompoundSummary()).toEqual([
      { validatorId: 1, epoch: "1", count: 1, gasCostWei: 1_000n, durationMsSum: 500 },
      { validatorId: 1, epoch: "2", count: 1, gasCostWei: 2_000n, durationMsSum: 600 },
    ]);
    void id3;
  });

  it("keeps the LATEST done row per pair even when it is past the cutoff", () => {
    makeRows();
    // cutoff = now → everything qualifies by age
    const result = db.pruneCompoundLog({ cutoffMs: Date.now(), batch: 10 });
    expect(result.pruned).toBe(2); // the two older rows
    const pairId = db.listPairs()[0].id;
    expect(db.lastDoneBlock(pairId)).toBe(300n); // the latest done row survives
  });

  it("respects the batch size and reports remaining work", () => {
    makeRows();
    const first = db.pruneCompoundLog({ cutoffMs: Date.now(), batch: 1 });
    expect(first).toEqual({ pruned: 1, remaining: 1 });
    const second = db.pruneCompoundLog({ cutoffMs: Date.now(), batch: 1 });
    expect(second).toEqual({ pruned: 1, remaining: 1 });
    const third = db.pruneCompoundLog({ cutoffMs: Date.now(), batch: 1 });
    expect(third).toEqual({ pruned: 0, remaining: 0 });
  });

  it("sums multiple rows of the same (validator, epoch) into one summary row", () => {
    // two old rows of epoch 1 (different claim buckets — sub-epoch intervals),
    // plus a fresh epoch-2 row that survives as latest-done
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 1 });
    const pairId = db.listPairs()[0].id;
    const finish = (bucket: string, epoch: number, gas: bigint, dur: number) => {
      const claim = db.claimCompound({
        pairId,
        delegator: DELEGATOR,
        vault: VAULT,
        validatorId: 1,
        bucket,
        epoch: BigInt(epoch),
        keeper: "restake-keeper-1",
        staleMs: 300_000,
      });
      if (claim.outcome !== "won") throw new Error("expected won");
      db.finishCompound(claim.id, {
        txHash: "0x" + epoch.toString(16).padStart(64, "0"),
        gasCostWei: gas,
        durationMs: dur,
        block: BigInt(epoch * 100),
      });
      return claim.id;
    };
    const idA = finish("epoch:1", 1, 1_000n, 500);
    const idB = finish("win:2", 1, 2_000n, 600); // same epoch, sub-epoch window
    const idC = finish("epoch:2", 2, 4_000n, 700);
    db._raw.prepare(`UPDATE compound_log SET started_at = ? WHERE id = ?`).run(Date.now() - 60 * 86_400_000, idA);
    db._raw.prepare(`UPDATE compound_log SET started_at = ? WHERE id = ?`).run(Date.now() - 60 * 86_400_000, idB);

    const result = db.pruneCompoundLog({ cutoffMs: Date.now() - 30 * 86_400_000, batch: 10 });
    expect(result.pruned).toBe(2);

    const summary = db.listCompoundSummary();
    expect(summary.length).toBe(1); // both rows grouped under epoch 1
    expect(summary[0]).toEqual({
      validatorId: 1,
      epoch: "1",
      count: 2,
      gasCostWei: 3_000n, // 1_000 + 2_000
      durationMsSum: 1_100, // 500 + 600
    });
    void idC;
  });

  it("does not aggregate failed rows (only successes are billable, V1 semantics)", () => {
    db.addPair({ delegator: DELEGATOR, vault: VAULT, validatorId: 1 });
    const pairId = db.listPairs()[0].id;
    const claim = db.claimCompound({
      pairId,
      delegator: DELEGATOR,
      vault: VAULT,
      validatorId: 1,
      bucket: "epoch:1",
      epoch: 1n,
      keeper: "restake-keeper-1",
      staleMs: 300_000,
    });
    if (claim.outcome !== "won") throw new Error("expected won");
    db.failCompound(claim.id, "reverted");
    const result = db.pruneCompoundLog({ cutoffMs: Date.now(), batch: 10 });
    expect(result.pruned).toBe(1); // deleted without aggregation
    expect(db.listCompoundSummary()).toEqual([]);
    expect(db.recentDurations(10)).toEqual([]);
  });
});
