// keeper/fleet.ts — PURE keeper-fleet allocation logic (D17, decided
// 2026-12-22 — the user's hot/cold scheme; see DISCUSSION.md §6.1). No I/O:
// the manager feeds it the DB state, it returns decisions. Unit-tested in
// scripts/tests/keeper-fleet.test.ts (including the user's worked examples).
//
// Scheme:
//   • The fleet = N hot keepers (they have handled pairs) + exactly 1 cold
//     keeper (never handled any pair — pre-spawned so the fleet can grow
//     without a spawn race: the new pair lands on the ALREADY RUNNING cold
//     keeper, then a new cold keeper is spawned in the background; a failed
//     spawn only degrades the cold invariant, never service).
//   • New pairs go to the hot keeper with the fewest pairs. When every hot
//     keeper is at max_pairs_per_keeper, the cold keeper absorbs the pair
//     (becomes hot) and a new cold keeper must be spawned.
//   • A hot keeper is dissolved when the whole fleet fits into one keeper
//     fewer at the target utilization:
//         sum(pairs over hot keepers) < delete_threshold × max_pairs × (hot_count − 1)
//     The SMALLEST hot keeper is dissolved and its pairs are redistributed
//     lowest-first across the remaining hot keepers. The cold keeper is
//     never dissolved.
export interface KeeperLoad {
  /** keeper process name (also the pairs.keeper value) */
  name: string;
  /** ever handled pairs — a cold keeper that absorbed one pair becomes hot */
  everHot: boolean;
  pairs: number;
}

export interface AllocateDecision {
  /** which keeper takes the new pair */
  target: KeeperLoad;
  /** true when the target was the cold keeper → it becomes hot and a NEW
   * cold keeper must be spawned to restore the cold invariant */
  consumedCold: boolean;
}

/**
 * Where a new pair goes.
 * - hot keepers first, fewest pairs wins (ties → name order for determinism),
 * - if every hot keeper is at (or above) maxPairs → the cold keeper,
 * - degraded (no cold keeper available): the lowest hot keeper anyway —
 *   allocation must never fail; the manager logs the overflow.
 */
export function allocateNewPair(loads: KeeperLoad[], maxPairs: number): AllocateDecision {
  const hot = loads.filter((l) => l.everHot);
  const cold = loads.find((l) => !l.everHot);
  const lowest = (list: KeeperLoad[]) =>
    [...list].sort((a, b) => a.pairs - b.pairs || a.name.localeCompare(b.name))[0];

  if (hot.length > 0) {
    const best = lowest(hot);
    if (best.pairs < maxPairs) return { target: best, consumedCold: false };
    if (cold) return { target: cold, consumedCold: true };
    return { target: best, consumedCold: false }; // overflow — degraded, no cold to grow into
  }
  if (cold) return { target: cold, consumedCold: true };
  throw new Error("allocateNewPair: empty fleet (no hot, no cold keeper)");
}

/**
 * The hot keeper to dissolve, or null. Trigger (user's rule):
 *   sum(pairs over hot keepers) < deleteThreshold × maxPairs × (hotCount − 1)
 * i.e. the whole load fits into (hotCount − 1) keepers at the target
 * utilization. The smallest hot keeper is dissolved (a keeper that has
 * handled pairs stays hot even at 0 pairs — it still counts until dissolved).
 */
export function dissolveTarget(
  loads: KeeperLoad[],
  maxPairs: number,
  deleteThreshold: number,
): KeeperLoad | null {
  const hot = loads.filter((l) => l.everHot);
  if (hot.length < 2) return null;
  const sum = hot.reduce((acc, l) => acc + l.pairs, 0);
  if (sum >= deleteThreshold * maxPairs * (hot.length - 1)) return null;
  return [...hot].sort((a, b) => a.pairs - b.pairs || a.name.localeCompare(b.name))[0];
}

