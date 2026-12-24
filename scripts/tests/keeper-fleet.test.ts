// keeper-fleet.test.ts — the pure hot/cold fleet logic (D17, decided
// 2026-12-22). The user's worked examples from the design discussion are
// asserted VERBATIM here:
//   (a) A hot keeper at 4_000 + a cold keeper: a new pair goes to the cold
//       one (a new cold must spawn); when A drops below 3_000 the (now hot,
//       0-pair) B is dissolved.
//   (b) A 2_500 + B 1_500 + C 2_000 + cold D: a drop by 1 anywhere triggers
//       dissolving B; distribution yields A 3_000, C 2_999.
import { describe, expect, it } from "vitest";
import {
  allocateNewPair,
  coldKeepersWithPairs,
  dissolveTarget,
  estimateMaxPairs,
  redistribute,
  redistributionTargets,
  roundTripEma,
  type KeeperLoad,
} from "../backend/keeper/fleet";

const MAX = 4_000;
const THRESHOLD = 0.75;

const load = (name: string, pairs: number, everHot = true): KeeperLoad => ({
  name,
  everHot,
  pairs,
});

describe("allocateNewPair", () => {
  it("goes to the hot keeper with the fewest pairs", () => {
    const decision = allocateNewPair([load("A", 2_500), load("B", 1_500), load("C", 2_000), load("D", 0, false)], MAX);
    expect(decision.target.name).toBe("B");
    expect(decision.consumedCold).toBe(false);
  });

  it("user's example (a): at capacity, the pair lands on the COLD keeper and it is consumed", () => {
    // hot keeper A with 4_000 pairs and cold keeper B (0 pairs):
    // a new pair is allocated to B while a new cold keeper C should be spawned
    const decision = allocateNewPair([load("A", MAX), load("B", 0, false)], MAX);
    expect(decision.target.name).toBe("B");
    expect(decision.consumedCold).toBe(true);
  });

  it("degenerates to the lowest hot keeper when no cold exists (allocation never fails)", () => {
    const decision = allocateNewPair([load("A", MAX), load("B", MAX - 1)], MAX);
    expect(decision.target.name).toBe("B");
    expect(decision.consumedCold).toBe(false);
  });

  it("an empty fleet with only a cold keeper consumes it", () => {
    const decision = allocateNewPair([load("B", 0, false)], MAX);
    expect(decision.target.name).toBe("B");
    expect(decision.consumedCold).toBe(true);
  });

  it("an empty fleet throws (manager bug guard)", () => {
    expect(() => allocateNewPair([], MAX)).toThrow(/empty fleet/);
  });
});

describe("dissolveTarget", () => {
  it("user's example (a): B stays while A has 4_000 pairs — no dissolve", () => {
    // after B (cold → hot, 0 pairs) exists: sum = 4_000, hot = 2
    // 4_000 >= 0.75 × 4_000 × (2 − 1) = 3_000 → no dissolve
    expect(dissolveTarget([load("A", MAX), load("B", 0)], MAX, THRESHOLD)).toBeNull();
  });

  it("user's example (a): when A drops below 3_000, B (0 pairs) is dissolved", () => {
    const victim = dissolveTarget([load("A", 2_999), load("B", 0)], MAX, THRESHOLD);
    expect(victim?.name).toBe("B");
  });

  it("user's example (b): 6_000 across three hot keepers does NOT dissolve; a drop by 1 does", () => {
    const loads = [load("A", 2_500), load("B", 1_500), load("C", 2_000), load("D", 0, false)];
    // sum = 6_000, hot = 3: 6_000 >= 0.75 × 4_000 × 2 = 6_000 → no dissolve
    expect(dissolveTarget(loads, MAX, THRESHOLD)).toBeNull();

    // a drop by 1 in ANY keeper (say A) → 5_999 < 6_000 → smallest hot (B) dissolves
    const victim = dissolveTarget([load("A", 2_499), load("B", 1_500), load("C", 2_000), load("D", 0, false)], MAX, THRESHOLD);
    expect(victim?.name).toBe("B");
  });

  it("never dissolves the cold keeper and never the last hot keeper", () => {
    // hot count = 1 → no dissolve regardless of load
    expect(dissolveTarget([load("A", 0), load("D", 0, false)], MAX, THRESHOLD)).toBeNull();
    expect(dissolveTarget([load("D", 0, false)], MAX, THRESHOLD)).toBeNull();
  });
});

