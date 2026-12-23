import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Network, type Provider, type TxSigner } from "../common";
import { openDb, type KeeperDb } from "../backend/keeper/db";
import { HARDIHAT_MNEMONIC, keeperAddress } from "../backend/keeper/keys";
import {
  buildApp,
  ENROLLMENT_DOMAIN,
  ENROLLMENT_TYPES,
  type App,
  type EnrollmentOp,
} from "../backend/server-elysia";
import { deriveVaultAddress } from "../backend/vault-address";

const KEEPER = "0x1111111111111111111111111111111111111111" as Address;
// the delegator in the tests is a real key so enrollment sigs can be produced
const USER_ACCOUNT = privateKeyToAccount(("0x" + "42".repeat(32)) as `0x${string}`);
const USER = USER_ACCOUNT.address;
const RPC_URL = "http://rpc.local";
const CHAIN_ID = 20143; // Monad solonet
const GEOMETRY = { length: 100, delay: 50 };

/** The delegator signs the exact enrollment op + pair (server-side shape). */
async function signEnrollment(
  op: EnrollmentOp,
  body: { delegator: Address; vault: Address; validatorId: number },
  chainId: number = CHAIN_ID,
) {
  return USER_ACCOUNT.signTypedData({
    domain: { ...ENROLLMENT_DOMAIN, chainId },
    types: ENROLLMENT_TYPES,
    primaryType: "Enrollment",
    message: { op, ...body, validatorId: BigInt(body.validatorId) },
  });
}

/** Chain-touching client stub — enough for /info and vaultStatus reads. */
const fakeProvider = {
  network: Network.MonadLocalnet,
  client: {
    getBlockNumber: async () => 123n,
    getCode: async () => "0x",
    call: async () => ({ data: undefined }),
    getBalance: async () => 0n,
  },
} as unknown as Provider;

/** Provider stub whose getBalance answers from a per-address wei map. */
function providerWithBalances(balances: Record<string, bigint>): Provider {
  return {
    network: Network.MonadLocalnet,
    client: {
      getBlockNumber: async () => 123n,
      getCode: async () => "0x",
      call: async () => ({ data: undefined }),
      getBalance: async ({ address }: { address: Address }) =>
        balances[address.toLowerCase()] ?? 0n,
    },
  } as unknown as Provider;
}

/** A fund-capable app: fleet mnemonic + a balances map for getBalance. */
function fundApp(balances: Record<string, bigint>) {
  return buildApp({
    provider: providerWithBalances(balances),
    signer: fakeSigner,
    rpcUrl: RPC_URL,
    db,
    chainId: CHAIN_ID,
    geometry: GEOMETRY,
    keeperMnemonic: HARDIHAT_MNEMONIC,
  });
}

/** Seeds a one-hot (1 pair) + one-cold fleet into the keeper DB. */
function seedFleet() {
  db.upsertKeeper({ name: "restake-keeper-1", keyIndex: 1, role: "hot", everHot: true, spawnedAt: 0 });
  db.upsertKeeper({ name: "restake-keeper-2", keyIndex: 2, role: "cold", everHot: false, spawnedAt: 0 });
  db.addPair({ delegator: USER, vault: deriveVaultAddress(USER), validatorId: 1 });
  db.assignPair(db.listPairs()[0].id, "restake-keeper-1");
}

const fakeSigner = { address: KEEPER } as unknown as TxSigner;

let enrollmentDir: string;
let db: KeeperDb;
let app: App;

