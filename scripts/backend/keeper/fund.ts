// keeper/fund.ts — the /fund distribution math (the user's ratio water-fill
// algorithm, decided 2026-12-23) + the cold-keeper pre-funding queue. PURE
// logic, no I/O: the server feeds it DB rows + chain balances, it returns the
// transfer plan. Unit-tested in scripts/tests/keeper-fund.test.ts with the
// user's numeric examples.
//
// Algorithm (funding_ratio = keeper_balance / pair_amount):
//   1. keepers with pairs > 0 are grouped by EQUAL funding_ratio; the lowest
//      group is the most underfunded. A keeper with 0 pairs has ratio ∞ and
//      is never water-filled (the operator pre-funds cold keepers separately
//      via coldTargets()).
//   2. Cost to lift the lowest group to the NEXT group's ratio — each member
//      is paid proportionally to its pairs (that keeps the group's ratios
//      equal). ceil() per member so a lifted member lands AT or ABOVE the
//      next ratio (floor could leave it an epsilon below and the loop would
//      re-lift it forever).
//   3. Cost ≤ remaining deposit → pay and repeat. Cost > remaining deposit →
//      the whole remainder is split across the lowest group proportionally to
//      pairs (their ratios stay equal) and the algorithm ends — the target
//      distribution is unreachable, divergence is reduced as far as possible.
//   4. When every keeper shares one ratio, any remaining deposit is split
//      proportionally to pairs across ALL of them.
//
// All arithmetic is exact bigint in wei; the only rounding is sub-wei dust,
// which goes to the largest-pairs member of the group (deterministic).
import type { Address } from "viem";
import { keeperAddress, keeperName } from "./keys";

export interface FundKeeper {
  name: string;
  address: Address;
  /** assigned pairs — 0 = cold/unassigned (excluded from the water-fill) */
  pairs: number;
  balanceWei: bigint;
}

export interface FundTransfer {
  name: string;
  address: Address;
  amountWei: bigint;
  /** pairs at plan time (0 for cold pre-funding targets) */
  pairs: number;
  /** MON per pair before/after, 6 decimal places (null when pairs = 0) */
  ratioBefore: string | null;
  ratioAfter: string | null;
  kind: "hot" | "cold";
  /** false = a future fleet key that does not exist in the DB yet */
  exists: boolean;
}

/** MON per pair as a decimal string (6 places): balanceWei·1e6 / (pairs·1e18). */
export function formatRatio(balanceWei: bigint, pairs: number): string {
  const DECIMALS = 6n;
  const scale = 10n ** DECIMALS;
  const scaled = (balanceWei * scale) / (BigInt(pairs) * 10n ** 18n);
  const int = scaled / scale;
  const frac = (scaled % scale).toString().padStart(Number(DECIMALS), "0");
  return `${int}.${frac}`;
}

/** ceil(a / b) for positive bigints. */
function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/** a's funding ratio (balance/pairs) compared to b's — cross-multiplied so
 * the comparison stays in exact bigint arithmetic. */
