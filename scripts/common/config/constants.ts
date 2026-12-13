import { zeroAddress, type Address } from "viem";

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
 * Deployed contracts (proxy addresses) per network.
 * Local is deployed by the test setup, so it isn't listed here.
 * Fill after `forge script contracts/script/Deploy.s.sol`.
 */
export const CONTRACT = {
  MINTER: {
    NAME: "Minter",
    ADDRESS: {
      // [Network.MonadTestnet]: "0x...",
    } as Partial<Record<Network, Address>>,
  },
} as const;

export function getContractAddress(
  contract: keyof typeof CONTRACT,
  network: Network,
): Address {
  const address = CONTRACT[contract].ADDRESS[network];
  if (!address || address === zeroAddress) {
    throw new Error(`${CONTRACT[contract].NAME} isn't deployed on ${network}`);
  }
  return address;
}

/**
 * Arachnid's deterministic deployment proxy. Foundry routes `new C{salt: s}()` through it,
 * so the same salt + init code gives the same address on every chain.
 * Present in anvil, Ethereum, the L2s and Monad testnet — check with `cast code` before
 * deploying to a new chain (Foundry: --create2-deployer to override).
 */
export const CREATE2_FACTORY: Address =
  "0x4e59b44847b379578588920cA78FbF26c0B4956C";

/** ERC1967 implementation slot: bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1) */
export const ERC1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
