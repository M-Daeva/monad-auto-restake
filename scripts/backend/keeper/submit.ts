// keeper/submit.ts — compound tx submission with RETRY (D17 requirement:
// compound txs can fail due to an unhealthy RPC or transient errors — retry
// those, but never retry deterministic on-chain failures).
//
// Classification:
//   • no-retry (deterministic): on-chain revert (TxRevertedError — e.g. the
//     delegation was undelegated between read and submit) and fee-cap
//     violations (FeeCapExceededError — fees spiked, do not chase).
//   • retryable (transient): RPC timeouts / connection errors / 429s
//     (the provider's RPC-list failover also rotates endpoints), receipt
//     waits that timed out. The nonce tracker resets on failure (tx.ts), so
//     the next attempt re-syncs from chain.
//
// If a broadcast SUCCEEDED but the receipt wait failed, the error carries the
// tx hash: re-wait for that hash before ever resubmitting (a resubmit would
// compound twice — harmless on-chain per spec §8 INV-5, but wasted gas).
import { BaseError, type Hex, type TransactionReceipt } from "viem";
import { FeeCapExceededError, TxRevertedError } from "../../common";

export interface RetryOptions {
  /** total attempts (default 3) */
  attempts?: number;
  /** base backoff between attempts, ms (default 2_000 — grows linearly per attempt) */
  backoffMs?: number;
  /** returns true when the error must NOT be retried (default: reverts + fee caps) */
  noRetry?: (error: unknown) => boolean;
  /** re-wait for an already-broadcast tx (receipt-timeout recovery) */
  waitForHash?: (hash: Hex) => Promise<TransactionReceipt>;
  /** called before each retry attempt (logging) */
  onRetry?: (attempt: number, total: number, error: unknown) => void;
}

export function isNoRetryError(error: unknown): boolean {
  return error instanceof TxRevertedError || error instanceof FeeCapExceededError;
}

/** Extracts the tx hash from a viem error chain (set when the broadcast
 * succeeded but waitForTransactionReceipt failed). */
export function findTxHash(error: unknown): Hex | null {
  if (!(error instanceof BaseError)) return null;
  const found = error.walk(
    (e) => typeof (e as { hash?: unknown }).hash === "string" && /^0x/.test((e as { hash: string }).hash),
  ) as { hash?: Hex } | null;
  return found?.hash ?? null;
}

/** The error that aborts all retries (wraps the last attempt's error). */
export class SubmitExhaustedError extends Error {
  constructor(
    message: string,
    public readonly attempts: number,
    public readonly causeError: unknown,
  ) {
    super(message);
    this.name = "SubmitExhaustedError";
  }
}

export async function submitWithRetry(
  send: () => Promise<TransactionReceipt>,
  options: RetryOptions = {},
): Promise<TransactionReceipt> {
  const attempts = options.attempts ?? 3;
  const backoffMs = options.backoffMs ?? 2_000;
  const noRetry = options.noRetry ?? isNoRetryError;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  for (let attempt = 1; ; attempt++) {
    let lastError: unknown;
    try {
      return await send();
    } catch (error) {
      lastError = error;
    }

    if (noRetry(lastError)) throw lastError;

    // broadcast succeeded, receipt wait failed → re-wait for the same tx
    const hash = options.waitForHash ? findTxHash(lastError) : null;
    if (hash && options.waitForHash) {
      try {
        return await options.waitForHash(hash);
      } catch {
        /* receipt still not there — fall through to a fresh attempt */
      }
    }

    if (attempt >= attempts) {
      throw new SubmitExhaustedError(
        `compound failed after ${attempts} attempt(s): ${(lastError as Error).message.split("\n")[0]}`,
        attempts,
        lastError,
      );
    }

    options.onRetry?.(attempt, attempts, lastError);
    await wait(backoffMs * attempt);
  }
}