function compareRatio(a: FundKeeper, b: FundKeeper): number {
  const left = a.balanceWei * BigInt(b.pairs);
  const right = b.balanceWei * BigInt(a.pairs);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Splits `amountWei` across the members proportionally to their pairs,
 * recording into `additions` (floors; the sub-wei remainder goes 1 wei at a
 * time to the largest-pairs members, ties broken by address — deterministic). */
function splitProportionally(
  members: FundKeeper[],
  amountWei: bigint,
  additions: Map<string, bigint>,
) {
  const totalPairs = BigInt(members.reduce((acc, k) => acc + k.pairs, 0));
  const shares = new Map<string, bigint>();
  let spent = 0n;
  for (const k of members) {
    const share = (amountWei * BigInt(k.pairs)) / totalPairs;
    shares.set(k.address, share);
    spent += share;
  }
  let remainder = amountWei - spent;
  const order = [...members].sort(
    (a, b) => b.pairs - a.pairs || a.address.localeCompare(b.address),
  );
  for (const k of order) {
    if (remainder === 0n) break;
    shares.set(k.address, shares.get(k.address)! + 1n);
    remainder -= 1n;
  }
  for (const k of members) {
    const amount = shares.get(k.address)!;
    additions.set(k.address, (additions.get(k.address) ?? 0n) + amount);
  }
}

/**
 * The water-fill plan: distributes `depositWei` across the keepers with
 * pairs > 0 per the ratio algorithm above. Returns the per-keeper transfers
 * (only positive amounts) and the deposit left undistributed (non-zero only
 * when NO keeper has pairs — there is no one to fund).
 */
export function distributeDeposit(
  keepers: FundKeeper[],
  depositWei: bigint,
): { transfers: FundTransfer[]; unusedWei: bigint } {
  const participants = keepers.filter((k) => k.pairs > 0);
  const additions = new Map<string, bigint>();
  let remaining = depositWei;

  // effective balance = chain balance + additions so far; rebuild the sorted
  // list every iteration (ratios moved after each payment)
  const list = () =>
    participants
      .map((k) => ({
        ...k,
        balanceWei: k.balanceWei + (additions.get(k.address) ?? 0n),
      }))
      .sort(compareRatio);

  while (remaining > 0n && participants.length > 0) {
    // consecutive equal ratios form one group
    const groups: FundKeeper[][] = [];
    for (const k of list()) {
      const last = groups[groups.length - 1];
      if (last && compareRatio(last[0], k) === 0) last.push(k);
      else groups.push([k]);
    }

    if (groups.length === 1) {
      // everyone is on the same ratio — no "next" to lift toward: the whole
      // remainder is split proportionally (keeps the ratios equal)
      splitProportionally(groups[0], remaining, additions);
      remaining = 0n;
      break;
    }

    const lowest = groups[0];
    const next = groups[1];
    const nextPairs = BigInt(next.reduce((acc, k) => acc + k.pairs, 0));
    const nextBalance = next.reduce((acc, k) => acc + k.balanceWei, 0n);
    const need: bigint[] = [];
    let cost = 0n;
    for (const k of lowest) {
      // lift to the next group's ratio (ceil: see the header comment)
      const n = ceilDiv(nextBalance * BigInt(k.pairs), nextPairs) - k.balanceWei;
      need.push(n); // > 0 — the lowest group is strictly below the next
      cost += n;
    }

    if (cost <= remaining) {
      lowest.forEach((k, i) => {
        additions.set(k.address, (additions.get(k.address) ?? 0n) + need[i]);
      });
      remaining -= cost;
    } else {
      // not enough to reach the next level — the remainder goes to the lowest
      // group (proportional to pairs) and that's the end
      splitProportionally(lowest, remaining, additions);
      remaining = 0n;
    }
  }

  const transfers: FundTransfer[] = [];
  for (const k of participants) {
    const amount = additions.get(k.address) ?? 0n;
    if (amount === 0n) continue;
    transfers.push({
      name: k.name,
      address: k.address,
      amountWei: amount,
      pairs: k.pairs,
      ratioBefore: formatRatio(k.balanceWei, k.pairs),
      ratioAfter: formatRatio(k.balanceWei + amount, k.pairs),
      kind: "hot",
      exists: true,
    });
  }
  return { transfers, unusedWei: remaining };
}

export interface ColdTarget {
  name: string;
  address: Address;
  /** true = a keeper row in the DB; false = a future fleet key not spawned yet */
  exists: boolean;
}

/**
 * The cold pre-funding queue: keepers with 0 pairs first (they are the next
 * to absorb pairs — the current cold keeper and any 0-pair hot keeper, lowest
 * key index first), then the NEXT derivable fleet keys (indexes after the
 * highest in use). The operator can fund several cold keepers upfront — even
 * ones that do not exist yet: addresses are HD-derived, so the manager's
 * future spawns land on already-funded keys.
 */
export function coldTargets(args: {
  mnemonic: string;
  prefix: string;
  existing: { name: string; keyIndex: number; pairs: number }[];
  count: number;
}): ColdTarget[] {
  if (args.count <= 0) return [];
  const empty = args.existing
    .filter((k) => k.pairs === 0)
    .sort((a, b) => a.keyIndex - b.keyIndex);
  const maxIndex = args.existing.reduce((m, k) => Math.max(m, k.keyIndex), 0);
  const out: ColdTarget[] = [];
  for (const k of empty) {
    out.push({ name: k.name, address: keeperAddress(args.mnemonic, k.keyIndex), exists: true });
    if (out.length === args.count) return out;
  }
  for (let i = maxIndex + 1; out.length < args.count; i++) {
    out.push({ name: keeperName(args.prefix, i), address: keeperAddress(args.mnemonic, i), exists: false });
  }
  return out;
}
