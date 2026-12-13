import { defineChain, type Chain } from "viem";
import {
  anvil,
  arbitrum,
  arbitrumSepolia,
  base,
  baseSepolia,
  mainnet,
  monad,
  monadTestnet,
  optimism,
  optimismSepolia,
  sepolia,
} from "viem/chains";
import { Network } from "./constants";

/** Monad solonet (monad-solonet docker). Chain id 20143 — not in viem's chain list. */
export const monadSolonet = defineChain({
  id: 20143,
  name: "Monad Solonet",
  nativeCurrency: { name: "Monad", symbol: "MON", decimals: 18 },
  rpcUrls: {
    // host port = network.toml port_base (48000) + 80; see scripts/localnet.sh
    default: { http: ["http://127.0.0.1:48080"] },
  },
  blockExplorers: {
    default: { name: "Solonet Dashboard", url: "http://127.0.0.1:48082" },
  },
});

const gwei = (x: number) => BigInt(Math.round(x * 1e9));

export interface NetworkConfig {
  chain: Chain;
  isTestnet: boolean;
  /**
   * estimateGas × gasMarginBps / 10_000.
   * Monad charges the gas LIMIT, not gas used → keep the buffer small there
   * (docs.monad.xyz recommends ~7.5% as a starting point).
   */
  gasMarginBps: bigint;
  /** Refuse to send if the network asks for more (cost guard against fee spikes) */
  maxFeePerGasCap: bigint;
  /** Overrides eth_maxPriorityFeePerGas (Monad returns a hardcoded value there) */
  maxPriorityFeePerGas?: bigint;
  /** Blocks to wait for after inclusion */
  confirmations: number;
}

export const NETWORK_CONFIG: Record<Network, NetworkConfig> = {
  [Network.Local]: {
    chain: anvil,
    isTestnet: true,
    gasMarginBps: 12_000n,
    maxFeePerGasCap: gwei(1_000),
    confirmations: 1,
  },

  // Monad: sub-second blocks, gas LIMIT is charged, `pending` nonce == `latest`
  [Network.Monad]: {
    chain: monad,
    isTestnet: false,
    gasMarginBps: 10_750n,
    maxFeePerGasCap: gwei(1_000),
    confirmations: 1,
  },
  [Network.MonadTestnet]: {
    chain: monadTestnet,
    isTestnet: true,
    gasMarginBps: 10_750n,
    maxFeePerGasCap: gwei(2_000),
    confirmations: 1,
  },

  // Monad solonet (local devnet): unlimited MON, pre-funded dev accounts, gas
  // effectively free. Same Monad gas-limit semantics as mainnet/testnet.
  [Network.MonadLocalnet]: {
    chain: monadSolonet,
    isTestnet: true,
    gasMarginBps: 10_750n,
    maxFeePerGasCap: gwei(1_000),
    confirmations: 1,
  },

  [Network.Mainnet]: {
    chain: mainnet,
    isTestnet: false,
    gasMarginBps: 12_000n,
    maxFeePerGasCap: gwei(200),
    confirmations: 1,
  },
  [Network.Sepolia]: {
    chain: sepolia,
    isTestnet: true,
    gasMarginBps: 12_000n,
    maxFeePerGasCap: gwei(500),
    confirmations: 1,
  },

  [Network.Base]: {
    chain: base,
    isTestnet: false,
    gasMarginBps: 12_000n,
    maxFeePerGasCap: gwei(10),
    confirmations: 1,
  },
  [Network.BaseSepolia]: {
    chain: baseSepolia,
    isTestnet: true,
    gasMarginBps: 12_000n,
    maxFeePerGasCap: gwei(10),
    confirmations: 1,
  },

  [Network.Arbitrum]: {
    chain: arbitrum,
    isTestnet: false,
    // Arbitrum's estimate includes L1 calldata gas, which can move between blocks
    gasMarginBps: 13_000n,
    maxFeePerGasCap: gwei(10),
    confirmations: 1,
  },
  [Network.ArbitrumSepolia]: {
    chain: arbitrumSepolia,
    isTestnet: true,
    gasMarginBps: 13_000n,
    maxFeePerGasCap: gwei(10),
    confirmations: 1,
  },

  [Network.Optimism]: {
    chain: optimism,
    isTestnet: false,
    gasMarginBps: 12_000n,
    maxFeePerGasCap: gwei(10),
    confirmations: 1,
  },
  [Network.OptimismSepolia]: {
    chain: optimismSepolia,
    isTestnet: true,
    gasMarginBps: 12_000n,
    maxFeePerGasCap: gwei(10),
    confirmations: 1,
  },
};

export function getNetworkByChainId(chainId: number): Network {
  const entry = Object.entries(NETWORK_CONFIG).find(([, c]) => c.chain.id === chainId);
  if (!entry) throw new Error(`Unknown chain id ${chainId}`);
  return entry[0] as Network;
}
