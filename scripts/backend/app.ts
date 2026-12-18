import { createProvider, getHelperSet, type App, type Network, type TxSigner } from "../common";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

/**
 * @param signer default sender. If omitted: ADMIN_* env.
 */
export async function initApp(network: Network, signer?: TxSigner): Promise<App> {
  const provider = createProvider(network, getRpc(network), signer ?? (await loadAdminSigner()));
  return getHelperSet(provider);
}
