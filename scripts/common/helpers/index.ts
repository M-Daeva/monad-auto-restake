// Wires helpers for a provider.
import type { Address } from "viem";
import {
  CONTRACT,
  getContractAddress,
  getTokenAddressSet,
  type AppToken,
  type Network,
} from "../config";
import type { Provider } from "../provider";
import { ChainHelpers } from "./chain";

export * from "./base";
export * from "./chain";
export * from "./create2";

export interface ContractAddresses {
  oracle: Address;
  /** Optional: the Minter isn't deployed on every network yet */
  minter?: Address;
}

export interface App {
  provider: Provider;
  chain: ChainHelpers;
  token: Partial<Record<AppToken, Address>>;
}

export function getHelperSet(provider: Provider): App {
  return {
    provider,
    chain: new ChainHelpers(provider),
    token: getTokenAddressSet(provider.network),
  };
}
