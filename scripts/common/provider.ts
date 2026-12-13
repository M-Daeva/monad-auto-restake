import { createPublicClient, http, type Address, type Chain, type PublicClient, type Transport } from "viem";
import { NETWORK_CONFIG, type Network, type NetworkConfig } from "./config";
import type { TxSigner } from "./signer";

/**
 * Hands out nonces locally. Needed on Monad, where the `pending` tag behaves like
 * `latest` (no mempool view), and for concurrent sends from one key anywhere.
 * next = max(chain count, last handed out + 1); reset() after a failed send.
 */
export class NonceTracker {
  private next = new Map<string, number>();

  async reserve(address: Address, fetchChainCount: () => Promise<number>): Promise<number> {
    const chainCount = await fetchChainCount();
    // no await between read and write → safe for concurrent callers
    const key = address.toLowerCase();
    const nonce = Math.max(chainCount, this.next.get(key) ?? 0);
    this.next.set(key, nonce + 1);
    return nonce;
  }

  reset(address: Address): void {
    this.next.delete(address.toLowerCase());
  }
}

export interface Provider {
  readonly network: Network;
  readonly config: NetworkConfig;
  readonly chain: Chain;
  readonly client: PublicClient<Transport, Chain>;
  /** Default sender unless overridden per call / via withSender */
  readonly signer: TxSigner;
  readonly nonces: NonceTracker;
}

export function createProvider(network: Network, rpcUrl: string, signer: TxSigner): Provider {
  const config = NETWORK_CONFIG[network];
  const client = createPublicClient({
    chain: config.chain,
    transport: http(rpcUrl, { retryCount: 3, timeout: 20_000 }),
    // anvil auto-mines instantly; real chains use the chain's default
    pollingInterval: network === "Local" ? 50 : undefined,
  }) as PublicClient<Transport, Chain>;

  return { network, config, chain: config.chain, client, signer, nonces: new NonceTracker() };
}