function request(method: string, path: string, body?: unknown) {
  return new Request(`http://localhost${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(async () => {
  // the dev machine's .env leaks into the test process via dotenv — the 404
  // test requires no static dir
  delete process.env.SERVER_STATIC_DIR;
  enrollmentDir = mkdtempSync(join(tmpdir(), "restake-enrollment-"));
  db = openDb(join(enrollmentDir, "keeper-db.sqlite")); // enrollment lives in the DB (D17)
  app = buildApp({
    provider: fakeProvider,
    signer: fakeSigner,
    rpcUrl: RPC_URL,
    db,
    chainId: CHAIN_ID,
    geometry: GEOMETRY,
  });
});

afterEach(() => {
  db.close();
  rmSync(enrollmentDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe("server-elysia", () => {
  it("GET /info returns network, chain id, keeper and epoch geometry", async () => {
    const res = await app.handle(request("GET", "/info"));
    expect(res.status).toBe(200);
    const info = await res.json();
    expect(info.network).toBe(Network.MonadLocalnet);
    expect(info.chainId).toBe(CHAIN_ID);
    expect(info.keeper).toBe(KEEPER);
    expect(info.block).toBe("123");
    expect(info.epoch).toBeNull(); // stub client returns no getEpoch data
    expect(info.faucet.enabled).toBe(true); // localnet default
    expect(info.enrollment).toEqual([]);
  });

  it("GET /vault/address derives the canonical vault (empty slot)", async () => {
    const res = await app.handle(request("GET", `/vault/address?owner=${USER}`));
    expect(res.status).toBe(200);
    const status = await res.json();
    expect(status.vault).toBe(deriveVaultAddress(USER));
    expect(status.deployed).toBe(false);
    expect(status.codeMatches).toBe(false);
  });

  it("GET /vault/address rejects a malformed owner", async () => {
    const res = await app.handle(request("GET", "/vault/address?owner=0xzz"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
  });

  it("POST /faucet rejects an invalid address with 400", async () => {
    const res = await app.handle(request("POST", "/faucet", { address: "0xzz" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
  });

  it("POST /faucet rejects a missing address with 400", async () => {
    const res = await app.handle(request("POST", "/faucet", {}));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
  });

  it("enrollment: add is idempotent, requires the canonical vault, and remove empties", async () => {
    const canonical = deriveVaultAddress(USER);
    const signed = async (op: EnrollmentOp) => ({
      delegator: USER,
      vault: canonical,
      validatorId: 1,
      sig: await signEnrollment(op, { delegator: USER, vault: canonical, validatorId: 1 }),
    });

    const added = await app.handle(request("POST", "/enrollment", await signed("add")));
    expect(added.status).toBe(200);
    expect((await added.json()).pairs).toHaveLength(1);
    // the pair is persisted in the keeper DB, unassigned until the manager
    // allocates it to a keeper
    expect(db.listPairs()).toHaveLength(1);
    expect(db.listPairs()[0].keeper).toBeNull();

    // same pair again → no duplicate
    const again = await app.handle(request("POST", "/enrollment", await signed("add")));
    expect(again.status).toBe(200);
    expect((await again.json()).pairs).toHaveLength(1);

    // a vault that is not the derived one → 400, nothing written
    const wrong = await app.handle(
      request("POST", "/enrollment", { ...(await signed("add")), vault: KEEPER }),
    );
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error).toContain("canonical");
    expect((await app.handle(request("GET", "/enrollment")).then((r) => r.json())).pairs).toHaveLength(1);

    const removed = await app.handle(request("DELETE", "/enrollment", await signed("remove")));
    expect(removed.status).toBe(200);
    expect((await removed.json()).pairs).toHaveLength(0);
  });

  it("POST /enrollment without a signature is rejected by the body schema", async () => {
    const res = await app.handle(
      request("POST", "/enrollment", {
        delegator: USER,
        vault: deriveVaultAddress(USER),
        validatorId: 1,
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
  });

  it("POST /enrollment rejects a signature by a stranger (401)", async () => {
    const canonical = deriveVaultAddress(USER);
    const stranger = privateKeyToAccount(("0x" + "43".repeat(32)) as `0x${string}`);
    const res = await app.handle(
      request("POST", "/enrollment", {
        delegator: USER,
        vault: canonical,
        validatorId: 1,
        sig: await stranger.signTypedData({
          domain: { ...ENROLLMENT_DOMAIN, chainId: CHAIN_ID },
          types: ENROLLMENT_TYPES,
          primaryType: "Enrollment",
          message: { op: "add", delegator: USER, vault: canonical, validatorId: 1n },
        }),
      }),
    );
    expect(res.status).toBe(401);
    expect((await res.json()).error).toContain("signature");
    expect((await app.handle(request("GET", "/enrollment")).then((r) => r.json())).pairs).toHaveLength(0);
  });

  it("POST /enrollment rejects a signature over op remove (401)", async () => {
    const canonical = deriveVaultAddress(USER);
    const res = await app.handle(
      request("POST", "/enrollment", {
        delegator: USER,
        vault: canonical,
        validatorId: 1,
        sig: await signEnrollment("remove", { delegator: USER, vault: canonical, validatorId: 1 }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it("POST /enrollment rejects a signature made for another chain (401)", async () => {
    const canonical = deriveVaultAddress(USER);
    const res = await app.handle(
      request("POST", "/enrollment", {
        delegator: USER,
        vault: canonical,
        validatorId: 1,
        sig: await signEnrollment(
          "add",
          { delegator: USER, vault: canonical, validatorId: 1 },
          CHAIN_ID + 1,
        ),
      }),
    );
    expect(res.status).toBe(401);
  });

  it("POST /enrollment rejects a non-integer validatorId", async () => {
    const canonical = deriveVaultAddress(USER);
    const res = await app.handle(
      request("POST", "/enrollment", {
        delegator: USER,
        vault: canonical,
        validatorId: 1.5,
        sig: await signEnrollment("add", { delegator: USER, vault: canonical, validatorId: 1 }),
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
  });

  it("POST /rpc forwards JSON-RPC to the upstream and passes the response through", async () => {
    const upstream = vi.fn(
      async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", result: "0x7b", id: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", upstream);

    const payload = JSON.stringify({ jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 });
    const res = await app.handle(
      new Request("http://localhost/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: "2.0", result: "0x7b", id: 1 });
    expect(upstream).toHaveBeenCalledWith(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
  });

  it("POST /rpc fails over to the next upstream on 429", async () => {
    const upstream = vi.fn(async (url: string) =>
      url === "http://rpc.local"
        ? new Response("rate limited", { status: 429 })
        : new Response(JSON.stringify({ jsonrpc: "2.0", result: "0x2", id: 1 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
    );
    vi.stubGlobal("fetch", upstream);

    const failoverApp = buildApp({
      provider: fakeProvider,
      signer: fakeSigner,
      rpcUrl: "http://rpc.local, http://rpc2.local",
      db,
      chainId: CHAIN_ID,
      geometry: GEOMETRY,
    });
    const payload = JSON.stringify({ jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 });
    const res = await failoverApp.handle(
      new Request("http://localhost/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: "2.0", result: "0x2", id: 1 });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("POST /rpc returns the last upstream's status when all upstreams fail", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 429 })));
    const payload = JSON.stringify({ jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 });
    const res = await app.handle(
      new Request("http://localhost/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
    );
    expect(res.status).toBe(429);
  });

  it("POST /rpc rejects an invalid JSON body with 400", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const res = await app.handle(
      new Request("http://localhost/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "not json",
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
  });

  it("GET /fund/state lists DB keepers plus future fleet keys with their balances", async () => {
    seedFleet();
    const addr1 = keeperAddress(HARDIHAT_MNEMONIC, 1);
    const addr2 = keeperAddress(HARDIHAT_MNEMONIC, 2);
    const addr3 = keeperAddress(HARDIHAT_MNEMONIC, 3);
    const app = fundApp({
      [addr1.toLowerCase()]: parseEther("10"),
      [addr2.toLowerCase()]: parseEther("5"),
      [addr3.toLowerCase()]: parseEther("1"), // a PRE-FUNDED future key
    });

    // FUND_COLD_PREVIEW is read per-request from env — pin it for the test
    const prev = process.env.FUND_COLD_PREVIEW;
    process.env.FUND_COLD_PREVIEW = "3";
    try {
      const res = await app.handle(request("GET", "/fund/state"));
      expect(res.status).toBe(200);
      const state = await res.json();

      // 2 DB rows + 3 future keys (floor 3 = future-key count; the existing
      // 0-pair keeper-2 is a DB row, not part of the future floor)
      expect(state.keepers).toHaveLength(5);
      const hot = state.keepers.find((k: { name: string }) => k.name === "restake-keeper-1");
      expect(hot).toMatchObject({
        address: addr1,
        role: "hot",
        pairs: 1,
        balanceWei: parseEther("10").toString(),
        ratio: "10.000000",
        exists: true,
      });
      const cold = state.keepers.find((k: { name: string }) => k.name === "restake-keeper-2");
      expect(cold).toMatchObject({
        address: addr2,
        pairs: 0,
        balanceWei: parseEther("5").toString(),
        ratio: null,
        exists: true,
      });

      // future keys appear with their REAL balances — the operator funds
      // them before they exist, and the page must show what arrived
      const future3 = state.keepers.find((k: { name: string }) => k.name === "restake-keeper-3");
      expect(future3).toMatchObject({
        address: addr3,
        role: "cold",
        pairs: 0,
        balanceWei: parseEther("1").toString(),
        ratio: null,
        exists: false,
      });
      const future4 = state.keepers.find((k: { name: string }) => k.name === "restake-keeper-4");
      expect(future4).toMatchObject({ exists: false, balanceWei: "0" });
      const future5 = state.keepers.find((k: { name: string }) => k.name === "restake-keeper-5");
      expect(future5).toMatchObject({ exists: false, balanceWei: "0" });
    } finally {
      if (prev === undefined) delete process.env.FUND_COLD_PREVIEW;
      else process.env.FUND_COLD_PREVIEW = prev;
    }
  });

  it("GET /fund/state previews at least the last plan's coldCount future keys", async () => {
    seedFleet();
    const app = fundApp({
      [keeperAddress(HARDIHAT_MNEMONIC, 1).toLowerCase()]: parseEther("1"),
    });
    // the operator plans to pre-fund 5 cold keepers (#2 exists, #3..#6 future)
    const planRes = await app.handle(
      request("POST", "/fund/plan", { amountMon: 0, coldCount: 5, coldAmountMon: 1 }),
    );
    expect(planRes.status).toBe(200);

    const prev = process.env.FUND_COLD_PREVIEW;
    process.env.FUND_COLD_PREVIEW = "3"; // below the plan's 5 — the floor must grow
    try {
      const res = await app.handle(request("GET", "/fund/state"));
      expect(res.status).toBe(200);
      const state = await res.json();
      const futureNames = state.keepers
        .filter((k: { exists: boolean }) => !k.exists)
        .map((k: { name: string }) => k.name);
      expect(futureNames).toEqual([
        "restake-keeper-3",
        "restake-keeper-4",
        "restake-keeper-5",
        "restake-keeper-6",
        "restake-keeper-7",
      ]);
    } finally {
      if (prev === undefined) delete process.env.FUND_COLD_PREVIEW;
      else process.env.FUND_COLD_PREVIEW = prev;
    }
  });

  it("GET /fund/state without a fleet mnemonic answers 503", async () => {
    const res = await app.handle(request("GET", "/fund/state")); // default app: no keeperMnemonic
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("KEEPER_MNEMONIC");
  });

  it("POST /fund/plan water-fills the deposit and pre-funds cold keepers", async () => {
    seedFleet();
    const addr1 = keeperAddress(HARDIHAT_MNEMONIC, 1);
    const addr2 = keeperAddress(HARDIHAT_MNEMONIC, 2);
    const addr3 = keeperAddress(HARDIHAT_MNEMONIC, 3);
    const app = fundApp({
      [addr1.toLowerCase()]: parseEther("10"), // 1 pair → ratio 10
      [addr2.toLowerCase()]: parseEther("5"), // 0 pairs → ∞, never water-filled
    });

    const res = await app.handle(
      request("POST", "/fund/plan", { amountMon: 5, coldCount: 2, coldAmountMon: 1 }),
    );
    expect(res.status).toBe(200);
    const plan = await res.json();

    // hot: the only keeper with pairs gets the whole deposit
    expect(plan.transfers).toHaveLength(3);
    expect(plan.transfers[0]).toMatchObject({
      name: "restake-keeper-1",
      address: addr1,
      amountWei: parseEther("5").toString(),
      kind: "hot",
      exists: true,
      ratioBefore: "10.000000",
      ratioAfter: "15.000000",
    });
    // cold: the current cold keeper, then the future key #3
    expect(plan.transfers[1]).toMatchObject({
      name: "restake-keeper-2",
      address: addr2,
      amountWei: parseEther("1").toString(),
      kind: "cold",
      exists: true,
      ratioBefore: null,
    });
    expect(plan.transfers[2]).toMatchObject({
      name: "restake-keeper-3",
      address: addr3,
      amountWei: parseEther("1").toString(),
      kind: "cold",
      exists: false,
    });
    expect(plan.totalWei).toBe(parseEther("7").toString());
    expect(plan.depositWei).toBe(parseEther("5").toString());
    expect(plan.coldWei).toBe(parseEther("2").toString());
    expect(plan.unusedWei).toBe("0");
  });

  it("POST /fund/plan reports the deposit as unused when no keeper has pairs", async () => {
    // only a cold keeper in the fleet — the water-fill has no participants
    db.upsertKeeper({ name: "restake-keeper-1", keyIndex: 1, role: "cold", everHot: false, spawnedAt: 0 });
    const addr1 = keeperAddress(HARDIHAT_MNEMONIC, 1);
    const app = fundApp({ [addr1.toLowerCase()]: parseEther("5") });

    const res = await app.handle(request("POST", "/fund/plan", { amountMon: 5 }));
    expect(res.status).toBe(200);
    const plan = await res.json();
    expect(plan.transfers).toHaveLength(0);
    expect(plan.unusedWei).toBe(parseEther("5").toString());
  });

  it("POST /fund/plan rejects an empty request and a bad amount", async () => {
    const empty = await app.handle(
      request("POST", "/fund/plan", { amountMon: 0, coldCount: 0, coldAmountMon: 0 }),
    );
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toContain("nothing to fund");

    const negative = await app.handle(
      request("POST", "/fund/plan", { amountMon: -1 }),
    );
    expect(negative.status).toBe(400);

    const missing = await app.handle(request("POST", "/fund/plan", {}));
    expect(missing.status).toBe(400);
  });

  it("unknown routes return a JSON 404", async () => {
    const res = await app.handle(request("GET", "/nope"));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not found");
  });

  it("GET /fund is the PAGE path, not the API (API lives at /fund/state)", async () => {
    // no static dir in tests → the fallback 404s; the API must never answer
    // at /fund, or the SPA page would return JSON instead of the bundle
    const res = await app.handle(request("GET", "/fund"));
    expect(res.status).toBe(404);
  });
});
