// keeper-fund.test.ts — the /fund water-fill distribution (keeper/fund.ts).
// The cases are the user's numeric examples (2026-12-23), computed in exact
// bigint wei: funding_ratio = balance / pairs, lift the lowest group to the
// next group's ratio, split the remainder proportionally to pairs when the
// deposit runs out.
import { describe, expect, it } from "vitest";
import { parseEther, type Address } from "viem";
import {
  coldTargets,
  distributeDeposit,
  formatRatio,
  type FundKeeper,
} from "../backend/keeper/fund";
import { HARDIHAT_MNEMONIC, keeperAddress } from "../backend/keeper/keys";

const MON = (n: number | string) => parseEther(String(n));

let seq = 0;
function k(name: string, pairs: number, balanceMon: number | string): FundKeeper {
  seq += 1;
  return {
    name,
    address: `0x${seq.toString(16).padStart(40, "0")}` as Address,
    pairs,
    balanceWei: MON(balanceMon),
  };
}

/** additions per keeper name, from the transfer list. */
function additionsFor(transfers: ReturnType<typeof distributeDeposit>["transfers"]) {
  return new Map(transfers.map((t) => [t.name, t.amountWei]));
}

describe("distributeDeposit (ratio water-fill)", () => {
  it("example 1: exact equalization — deposit lifts the lowest keeper to the next ratio", () => {
    const A = k("A", 300, 30); // ratio 0.10
    const B = k("B", 200, 40); // ratio 0.20
    const { transfers, unusedWei } = distributeDeposit([A, B], MON(30));

    expect(unusedWei).toBe(0n);
    const add = additionsFor(transfers);
    expect(add.get("A")).toBe(MON(30)); // 300 × 0.1 = 30 → now 60 (0.20)
    expect(add.get("B")).toBeUndefined(); // already at 0.20
    expect(transfers.find((t) => t.name === "A")!.ratioBefore).toBe("0.100000");
    expect(transfers.find((t) => t.name === "A")!.ratioAfter).toBe("0.200000");
  });

  it("example 2: deposit smaller than the lift cost — everything goes to the lowest", () => {
    const A = k("A", 300, 30); // 0.10
    const B = k("B", 200, 40); // 0.20
    const C = k("C", 100, 30); // 0.30
    const { transfers, unusedWei } = distributeDeposit([A, B, C], MON(10));

    expect(unusedWei).toBe(0n);
    const add = additionsFor(transfers);
    expect(add.get("A")).toBe(MON(10)); // lift cost to 0.20 is 30 > 10 → end
    expect(add.get("B")).toBeUndefined();
    expect(add.get("C")).toBeUndefined();
    expect(transfers.find((t) => t.name === "A")!.ratioAfter).toBe("0.133333");
  });

  it("example 3: equal-ratio group lifts together, leftover splits proportionally", () => {
    const A = k("A", 300, 30); // 0.10
    const B = k("B", 100, 10); // 0.10 — same group
    const C = k("C", 200, 60); // 0.30
    const { transfers, unusedWei } = distributeDeposit([A, B, C], MON(100));

    expect(unusedWei).toBe(0n);
    const add = additionsFor(transfers);
    // lift the group to 0.30: A +60, B +20 (cost 80); remaining 20 splits
    // ∝ pairs 300:100:200 → A +10, B +3.33…, C +6.66… (+1 wei dust → A)
    expect(add.get("A")).toBe(MON(70) + 1n);
    expect(add.get("B")).toBe(MON("23.333333333333333333"));
    expect(add.get("C")).toBe(MON("6.666666666666666666"));
    expect(add.get("A")! + add.get("B")! + add.get("C")!).toBe(MON(100));
    // all three land on the same ratio (0.333333…)
    const after = (name: string) =>
      transfers.find((t) => t.name === name)!.ratioAfter;
    expect(after("A")).toBe(after("B"));
    expect(after("B")).toBe(after("C"));
  });

  it("example 4: group lift interrupted — the remainder splits within the lowest group", () => {
    const A = k("A", 300, 30); // 0.10
    const B = k("B", 100, 10); // 0.10
    const C = k("C", 200, 60); // 0.30
    const { transfers, unusedWei } = distributeDeposit([A, B, C], MON(50));

    expect(unusedWei).toBe(0n);
    const add = additionsFor(transfers);
    // lift cost to 0.30 is 80 > 50 → split 50 ∝ 300:100 within the group
    expect(add.get("A")).toBe(MON("37.5"));
    expect(add.get("B")).toBe(MON("12.5"));
    expect(add.get("C")).toBeUndefined();
    expect(transfers.find((t) => t.name === "A")!.ratioAfter).toBe("0.225000");
    expect(transfers.find((t) => t.name === "B")!.ratioAfter).toBe("0.225000");
  });

  it("example 5: a 0-pair keeper has ratio ∞ — it is never water-filled", () => {
    const A = k("A", 100, 10); // 0.10
    const COLD = k("COLD", 0, 5); // ∞
    const { transfers, unusedWei } = distributeDeposit([A, COLD], MON(10));

    expect(unusedWei).toBe(0n);
    const add = additionsFor(transfers);
    expect(add.get("A")).toBe(MON(10)); // no finite "next" ratio → all to A
    expect(add.get("COLD")).toBeUndefined();
  });

  it("an overfunded top keeper still receives a share once ratios equalize", () => {
    const A = k("A", 300, 300); // 1.0
    const B = k("B", 100, 10); // 0.1
    const { transfers, unusedWei } = distributeDeposit([A, B], MON(100));

    expect(unusedWei).toBe(0n);
    const add = additionsFor(transfers);
    // lift B to 1.0 costs 90; the remaining 10 splits ∝ 300:100 → A +7.5, B +2.5
    expect(add.get("A")).toBe(MON("7.5"));
    expect(add.get("B")).toBe(MON("92.5"));
    const afterA = transfers.find((t) => t.name === "A")!.ratioAfter;
    const afterB = transfers.find((t) => t.name === "B")!.ratioAfter;
    expect(afterA).toBe(afterB); // both 1.025
  });

  it("no keepers with pairs → the whole deposit is unused", () => {
    const COLD = k("COLD", 0, 5);
    const { transfers, unusedWei } = distributeDeposit([COLD], MON(10));
    expect(transfers).toHaveLength(0);
    expect(unusedWei).toBe(MON(10));
  });

  it("a single keeper receives the whole deposit", () => {
    const A = k("A", 100, 1);
    const { transfers, unusedWei } = distributeDeposit([A], MON(5));
    expect(unusedWei).toBe(0n);
    expect(additionsFor(transfers).get("A")).toBe(MON(5));
  });

  it("sub-wei dust goes to the largest-pairs member (deterministic)", () => {
    const A = k("A", 2, 0);
    const B = k("B", 1, 0);
    const C = k("C", 1, 0);
    const { transfers } = distributeDeposit([A, B, C], 2n);
    const add = additionsFor(transfers);
    // 2 wei over 4 pairs: floor → A 1, B 0, C 0; remainder 1 → A (largest pairs)
    expect(add.get("A")).toBe(2n);
    expect(add.get("B")).toBeUndefined(); // 0 wei → no transfer row
    expect(add.get("C")).toBeUndefined();
  });

  it("zero deposit → no transfers", () => {
    const A = k("A", 100, 10);
    const { transfers, unusedWei } = distributeDeposit([A], 0n);
    expect(transfers).toHaveLength(0);
    expect(unusedWei).toBe(0n);
  });
});

