import { createTestClient, http, parseEther, type TestClient } from "viem";
import { anvil } from "viem/chains";
import {
  AppToken,
  createProvider,
  DeployHelpers,
  getHelperSet,
  getLocalTokenAddress,
  getLocalTokenInitCode,
  getLocalTokenSalt,
  Network,
  type ContractsApp,
  type Provider,
  type TxSigner,
} from "../../common";
import { startAnvil } from "./anvil";
import { AppUser, distributeFunds } from "./app-user";
import { INITIAL_NATIVE_BALANCE } from "./test-config";

export interface TestApp extends ContractsApp {
  /** anvil cheatcodes: setBalance, increaseTime, mine, impersonate, snapshot... */
  test: TestClient;
  stop: () => Promise<void>;
}

/**
 *  1. fund roles (+ provider signer if it isn't one)
 *  2. deploy every local mock token through CREATE2, check it matches the config address
 *  3. distributeFunds(roles): native coin + tokens
 */
export async function initEnvWithBalances(provider: Provider, test: TestClient): Promise<void> {
  const user = new AppUser();
  const userList = [user.getAdmin(), user.getWorker(), user.getDeployer()];

  await test.setBalance({
    address: provider.signer.address,
    value: parseEther(String(INITIAL_NATIVE_BALANCE)),
  });

  const deploy = new DeployHelpers(provider);
  for (const token of Object.values(AppToken)) {
    const address = await deploy.deployCreate2(
      getLocalTokenSalt(token),
      getLocalTokenInitCode(token)
    );
    // address = f(factory, salt, init code): changes only if the mock contracts do
    if (address !== getLocalTokenAddress(token)) {
      throw new Error(`Local ${token} deployed to ${address}, config says ${getLocalTokenAddress(token)}`);
    }
  }

  await distributeFunds(provider, test, userList);
}

/** Fresh anvil + tokens + Oracle proxy + Minter proxy (admin = `admin`) */
export async function initTestApp(admin: TxSigner = new AppUser().getAdmin()): Promise<TestApp> {
  const node = await startAnvil();
  try {
    const provider = createProvider(Network.Local, node.rpcUrl, admin);
    const test = createTestClient({ mode: "anvil", chain: anvil, transport: http(node.rpcUrl) });

    await initEnvWithBalances(provider, test);

    const deploy = new DeployHelpers(provider);
    const { proxy: oracleProxy } = await deploy.deployOracle({
      admin: admin.address,
      worker: new AppUser().getWorker().address,
    });
    // permissionless token creation by default — tests flip it via updateConfig
    const { proxy: minterProxy } = await deploy.deployMinter({ admin: admin.address });

    return {
      ...getHelperSet(provider, { oracle: oracleProxy, minter: minterProxy }),
      test,
      stop: node.stop,
    };
  } catch (e) {
    await node.stop();
    throw e;
  }
}
