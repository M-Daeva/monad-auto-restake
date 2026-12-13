// Role/user accounts and their funding.
import { encodeFunctionData, parseEther, type PrivateKeyAccount, type TestClient } from "viem";
import {
  AppToken,
  getLocalTokenAddress,
  handleTx,
  LOCAL_TOKEN_SPEC,
  mockErc20Abi,
  toAtomic,
  type Provider,
} from "../../common";
import { getTestAccount, INITIAL_NATIVE_BALANCE, INITIAL_TOKEN_BALANCE, SEED } from "./test-config";

export { getTestAccount, SEED } from "./test-config";

/**
 * Sets INITIAL_NATIVE_BALANCE native coin for every user, then mints INITIAL_TOKEN_BALANCE of
 * every local mock token (except WNATIVE, which is wrapped from native coin) to every user.
 */
export async function distributeFunds(
  provider: Provider,
  test: TestClient,
  userList: PrivateKeyAccount[]
): Promise<void> {
  for (const user of userList) {
    await test.setBalance({ address: user.address, value: parseEther(String(INITIAL_NATIVE_BALANCE)) });
  }

  const mints = Object.values(AppToken)
    .filter((token) => !LOCAL_TOKEN_SPEC[token].isWrappedNative)
    .flatMap((token) =>
      userList.map((user) => ({
        to: getLocalTokenAddress(token),
        data: encodeFunctionData({
          abi: mockErc20Abi,
          functionName: "mint",
          args: [user.address, toAtomic(INITIAL_TOKEN_BALANCE, LOCAL_TOKEN_SPEC[token].decimals)],
        }),
      }))
    );

  // fired concurrently: the local nonce tracker hands out sequential nonces
  await Promise.all(mints.map((call) => handleTx(provider, call)));
}

export class AppUser {
  private index: number = SEED.FIRST_USER;
  private env: { provider: Provider; test: TestClient } | undefined;

  setEnv(provider: Provider, test: TestClient) {
    this.env = { provider, test };
  }

  getAdmin(): PrivateKeyAccount {
    return getTestAccount(SEED.ADMIN);
  }

  getDeployer(): PrivateKeyAccount {
    return getTestAccount(SEED.DEPLOYER);
  }

  getWorker(): PrivateKeyAccount {
    return getTestAccount(SEED.WORKER);
  }

  /** Next `amount` users (funded), without advancing: repeated calls return the same users */
  async getUsers(amount: number): Promise<PrivateKeyAccount[]> {
    if (!this.env) throw new Error("Call setEnv first");

    const last = this.index + amount - 1;
    if (last > SEED.MAX) {
      throw new Error(`Can't get users out of the list: seed ${last} > ${SEED.MAX}`);
    }

    const userList = Array.from({ length: amount }, (_, i) => getTestAccount(this.index + i));
    await distributeFunds(this.env.provider, this.env.test, userList);
    return userList;
  }

  /** Next `amount` users (funded), then advances so the next call gets fresh ones */
  async rotateUsers(amount: number): Promise<PrivateKeyAccount[]> {
    const users = await this.getUsers(amount);
    this.index += amount;
    return users;
  }
}
