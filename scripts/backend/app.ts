import { createProviderFromList, getHelperSet, type App, type Network, type TxSigner } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpcList } from "./utils";

/**
 * @param signer default sender. If omitted: ADMIN_* env.
 */
export async function initApp(network: Network, signer?: TxSigner): Promise<App> {
  const provider = createProviderFromList(network, getRpcList(network), signer ?? (await loadAdminSigner()));
  return getHelperSet(provider);
}
