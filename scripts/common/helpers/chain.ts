// Generic (non-contract-specific) chain actions: native coin + ERC20.
import {
  encodeFunctionData,
  erc20Abi,
  maxUint256,
  type Address,
  type Hash,
  type TransactionReceipt,
} from "viem";
import { AppToken, getTokenAddress } from "../config";
import type { QuerySettings } from "../interfaces";
import { mockWethAbi } from "../schema/abi";
import type { TxSettings } from "../tx";
import { fromAtomic, logAndReturn, toAtomic } from "../utils";
import { TxHelpers } from "./base";

const NATIVE_DECIMALS = 18;

/** Token = AppToken of the current network, or any ERC20 address */
export type TokenRef = AppToken | Address;

export class ChainHelpers extends TxHelpers {
  tokenAddress(token: TokenRef): Address {
    return token.startsWith("0x")
      ? (token as Address)
      : getTokenAddress(this.provider.network, token as AppToken);
  }

  // === native coin ===

  /** amount: number = UI units (1.5 MON), bigint = wei */
  async transferNative<const S extends TxSettings = {}>(
    amount: number | bigint,
    to: Address,
    settings?: S
  ) {
    return this.send({ to, data: "0x", value: toAtomic(amount, NATIVE_DECIMALS) }, settings);
  }

  async getBalance(owner: Address, { isAtomic = true, isDisplayed }: QuerySettings = {}) {
    const balance = await this.provider.client.getBalance({ address: owner });
    return logAndReturn(isAtomic ? balance : fromAtomic(balance, NATIVE_DECIMALS), isDisplayed);
  }

  // === ERC20 ===

  async getDecimals(token: TokenRef): Promise<number> {
    return this.provider.client.readContract({
      address: this.tokenAddress(token),
      abi: erc20Abi,
      functionName: "decimals",
    });
  }

  async getTokenBalance(
    owner: Address,
    token: TokenRef,
    { isAtomic = true, isDisplayed }: QuerySettings = {}
  ): Promise<bigint | number> {
    const address = this.tokenAddress(token);
    const balance = await this.provider.client.readContract({
      address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
    });
    return logAndReturn(
      isAtomic ? balance : fromAtomic(balance, await this.getDecimals(address)),
      isDisplayed
    );
  }

  async getAllowance(owner: Address, token: TokenRef, spender: Address): Promise<bigint> {
    return this.provider.client.readContract({
      address: this.tokenAddress(token),
      abi: erc20Abi,
      functionName: "allowance",
      args: [owner, spender],
    });
  }

  /** amount: number = UI units, bigint = atomic. Sender = token owner. */
  async transferToken<const S extends TxSettings = {}>(
    amount: number | bigint,
    token: TokenRef,
    to: Address,
    settings?: S
  ) {
    const address = this.tokenAddress(token);
    const data = encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [to, await this.toTokenAtomic(amount, address)],
    });
    return this.send({ to: address, data }, settings, erc20Abi);
  }

  /** Approve exact amounts: unlimited approvals are the #1 drain vector */
  async approveToken<const S extends TxSettings = {}>(
    amount: number | bigint,
    token: TokenRef,
    spender: Address,
    settings?: S
  ) {
    const address = this.tokenAddress(token);
    const atomic = await this.toTokenAtomic(amount, address);
    if (atomic === maxUint256) {
      console.warn(`⚠ unlimited approval of ${address} to ${spender}`);
    }
    const data = encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, atomic],
    });
    return this.send({ to: address, data }, settings, erc20Abi);
  }

  async revokeApproval<const S extends TxSettings = {}>(
    token: TokenRef,
    spender: Address,
    settings?: S
  ) {
    return this.approveToken(0n, token, spender, settings);
  }

  // === wrapped native (WMON / WETH) ===

  async wrapNative<const S extends TxSettings = {}>(amount: number | bigint, settings?: S) {
    const data = encodeFunctionData({ abi: mockWethAbi, functionName: "deposit" });
    return this.send(
      { to: this.tokenAddress(AppToken.WNATIVE), data, value: toAtomic(amount, NATIVE_DECIMALS) },
      settings
    );
  }

  /** No amount → unwrap the whole balance */
  async unwrapNative<const S extends TxSettings = {}>(amount?: number | bigint, settings?: S) {
    const wnative = this.tokenAddress(AppToken.WNATIVE);
    const atomic =
      amount !== undefined
        ? toAtomic(amount, NATIVE_DECIMALS)
        : ((await this.getTokenBalance(this.senderAddress(settings), wnative)) as bigint);
    if (atomic <= 0n) throw new Error("Nothing to unwrap");

    const data = encodeFunctionData({ abi: mockWethAbi, functionName: "withdraw", args: [atomic] });
    return this.send({ to: wnative, data }, settings, mockWethAbi);
  }

  // === misc ===

  async getReceipt(hash: Hash, isDisplayed = false): Promise<TransactionReceipt> {
    return logAndReturn(await this.provider.client.getTransactionReceipt({ hash }), isDisplayed);
  }

  /** Reads symbol + decimals of every configured token (config sanity check) */
  async checkToken(token: AppToken, expectedDecimals: number) {
    const address = this.tokenAddress(token);
    const [symbol, decimals] = await Promise.all([
      this.provider.client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
      this.getDecimals(address),
    ]);
    return { token, address, symbol, decimals, ok: decimals === expectedDecimals };
  }

  private async toTokenAtomic(amount: number | bigint, token: Address): Promise<bigint> {
    return typeof amount === "bigint" ? amount : toAtomic(amount, await this.getDecimals(token));
  }
}
