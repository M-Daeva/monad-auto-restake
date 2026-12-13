// Wires helpers for a provider.
import type { Address } from "viem";
import { getTokenAddressSet, type AppToken } from "../config";
import type { Provider } from "../provider";
import { ChainHelpers } from "./chain";
import { MinterHelpers } from "./minter";
import { DeployHelpers, OracleHelpers } from "./oracle";

export * from "./base";
export * from "./chain";
export * from "./create2";
export * from "./minter";
export * from "./oracle";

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

/** App + the Oracle/Minter helpers (test setup deploys them on anvil). */
export interface ContractsApp extends App {
  deploy: DeployHelpers;
  oracle: OracleHelpers;
  minter?: MinterHelpers;
}

export function getHelperSet(provider: Provider): App;
export function getHelperSet(provider: Provider, addresses: ContractAddresses): ContractsApp;
export function getHelperSet(
  provider: Provider,
  addresses?: ContractAddresses,
): App | ContractsApp {
  const base = {
    provider,
    chain: new ChainHelpers(provider),
    token: getTokenAddressSet(provider.network),
  };
  if (!addresses) return base;
  return {
    ...base,
    deploy: new DeployHelpers(provider),
    oracle: new OracleHelpers(provider, addresses.oracle),
    ...(addresses.minter ? { minter: new MinterHelpers(provider, addresses.minter) } : {}),
  };
}