describe("redistributionTargets (2026-12-23 regression: pairs landed on the COLD keeper)", () => {
  it("excludes the victim and the cold keeper — hot keepers only", () => {
    const loads = [load("A", 2_499), load("B", 1_500), load("D", 0, false)];
    const targets = redistributionTargets(loads, load("B", 1_500));
    expect(targets.map((t) => t.name)).toEqual(["A"]);
    // the cold keeper never receives redistributed pairs, so it can never
    // silently become "cold-with-pairs" — the user's reported divergence
    expect(targets.every((t) => t.everHot)).toBe(true);
  });

  it("redistribute() over those targets never touches the cold keeper", () => {
    const loads = [load("A", 2_499), load("D", 0, false)];
    const victim = load("B", 1_500);
    const targets = redistributionTargets([...loads, victim], victim);
    const additions = redistribute(victim.pairs, targets);
    // 1_500 pairs all land on A; the cold keeper D receives nothing
    expect(additions).toEqual([1_500]);
  });
});

describe("coldKeepersWithPairs (self-heal)", () => {
  it("flags a cold keeper that holds assigned pairs (the reported divergence)", () => {
    const diverged = coldKeepersWithPairs([load("A", 2), load("B", 1, false), load("D", 0, false)]);
    expect(diverged.map((k) => k.name)).toEqual(["B"]);
  });

  it("ignores empty cold keepers and healthy hot keepers", () => {
    expect(coldKeepersWithPairs([load("A", 2), load("D", 0, false)])).toEqual([]);
  });
});

describe("redistribute", () => {
  it("user's example (b) verbatim: B's 1_500 pairs → A 3_000, C 2_999", () => {
    const additions = redistribute(1_500, [load("A", 2_499), load("C", 2_000)]);
    expect(additions[0]).toBe(501); // A: 2_499 + 501 = 3_000
    expect(additions[1]).toBe(999); // C: 2_000 + 999 = 2_999
  });

  it("levels the smallest keeper first, then alternates in name order", () => {
    // C (2_000) is filled to A's level (+500), the remaining 500 split evenly:
    // A sorts before C by name → A +250, C +250
    const additions = redistribute(1_000, [load("A", 2_500), load("C", 2_000)]);
    expect(additions[0]).toBe(250); // A: 2_500 + 250 = 2_750
    expect(additions[1]).toBe(750); // C: 2_000 + 500 + 250 = 2_750
  });

  it("empty distribution adds nothing", () => {
    expect(redistribute(0, [load("A", 1), load("C", 2)])).toEqual([0, 0]);
  });
});

describe("estimateMaxPairs (the pairs-per-keeper estimator)", () => {
  it("pairs = epoch seconds ÷ round trip × utilization, clamped", () => {
    // testnet: ~4h12m epoch, 2 s round trip, 50 % utilization → ~3_780 pairs
    const est = estimateMaxPairs({
      epochSeconds: 15_120,
      roundTripMs: 2_000,
      utilization: 0.5,
      floor: 100,
      ceiling: 4_000,
    });
    expect(est).toBe(3_780);

    // a slow chain clamps at the ceiling instead of overflowing
    expect(
      estimateMaxPairs({ epochSeconds: 50_000, roundTripMs: 1_000, utilization: 0.5, floor: 100, ceiling: 4_000 }),
    ).toBe(4_000);

    // a fast chain (localnet fast epochs) clamps at the floor
    expect(
      estimateMaxPairs({ epochSeconds: 33, roundTripMs: 2_000, utilization: 0.5, floor: 100, ceiling: 4_000 }),
    ).toBe(100);

    // no measurements yet → the manager passes a conservative assumption
    expect(
      estimateMaxPairs({ epochSeconds: 15_120, roundTripMs: 0, utilization: 0.5, floor: 100, ceiling: 4_000 }),
    ).toBe(4_000);
  });
});

describe("roundTripEma", () => {
  it("returns null without measurements and an EMA over the recent ones", () => {
    expect(roundTripEma([])).toBeNull();
    expect(roundTripEma([1_000, 3_000], 0.2)).toBe(1_400);
    // EMA is skewed toward recent samples
    expect(roundTripEma([1_000, 1_000, 2_000], 0.5)).toBe(1_500);
  });
});
