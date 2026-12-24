// keeper-submit.test.ts — the compound submit retry wrapper (D17 requirement:
// compound txs can fail due to an unhealthy RPC or transient errors — retry
// those; never retry deterministic on-chain failures).
import { describe, expect, it, vi } from "vitest";
import { BaseError, type Hex, type TransactionReceipt } from "viem";
import { FeeCapExceededError, TxRevertedError } from "../common";
import {
  findTxHash,
  isNoRetryError,
  SubmitExhaustedError,
  submitWithRetry,
} from "../backend/keeper/submit";

const receipt = (hash: string) => ({ transactionHash: hash } as unknown as TransactionReceipt);

describe("submitWithRetry", () => {
  it("returns the receipt on the first attempt", async () => {
    const send = vi.fn(async () => receipt("0x" + "aa".repeat(32)));
    const out = await submitWithRetry(send, { attempts: 3, backoffMs: 0 });
    expect(out.transactionHash).toBe("0x" + "aa".repeat(32));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries transient errors with backoff and succeeds", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP request failed: timeout"))
      .mockRejectedValueOnce(new Error("429 Too Many Requests"))
      .mockResolvedValueOnce(receipt("0x" + "bb".repeat(32)));
    const onRetry = vi.fn();

    const out = await submitWithRetry(send, { attempts: 3, backoffMs: 0, onRetry });
    expect(out.transactionHash).toBe("0x" + "bb".repeat(32));
    expect(send).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("gives up after the attempt budget with SubmitExhaustedError", async () => {
    const send = vi.fn(async () => {
      throw new Error("RPC down");
    });
    await expect(submitWithRetry(send, { attempts: 2, backoffMs: 0 })).rejects.toThrow(
      SubmitExhaustedError,
    );
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("never retries an on-chain revert (deterministic — retrying wastes gas)", async () => {
    const send = vi.fn(async () => {
      throw new TxRevertedError("tx reverted on-chain");
    });
    await expect(submitWithRetry(send, { attempts: 3, backoffMs: 0 })).rejects.toThrow(
      TxRevertedError,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never retries a fee-cap violation", async () => {
    const send = vi.fn(async () => {
      throw new FeeCapExceededError(10n, 5n);
    });
    await expect(submitWithRetry(send, { attempts: 3, backoffMs: 0 })).rejects.toThrow(
      FeeCapExceededError,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a custom noRetry classifier wins over the default", async () => {
    const send = vi.fn(async () => {
      throw new Error("classified as fatal");
    });
    await expect(
      submitWithRetry(send, { attempts: 3, backoffMs: 0, noRetry: () => true }),
    ).rejects.toThrow("classified as fatal");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("re-waits for an already-broadcast tx instead of resubmitting (receipt timeout)", async () => {
    // viem sets the tx hash ON the error when the broadcast succeeded but
    // the receipt wait failed (TransactionReceiptNotFoundError) — findTxHash
    // digs it out via BaseError.walk
    const hash = ("0x" + "cc".repeat(32)) as Hex;
    const send = vi.fn(async () => {
      const error = new BaseError("TransactionReceiptNotFoundError") as BaseError & { hash: Hex };
      error.hash = hash;
      throw error;
    });
    const waitForHash = vi.fn(async () => receipt(hash));

    const out = await submitWithRetry(send, { attempts: 3, backoffMs: 0, waitForHash });
    expect(out.transactionHash).toBe(hash);
    expect(send).toHaveBeenCalledTimes(1); // never resubmitted
    expect(waitForHash).toHaveBeenCalledWith(hash);
  });
});

describe("classification helpers", () => {
  it("isNoRetryError accepts reverts and fee caps only", () => {
    expect(isNoRetryError(new TxRevertedError("x"))).toBe(true);
    expect(isNoRetryError(new FeeCapExceededError(1n, 2n))).toBe(true);
    expect(isNoRetryError(new Error("network"))).toBe(false);
  });

  it("findTxHash returns null for hash-less errors", () => {
    expect(findTxHash(new Error("nope"))).toBeNull();
  });
});
