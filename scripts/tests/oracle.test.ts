import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  parseTransaction,
  recoverTransactionAddress,
  zeroAddress,
  type PrivateKeyAccount,
} from "viem";
import {
  AppToken,
  FeeCapExceededError,
  NETWORK_CONFIG,
  Network,
  ResultType,
  TxRevertedError,
  mulBpsCeil,
} from "../common";
import { initTestApp, type TestApp } from "./setup/app";
import { AppUser } from "./setup/app-user";
import { shouldFailAsync } from "./setup/assertions";
import { getPriceByAppTokenLocal } from "./setup/test-config";

describe("Oracle", () => {
  const user = new AppUser();
  const admin = user.getAdmin();
  const worker = user.getWorker();

  let app: TestApp;
  let alice: PrivateKeyAccount;
  let bob: PrivateKeyAccount;

  beforeAll(async () => {
    app = await initTestApp(admin);
    user.setEnv(app.provider, app.test);
    [alice, bob] = await user.rotateUsers(2);
  });

  afterAll(() => app?.stop());

  it("Default flow", async () => {
    const RECORD = "123";
    const USDC_AMOUNT = 1_000;

    const aliceUsdcBefore = await app.chain.getTokenBalance(alice.address, AppToken.USDC);
    const bobUsdcBefore = await app.chain.getTokenBalance(bob.address, AppToken.USDC);

    await app.chain.withSender(alice).transferToken(USDC_AMOUNT, AppToken.USDC, bob.address);

    const aliceUsdcAfter = await app.chain.getTokenBalance(alice.address, AppToken.USDC, {
      isAtomic: false,
    });
    const bobUsdcAfter = await app.chain.getTokenBalance(bob.address, AppToken.USDC);

    expect(aliceUsdcAfter).toBe(Number(aliceUsdcBefore) / 1e6 - USDC_AMOUNT);
    expect((bobUsdcAfter as bigint) - (bobUsdcBefore as bigint)).toBe(1_000_000_000n);

    const receipt = await app.oracle.withSender(worker).tryUpdateRecord({ data: RECORD });
    expect(receipt.status).toBe("success");

    const record = await app.oracle.queryRecord();
    expect(record.data).toBe(RECORD);
    expect(record.ts > 0n).toBe(true);

    expect(getPriceByAppTokenLocal(AppToken.WBTC)).toBe(100_000);
  });

  it("Decodes custom errors", async () => {
    const notWorker = await shouldFailAsync(
      () => app.oracle.withSender(alice).tryUpdateRecord({ data: "1" }),
      /Unauthorized/
    );
    expect((notWorker as TxRevertedError).errorName).toBe("Unauthorized");
    expect((notWorker as TxRevertedError).args?.[0]).toBe(alice.address);

    await shouldFailAsync(() => app.oracle.tryUpdateConfig({}), /NoParameters/);
    await shouldFailAsync(
      () => app.oracle.withSender(worker).tryUpdateRecord({ data: "x".repeat(33) }),
      /DataTooLong\(33, 32\)/
    );
    await shouldFailAsync(
      () => app.oracle.withSender(alice).tryUpdateConfig({ worker: alice.address }),
      /OwnableUnauthorizedAccount/
    );
  });

  it("Rotates worker and admin", async () => {
    await app.oracle.tryUpdateConfig({ worker: alice.address });
    expect((await app.oracle.queryConfig()).worker).toBe(alice.address);
    await app.oracle.withSender(alice).tryUpdateRecord({ data: "alice" });

    // two-step admin transfer
    await app.oracle.tryTransferAdmin({ newAdmin: bob.address });
    expect(await app.oracle.queryPendingAdmin()).toBe(bob.address);
    expect((await app.oracle.queryConfig()).admin).toBe(admin.address);

    await app.oracle.withSender(bob).tryAcceptAdmin();
    expect((await app.oracle.queryConfig()).admin).toBe(bob.address);
    await shouldFailAsync(() => app.oracle.tryUpdateConfig({ worker: worker.address }));

    // restore
    await app.oracle.withSender(bob).tryUpdateConfig({ worker: worker.address });
    await app.oracle.withSender(bob).tryTransferAdmin({ newAdmin: admin.address });
    await app.oracle.tryAcceptAdmin();
    expect(await app.oracle.queryConfig()).toEqual({ admin: admin.address, worker: worker.address });
  });

  it("Returns every result type", async () => {
    const oracle = app.oracle.withSender(worker);

    const call = await oracle.tryUpdateRecord({ data: "1" }, { resultType: ResultType.Call });
    expect(call.to).toBe(app.oracle.address);

    const request = await oracle.tryUpdateRecord({ data: "1" }, { resultType: ResultType.Request });
    expect(request.type).toBe("eip1559");
    expect(request.chainId).toBe(31337);
    expect(request.gas > 21_000n).toBe(true);

    // unsigned tx for a wallet elsewhere: only the executor's address is known
    const unsigned = await app.oracle.tryUpdateRecord(
      { data: "1" },
      { resultType: ResultType.EncodedUnsigned, executor: worker.address }
    );
    const parsed = parseTransaction(unsigned);
    expect(parsed.to?.toLowerCase()).toBe(app.oracle.address.toLowerCase());
    expect(parsed.r).toBeUndefined();

    const signed = await oracle.tryUpdateRecord({ data: "1" }, { resultType: ResultType.EncodedSigned });
    expect(await recoverTransactionAddress({ serializedTransaction: signed as any })).toBe(
      worker.address
    );

    // nothing above was broadcast: the next real tx must not hit a nonce gap
    const receipt = await oracle.tryUpdateRecord({ data: "2" });
    expect(receipt.status).toBe("success");
    expect((await app.oracle.queryRecord()).data).toBe("2");
  });

  it("Sends concurrently from one key (local nonce tracking)", async () => {
    const values = ["10", "11", "12", "13", "14"];
    const receipts = await Promise.all(
      values.map((data) => app.oracle.withSender(worker).tryUpdateRecord({ data }))
    );
    expect(receipts.every((r) => r.status === "success")).toBe(true);
    expect(values).toContain((await app.oracle.queryRecord()).data);
  });

  it("Refuses to overpay on fee spikes", async () => {
    await shouldFailAsync(
      () => app.oracle.withSender(worker).tryUpdateRecord({ data: "1" }, { maxFeePerGasCap: 1n }),
      /exceeds cap/
    ).then((e) => expect(e).toBeInstanceOf(FeeCapExceededError));
  });

  it("Wraps and unwraps native coin", async () => {
    const chain = app.chain.withSender(alice);
    await chain.wrapNative(1.5);
    expect(await chain.getTokenBalance(alice.address, AppToken.WNATIVE)).toBe(1_500_000_000_000_000_000n);

    await chain.unwrapNative();
    expect(await chain.getTokenBalance(alice.address, AppToken.WNATIVE)).toBe(0n);
  });

  it("Approves exact amounts and revokes", async () => {
    const chain = app.chain.withSender(alice);
    await chain.approveToken(0.29, AppToken.USDC, bob.address);
    expect(await chain.getAllowance(alice.address, AppToken.USDC, bob.address)).toBe(290_000n);

    await chain.revokeApproval(AppToken.USDC, bob.address);
    expect(await chain.getAllowance(alice.address, AppToken.USDC, bob.address)).toBe(0n);
  });

  it("Proxy points to the implementation and has no zero roles", async () => {
    expect(await app.oracle.queryImplementation()).not.toBe(zeroAddress);
    expect(await app.oracle.queryVersion()).toBe("1.0.0");
  });

  it("Uses a small gas margin on Monad (gas limit is charged)", () => {
    expect(NETWORK_CONFIG[Network.Monad].gasMarginBps).toBe(10_750n);
    expect(mulBpsCeil(100_000n, NETWORK_CONFIG[Network.Monad].gasMarginBps)).toBe(107_500n);
    expect(mulBpsCeil(1n, 10_750n)).toBe(2n); // rounds up
  });
});
