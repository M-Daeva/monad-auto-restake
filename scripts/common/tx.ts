// One pipeline for every network: build → estimate → fees → nonce → sign → send.
import {
  BaseError,
  decodeErrorResult,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
  type Abi,
  type Address,
  type Hex,
  type TransactionReceipt,
  type TransactionSerializableEIP1559,
} from "viem";
import type { Provider } from "./provider";
import { actorAddress, actorSigner, MissingSignerError, type Actor } from "./signer";
import { logAndReturn, mulBpsCeil } from "./utils";

export enum ResultType {
  /** { to, data, value } — e.g. to batch through a Safe / multicall */
  Call,
  /** Full unsigned EIP-1559 request (gas, fees, nonce filled) */
  Request,
  /** RLP-serialized unsigned tx, for a signer elsewhere (requires executor) */
  EncodedUnsigned,
  /** RLP-serialized signed tx, not broadcast */
  EncodedSigned,
  /** Signed, sent, receipt awaited */
  BroadcastedTx,
}

export interface Call {
  /** undefined = contract creation */
  to?: Address;
  data: Hex;
  value?: bigint;
}

export type TxRequest = TransactionSerializableEIP1559 & {
  type: "eip1559";
  chainId: number;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
};

type BaseTxSettings = {
  /** Fixed gas limit: skips estimation. On Monad prefer it for constant-cost calls. */
  gas?: bigint;
  nonce?: number;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  /** Overrides NETWORK_CONFIG gasMarginBps */
  gasMarginBps?: bigint;
  /** Overrides NETWORK_CONFIG maxFeePerGasCap */
  maxFeePerGasCap?: bigint;
  confirmations?: number;
  isDisplayed?: boolean;
};

type TxSettingsWithoutExecutor = BaseTxSettings & {
  resultType?: Exclude<ResultType, ResultType.EncodedUnsigned>;
  /** Acts as sender for this call only (overrides withSender) */
  executor?: Actor;
};

type TxSettingsWithExecutor = BaseTxSettings & {
  resultType: ResultType.EncodedUnsigned;
  /** Who will sign the encoded tx; usually the user's Address */
  executor: Actor;
};

export type TxSettings = TxSettingsWithoutExecutor | TxSettingsWithExecutor;

/** Result type follows settings.resultType (default: receipt) */
export type TxResultOf<S> = S extends { resultType: infer R }
  ? R extends ResultType.Call
    ? Call
    : R extends ResultType.Request
      ? TxRequest
      : R extends ResultType.EncodedUnsigned | ResultType.EncodedSigned
        ? Hex
        : TransactionReceipt
  : TransactionReceipt;

export interface TxContext {
  /** Default actor of the calling helper (withSender) */
  sender?: Actor;
  /** Used to decode custom errors on revert */
  abi?: Abi;
}

export class TxRevertedError extends Error {
  constructor(
    message: string,
    public readonly errorName?: string,
    public readonly args?: readonly unknown[],
    public readonly hash?: Hex
  ) {
    super(message);
    this.name = "TxRevertedError";
  }
}

export class FeeCapExceededError extends Error {
  constructor(maxFeePerGas: bigint, cap: bigint) {
    super(`maxFeePerGas ${maxFeePerGas} exceeds cap ${cap}: network fees spiked, not sending`);
    this.name = "FeeCapExceededError";
  }
}

/**
 * Sender priority: settings.executor → context.sender (helper's withSender) → provider.signer.
 * Anything set in settings (gas, fees, nonce) is used as is; anything missing is fetched.
 */
export async function handleTx<const S extends TxSettings = {}>(
  provider: Provider,
  call: Call,
  settings?: S,
  context: TxContext = {}
): Promise<TxResultOf<S>> {
  type R = TxResultOf<S>;
  const s: TxSettings = settings ?? {};
  const { resultType = ResultType.BroadcastedTx, isDisplayed = false } = s;

  if (resultType === ResultType.Call) return logAndReturn(call, isDisplayed) as R;

  const actor = s.executor ?? context.sender ?? provider.signer;
  const from = actorAddress(actor);
  const value = call.value ?? 0n;

  const [gas, fees] = await Promise.all([
    s.gas ?? estimateGas(provider, from, call, s, context.abi),
    getFees(provider, s),
  ]);

  // Only a tx we broadcast ourselves may advance the local nonce counter
  const isBroadcast = resultType === ResultType.BroadcastedTx;
  const fetchCount = () =>
    provider.client.getTransactionCount({ address: from, blockTag: "pending" });
  const nonce =
    s.nonce ?? (isBroadcast ? await provider.nonces.reserve(from, fetchCount) : await fetchCount());

  const request: TxRequest = {
    type: "eip1559",
    chainId: provider.chain.id,
    nonce,
    to: call.to,
    data: call.data,
    value,
    gas,
    ...fees,
  };

  try {
    if (resultType === ResultType.Request) return logAndReturn(request, isDisplayed) as R;
    if (resultType === ResultType.EncodedUnsigned) {
      return logAndReturn(serializeTransaction(request), isDisplayed) as R;
    }

    const signer = actorSigner(actor);
    if (!signer) throw new MissingSignerError(from);

    const signed = await signer.signTransaction(request);
    await assertSignedMatches(request, signed, from);

    if (resultType === ResultType.EncodedSigned) return logAndReturn(signed, isDisplayed) as R;

    const hash = await provider.client.sendRawTransaction({ serializedTransaction: signed });
    const receipt = await provider.client.waitForTransactionReceipt({
      hash,
      confirmations: s.confirmations ?? provider.config.confirmations,
    });

    if (receipt.status === "reverted") {
      // Monad charges the full gas limit even for reverted txs
      throw new TxRevertedError(`tx ${hash} reverted on-chain`, undefined, undefined, hash);
    }

    return logAndReturn(receipt, isDisplayed) as R;
  } catch (error) {
    // the nonce may not have been used: re-sync from chain next time
    if (isBroadcast && s.nonce === undefined) provider.nonces.reset(from);
    throw error;
  }
}

