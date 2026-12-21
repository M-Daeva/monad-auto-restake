import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { Network, type Provider, type TxSigner } from "../common";
import { buildApp, type App } from "../backend/server-elysia";
import { deriveVaultAddress } from "../backend/vault-address";

const KEEPER = "0x1111111111111111111111111111111111111111" as Address;
const USER = "0x2222222222222222222222222222222222222222" as Address;
const RPC_URL = "http://rpc.local";
const CHAIN_ID = 20143; // Monad solonet
const GEOMETRY = { length: 100, delay: 50 };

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
let enrollmentPath: string;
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
  enrollmentPath = join(enrollmentDir, "keeper-enrollment.json");
  app = buildApp({
    provider: fakeProvider,
    signer: fakeSigner,
    rpcUrl: RPC_URL,
    enrollmentPath,
    chainId: CHAIN_ID,
    geometry: GEOMETRY,
  });
});

afterEach(() => {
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
    const body = { delegator: USER, vault: canonical, validatorId: 1 };

    const added = await app.handle(request("POST", "/enrollment", body));
    expect(added.status).toBe(200);
    expect((await added.json()).pairs).toHaveLength(1);
    expect(existsSync(enrollmentPath)).toBe(true);
    expect(readFileSync(enrollmentPath, "utf8")).toContain("server-elysia.ts");

    // same pair again → no duplicate
    const again = await app.handle(request("POST", "/enrollment", body));
    expect(again.status).toBe(200);
    expect((await again.json()).pairs).toHaveLength(1);

    // a vault that is not the derived one → 400, nothing written
    const wrong = await app.handle(
      request("POST", "/enrollment", { ...body, vault: KEEPER }),
    );
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error).toContain("canonical");
    expect((await app.handle(request("GET", "/enrollment")).then((r) => r.json())).pairs).toHaveLength(1);

    const removed = await app.handle(request("DELETE", "/enrollment", body));
    expect(removed.status).toBe(200);
    expect((await removed.json()).pairs).toHaveLength(0);
  });

  it("POST /enrollment rejects a non-integer validatorId", async () => {
    const res = await app.handle(
      request("POST", "/enrollment", {
        delegator: USER,
        vault: deriveVaultAddress(USER),
        validatorId: 1.5,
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
      enrollmentPath,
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
