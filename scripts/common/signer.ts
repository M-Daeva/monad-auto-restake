import { isAddress, type Address, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/**
 * The only signer abstraction the rest of the code knows about: a viem LocalAccount
 * (address + signTransaction + signMessage + signTypedData).
 * - dev / testnet: privateKeyToAccount, encrypted keystore files
 * - production: external signers — Safe multisig / hardware wallet (`forge script --ledger`)
 * - frontend:   browser wallets can't sign raw txs (no eth_signTransaction) — build a
 *               ResultType.Request / EncodedUnsigned on the backend and let the wallet send it.
 */
export type TxSigner = LocalAccount;

/**
 * An account that acts in a tx (sender / executor).
 * A bare Address means "this key signs elsewhere" (e.g. the user's wallet).
 */
export type Actor = TxSigner | Address;

function isBareAddress(actor: Actor): actor is Address {
  return typeof actor === "string";
}

export function actorAddress(actor: Actor): Address {
  return isBareAddress(actor) ? actor : actor.address;
}

/** undefined for a bare Address */
export function actorSigner(actor: Actor | undefined): TxSigner | undefined {
  return !actor || isBareAddress(actor) ? undefined : actor;
}

export function fromPrivateKey(privateKey: Hex): TxSigner {
  return privateKeyToAccount(privateKey);
}

export function assertAddress(value: string, label = "address"): Address {
  if (!isAddress(value)) throw new Error(`Invalid ${label}: ${value}`);
  return value;
}

export class MissingSignerError extends Error {
  constructor(public readonly address: Address) {
    super(`No signer available for ${address}: pass it as sender/executor or use an EncodedUnsigned result`);
    this.name = "MissingSignerError";
  }
}
