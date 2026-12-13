import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeEventLog, keccak256, toHex, zeroAddress, type PrivateKeyAccount } from "viem";
import {
  MODE_FAUCET,
  MODE_MINTER,
  idoTokenAbi,
  idoTokenBytecode,
  minterAbi,
  type MinterHelpers,
} from "../common";
import { initTestApp, type TestApp } from "./setup/app";
import { AppUser } from "./setup/app-user";
import { shouldFailAsync } from "./setup/assertions";

describe("Minter", () => {
  const user = new AppUser();
  const admin = user.getAdmin();

  let app: TestApp;
  let minter: MinterHelpers;
  let creator: PrivateKeyAccount;
  let minters: PrivateKeyAccount; // whitelisted minter (the vesting role in the IDO flow)
  let bob: PrivateKeyAccount;

  beforeAll(async () => {
    app = await initTestApp(admin);
    user.setEnv(app.provider, app.test);
    minter = app.minter!;
    [creator, minters, bob] = await user.rotateUsers(3);
  });

  afterAll(() => app?.stop());

  const readToken = (token: `0x${string}`, fn: "name" | "symbol" | "minter" | "maxSupply") =>
    app.provider.client.readContract({ address: token, abi: idoTokenAbi, functionName: fn });

  it("Creates a token deterministically and mints (Minter mode)", async () => {
    const TOKEN = { name: "Gold", symbol: "GLD" };
    const MAX_SUPPLY = 1_000_000_000_000n;

    // the address is fixed before the tx is sent (docs 05 §6)
    const token = await minter.getTokenAddress(creator.address, TOKEN.name, TOKEN.symbol);

    const receipt = await minter.withSender(creator).tryCreateToken({
      ...TOKEN,
      mode: MODE_MINTER,
      minterWhitelist: [minters.address],
      maxSupply: MAX_SUPPLY,
    });
    expect(receipt.status).toBe("success");

    // TokenCreated(token, owner, name, symbol, maxSupply, mode)
    const createdLog = receipt.logs.find(
      (log) =>
        log.topics[0] ===
        keccak256(toHex("TokenCreated(address,address,string,string,uint256,uint8)"))
    );
    if (!createdLog) throw new Error("TokenCreated event missing");
    const created = decodeEventLog({
      abi: minterAbi,
      data: createdLog.data,
      topics: createdLog.topics,
    });
    if (created.eventName !== "TokenCreated") throw new Error("unexpected event");
    expect(created.args.token).toBe(token);
    expect(created.args.owner).toBe(creator.address);

    expect(await readToken(token, "name")).toBe(TOKEN.name);
    expect(await readToken(token, "symbol")).toBe(TOKEN.symbol);
    expect(await readToken(token, "minter")).toBe(minter.address);
    expect(await readToken(token, "maxSupply")).toBe(MAX_SUPPLY);
    expect(
      await app.provider.client.readContract({
        address: token,
        abi: idoTokenAbi,
        functionName: "decimals",
      })
    ).toBe(6);

    const config = await minter.queryTokenConfig(token);
    expect(config.owner).toBe(creator.address);
    expect(config.mode).toBe(MODE_MINTER);
    expect(config.isImmutable).toBe(false);
    expect(config.minterWhitelist).toEqual([minters.address]);

    // only the whitelisted minter can mint (500 tokens, 6 decimals)
    await minter.withSender(minters).tryMint({ token, amount: 500_000_000n, recipient: bob.address });
    expect(await app.chain.getTokenBalance(bob.address, token)).toBe(500_000_000n);
    expect((await minter.queryTokenConfig(token)).isImmutable).toBe(true);
  });

  it("Faucet claims respect the per-user cooldown", async () => {
    const token = await minter.getTokenAddress(creator.address, "Drip", "DRP");

    await minter.withSender(creator).tryCreateToken({
      name: "Drip",
      symbol: "DRP",
      mode: MODE_FAUCET,
      claimableAmount: 1_000_000_000n,
      claimCooldown: 100n,
    });

    await minter.withSender(bob).tryClaim({ token });
    expect(await app.chain.getTokenBalance(bob.address, token)).toBe(1_000_000_000n);
    expect(await minter.queryLastMintDate(bob.address, token)).toBeGreaterThan(0n);

    await shouldFailAsync(() => minter.withSender(bob).tryClaim({ token }), /FaucetCooldown/);

    // exactly one cooldown later it works again
    await app.test.increaseTime({ seconds: 100 });
    await minter.withSender(bob).tryClaim({ token });
    expect(await app.chain.getTokenBalance(bob.address, token)).toBe(2_000_000_000n);
  });

  it("Decodes custom errors", async () => {
    const minterModeToken = await minter.getTokenAddress(creator.address, "Gold", "GLD");
    const faucetToken = await minter.getTokenAddress(creator.address, "Drip", "DRP");

    await shouldFailAsync(
      () => minter.withSender(creator).tryCreateToken({ name: "", symbol: "GLD", mode: MODE_MINTER }),
      /EmptyMetadata/
    );
    await shouldFailAsync(
      () => minter.withSender(creator).tryCreateToken({ name: "G", symbol: "GLD", mode: 0 }),
      /InvalidMode/
    );
    await shouldFailAsync(
      () =>
        minter.withSender(creator).tryCreateToken({
          name: "G",
          symbol: "GLD",
          mode: MODE_FAUCET,
          claimCooldown: 100n, // claimableAmount missing
        }),
      /InvalidMode/
    );
    // recreating the same (creator, name, symbol) tuple collides on the CREATE2 salt
    await shouldFailAsync(
      () => minter.withSender(creator).tryCreateToken({ name: "Gold", symbol: "GLD", mode: MODE_MINTER }),
      /TokenAlreadyExists/
    );

    await shouldFailAsync(
      () => minter.withSender(bob).tryMint({ token: minterModeToken, amount: 1n }),
      /NotMinter/
    );
    await shouldFailAsync(
      () => minter.withSender(minters).tryMint({ token: minterModeToken, amount: 0n }),
      /ZeroAmount/
    );
    await shouldFailAsync(
      () => minter.withSender(minters).tryMint({ token: zeroAddress, amount: 1n }),
      /UnknownToken/
    );
    await shouldFailAsync(
      () => minter.withSender(minters).tryMint({ token: faucetToken, amount: 1n }),
      /InvalidMode/
    );
    await shouldFailAsync(
      () => minter.withSender(bob).tryClaim({ token: minterModeToken }),
      /InvalidMode/
    );

    await shouldFailAsync(
      () => minter.withSender(bob).tryUpdateConfig({ setPaused: true, paused: true }),
      /NotAdmin/
    );
    await shouldFailAsync(() => minter.tryUpdateConfig({}), /InvalidConfig/);

    await shouldFailAsync(
      () =>
        minter.withSender(bob).tryUpdateTokenConfig({
          token: minterModeToken,
          setOwner: true,
          owner: bob.address,
        }),
      /NotTokenOwner/
    );
  });

  it("Gates creation by whitelist and pause", async () => {
    await minter.tryUpdateConfig({
      setWhitelist: true,
      whitelistEnabled: true,
      whitelist: [creator.address],
    });
    await shouldFailAsync(
      () => minter.withSender(bob).tryCreateToken({ name: "X", symbol: "X", mode: MODE_MINTER }),
      /NotTokenCreator/
    );

    // whitelistEnabled = true + empty list = nobody can create tokens (docs 05 §2.1)
    await minter.tryUpdateConfig({ setWhitelist: true, whitelistEnabled: true, whitelist: [] });
    await shouldFailAsync(
      () => minter.withSender(creator).tryCreateToken({ name: "X", symbol: "X", mode: MODE_MINTER }),
      /NotTokenCreator/
    );

    // pause guards every non-admin action, admin actions still work
    await minter.tryUpdateConfig({ setPaused: true, paused: true });
    await shouldFailAsync(
      () => minter.withSender(creator).tryCreateToken({ name: "X", symbol: "X", mode: MODE_MINTER }),
      /Paused/
    );
    expect((await minter.queryConfig()).paused).toBe(true);

    await minter.tryUpdateConfig({
      setPaused: true,
      paused: false,
      setWhitelist: true,
      whitelistEnabled: false,
    });
    await minter.withSender(creator).tryCreateToken({ name: "X", symbol: "X", mode: MODE_MINTER });
    expect((await minter.queryConfig()).whitelistEnabled).toBe(false);
  });

  it("Updates token config before the first mint", async () => {
    const token = await minter.getTokenAddress(creator.address, "Gold2", "GLD2");

    await minter.withSender(creator).tryCreateToken({
      name: "Gold2",
      symbol: "GLD2",
      mode: MODE_MINTER,
      minterWhitelist: [minters.address],
      maxSupply: 100_000_000n,
    });

    // owner changes: new owner + higher cap
    await minter.withSender(creator).tryUpdateTokenConfig({
      token,
      setOwner: true,
      owner: bob.address,
      setMaxSupply: true,
      maxSupply: 200_000_000n,
    });
    expect((await minter.queryTokenConfig(token)).owner).toBe(bob.address);
    expect(await readToken(token, "maxSupply")).toBe(200_000_000n);

    // mints up to the new cap work
    await minter.withSender(minters).tryMint({ token, amount: 150_000_000n, recipient: bob.address });

    // after the first mint the config is immutable
    await shouldFailAsync(
      () => minter.withSender(bob).tryUpdateTokenConfig({ token, setMaxSupply: true, maxSupply: 300_000_000n }),
      /TokenConfigImmutable/
    );
  });

  it("Rotates admin two-step with a 7-day window", async () => {
    await minter.tryTransferAdmin({ newAdmin: bob.address });

    let rs = await minter.queryRotationState();
    expect(rs.admin).toBe(admin.address); // not yet
    expect(rs.pendingAdmin).toBe(bob.address);
    const now = BigInt(Math.floor(Date.now() / 1000));
    expect(rs.rotationExpirationDate).toBeGreaterThan(now + 604_000n);
    expect(rs.rotationExpirationDate).toBeLessThan(now + 606_000n);

    await shouldFailAsync(() => minter.withSender(creator).tryAcceptAdmin(), /NotPendingAdmin/);

    await minter.withSender(bob).tryAcceptAdmin();
    rs = await minter.queryRotationState();
    expect(rs.admin).toBe(bob.address);
    expect(rs.pendingAdmin).toBe(zeroAddress);

    // the old admin is locked out, the new one works
    await shouldFailAsync(() => minter.tryUpdateConfig({ setPaused: true, paused: true }), /NotAdmin/);
    await minter.withSender(bob).tryUpdateConfig({ setPaused: true, paused: true });

    // an expired proposal can't be accepted
    await minter.withSender(bob).tryTransferAdmin({ newAdmin: admin.address });
    await app.test.increaseTime({ seconds: 7 * 24 * 3600 + 1 });
    await shouldFailAsync(() => minter.tryAcceptAdmin(), /RotationExpired/);

    // …but a fresh proposal can
    await minter.withSender(bob).tryTransferAdmin({ newAdmin: admin.address });
    await minter.tryAcceptAdmin();
    expect((await minter.queryRotationState()).admin).toBe(admin.address);

    // bob paused the minter while admin — restore
    await minter.tryUpdateConfig({ setPaused: true, paused: false });
  });

  it("Swaps the IdoToken template for future clones", async () => {
    const oldTemplate = await minter.queryTokenImplementation();
    const oldToken = await minter.getTokenAddress(creator.address, "Gold", "GLD");
    const oldCode = await app.provider.client.getCode({ address: oldToken });
    expect(oldCode).toBe(
      `0x363d3d373d3d3d363d73${oldTemplate.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`
    );

    const newTemplate = await app.deploy.deployCreate2(
      keccak256(toHex("minter-test.template.v2")),
      idoTokenBytecode
    );
    await minter.trySetTokenImplementation({ implementation: newTemplate });
    expect(await minter.queryTokenImplementation()).toBe(newTemplate);

    // new clones embed the new template, existing clones keep the old one
    const newToken = await minter.getTokenAddress(creator.address, "New", "NEW");
    await minter.withSender(creator).tryCreateToken({
      name: "New",
      symbol: "NEW",
      mode: MODE_MINTER,
      minterWhitelist: [minters.address],
    });
    expect(await app.provider.client.getCode({ address: newToken })).toBe(
      `0x363d3d373d3d3d363d73${newTemplate.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`
    );
    expect(await app.provider.client.getCode({ address: oldToken })).toBe(oldCode);
  });

  it("Proxy points to the implementation and reports its version", async () => {
    expect(await minter.queryVersion()).toBe("1.0.0");
    expect(await minter.queryImplementation()).not.toBe(zeroAddress);
    expect(await minter.queryTokenImplementation()).not.toBe(zeroAddress);
  });
});
