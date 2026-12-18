import type { Address } from "viem";

/** Networks the app knows about. Local = anvil (tests / dev). */
export enum Network {
  Local = "Local",
  // primary target
  Monad = "Monad",
  MonadTestnet = "MonadTestnet",
  /** Local Monad devnet (monad-solonet docker, chain id 20143) — real node software */
  MonadLocalnet = "MonadLocalnet",
  // Ethereum + popular L2s
  Mainnet = "Mainnet",
  Sepolia = "Sepolia",
  Base = "Base",
  BaseSepolia = "BaseSepolia",
  Arbitrum = "Arbitrum",
  ArbitrumSepolia = "ArbitrumSepolia",
  Optimism = "Optimism",
  OptimismSepolia = "OptimismSepolia",
}

/**
 * Arachnid's deterministic deployment proxy. Foundry routes `new C{salt: s}()` through it,
 * so the same salt + init code gives the same address on every chain.
 * Present in anvil, Ethereum, the L2s and Monad testnet — check with `cast code` before
 * deploying to a new chain (Foundry: --create2-deployer to override).
 */
export const CREATE2_FACTORY: Address =
  "0x4e59b44847b379578588920cA78FbF26c0B4956C";
