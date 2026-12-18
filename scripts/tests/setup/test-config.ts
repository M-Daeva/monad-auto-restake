// Pure data + derivation helpers.
import { keccak256, toHex, type PrivateKeyAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// Deterministic accounts: privateKey = keccak256("evm-wallet-<seed>")
export const SEED = {
  ADMIN: 100,
  DEPLOYER: 101,
  WORKER: 102,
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
