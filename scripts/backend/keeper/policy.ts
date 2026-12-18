// keeper/policy.ts — the pure gate logic of the keeper (docs/autocompound-spec.md §4).
// No I/O, no chain access: the loop feeds it snapshots, it returns a decision.
// Unit-tested in scripts/tests/keeper-policy.test.ts ("keeper sim", spec §9).
import type { Address } from "viem";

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
  | "already-compounded-this-epoch"
  | "below-interval"
  | "in-flight"
  | "below-economics-threshold"
  | "insufficient-keeper-balance";

export interface GateDecision {
  action: "compound" | "skip";
  reason: GateReason;
}

export interface PolicyConfig {
  /** don't submit closer than this many blocks to the epoch boundary (race → n+2) */
  marginBlocks: number;
  /** economics gate: rewards must be ≥ 10 × gasCost (spec §4.1 gate 2) */
  economicsMultiplier: number;
  /** gate 5: at most one compound per epoch per pair */
  minIntervalEpochs: number;
}

export const DEFAULT_POLICY: PolicyConfig = {
  marginBlocks: 5,
  economicsMultiplier: 10,
  minIntervalEpochs: 1,
};

/**
 * Spec §4.1 gate order:
 *   1. epoch timing gate   (delay window / boundary margin)
 *   2. economics gate      (rewards vs 10× gas, dust floor)
 *   3. gas reserve gate    (keeper's own balance)
 *   4. in-flight gate      (pending tx for the pair)
 *   5. min-interval gate   (one compound per epoch)
 *   6. funding gate        (V1: off-chain — enrollment set, applied by the caller)
 * Plus the on-chain safety gates (vault deployed / enabled / excluded / active stake).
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
  // epochs. The economics gate still bounds waste either way.
  if (pair.lastCompoundBlock !== 0n) {
    if (pair.minIntervalBlocks > 0n) {
      if (epoch.block - pair.lastCompoundBlock < pair.minIntervalBlocks) {
        return skip("below-interval");
      }
    } else if (pair.lastCompoundBlock >= epoch.epochStartBlock + BigInt(epoch.delayLength)) {
      return skip("already-compounded-this-epoch");
    }
  }

  // economics (spec §4.1 gate 2): rewards < max(10×gasCost, dust) → skip
  const threshold = BigInt(config.economicsMultiplier) * economics.gasCost;
  if (pair.unclaimedRewards < (threshold > economics.dust ? threshold : economics.dust)) {
    return skip("below-economics-threshold");
  }

  // gas reserve (spec §4.1 gate 3)
  if (economics.keeperBalance < economics.gasCost + economics.reserve) {
    return skip("insufficient-keeper-balance");
  }

  return { action: "compound", reason: "ok" };
}
