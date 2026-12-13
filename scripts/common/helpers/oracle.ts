import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { CREATE2_FACTORY, ERC1967_IMPLEMENTATION_SLOT } from "../config";
import type {
  DeployMinterArgs,
  DeployOracleArgs,
  OracleConfig,
  OracleRecord,
  TransferAdminArgs,
  UpdateConfigArgs,
  UpdateRecordArgs,
  UpgradeArgs,
} from "../interfaces";
import type { Provider } from "../provider";
import { erc1967ProxyBytecode, oracleAbi, oracleBytecode } from "../schema/abi";
import type { TxSettings } from "../tx";
import { logAndReturn } from "../utils";
import { ContractHelpers, TxHelpers } from "./base";
import { create2 } from "./create2";
import { getMinterDeployment } from "./minter";

export class OracleHelpers extends ContractHelpers<typeof oracleAbi> {
  constructor(provider: Provider, address: Address) {
    super(provider, address, oracleAbi);
  }

  // === admin ===

  async tryUpdateConfig<const S extends TxSettings = {}>(args: UpdateConfigArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: oracleAbi,
      functionName: "updateConfig",
      args: [{ worker: args.worker ?? zeroAddress }],
    });
    return this.sendCall(data, settings);
  }

  /** Step 1 of 2: the new admin must call tryAcceptAdmin */
  async tryTransferAdmin<const S extends TxSettings = {}>(args: TransferAdminArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: oracleAbi,
      functionName: "transferOwnership",
      args: [args.newAdmin],
    });
    return this.sendCall(data, settings);
  }

  async tryAcceptAdmin<const S extends TxSettings = {}>(settings?: S) {
    const data = encodeFunctionData({ abi: oracleAbi, functionName: "acceptOwnership" });
    return this.sendCall(data, settings);
  }

  async tryUpgrade<const S extends TxSettings = {}>(args: UpgradeArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: oracleAbi,
      functionName: "upgradeToAndCall",
      args: [args.implementation, args.data ?? "0x"],
    });
    return this.sendCall(data, settings);
  }

  // === worker ===

  async tryUpdateRecord<const S extends TxSettings = {}>(args: UpdateRecordArgs, settings?: S) {
    const data = encodeFunctionData({
      abi: oracleAbi,
      functionName: "updateRecord",
      args: [args.data],
    });
    return this.sendCall(data, settings);
  }

  // === queries ===

  async queryConfig(isDisplayed = false): Promise<OracleConfig> {
    const res = await this.read("config");
    return logAndReturn({ admin: res.admin, worker: res.worker }, isDisplayed);
  }

  async queryRecord(isDisplayed = false): Promise<OracleRecord> {
    const res = await this.read("record");
    return logAndReturn({ data: res.data, ts: res.ts }, isDisplayed);
  }

  async queryPendingAdmin(isDisplayed = false): Promise<Address> {
    return logAndReturn(await this.read("pendingOwner"), isDisplayed);
  }

  async queryVersion(isDisplayed = false): Promise<string> {
    return logAndReturn(await this.read("version"), isDisplayed);
  }

  async queryImplementation(isDisplayed = false): Promise<Address> {
    const slot = await this.provider.client.getStorageAt({
      address: this.address,
      slot: ERC1967_IMPLEMENTATION_SLOT,
    });
    return logAndReturn(`0x${(slot ?? zeroHash).slice(-40)}` as Address, isDisplayed);
  }

  private read<F extends "config" | "record" | "pendingOwner" | "version">(functionName: F) {
    return this.provider.client.readContract({
      address: this.address,
      abi: oracleAbi,
      functionName,
    });
  }
}

// ---------------------------------------------------------------------------
// Deployment through the CREATE2 factory (same addresses as Deploy.s.sol with the same salt).
// Production deploys usually go through `forge script ... --ledger`; this is for tests,
// devnets and scripted environments.
// ---------------------------------------------------------------------------

export function getOracleDeployment({ admin, worker, salt = zeroHash }: DeployOracleArgs) {
  const implementation = create2(salt, oracleBytecode);
  const initData = encodeFunctionData({
    abi: oracleAbi,
    functionName: "initialize",
    args: [admin, worker],
  });
  const proxyInitCode = concatHex([
    erc1967ProxyBytecode,
    encodeAbiParameters(
      [{ type: "address" }, { type: "bytes" }],
      [implementation.address, initData]
    ),
  ]);
  const proxy = create2(salt, proxyInitCode);
  return { implementation, proxy };
}

export class DeployHelpers extends TxHelpers {
  /** Deploys `initCode` through the CREATE2 factory unless code already exists there */
  async deployCreate2(salt: Hex, initCode: Hex, settings?: TxSettings): Promise<Address> {
    const { address, data } = create2(salt, initCode);
    if (await this.provider.client.getCode({ address })) return address;

    await this.send({ to: CREATE2_FACTORY, data }, { ...settings, resultType: undefined });
    if (!(await this.provider.client.getCode({ address }))) {
      throw new Error(`CREATE2 deployment to ${address} failed`);
    }
    return address;
  }

  /** Implementation + proxy; returns the proxy address (the one the app talks to) */
  async deployOracle(args: DeployOracleArgs, settings?: TxSettings) {
    const { implementation, proxy } = getOracleDeployment(args);
    const salt = args.salt ?? zeroHash;

    await this.deployCreate2(salt, implementation.initCode, settings);
    await this.deployCreate2(salt, proxy.initCode, settings);

    return { implementation: implementation.address, proxy: proxy.address };
  }

  /** IdoToken template + Minter implementation + proxy (docs/09 §4 salts) */
  async deployMinter(args: DeployMinterArgs, settings?: TxSettings) {
    const { tokenImplementation, implementation, proxy } = getMinterDeployment(args);

    await this.deployCreate2(tokenImplementation.salt, tokenImplementation.initCode, settings);
    await this.deployCreate2(implementation.salt, implementation.initCode, settings);
    await this.deployCreate2(proxy.salt, proxy.initCode, settings);

    return {
      tokenImplementation: tokenImplementation.address,
      implementation: implementation.address,
      proxy: proxy.address,
    };
  }
}
