import { all, create, type BigNumber } from "mathjs";
import { formatUnits, parseUnits } from "viem";

export const DECIMAL_PLACES = 18;

const math = create(all, { number: "BigNumber", precision: 256 });

export function numberFrom(value: number | string | bigint | undefined | null): BigNumber {
  if (value === undefined || value === null || value === "") return math.bignumber(0);
  return math.bignumber(typeof value === "bigint" ? value.toString() : value);
}

export function decimalFrom(value: BigNumber): string {
  return value.toPrecision(DECIMAL_PLACES);
}

export function floor(num: number, digits: number = 0): number {
  const k = 10 ** digits;
  return Math.floor(k * num) / k;
}

export function round(num: number, digits: number = 0): number {
  const k = 10 ** digits;
  return Math.round(k * num) / k;
}

/**
 * number | string → UI amount (needs decimals), bigint → already atomic.
 * Goes through a decimal string, so 0.29 USDC is exactly 290000n (no float error).
 */
export function toAtomic(amount: number | string | bigint, decimals: number): bigint {
  if (typeof amount === "bigint") return amount;
  const str =
    typeof amount === "number"
      ? amount.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 })
      : amount;
  return parseUnits(str, decimals);
}

export function fromAtomic(amount: bigint, decimals: number): number {
  return Number(formatUnits(amount, decimals));
}

/** x × bps / 10_000, rounded up */
export function mulBpsCeil(x: bigint, bps: bigint): bigint {
  return (x * bps + 9_999n) / 10_000n;
}
