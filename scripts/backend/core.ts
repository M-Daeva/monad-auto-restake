import { li, Network, wait } from "../common";
import { initApp } from "./app";
import { loadAdminSigner } from "./signer.node";

const NETWORK: Network = Network.MonadTestnet;

async function main() {
  const admin = await loadAdminSigner();
  const app = await initApp(NETWORK, admin);
}

main();