describe("formatRatio", () => {
  it("formats MON per pair with 6 decimals", () => {
    expect(formatRatio(MON(60), 200)).toBe("0.300000");
    expect(formatRatio(MON("0.1"), 3)).toBe("0.033333");
    expect(formatRatio(0n, 1)).toBe("0.000000");
    expect(formatRatio(MON(1000), 1)).toBe("1000.000000");
  });
});

describe("coldTargets (cold pre-funding queue)", () => {
  it("lists empty keepers first, then future fleet keys", () => {
    const targets = coldTargets({
      mnemonic: HARDIHAT_MNEMONIC,
      prefix: "restake-keeper",
      existing: [
        { name: "restake-keeper-1", keyIndex: 1, pairs: 5 },
        { name: "restake-keeper-2", keyIndex: 2, pairs: 0 }, // hot, emptied
        { name: "restake-keeper-3", keyIndex: 3, pairs: 0 }, // the cold keeper
      ],
      count: 3,
    });
    expect(targets).toHaveLength(3);
    expect(targets[0]).toEqual({
      name: "restake-keeper-2",
      address: keeperAddress(HARDIHAT_MNEMONIC, 2),
      exists: true,
    });
    expect(targets[1]).toEqual({
      name: "restake-keeper-3",
      address: keeperAddress(HARDIHAT_MNEMONIC, 3),
      exists: true,
    });
    expect(targets[2]).toEqual({
      name: "restake-keeper-4",
      address: keeperAddress(HARDIHAT_MNEMONIC, 4),
      exists: false,
    });
  });

  it("keeps deriving future keys when no empty keeper exists", () => {
    const targets = coldTargets({
      mnemonic: HARDIHAT_MNEMONIC,
      prefix: "restake-keeper",
      existing: [{ name: "restake-keeper-1", keyIndex: 1, pairs: 5 }],
      count: 2,
    });
    expect(targets.map((t) => t.name)).toEqual(["restake-keeper-2", "restake-keeper-3"]);
    expect(targets.every((t) => !t.exists)).toBe(true);
  });

  it("count 0 → empty", () => {
    expect(coldTargets({ mnemonic: HARDIHAT_MNEMONIC, prefix: "p", existing: [], count: 0 })).toEqual([]);
  });
});
