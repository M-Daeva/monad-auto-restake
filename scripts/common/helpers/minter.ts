import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getContractAddress,
  keccak256,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
} from "viem";
import { ERC1967_IMPLEMENTATION_SLOT } from "../config";
import type {
  ClaimArgs,
  CreateTokenArgs,
  DeployMinterArgs,
  MintArgs,
  MinterConfig,
  MinterUpdateConfigArgs,
  RotationState,
  SetTokenImplementationArgs,
  TokenConfig,
  TransferAdminArgs,
  UpdateTokenConfigArgs,
  UpgradeArgs,
} from "../interfaces";
import type { Provider } from "../provider";
import {
  erc1967ProxyBytecode,
  idoTokenBytecode,
  minterAbi,
  minterBytecode,
} from "../schema/abi";
import type { TxSettings } from "../tx";
import { logAndReturn } from "../utils";
import { ContractHelpers } from "./base";
import { create2 } from "./create2";

/** EIP-1167 minimal-proxy clone code: PUSH20 the template in between (docs 05 §5) */
const EIP1167_CLONE_PREFIX = "0x3d602d80600a3d3981f3363d3d373d3d3d363d73" as const;
const EIP1167_CLONE_SUFFIX = "0x5af43d82803e903d91602b57fd5bf3" as const;

export class MinterHelpers extends ContractHelpers<typeof minterAbi> {
  constructor(provider: Provider, address: Address) {
    super(provider, address, minterAbi);
  }

  // === admin ===

