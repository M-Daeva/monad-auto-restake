// keeper/policy.ts — the pure gate logic of the keeper (docs/autocompound-spec.md §4).
// No I/O, no chain access: the loop feeds it snapshots, it returns a decision.
// Unit-tested in scripts/tests/keeper-policy.test.ts ("keeper sim", spec §9).
import { parseEther, type Address } from "viem";

export interface EpochInfo {
  epoch: bigint;
  /** precompile getEpoch().inEpochDelayPeriod — compounding here activates n+2 */
  inDelay: boolean;
  /** block where the current epoch was first observed (0 = unknown/warm-up) */
  epochStartBlock: bigint;
  block: bigint;
  epochLength: number;
  delayLength: number;
}

export interface PairState {
  delegator: Address;
  validatorId: bigint;
  /** The vault is deployed (getCode non-empty). An undeployed vault is skipped:
   * a call to a codeless address succeeds without executing anything. */
  vaultDeployed: boolean;
  autoCompoundEnabled: boolean;
  validatorExcluded: boolean;
  activeStake: bigint;
  unclaimedRewards: bigint;
  /** 0n = never compounded */
  lastCompoundBlock: bigint;
  /** min blocks between compounds, derived from the user's on-chain
   * restakeIntervalSeconds × measured block cadence. 0 = default (one
   * compound per epoch). */
  minIntervalBlocks: bigint;
  inFlight: boolean;
}

export interface Economics {
  /** estimated tx cost: gasLimit × maxFeePerGas */
  gasCost: bigint;
  /** precompile dust threshold: delegations/rewards below 1 gwei revert */
  dust: bigint;
  /** keeper's own balance */
  keeperBalance: bigint;
  /** keeper reserve: never spend below this */
  reserve: bigint;
}

export type GateReason =
  | "ok"
  | "warm-up"
  | "delay-window"
  | "too-close-to-boundary"
  | "not-deployed"
  | "disabled"
  | "excluded"
  | "no-active-stake"
  | "below-min-stake"
  | "below-dust"
  | "already-compounded-this-epoch"
  | "below-interval"
  | "in-flight"
  | "insufficient-keeper-balance";

export interface GateDecision {
  action: "compound" | "skip";
  reason: GateReason;
}

export interface PolicyConfig {
  /** don't submit closer than this many blocks to the epoch boundary (race → n+2) */
  marginBlocks: number;
  /** minimum ACTIVE stake for compounding (spec §4.1 gate 2) — the service's
   * small-delegator floor. Profitability is deliberately NOT a gate: the
   * validator controls cost by whom they fund/enroll (gate 6), not the keeper. */
  minStake: bigint;
  /** gate 5: at most one compound per epoch per pair */
  minIntervalEpochs: number;
}

export const DEFAULT_POLICY: PolicyConfig = {
  marginBlocks: 5,
  minStake: parseEther("5"),
  minIntervalEpochs: 1,
};

/**
 * Spec §4.1 gate order:
 *   1. epoch timing gate   (delay window / boundary margin)
 *   2. min-stake gate      (active stake ≥ 5 MON) + dust guard
 *                          (the precompile reverts on rewards below 1 gwei)
 *   3. gas reserve gate    (keeper's own balance)
 *   4. in-flight gate      (pending tx for the pair)
 *   5. min-interval gate   (one compound per epoch)
 *   6. funding gate        (V1: off-chain — enrollment set, applied by the caller)
 * Plus the on-chain safety gates (vault deployed / enabled / excluded / active stake).
 *
 * D16 (2026-12-21): the old ECONOMICS gate (rewards ≥ 10× gas) was removed —
 * it was priced for ~1 gwei mainnet gas and degenerated into "never compound"
 * at testnet's 100 gwei base fee. The keeper must restake any enrolled
 * position with ≥ 5 MON, however (un)profitable the individual call; the
 * validator's funding/enrollment gates are the cost control.
 */
