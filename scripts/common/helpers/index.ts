// Wires helpers for a provider.
import type { Address } from "viem";
import { getTokenAddressSet, type AppToken } from "../config";
import type { Provider } from "../provider";
import { ChainHelpers } from "./chain";

export * from "./base";
export * from "./chain";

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
