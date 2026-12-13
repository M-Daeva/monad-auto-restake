// Reads symbol + decimals of every configured token on a network.
//   bun run check-tokens Monad
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  AppToken,
  ChainHelpers,
  createProvider,
  getTokenAddressSet,
  Network,
  TOKEN_DECIMALS,
} from "../common";
import { getRpc } from "./utils";

async function main() {
  const network = process.argv[2] as Network;
  if (!Object.values(Network).includes(network)) {
    throw new Error(`Usage: bun run check-tokens <${Object.values(Network).join("|")}>`);
  }

  // read-only: a throwaway key is enough
  const provider = createProvider(network, getRpc(network), privateKeyToAccount(generatePrivateKey()));
  const chain = new ChainHelpers(provider);

  let failed = 0;
  for (const token of Object.keys(getTokenAddressSet(network)) as AppToken[]) {
    try {
      const r = await chain.checkToken(token, TOKEN_DECIMALS[token]);
      console.log(`${r.ok ? "✔" : "✖"} ${token.padEnd(8)} ${r.address} ${r.symbol} (${r.decimals})`);
      if (!r.ok) failed++;
    } catch (e) {
      failed++;
      console.log(`✖ ${token.padEnd(8)} ${(e as Error).message.split("\n")[0]}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

main();
