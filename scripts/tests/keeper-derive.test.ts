// keeper-derive.test.ts — enrollment derivation (D20): the keeper's pairs
// table is derived from ON-CHAIN vault state, not a wallet signature.
// syncVaultPairs is driven through the injectable VaultReads interface —
// no chain, no provider. The security contract asserted here:
//
//   • only an ENABLED vault (the owner's on-chain configure tx) contributes pairs
//   • the delegator column comes from the vault's immutable owner()
//   • a validator that left the on-chain delegation list drops its pair
//     (undelegate/withdraw = the "remove" path)
//   • undeployed/unreadable vaults contribute nothing
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address } from "viem";
import { openDb, type KeeperDb } from "../backend/keeper/db";
import { syncVaultPairs, type VaultReads } from "../backend/keeper/derive";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const VAULT = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;

let dir: string;
let db: KeeperDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restake-derive-"));
  db = openDb(join(dir, "keeper-db.sqlite"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Fake chain reads: deployed, owned by OWNER, enabled, delegating to `ids`. */
function reads(ids: bigint[], enabled = true): VaultReads {
  return {
    getCode: async () => "0x6000",
    owner: async () => OWNER,
    autoCompoundEnabled: async () => enabled,
    delegations: async () => ids,
  };
}

const pair = (validatorId: number) => ({
  delegator: OWNER.toLowerCase(),
  vault: VAULT.toLowerCase(),
  validatorId,
});

describe("syncVaultPairs (D20 derivation)", () => {
  it("adds a pair per on-chain delegation of an enabled vault (delegator = owner())", async () => {
    const result = await syncVaultPairs(db, VAULT, reads([1n, 2n]));
    expect(result).toEqual({ added: 2, removed: 0 });
    expect(db.listPairs()).toHaveLength(2);
    expect(db.listPairs()[0]).toMatchObject(pair(1));
    expect(db.listPairs()[1]).toMatchObject(pair(2));
    expect(db.listPairs()[0].keeper).toBeNull(); // unassigned until the manager allocates
  });

  it("is idempotent — re-derivation adds nothing", async () => {
    await syncVaultPairs(db, VAULT, reads([1n]));
    const again = await syncVaultPairs(db, VAULT, reads([1n]));
    expect(again).toEqual({ added: 0, removed: 0 });
    expect(db.listPairs()).toHaveLength(1);
  });

  it("drops the pair when the validator leaves the on-chain delegation list", async () => {
    await syncVaultPairs(db, VAULT, reads([1n, 2n]));
    const result = await syncVaultPairs(db, VAULT, reads([2n]));
    expect(result).toEqual({ added: 0, removed: 1 });
    expect(db.listPairs()).toHaveLength(1);
    expect(db.listPairs()[0]).toMatchObject(pair(2));
  });

  it("a DISABLED vault contributes no new pairs but keeps existing ones", async () => {
    await syncVaultPairs(db, VAULT, reads([1n]));
    // owner pauses, then delegates to a second validator while paused
    const result = await syncVaultPairs(db, VAULT, reads([1n, 2n], false));
    expect(result).toEqual({ added: 0, removed: 0 });
    expect(db.listPairs()).toHaveLength(1); // no new pair while disabled
    expect(db.listPairs()[0]).toMatchObject(pair(1)); // existing pair stays (gate skips it)
  });

  it("re-enables instantly: resume adds the new validator's pair", async () => {
    await syncVaultPairs(db, VAULT, reads([1n]));
    const result = await syncVaultPairs(db, VAULT, reads([1n, 2n], true));
    expect(result).toEqual({ added: 1, removed: 0 });
    expect(db.listPairs()).toHaveLength(2);
  });

  it("a DISABLED vault still drops pairs whose delegation is gone (undelegate)", async () => {
    await syncVaultPairs(db, VAULT, reads([1n, 2n]));
    // owner paused AND undelegated validator 1 entirely — pair 1 must go
    const result = await syncVaultPairs(db, VAULT, reads([2n], false));
    expect(result).toEqual({ added: 0, removed: 1 });
    expect(db.listPairs()).toHaveLength(1);
    expect(db.listPairs()[0]).toMatchObject(pair(2));
  });

  it("an undeployed vault contributes nothing", async () => {
    const result = await syncVaultPairs(db, VAULT, { ...reads([1n]), getCode: async () => "0x" });
    expect(result).toEqual({ added: 0, removed: 0 });
    expect(db.listPairs()).toHaveLength(0);
  });

  it("a vault whose owner() is unreadable contributes nothing (no delegator column)", async () => {
    const result = await syncVaultPairs(db, VAULT, { ...reads([1n]), owner: async () => null });
    expect(result).toEqual({ added: 0, removed: 0 });
    expect(db.listPairs()).toHaveLength(0);
  });

  it("scopes the reconciliation to THIS vault only", async () => {
    const other = "0xcccccccccccccccccccccccccccccccccccccccc" as Address;
    await syncVaultPairs(db, VAULT, reads([1n]));
    // derive the other vault — VAULT's pair must survive untouched
    await syncVaultPairs(db, other, reads([7n]));
    expect(db.listPairs()).toHaveLength(2);
    expect(db.listPairs().map((p) => p.vault)).toEqual([VAULT.toLowerCase(), other.toLowerCase()]);
  });
});
