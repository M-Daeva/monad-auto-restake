import type { Address, Hex } from "viem";

export interface DeployOracleArgs {
  admin: Address;
  worker: Address;
  /** CREATE2 salt; same salt + args → same address on every chain */
  salt?: Hex;
}

export interface UpdateConfigArgs {
  /** undefined = keep */
  worker?: Address;
}

export interface UpdateRecordArgs {
  data: string;
}

export interface TransferAdminArgs {
  newAdmin: Address;
}

export interface UpgradeArgs {
  implementation: Address;
  /** Calldata for the new version's reinitializer, if any */
  data?: Hex;
}

export interface OracleConfig {
  admin: Address;
  worker: Address;
}

export interface OracleRecord {
  data: string;
  ts: bigint;
}
