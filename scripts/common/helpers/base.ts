// Base classes for every helper.
import type { Abi, Address } from "viem";
import type { Provider } from "../provider";
import { actorAddress, type Actor } from "../signer";
import { handleTx, type Call, type TxResultOf, type TxSettings } from "../tx";

/** Base for every helper that sends txs. */
export abstract class TxHelpers {
  /** Default authority (admin / worker / user). An Address = signs elsewhere. */
  protected sender: Actor;

  constructor(readonly provider: Provider) {
    this.sender = provider.signer;
  }

  /** Returns a copy acting as `sender`; the original is untouched. */
  withSender(sender: Actor): this {
    const clone = Object.create(Object.getPrototypeOf(this)) as this;
    return Object.assign(clone, this, { sender });
  }

  /** Authority for one call: settings.executor wins over withSender / default. */
  protected senderAddress(settings?: TxSettings): Address {
    return actorAddress(settings?.executor ?? this.sender);
  }

  protected send<const S extends TxSettings = {}>(
    call: Call,
    settings?: S,
    abi?: Abi
  ): Promise<TxResultOf<S>> {
    return handleTx(this.provider, call, settings, { sender: this.sender, abi });
  }
}

/** Base for contract helpers. */
export abstract class ContractHelpers<TAbi extends Abi> extends TxHelpers {
  constructor(
    provider: Provider,
    readonly address: Address,
    readonly abi: TAbi
  ) {
    super(provider);
  }

  protected sendCall<const S extends TxSettings = {}>(
    data: Call["data"],
    settings?: S,
    value?: bigint
  ): Promise<TxResultOf<S>> {
    return this.send({ to: this.address, data, value }, settings, this.abi);
  }
}