/**
 * The keepers that may receive a dissolved keeper's pairs: the remaining HOT
 * keepers ONLY — the cold keeper stays cold (it must never receive pairs
 * except through the at-capacity absorption rule, where it becomes hot and a
 * new cold is spawned). The user's dissolve trigger
 * `sum < threshold × max × (hot − 1)` guarantees these hot − 1 keepers can
 * hold everything.
 *
 * Live bug this prevents (2026-12-23): the manager redistributed across ALL
 * remaining keepers including the cold one — a dissolved pair landed on the
 * cold keeper while its row stayed cold, silently breaking both invariants.
 */
export function redistributionTargets(
  loads: KeeperLoad[],
  victim: KeeperLoad,
): KeeperLoad[] {
  return loads.filter((l) => l.name !== victim.name && l.everHot);
}

/**
 * Keepers that hold assigned pairs but are marked cold — a bookkeeping
 * divergence (e.g. the 2026-12-23 redistribution bug, or a crash between
 * pair assignment and the hot-marking write). A keeper with assigned pairs
 * IS hot by definition; the manager heals these rows on every reconcile.
 */
export function coldKeepersWithPairs(loads: KeeperLoad[]): KeeperLoad[] {
  return loads.filter((l) => !l.everHot && l.pairs > 0);
}

/**
 * Distributes `count` pairs across the given keepers (the remaining hot
 * keepers after a dissolve), lowest-first: fill the smallest keeper up to the
 * next-smallest, repeat; once all are level, hand out one at a time in
 * (pairs, name) order. Returns the additions per keeper in the input order.
 *
 * The dissolve trigger guarantees the remaining keepers can hold everything
 * (sum < threshold × maxPairs × remaining < maxPairs × remaining).
 *
 * Worked example (the user's): A 2499, C 2000, distribute 1500 →
 * C +499 (levels at 2499), then A +501, C +500 → A 3000, C 2999.
 */
export function redistribute(count: number, loads: KeeperLoad[]): number[] {
  const additions = new Array<number>(loads.length).fill(0);
  let remaining = count;
  // order index by (pairs asc, name asc); re-sorted after every fill step
  const order = () =>
    loads
      .map((l, i) => ({ i, pairs: l.pairs + additions[i], name: l.name }))
      .sort((a, b) => a.pairs - b.pairs || a.name.localeCompare(b.name));

  while (remaining > 0) {
    const sorted = order();
    const first = sorted[0];
    const second = sorted[1];
    if (second && first.pairs < second.pairs) {
      const fill = Math.min(second.pairs - first.pairs, remaining);
      additions[first.i] += fill;
      remaining -= fill;
    } else {
      // all level — one each, in deterministic order
      for (const s of sorted) {
        if (remaining === 0) break;
        additions[s.i] += 1;
        remaining -= 1;
      }
    }
  }
  return additions;
}

/**
 * Pairs-per-keeper estimator (D17 requirement "find out how to estimate the
 * amount of pairs per keeper"): the manager feeds this the EMA of the
 * measured compound round-trip time from compound_log.duration_ms.
 *
 *   pairs = epoch_seconds ÷ round_trip_seconds × utilization
 *
 * clamped to [floor, ceiling]. `utilization` is the safety margin: at 0.5 the
 * fleet grows when keepers are ~50 % busy, leaving headroom for RPC hiccups,
 * retries and epoch-timing skew. Configurable via env (see manager.ts).
 */
export function estimateMaxPairs(args: {
  epochSeconds: number;
  roundTripMs: number;
  utilization: number;
  floor: number;
  ceiling: number;
}): number {
  const { epochSeconds, roundTripMs, utilization, floor, ceiling } = args;
  if (roundTripMs <= 0) return ceiling;
  const pairs = Math.floor((epochSeconds * 1000) / roundTripMs * utilization);
  return Math.min(ceiling, Math.max(floor, pairs));
}

/** EMA over the most recent compound durations (oldest→newest input order). */
export function roundTripEma(durationsMs: number[], alpha = 0.2): number | null {
  if (durationsMs.length === 0) return null;
  let ema = durationsMs[0];
  for (let i = 1; i < durationsMs.length; i++) {
    ema = alpha * durationsMs[i] + (1 - alpha) * ema;
  }
  return ema;
}
