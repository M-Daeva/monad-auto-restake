// keeper/keys.ts — fleet key derivation shared by the keeper manager (pm2
// spawn env) and the server's /fund page (keeper addresses + the cold
// pre-funding queue). Keeper keys are HD-derived from a dedicated fleet
// mnemonic, viem path m/44'/60'/0'/0/<n> — the design note's derivation.
// Index 0 stays reserved for the admin everywhere (manager.ts nextKeyIndex).
import { mnemonicToAccount } from "viem/accounts";
import type { Address } from "viem";

/** the solonet dev mnemonic — its accounts are public dev keys (D4) */
export const HARDIHAT_MNEMONIC =
  "test test test test test test test test test test test junk";

/** The fleet address for HD key index n (viem default path m/44'/60'/0'/0/<n>). */
export function keeperAddress(mnemonic: string, keyIndex: number): Address {
  return mnemonicToAccount(mnemonic, { addressIndex: keyIndex }).address;
}

/** pm2 process name for a fleet key index. */
export function keeperName(prefix: string, index: number): string {
  return `${prefix}-${index}`;
}