export function decide(
  pair: PairState,
  epoch: EpochInfo,
  economics: Economics,
  config: PolicyConfig = DEFAULT_POLICY,
): GateDecision {
  const skip = (reason: GateReason): GateDecision => ({ action: "skip", reason });

  // on-chain state gates first — cheapest and most important
  if (!pair.vaultDeployed) return skip("not-deployed");
  if (!pair.autoCompoundEnabled) return skip("disabled");
  if (pair.validatorExcluded) return skip("excluded");
  if (pair.activeStake === 0n) return skip("no-active-stake");
  if (pair.activeStake < config.minStake) return skip("below-min-stake");
  if (pair.inFlight) return skip("in-flight");

  // epoch timing (spec §4.1 gate 1)
  if (epoch.inDelay) return skip("delay-window");
  if (epoch.epochStartBlock === 0n) return skip("warm-up");
  // stale epoch start (keeper restarted mid-epoch, chain reorged) → re-observe
  if (epoch.block - epoch.epochStartBlock >= BigInt(epoch.epochLength)) return skip("warm-up");
  const boundaryBlock = epoch.epochStartBlock + BigInt(epoch.epochLength);
  if (boundaryBlock - epoch.block <= BigInt(config.marginBlocks)) {
    return skip("too-close-to-boundary");
  }

  // min-interval (spec §4.1 gate 5): one compound per epoch per pair by
  // default; a user-set restake interval (on-chain restakeIntervalSeconds,
  // converted to blocks by the caller) replaces the per-epoch rule — a
  // sub-epoch interval compounds multiple times per epoch, a long one skips
  // epochs. The dust guard below still prevents guaranteed reverts; the
  // validator bounds cost via funding/enrollment (gate 6).
  if (pair.lastCompoundBlock !== 0n) {
    if (pair.minIntervalBlocks > 0n) {
      if (epoch.block - pair.lastCompoundBlock < pair.minIntervalBlocks) {
        return skip("below-interval");
      }
    } else if (pair.lastCompoundBlock >= epoch.epochStartBlock + BigInt(epoch.delayLength)) {
      return skip("already-compounded-this-epoch");
    }
  }

  // dust guard (technical, not economic): the precompile reverts when rewards
  // are below 1 gwei — submitting would waste gas on a guaranteed revert
  if (pair.unclaimedRewards < economics.dust) return skip("below-dust");

  // gas reserve (spec §4.1 gate 3)
  if (economics.keeperBalance < economics.gasCost + economics.reserve) {
    return skip("insufficient-keeper-balance");
  }

  return { action: "compound", reason: "ok" };
}

/**
 * Per-pair scheduling (D18): the keeper no longer polls every pair every
 * loop — it checks a pair only when due, and this function computes when to
 * check it NEXT after a skip decision. The RPC load drops from ~1,500 checks
 * per pair per epoch (10 s polling over a 4h12m epoch) to ~1–2.
 *
 *   • epoch/interval skips (delay-window, too-close-to-boundary,
 *     already-compounded-this-epoch, below-interval) → the pair becomes
 *     relevant at the NEXT BOUNDARY (a fresh epoch).
 *   • every other skip (dust, stake, config, reserve, warm-up — transient
 *     states) → retry after `retryBlocks` (the keeper passes
 *     epochLength / 2 by default, bounding the latency of user state changes
 *     like unpause/re-delegation to half an epoch).
 *
 * After a compound attempt (success OR failure) the caller schedules the
 * next check itself: `block + minIntervalBlocks` for sub-epoch intervals,
 * otherwise the next boundary. The claim table still arbitrates any overlap.
 */
export function nextDueBlock(
  decision: GateDecision,
  epoch: EpochInfo,
  retryBlocks: bigint,
): bigint {
  const boundary = epoch.epochStartBlock + BigInt(epoch.epochLength);
  switch (decision.reason) {
    case "delay-window":
    case "too-close-to-boundary":
    case "already-compounded-this-epoch":
    case "below-interval":
      return boundary;
    default:
      return epoch.block + retryBlocks;
  }
}
