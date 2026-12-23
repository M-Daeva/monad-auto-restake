import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Network, type Provider, type TxSigner } from "../common";
import { openDb, type KeeperDb } from "../backend/keeper/db";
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
  },
} as unknown as Provider;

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

  it("unknown routes return a JSON 404", async () => {
    const res = await app.handle(request("GET", "/nope"));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not found");
  });
});