  async tryUpdateConfig<const S extends TxSettings = {}>(args: MinterUpdateConfigArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: minterAbi,
      functionName: "updateConfig",
      args: [
        {
          setWhitelist: args.setWhitelist ?? false,
          whitelistEnabled: args.whitelistEnabled ?? false,
          whitelist: args.whitelist ?? [],
          setPaused: args.setPaused ?? false,
          paused: args.paused ?? false,
        },
      ],
    });
    return this.sendCall(data, settings);
  }

  /** Step 1 of 2 (7-day proposal window, D12): the new admin must call tryAcceptAdmin */
  async tryTransferAdmin<const S extends TxSettings = {}>(args: TransferAdminArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: minterAbi,
      functionName: "transferAdminOwnership",
      args: [args.newAdmin],
    });
    return this.sendCall(data, settings);
  }

  async tryAcceptAdmin<const S extends TxSettings = {}>(settings?: S) {
    const data = encodeFunctionData({ abi: minterAbi, functionName: "acceptAdminOwnership" });
    return this.sendCall(data, settings);
  }

  async trySetTokenImplementation<const S extends TxSettings = {}>(
    args: SetTokenImplementationArgs,
    settings?: S
  ) {
    const data = encodeFunctionData({
      abi: minterAbi,
      functionName: "setTokenImplementation",
      args: [args.implementation],
    });
    return this.sendCall(data, settings);
  }

  async tryUpgrade<const S extends TxSettings = {}>(args: UpgradeArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: minterAbi,
      functionName: "upgradeToAndCall",
      args: [args.implementation, args.data ?? "0x"],
    });
    return this.sendCall(data, settings);
  }

  // === token creator ===

  async tryCreateToken<const S extends TxSettings = {}>(args: CreateTokenArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: minterAbi,
      functionName: "createToken",
      args: [
        args.name,
        args.symbol,
        args.mode,
        args.minterWhitelist ?? [],
        args.claimableAmount ?? 0n,
        args.claimCooldown ?? 0n,
        args.maxSupply ?? 0n,
      ],
    });
    return this.sendCall(data, settings);
  }

  /** Owner only, before the 1st mint */
  async tryUpdateTokenConfig<const S extends TxSettings = {}>(
    args: UpdateTokenConfigArgs,
    settings?: S
  ) {
    const data = encodeFunctionData({
      abi: minterAbi,
      functionName: "updateTokenConfig",
      args: [
        args.token,
        {
          setOwner: args.setOwner ?? false,
          owner: args.owner ?? zeroAddress,
          setMode: args.setMode ?? false,
          mode: args.mode ?? 0,
          minterWhitelist: args.minterWhitelist ?? [],
          claimableAmount: args.claimableAmount ?? 0n,
          claimCooldown: args.claimCooldown ?? 0n,
          setMaxSupply: args.setMaxSupply ?? false,
          maxSupply: args.maxSupply ?? 0n,
        },
      ],
    });
    return this.sendCall(data, settings);
  }

  // === minters (Minter mode) ===

  async tryMint<const S extends TxSettings = {}>(args: MintArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: minterAbi,
      functionName: "mint",
      args: [args.token, args.amount, args.recipient ?? zeroAddress],
    });
    return this.sendCall(data, settings);
  }

  // === faucet users (Faucet mode) ===

  async tryClaim<const S extends TxSettings = {}>(args: ClaimArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: minterAbi,
      functionName: "claim",
      args: [args.token, args.recipient ?? zeroAddress],
    });
    return this.sendCall(data, settings);
  }

  // === queries ===

  async queryConfig(isDisplayed = false): Promise<MinterConfig> {
    const res = await this.provider.client.readContract({
      address: this.address,
      abi: minterAbi,
      functionName: "config",
    });
    return logAndReturn(
      {
        whitelistEnabled: res.whitelistEnabled,
        paused: res.paused,
        whitelist: [...res.whitelist],
      },
      isDisplayed
    );
  }

  async queryTokenConfig(token: Address, isDisplayed = false): Promise<TokenConfig> {
    const res = await this.provider.client.readContract({
      address: this.address,
      abi: minterAbi,
      functionName: "tokenConfig",
      args: [token],
    });
    return logAndReturn(
      {
        owner: res.owner,
        mode: res.mode,
        isImmutable: res.isImmutable,
        claimableAmount: res.claimableAmount,
        claimCooldown: res.claimCooldown,
        initialized: res.initialized,
        minterWhitelist: [...res.minterWhitelist],
      },
      isDisplayed
    );
  }

  async queryTokenOwner(token: Address, isDisplayed = false): Promise<Address> {
    return logAndReturn(
      await this.provider.client.readContract({
        address: this.address,
        abi: minterAbi,
        functionName: "tokenOwner",
        args: [token],
      }),
      isDisplayed
    );
  }

  async queryLastMintDate(user: Address, token: Address, isDisplayed = false): Promise<bigint> {
    return logAndReturn(
      await this.provider.client.readContract({
        address: this.address,
        abi: minterAbi,
        functionName: "lastMintDate",
        args: [user, token],
      }),
      isDisplayed
    );
  }

  async queryRotationState(isDisplayed = false): Promise<RotationState> {
    const res = await this.provider.client.readContract({
      address: this.address,
      abi: minterAbi,
      functionName: "rotationState",
    });
    return logAndReturn(
      {
        admin: res.admin,
        rotationExpirationDate: res.rotationExpirationDate,
        pendingAdmin: res.pendingAdmin,
      },
      isDisplayed
    );
  }

  async queryTokenImplementation(isDisplayed = false): Promise<Address> {
    return logAndReturn(
      await this.provider.client.readContract({
        address: this.address,
        abi: minterAbi,
        functionName: "tokenImplementation",
      }),
      isDisplayed
    );
  }

  async queryVersion(isDisplayed = false): Promise<string> {
    return logAndReturn(
      await this.provider.client.readContract({
        address: this.address,
        abi: minterAbi,
        functionName: "version",
      }),
      isDisplayed
    );
  }

  async queryImplementation(isDisplayed = false): Promise<Address> {
    const slot = await this.provider.client.getStorageAt({
      address: this.address,
      slot: ERC1967_IMPLEMENTATION_SLOT,
    });
    return logAndReturn(`0x${(slot ?? zeroHash).slice(-40)}` as Address, isDisplayed);
  }

  // === derived ===

  /**
   * The CREATE2 address a token will get for (creator, name, symbol) — the salt is
   * keccak256(abi.encode(creator, name, symbol)), so the same tuple gives the same token
   * address on both chains (docs 05 §6). Computed before the tx, not read back from it.
   */
  async getTokenAddress(creator: Address, name: string, symbol: string): Promise<Address> {
    const tokenImpl = await this.queryTokenImplementation();
    return getContractAddress({
      opcode: "CREATE2",
      from: this.address,
      salt: keccak256(
        encodeAbiParameters(
          [{ type: "address" }, { type: "string" }, { type: "string" }],
          [creator, name, symbol]
        )
      ),
      bytecode: concatHex([EIP1167_CLONE_PREFIX, tokenImpl, EIP1167_CLONE_SUFFIX]),
    });
  }
}

// ---------------------------------------------------------------------------
// Deployment through the CREATE2 factory (same addresses as DeployMinter.s.sol
// with the same salts — docs/09 §4).
// ---------------------------------------------------------------------------

export function getMinterDeployment({
  admin,
  whitelistEnabled = false,
  whitelist = [],
  tokenImplSalt = keccak256(toHex("ido.token.impl.v1")),
  implSalt = keccak256(toHex("ido.minter.impl.v1")),
  proxySalt = keccak256(toHex("ido.minter.v1")),
}: DeployMinterArgs) {
  const tokenImplementation = create2(tokenImplSalt, idoTokenBytecode);
  const implementation = create2(implSalt, minterBytecode);
  const initData = encodeFunctionData({
    abi: minterAbi,
    functionName: "initialize",
    args: [admin, whitelistEnabled, whitelist, tokenImplementation.address],
  });
  const proxyInitCode = concatHex([
    erc1967ProxyBytecode,
    encodeAbiParameters(
      [{ type: "address" }, { type: "bytes" }],
      [implementation.address, initData]
    ),
  ]);
  const proxy = create2(proxySalt, proxyInitCode);
  return { tokenImplementation, implementation, proxy };
}
