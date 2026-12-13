import {
  concatHex,
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  toHex,
  zeroAddress,
  type Address,
} from "viem";
import { mockErc20Bytecode, mockWethBytecode } from "../schema/abi";
import { CREATE2_FACTORY, Network } from "./constants";

export enum AppToken {
  /** Wrapped native coin: WMON on Monad, WETH elsewhere */
  WNATIVE = "WNATIVE",
  USDC = "USDC",
  USDT = "USDT",
  WETH = "WETH",
  WBTC = "WBTC",
}

export const TOKEN_DECIMALS: Record<AppToken, number> = {
  [AppToken.WNATIVE]: 18,
  [AppToken.USDC]: 6,
  [AppToken.USDT]: 6,
  [AppToken.WETH]: 18,
  [AppToken.WBTC]: 8,
};

type TokenTable = Partial<Record<AppToken, Address>>;

/**
 * Canonical token addresses. Monad: docs.monad.xyz + github.com/monad-crypto/token-list.
 * Verify before mainnet use: `bun run check-tokens <Network>` reads symbol/decimals on-chain.
 * Missing entry = token not supported on that network.
 */
export const TOKEN_ADDRESSES: Record<Exclude<Network, Network.Local>, TokenTable> = {
  [Network.Monad]: {
    [AppToken.WNATIVE]: "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A", // WMON
    [AppToken.USDC]: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603",
    [AppToken.USDT]: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", // USDT0
    [AppToken.WETH]: "0xEE8c0E9f1BFFb4Eb878d8f15f368A02a35481242",
    [AppToken.WBTC]: "0x0555E30da8f98308EdB960aa94C0Db47230d2B9c",
  },
  [Network.MonadTestnet]: {
    [AppToken.WNATIVE]: "0xFb8bf4c1CC7a94c73D209a149eA2AbEa852BC541", // WMON
    [AppToken.USDC]: "0x534b2f3A21130d7a60830c2Df862319e593943A3",
    [AppToken.WETH]: "0x45477f4709771331db81944A5E20eF95Bc7BA2D7",
  },
  // solonet: fresh devnet genesis — no canonical token deployments; empty.
  [Network.MonadLocalnet]: {},

  [Network.Mainnet]: {
    [AppToken.WNATIVE]: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    [AppToken.USDC]: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    [AppToken.USDT]: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    [AppToken.WETH]: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    [AppToken.WBTC]: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
  },
  [Network.Sepolia]: {
    [AppToken.WNATIVE]: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
    [AppToken.USDC]: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    [AppToken.WETH]: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
  },

  [Network.Base]: {
    [AppToken.WNATIVE]: "0x4200000000000000000000000000000000000006",
    [AppToken.USDC]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    [AppToken.WETH]: "0x4200000000000000000000000000000000000006",
  },
  [Network.BaseSepolia]: {
    [AppToken.WNATIVE]: "0x4200000000000000000000000000000000000006",
    [AppToken.USDC]: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    [AppToken.WETH]: "0x4200000000000000000000000000000000000006",
  },

  [Network.Arbitrum]: {
    [AppToken.WNATIVE]: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    [AppToken.USDC]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    [AppToken.USDT]: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
    [AppToken.WETH]: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    [AppToken.WBTC]: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f",
  },
  [Network.ArbitrumSepolia]: {
    [AppToken.WNATIVE]: "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73",
    [AppToken.USDC]: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
    [AppToken.WETH]: "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73",
  },

  [Network.Optimism]: {
    [AppToken.WNATIVE]: "0x4200000000000000000000000000000000000006",
    [AppToken.USDC]: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    [AppToken.USDT]: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
    [AppToken.WETH]: "0x4200000000000000000000000000000000000006",
    [AppToken.WBTC]: "0x68f180fcCe6836688e9084f035309E29Bf0A2095",
  },
  [Network.OptimismSepolia]: {
    [AppToken.WNATIVE]: "0x4200000000000000000000000000000000000006",
    [AppToken.USDC]: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
    [AppToken.WETH]: "0x4200000000000000000000000000000000000006",
  },
};

// ---------------------------------------------------------------------------
// Local (anvil): mocks deployed through the CREATE2 factory → deterministic
// addresses, the EVM counterpart of the Solana localnet mint keypairs.
// ---------------------------------------------------------------------------

export interface LocalTokenSpec {
  name: string;
  symbol: string;
  decimals: number;
  isWrappedNative: boolean;
}

export const LOCAL_TOKEN_SPEC: Record<AppToken, LocalTokenSpec> = {
  [AppToken.WNATIVE]: { name: "Wrapped Native", symbol: "WNATIVE", decimals: 18, isWrappedNative: true },
  [AppToken.USDC]: { name: "USD Coin", symbol: "USDC", decimals: 6, isWrappedNative: false },
  [AppToken.USDT]: { name: "Tether USD", symbol: "USDT", decimals: 6, isWrappedNative: false },
  [AppToken.WETH]: { name: "Wrapped Ether", symbol: "WETH", decimals: 18, isWrappedNative: false },
  [AppToken.WBTC]: { name: "Wrapped BTC", symbol: "WBTC", decimals: 8, isWrappedNative: false },
};

export function getLocalTokenSalt(token: AppToken) {
  return keccak256(toHex(`local-token:${token}`));
}

/** Init code (bytecode + constructor args) of a local mock token */
export function getLocalTokenInitCode(token: AppToken) {
  const { name, symbol, decimals, isWrappedNative } = LOCAL_TOKEN_SPEC[token];
  return isWrappedNative
    ? concatHex([
        mockWethBytecode,
        encodeAbiParameters([{ type: "string" }, { type: "string" }], [name, symbol]),
      ])
    : concatHex([
        mockErc20Bytecode,
        encodeAbiParameters(
          [{ type: "string" }, { type: "string" }, { type: "uint8" }],
          [name, symbol, decimals]
        ),
      ]);
}

export function getLocalTokenAddress(token: AppToken): Address {
  return getContractAddress({
    opcode: "CREATE2",
    from: CREATE2_FACTORY,
    salt: getLocalTokenSalt(token),
    bytecode: getLocalTokenInitCode(token),
  });
}

/** Supported tokens of a network → address (unsupported ones are left out) */
export function getTokenAddressSet(network: Network): TokenTable {
  if (network === Network.Local) {
    return Object.fromEntries(
      Object.values(AppToken).map((t) => [t, getLocalTokenAddress(t)])
    ) as TokenTable;
  }
  return TOKEN_ADDRESSES[network];
}

export function getTokenAddress(network: Network, token: AppToken): Address {
  const address = getTokenAddressSet(network)[token];
  if (!address || address === zeroAddress) {
    throw new Error(`${token} isn't supported on ${network}`);
  }
  return address;
}

export function getAppTokenByAddress(network: Network, address: Address): AppToken {
  const entry = Object.entries(getTokenAddressSet(network)).find(
    ([, a]) => a.toLowerCase() === address.toLowerCase()
  );
  if (!entry) throw new Error(`${address} isn't a known token on ${network}`);
  return entry[0] as AppToken;
}
