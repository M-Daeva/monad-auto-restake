// Pure data + derivation helpers: no imports from app-user / app (avoids import cycles).
import { keccak256, toHex, type PrivateKeyAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AppToken } from "../../common";

// ---------------------------------------------------------------------------
// Balances (UI units)
// ---------------------------------------------------------------------------

export const INITIAL_NATIVE_BALANCE = 1_000;
export const INITIAL_TOKEN_BALANCE = 1_000_000;

// ---------------------------------------------------------------------------
// Deterministic accounts: privateKey = keccak256("evm-wallet-<seed>")
// ---------------------------------------------------------------------------

// 103-109 are reserved for other privileged addresses
export const SEED = {
  ADMIN: 100,
  DEPLOYER: 101,
  WORKER: 102,
  FIRST_USER: 110,
  MAX: 999,
} as const;

const accountCache = new Map<number, PrivateKeyAccount>();

export function getTestAccount(seed: number): PrivateKeyAccount {
  if (!Number.isInteger(seed) || seed < 0 || seed > SEED.MAX) {
    throw new Error(`Test account seed must be an integer in 0..${SEED.MAX}, got ${seed}`);
  }

  let account = accountCache.get(seed);
  if (!account) {
    account = privateKeyToAccount(keccak256(toHex(`evm-wallet-${seed}`)));
    accountCache.set(seed, account);
  }
  return account;
}

// ---------------------------------------------------------------------------
// Prices (mock local USD prices)
// ---------------------------------------------------------------------------

// Record<AppToken, …> makes the compiler flag every missing token.
export const TOKEN_AND_PRICE_LIST: Record<AppToken, number> = {
  [AppToken.WNATIVE]: 3,
  [AppToken.USDC]: 1,
  [AppToken.USDT]: 1,
  [AppToken.WETH]: 3_300,
  [AppToken.WBTC]: 100_000,
};

export function getPriceByAppTokenLocal(appToken: AppToken): number {
  const price = TOKEN_AND_PRICE_LIST[appToken];
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`${appToken} has no mock local price`);
  }
  return price;
}
