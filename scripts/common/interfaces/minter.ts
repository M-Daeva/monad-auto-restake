import type { Address, Hex } from "viem";
// TransferAdminArgs / UpgradeArgs are shape-identical to the Oracle's — shared.
import type { TransferAdminArgs, UpgradeArgs } from "./oracle";

export type { TransferAdminArgs, UpgradeArgs };

/** Minter mode: only whitelisted minters can mint (IDO flow: the vesting contract) */
export const MODE_MINTER = 1 as const;

/** Faucet mode: anyone can claim `claimableAmount` per `claimCooldown` */
export const MODE_FAUCET = 2 as const;

export interface DeployMinterArgs {
  admin: Address;
  /** false = permissionless token creation; true + empty whitelist = nobody (docs 05 §2.1) */
  whitelistEnabled?: boolean;
  /** who can create tokens (if enabled) */
  whitelist?: Address[];
  /** CREATE2 salts; defaults = docs/09 §4 (same addresses as DeployMinter.s.sol) */
  tokenImplSalt?: Hex;
  implSalt?: Hex;
  proxySalt?: Hex;
}

/** Mirrors UpdateConfigParams: the setX flags tell which values to apply */
export interface MinterUpdateConfigArgs {
  setWhitelist?: boolean;
  whitelistEnabled?: boolean;
  whitelist?: Address[];
  setPaused?: boolean;
  paused?: boolean;
}

export interface CreateTokenArgs {
  name: string;
  symbol: string;
  mode: number; // MODE_MINTER | MODE_FAUCET
  minterWhitelist?: Address[]; // MODE_MINTER — who can mint
  claimableAmount?: bigint; // MODE_FAUCET
  claimCooldown?: bigint; // MODE_FAUCET, seconds
  maxSupply?: bigint; // 0 = unlimited
}

export interface UpdateTokenConfigArgs {
  token: Address;
  setOwner?: boolean;
  owner?: Address;
  setMode?: boolean;
  mode?: number;
  minterWhitelist?: Address[];
  claimableAmount?: bigint;
  claimCooldown?: bigint;
  setMaxSupply?: boolean;
  maxSupply?: bigint;
}

export interface MintArgs {
  token: Address;
  amount: bigint;
  /** undefined = the minter itself */
  recipient?: Address;
}

export interface ClaimArgs {
  token: Address;
  /** undefined = the claimer */
  recipient?: Address;
}

export interface SetTokenImplementationArgs {
  implementation: Address;
}

export interface MinterConfig {
  whitelistEnabled: boolean;
  paused: boolean;
  whitelist: Address[];
}

export interface TokenConfig {
  owner: Address;
  mode: number;
  isImmutable: boolean;
  claimableAmount: bigint;
  claimCooldown: bigint;
  initialized: boolean;
  minterWhitelist: Address[];
}

export interface RotationState {
  admin: Address;
  rotationExpirationDate: bigint;
  pendingAdmin: Address;
}
