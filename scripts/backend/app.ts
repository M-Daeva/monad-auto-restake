import {
  createProvider,
  getHelperSet,
  type App,
  type ContractAddresses,
  type Network,
  type TxSigner,
} from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

/**
 * @param signer default sender. If omitted: ADMIN_* env.
 * @param addresses contract addresses; default: CONTRACT config for `network`
 */
export async function initApp(
  network: Network,
  signer?: TxSigner,
  addresses?: ContractAddresses,
): Promise<App> {
  const provider = createProvider(
    network,
    getRpc(network),
    signer ?? (await loadAdminSigner()),
  );
  // with addresses: App + oracle/minter helpers; without: chain/token only
  return addresses ? getHelperSet(provider, addresses) : getHelperSet(provider);
}