async function estimateGas(
  provider: Provider,
  from: Address,
  call: Call,
  s: TxSettings,
  abi?: Abi
): Promise<bigint> {
  try {
    const estimate = await provider.client.estimateGas({
      account: from,
      to: call.to,
      data: call.data,
      value: call.value,
    });
    return mulBpsCeil(estimate, s.gasMarginBps ?? provider.config.gasMarginBps);
  } catch (error) {
    throw await toRevertError(provider, from, call, error, abi);
  }
}

async function getFees(
  provider: Provider,
  s: TxSettings
): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  let { maxFeePerGas, maxPriorityFeePerGas } = s;

  if (maxFeePerGas === undefined || maxPriorityFeePerGas === undefined) {
    // viem: maxFee = baseFee × 1.2 + priority
    const estimated = await provider.client.estimateFeesPerGas();
    maxPriorityFeePerGas ??=
      provider.config.maxPriorityFeePerGas ?? estimated.maxPriorityFeePerGas;
    maxFeePerGas ??= estimated.maxFeePerGas - estimated.maxPriorityFeePerGas + maxPriorityFeePerGas;
  }

  const cap = s.maxFeePerGasCap ?? provider.config.maxFeePerGasCap;
  if (maxFeePerGas > cap) throw new FeeCapExceededError(maxFeePerGas, cap);
  if (maxPriorityFeePerGas > maxFeePerGas) maxPriorityFeePerGas = maxFeePerGas;

  return { maxFeePerGas, maxPriorityFeePerGas };
}

/** Re-runs the call to get the revert data and decodes it with the contract ABI */
async function toRevertError(
  provider: Provider,
  from: Address,
  call: Call,
  original: unknown,
  abi?: Abi
): Promise<Error> {
  let data: Hex | undefined;
  try {
    await provider.client.call({ account: from, to: call.to, data: call.data, value: call.value });
  } catch (error) {
    data = findRevertData(error);
  }
  data ??= findRevertData(original);
  if (!data || data === "0x") return original as Error;

  try {
    const { errorName, args } = decodeErrorResult({ abi: abi ?? [], data });
    const argList = (args ?? []).map(String).join(", ");
    return new TxRevertedError(`reverted: ${errorName}(${argList})`, errorName, args);
  } catch {
    return new TxRevertedError(`reverted with unknown error data ${data}`);
  }
}

function findRevertData(error: unknown): Hex | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const found = error.walk(
    (e) => typeof (e as { data?: unknown }).data === "string" && /^0x/.test((e as any).data)
  ) as { data?: Hex } | null;
  return found?.data;
}

/**
 * A remote signer must return exactly the tx we asked for, signed by the expected key.
 * Guards against a compromised / buggy signer swapping fields.
 */
async function assertSignedMatches(request: TxRequest, signed: Hex, from: Address) {
  const tx = parseTransaction(signed);
  const same =
    tx.type === "eip1559" &&
    tx.chainId === request.chainId &&
    tx.nonce === request.nonce &&
    (tx.to ?? undefined)?.toLowerCase() === request.to?.toLowerCase() &&
    (tx.data ?? "0x") === (request.data ?? "0x") &&
    (tx.value ?? 0n) === (request.value ?? 0n) &&
    tx.gas === request.gas &&
    tx.maxFeePerGas === request.maxFeePerGas &&
    tx.maxPriorityFeePerGas === request.maxPriorityFeePerGas;
  if (!same) throw new Error("Signer returned a different transaction than requested");

  const recovered = await recoverTransactionAddress({ serializedTransaction: signed as any });
  if (recovered.toLowerCase() !== from.toLowerCase()) {
    throw new Error(`Signature is from ${recovered}, expected ${from}`);
  }
}
