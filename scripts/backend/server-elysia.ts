// server-elysia.ts — the UI backend on Elysia (the only backend: the hand-rolled
// Bun.serve server.ts was deleted after this port was validated on the VPS).
// Endpoints: faucet, vault deploy/derivation, keeper enrollment, /rpc proxy,
// static UI — plus swagger docs, helmet headers, per-IP rate limiting and
// schema-validated bodies (docs/deployment.md §9). Enrollment persists to the
// keeper SQLite DB (keeper/db.ts — pairs table, keeper = NULL until the
// keeper manager assigns them; D17).
//
//   bun run server-elysia
//
// Endpoints (identical contract to server.ts):
//   GET    /info                network, chain id, faucet policy, keeper
//                               (signer) address, epoch
//   POST   /faucet              { "address": "0x…" } → drip MON to the address
//   GET    /vault/address       ?owner=0x… → the owner's per-user vault
//   POST   /vault/deploy        { "owner": "0x…" } → deploy via CREATE2 factory
//   GET    /enrollment          the keeper's enrollment set (pairs)
//   POST   /enrollment          { delegator, vault, validatorId, sig } — add a
//                               pair; sig = the DELEGATOR's EIP-712 signature
//                               over { op:"add", delegator, vault, validatorId }
//                               (the wallet signature is the enrollment auth)
//   DELETE /enrollment          same body, op:"remove" — remove the pair
//   POST   /rpc                 JSON-RPC proxy to the chain (VPS deployments)
//   GET    /fund/state          keeper-fleet funding state (the unlisted
//                               /fund page — the PAGE owns /fund via the SPA
//                               fallback, the API lives under /fund/state +
//                               /fund/plan): per-keeper pairs/balance/ratio
//                               for every DB keeper PLUS the next derivable
//                               fleet keys (exists=false, fundable BEFORE
//                               they exist — their balances are included so
//                               pre-funded future keepers show up)
//   POST   /fund/plan           { amountMon, coldCount, coldAmountMon } →
//                               the distribution plan (keeper/fund.ts ratio
//                               water-fill). The server only COMPUTES: the
//                               operator's connected wallet sends the
//                               transfers — /fund is permissionless by design
//   GET    /swagger             interactive API docs
//   GET    *                    static UI (SERVER_STATIC_DIR, SPA fallback)
//
// Env (all server.ts vars unchanged, plus):
//   SERVER_RPC_PROXY_URLS  upstream JSON-RPC list for /rpc, comma-separated;
//                          the proxy fails over to the next entry on 429/5xx
//                          (SERVER_RPC_PROXY_URL still works as a single URL)
//                          default testnet: <network RPC>,https://monad-testnet.drpc.org
//   MONAD_*_RPC_URLS       the backend's OWN RPC list (comma-separated) — the
//                          provider fails over from a failed endpoint to a
//                          healthy one (scripts/common/provider.ts)
//   RATE_LIMIT_MAX         per-IP API requests per RATE_LIMIT_WINDOW_SEC (default 300)
//   RPC_RATE_LIMIT_MAX     per-IP /rpc requests per window (default 1000 — wallets
//                          are bursty; a tight API budget breaks them)
//   RATE_LIMIT_WINDOW_SEC  window in seconds (default 60)
//   KEEPER_MNEMONIC        the fleet mnemonic — ALSO read here (not only by the
//                          keeper manager): /fund derives keeper addresses from
//                          it. Required off-localnet (the hardhat dev mnemonic
//                          is the localnet default), same as the manager.
//   KEEPER_PM2_PREFIX      keeper pm2 name prefix (default "restake-keeper") —
//                          labels the future fleet keys in the /fund state
//   FUND_COLD_PREVIEW      floor of future fleet keys GET /fund/state previews
//                          (default 3); grows with the last plan's coldCount
//                          and every future key that already holds a balance
// The limiter keys clients on X-Forwarded-For (Caddy sets it): Bun's
// requestIP() only sees the proxy's socket address, which would merge EVERY
// visitor into one bucket and 429 the whole site (see docs/deployment.md §9).
import { cors } from "@elysiajs/cors";
import { swagger } from "@elysiajs/swagger";
import { Elysia, t } from "elysia";
import { helmet } from "elysia-helmet";
import { rateLimit } from "elysia-rate-limit";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import {
  BaseError,
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  getAddress,
  isAddress,
  parseEther,
  recoverTypedDataAddress,
  type Address,
} from "viem";
import {
  createProviderFromList,
  handleTx,
  monadStakingAbi,
  Network,
  STAKING_PRECOMPILE,
  waitForBalanceVisibility,
  type Provider,
  type TxSigner,
} from "../common";
import { openDb, type KeeperDb } from "./keeper/db";
import { coldTargets, distributeDeposit, formatRatio } from "./keeper/fund";
import { geometryFor } from "./keeper/geometry";
import { HARDIHAT_MNEMONIC, keeperAddress, keeperName } from "./keeper/keys";
import { loadAdminSigner } from "./signer.node";
import { getRpc, getRpcList } from "./utils";
import { deriveVaultAddress, deployVault, vaultStatus } from "./vault-address";

const NETWORK = (process.env.SERVER_NETWORK as Network) ?? Network.MonadLocalnet;
const PORT = Number(process.env.SERVER_PORT ?? 8787);
const STATIC_DIR = process.env.SERVER_STATIC_DIR;
const CORS_ORIGIN = process.env.SERVER_CORS_ORIGIN ?? "*";
const RPC_PROXY_URLS = (
  process.env.SERVER_RPC_PROXY_URLS ??
  process.env.SERVER_RPC_PROXY_URL ??
  (NETWORK === Network.MonadTestnet
    ? `${getRpc(NETWORK)},https://monad-testnet.drpc.org`
    : getRpc(NETWORK))
).trim();
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX ?? 300);
const RPC_RATE_LIMIT_MAX = Number(process.env.RPC_RATE_LIMIT_MAX ?? 1000);
const RATE_LIMIT_WINDOW_SEC = Number(process.env.RATE_LIMIT_WINDOW_SEC ?? 60);
const FAUCET_AMOUNT_MON = Number(process.env.FAUCET_AMOUNT_MON ?? 30);
const FAUCET_COOLDOWN_SEC = Number(process.env.FAUCET_COOLDOWN_SEC ?? 60);
const FAUCET_ENABLED =
  process.env.FAUCET_ENABLED === undefined
    ? NETWORK === Network.MonadLocalnet
    : process.env.FAUCET_ENABLED === "1" || process.env.FAUCET_ENABLED === "true";

// per-chain epoch geometry (keeper/geometry.ts — shared with keeper + manager)

// ── tx serialization ─────────────────────────────────────────────────────────

/** First useful line of an error for API responses. viem RPC errors wrap the
 * real reason (e.g. "Signer had insufficient balance") in `cause.details` —
 * the outer message's first line is generic ("Missing or invalid
 * parameters.") and useless to a user. */
function errorLine(error: unknown): string {
  if (error instanceof BaseError) {
    const found = error.walk(
      (e) => typeof (e as { details?: string }).details === "string",
    ) as { details?: string } | null;
    if (found?.details) return found.details;
  }
  const cause = (error as { cause?: { details?: string } }).cause;
  if (cause?.details) return cause.details;
  return (error as Error).message.split("\n")[0];
}

/** Serializes faucet/vault txs so concurrent requests don't race on nonces. */
function makeMutex() {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };
}

// ── enrollment ───────────────────────────────────────────────────────────────
//
// Mutations are authorized by the DELEGATOR's wallet signature (EIP-712): the
// vault owner signs the exact op + pair they submit, and the server recovers
// the signer — the wallet itself is the enrollment permission (no API keys,
// no admin ssh). The chain id in the domain blocks cross-chain replay; add and
// remove are idempotent, so replays are harmless.
//
// MUST stay in sync with the UI repo (src/vaultFlow.ts) — same sync contract
// as abis.ts.

export const ENROLLMENT_DOMAIN = {
  name: "Monad Auto-Restake",
  version: "1",
} as const;

export const ENROLLMENT_TYPES = {
  Enrollment: [
    { name: "op", type: "string" },
    { name: "delegator", type: "address" },
    { name: "vault", type: "address" },
    { name: "validatorId", type: "uint64" },
  ],
} as const;

export type EnrollmentOp = "add" | "remove";

interface EnrollmentPair {
  delegator: Address;
  vault: Address;
  validatorId: number;
}

/** The enrollment set as the API exposes it (from the keeper DB, pairs table). */
function listEnrollment(db: KeeperDb): { pairs: EnrollmentPair[] } {
  return {
    pairs: db.listPairs().map((p) => ({
      delegator: p.delegator as Address,
      vault: p.vault as Address,
      validatorId: p.validatorId,
    })),
  };
}

// ── static UI ────────────────────────────────────────────────────────────────

/** MIME types for the static UI bundle (the server serves the SPA itself). */
const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** Serves a static file via node:fs so the handler works under Bun AND Node
 * (vitest workers are Node — Bun.file would crash there). */
function staticFile(filePath: string): Response {
  return new Response(readFileSync(filePath), {
    headers: {
      "content-type": STATIC_MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream",
    },
  });
}

// ── rate limiting ────────────────────────────────────────────────────────────

const RPC_PATH = "/rpc";

/** True for the JSON-RPC proxy path (wallet + UI chain reads). */
function isRpcRequest(request: Request): boolean {
  return new URL(request.url).pathname === RPC_PATH;
}

/** True for static bundle files — page loads must not eat the API budget. */
function isStaticAsset(request: Request): boolean {
  return request.method === "GET" && /\.[a-z0-9]{1,10}$/i.test(new URL(request.url).pathname);
}

/** Client IP for rate-limit keys: X-Forwarded-For first (Caddy sets it — Bun's
 * requestIP() reports the proxy's own address 127.0.0.1, which would put every
 * visitor in one shared bucket), falling back to the socket address. */
function clientIp(
  request: Request,
  server?: { requestIP?: (r: Request) => { address?: string } | null } | null,
): string {
  const raw = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  // strip an optional port: "[v6]:port" or "v4:port"; a bare IPv6 has more
  // than one colon and must be kept whole (the key only needs determinism)
  let first = raw;
  if (first.startsWith("[") && first.includes("]")) {
    first = first.slice(1, first.indexOf("]"));
  } else if (first.split(":").length === 2) {
    first = first.split(":")[0];
  }
  if (first) return first;
  try {
    return server?.requestIP?.(request)?.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

// ── app ──────────────────────────────────────────────────────────────────────

export interface ServerDeps {
  provider: Provider;
  signer: TxSigner;
  /** upstream JSON-RPC for POST /rpc, comma-separated for failover */
  rpcUrl: string;
  /** the keeper SQLite DB — enrollment lives in its pairs table (D17) */
  db: KeeperDb;
  /** chain id of the served network (epoch-geometry lookup) */
  chainId: number;
  geometry: { length: number; delay: number };
  /** fleet mnemonic — /fund derives keeper addresses from it (empty = /fund
   * answers 503; keep the mnemonic off the server if funding pages are not
   * served). Localnet fallback: the hardhat dev mnemonic. */
  keeperMnemonic?: string;
  /** keeper pm2 name prefix (labels future cold keepers in the /fund queue) */
  keeperPm2Prefix?: string;
}

/** Builds the app with injected deps (tests pass a fake provider + temp DB). */
export function buildApp({
  provider,
  signer,
  rpcUrl,
  db,
  chainId,
  geometry,
  keeperMnemonic = "",
  keeperPm2Prefix = "restake-keeper",
}: ServerDeps) {
  const { client } = provider;
  const rpcUrls = rpcUrl
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  const withTxLock = makeMutex();
  // per-address faucet cooldown (in-memory)
  const faucetCooldown = new Map<Address, number>();
  // read at build time (not module import) so tests can control it — the
  // module-level read would leak the dev machine's .env into test runs
  const staticDir = process.env.SERVER_STATIC_DIR;

  /** 40-hex-char address shape; handlers checksum-normalize via getAddress(). */
  const addressSchema = t.String({ pattern: "^0x[0-9a-fA-F]{40}$" });
  const enrollmentBody = t.Object({
    delegator: addressSchema,
    vault: addressSchema,
    validatorId: t.Number({ minimum: 0, multipleOf: 1 }),
    // 65-byte EIP-712 signature (64-byte EIP-2098 accepted too)
    sig: t.String({ pattern: "^0x[0-9a-fA-F]{128,130}$" }),
  });

  /** Per-app EIP-712 domain: the chain id binds signatures to this network. */
  const enrollmentDomain = { ...ENROLLMENT_DOMAIN, chainId } as const;

  const app = new Elysia()
    .use(
      cors({
        origin: CORS_ORIGIN, // "*" by default; SERVER_CORS_ORIGIN pins the page origin
        methods: ["GET", "POST", "DELETE"],
        allowedHeaders: ["content-type"],
      }),
    )
    .use(
      // same policy as orbit-controller-elysia; CSP report-only so the built
      // React app served from SERVER_STATIC_DIR is never blocked
      helmet({
        crossOriginEmbedderPolicy: { policy: "credentialless" },
        crossOriginOpenerPolicy: true,
        crossOriginResourcePolicy: { policy: "cross-origin" },
        dnsPrefetchControl: true,
        frameguard: true,
        hidePoweredBy: true,
        hsts: true,
        ieNoOpen: true,
        noSniff: true,
        permittedCrossDomainPolicies: true,
        referrerPolicy: true,
        xssFilter: true,
        contentSecurityPolicy: { reportOnly: true },
      }),
    )
    .use(
      rateLimit({
        duration: RATE_LIMIT_WINDOW_SEC * 1000,
        // /rpc (wallet traffic) gets its own, much larger budget — the key is
        // tier-suffixed so API requests and RPC requests never share counters
        max: (_key, request) => (isRpcRequest(request) ? RPC_RATE_LIMIT_MAX : RATE_LIMIT_MAX),
        generator: (request, server) =>
          `${clientIp(request, server)}|${isRpcRequest(request) ? "rpc" : "api"}`,
        skip: (request) => isStaticAsset(request),
        errorResponse: new Response(JSON.stringify({ error: "rate limit exceeded — retry shortly" }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
      }),
    )
    .use(swagger({ path: "/swagger" }))
    .onError(({ code, error, set }) => {
      set.status = code === "VALIDATION" ? 400 : 500;
      return { error: errorLine(error) };
    })

    // ── GET /info ──────────────────────────────────────────────────────────
    .get("/info", async () => {
      const block = await client.getBlockNumber();
      const { data } = await client.call({
        to: STAKING_PRECOMPILE,
        data: encodeFunctionData({ abi: monadStakingAbi, functionName: "getEpoch", args: [] }),
      });
      let epoch: bigint | null = null;
      let inDelay: boolean | null = null;
      if (data) {
        const [e, d] = decodeFunctionResult({
          abi: monadStakingAbi,
          functionName: "getEpoch",
          data,
        }) as [bigint, boolean];
        epoch = e;
        inDelay = d;
      }
      return {
        network: NETWORK,
        chainId,
        block: block.toString(),
        epoch:
          epoch === null
            ? null
            : { epoch: epoch.toString(), inDelay, length: geometry.length, delay: geometry.delay },
        faucet: { enabled: FAUCET_ENABLED, amountMon: FAUCET_AMOUNT_MON, cooldownSec: FAUCET_COOLDOWN_SEC },
        keeper: signer.address,
        enrollment: listEnrollment(db).pairs,
      };
    })

    // ── faucet ─────────────────────────────────────────────────────────────
    .post(
      "/faucet",
      async ({ body, set }) => {
        if (!FAUCET_ENABLED) {
          set.status = 403;
          return { error: "faucet disabled on this network — use the official faucet: https://faucet.monad.xyz" };
        }
        const address = getAddress(body.address);

        const now = Date.now();
        const last = faucetCooldown.get(address) ?? 0;
        if (now - last < FAUCET_COOLDOWN_SEC * 1000) {
          set.status = 429;
          return {
            error: `cooldown: try again in ${Math.ceil((FAUCET_COOLDOWN_SEC * 1000 - (now - last)) / 1000)}s`,
          };
        }
        faucetCooldown.set(address, now);

        const amount = parseEther(String(FAUCET_AMOUNT_MON));
        const receipt = await withTxLock(() =>
          handleTx(provider, { to: address, data: "0x", value: amount }, { executor: signer }),
        );
        // solonet txpool checks balances 3 blocks back — let the funding age
        // before the recipient sends their first tx (KNOWLEDGE.md §4)
        if (NETWORK === Network.MonadLocalnet) {
          await waitForBalanceVisibility(client, BigInt(receipt.blockNumber));
        }
        return { txHash: receipt.transactionHash, amountMon: FAUCET_AMOUNT_MON, address };
      },
      { body: t.Object({ address: addressSchema }) },
    )

    // ── vault (spec §3) ─────────────────────────────────────────────────────
    .get(
      "/vault/address",
      async ({ query }) => {
        const owner = getAddress(query.owner);
        const status = await vaultStatus(provider, owner);
        return {
          owner: status.owner,
          vault: status.vault,
          deployed: status.deployed,
          codeMatches: status.codeMatches,
          deployData: status.deployData,
        };
      },
      { query: t.Object({ owner: addressSchema }) },
    )
    .post(
      "/vault/deploy",
      async ({ body, set }) => {
        const owner = getAddress(body.owner);
        // Pre-flight: the public testnet RPC rejects an underfunded sender
        // with a generic -32000 — fail here with an actionable message
        // instead of "Missing or invalid parameters." Deploy ≈ 1.2M gas ≈
        // 0.15 MON at current fees; require a little headroom.
        try {
          const balance = await client.getBalance({ address: signer.address });
          if (balance < parseEther("0.2")) {
            set.status = 402;
            return {
              error: `keeper signer ${signer.address} has only ${Number(formatEther(balance)).toFixed(4)} MON on ${NETWORK} — fund it at https://faucet.monad.xyz (up to 50 MON / 24 h) and retry`,
            };
          }
        } catch {
          /* balance probe failed — proceed; the send error will surface the reason */
        }
        const result = await withTxLock(() => deployVault(NETWORK, owner));
        return {
          owner,
          vault: result.vault,
          alreadyDeployed: result.alreadyDeployed,
          txHash: result.txHash ?? null,
        };
      },
      { body: t.Object({ owner: addressSchema }) },
    )

    // ── enrollment ─────────────────────────────────────────────────────────
    .get("/enrollment", () => listEnrollment(db))
    .post(
      "/enrollment",
      ({ body, set }) => mutateEnrollment("add", body, set),
      { body: enrollmentBody },
    )
    .delete(
      "/enrollment",
      ({ body, set }) => mutateEnrollment("remove", body, set),
      { body: enrollmentBody },
    )

    // ── /rpc: JSON-RPC proxy (VPS deployments, docs/deployment.md) ─────────
    .post("/rpc", async ({ request, set }) => {
      const body = await request.text();
      try {
        JSON.parse(body);
      } catch {
        set.status = 400;
        return { error: "invalid JSON-RPC body" };
      }
      // fail over on upstream throttling/outage: the public testnet RPC 429s
      // datacenter IPs, and a dead endpoint answers 401. Real JSON-RPC errors
      // (400, or 200 with an error object) pass through untouched.
      const FAILOVER_STATUSES = new Set([401, 403, 429, 502, 503, 504]);
      let lastStatus = 502;
      let lastBody = JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: "no RPC upstream reachable" },
      });
      for (const url of rpcUrls) {
        let upstream: Response;
        try {
          upstream = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          });
        } catch (error) {
          console.warn(`[rpc] upstream ${url} unreachable (${errorLine(error)}) — failing over`);
          continue;
        }
        const text = await upstream.text();
        lastStatus = upstream.status;
        lastBody = text;
        if (!FAILOVER_STATUSES.has(upstream.status)) {
          return new Response(text, {
            status: upstream.status,
            headers: { "content-type": "application/json" },
          });
        }
        console.warn(`[rpc] upstream ${url} answered ${upstream.status} — failing over`);
      }
      return new Response(lastBody, {
        status: lastStatus,
        headers: { "content-type": "application/json" },
      });
    })

    // ── /fund: keeper-fleet funding (unlisted, permissionless — the
    // operator's connected wallet sends the transfers, the server only
    // computes the plan; pairs live in its DB, balances come from the chain).
    // The PAGE lives at /fund (SPA fallback serves index.html there) — the
    // API must NOT claim GET /fund, or the page would return JSON instead.
    .get("/fund/state", async ({ set }) => {
      if (!keeperMnemonic) {
        set.status = 503;
        return { error: "KEEPER_MNEMONIC is not set on the server — /fund cannot derive keeper addresses" };
      }
      const { keepers, rows } = await fundState();
      // Future fleet keys are part of the fleet state TOO, with their real
      // balances: the operator funds them BEFORE they exist, so the page must
      // show what has already arrived on them. The preview floor is
      // FUND_COLD_PREVIEW, raised by the last plan's coldCount (the operator
      // targeted N cold keepers → the state keeps showing them), and any
      // further key with a NON-ZERO balance is included too — funded keys
      // must never be invisible. Capped at 20 future keys.
      const maxIndex = rows.reduce((m, r) => Math.max(m, r.keyIndex), 0);
      const floor = Math.max(
        Number(process.env.FUND_COLD_PREVIEW ?? 3),
        Number(db.getMeta("fund_last_cold_count") ?? 0),
      );
      const future: {
        name: string;
        address: Address;
        role: "cold";
        pairs: 0;
        balanceWei: string;
        ratio: null;
        exists: false;
      }[] = [];
      for (let i = maxIndex + 1; future.length < 20; i++) {
        const address = keeperAddress(keeperMnemonic, i);
        const balanceWei = await client.getBalance({ address });
        if (balanceWei === 0n && future.length >= floor) break;
        future.push({
          name: keeperName(keeperPm2Prefix, i),
          address,
          role: "cold",
          pairs: 0,
          balanceWei: balanceWei.toString(),
          ratio: null,
          exists: false,
        });
      }
      return { keepers: [...keepers, ...future] };
    })
    .post(
      "/fund/plan",
      async ({ body, set }) => {
        let depositWei: bigint;
        let coldAmountWei: bigint;
        try {
          depositWei = parseEther(String(body.amountMon));
          coldAmountWei = parseEther(String(body.coldAmountMon));
        } catch {
          set.status = 400;
          return { error: "amountMon / coldAmountMon must be decimal MON amounts (≤ 18 decimals)" };
        }
        if (depositWei === 0n && (body.coldCount === 0 || coldAmountWei === 0n)) {
          set.status = 400;
          return { error: "nothing to fund — set amountMon, or coldCount with coldAmountMon" };
        }
        if (!keeperMnemonic) {
          set.status = 503;
          return { error: "KEEPER_MNEMONIC is not set on the server — /fund cannot derive keeper addresses" };
        }
        const { keepers, rows } = await fundState();
        // the ratio water-fill over keepers WITH pairs (0-pair keepers have
        // ratio ∞ and are funded separately, below — keeper/fund.ts)
        const { transfers, unusedWei } = distributeDeposit(
          keepers
            .filter((k) => k.pairs > 0)
            .map((k) => ({
              name: k.name,
              address: k.address,
              pairs: k.pairs,
              balanceWei: BigInt(k.balanceWei),
            })),
          depositWei,
        );
        // cold pre-funding: the current 0-pair keeper(s) first, then future
        // fleet keys (fundable BEFORE the manager spawns them)
        if (body.coldCount > 0 && coldAmountWei > 0n) {
          for (const t of coldTargets({
            mnemonic: keeperMnemonic,
            prefix: keeperPm2Prefix,
            existing: keepers.map((k, i) => ({ name: k.name, keyIndex: rows[i].keyIndex, pairs: k.pairs })),
            count: body.coldCount,
          })) {
            transfers.push({
              name: t.name,
              address: t.address,
              amountWei: coldAmountWei,
              pairs: 0,
              ratioBefore: null,
              ratioAfter: null,
              kind: "cold",
              exists: t.exists,
            });
          }
          // remember how many cold keepers the operator targets — the state
          // endpoint keeps previewing at least that many future keys
          db.setMeta("fund_last_cold_count", String(body.coldCount));
        }
        return {
          transfers: transfers.map((t) => ({ ...t, amountWei: t.amountWei.toString() })),
          totalWei: transfers.reduce((s, t) => s + t.amountWei, 0n).toString(),
          depositWei: depositWei.toString(),
          coldWei: (coldAmountWei * BigInt(body.coldCount)).toString(),
          unusedWei: unusedWei.toString(),
        };
      },
      {
        body: t.Object({
          amountMon: t.Number({ minimum: 0 }),
          coldCount: t.Number({ minimum: 0, maximum: 20, multipleOf: 1, default: 0 }),
          coldAmountMon: t.Number({ minimum: 0, default: 0 }),
        }),
      },
    )

    // ── static UI + 404 (optional, for VPS deployments) ────────────────────
    .all("*", async ({ request, path, set }) => {
      if (request.method === "GET" && staticDir) {
        const rel = path === "/" ? "index.html" : path;
        const filePath = join(staticDir, rel);
        if (existsSync(filePath) && statSync(filePath).isFile()) return staticFile(filePath);
        // SPA fallback: unknown paths serve index.html
        const index = join(staticDir, "index.html");
        if (existsSync(index) && statSync(index).isFile()) return staticFile(index);
      }
      set.status = 404;
      return { error: "not found" };
    });

  /** keeper rows + pair counts + HD-derived addresses + chain balances — the
   * shared feed for GET /fund and POST /fund/plan. */
  async function fundState() {
    const rows = db.listKeepers();
    const pairs = db.listPairs();
    const keepers: {
      name: string;
      address: Address;
      role: "cold" | "hot";
      pairs: number;
      balanceWei: string;
      ratio: string | null;
      exists: boolean;
    }[] = [];
    for (const row of rows) {
      const address = keeperAddress(keeperMnemonic, row.keyIndex);
      const count = pairs.filter((p) => p.keeper === row.name).length;
      const balanceWei = await client.getBalance({ address });
      keepers.push({
        name: row.name,
        address,
        role: row.role,
        pairs: count,
        balanceWei: balanceWei.toString(),
        ratio: count > 0 ? formatRatio(balanceWei, count) : null,
        exists: true,
      });
    }
    return { keepers, rows };
  }

  /** shared POST/DELETE enrollment logic (vault must be the canonical pair,
   * and the delegator must have signed the exact op + pair) */
  async function mutateEnrollment(
    op: EnrollmentOp,
    body: { delegator: string; vault: string; validatorId: number; sig: string },
    set: { status?: number | string },
  ) {
    const delegator = getAddress(body.delegator);
    // every pair is a vault pair: the vault must be the one derived from the
    // delegator — anything else would enroll a keeper call to the wrong contract
    const derived = deriveVaultAddress(delegator);
    if (!isAddress(body.vault)) {
      set.status = 400;
      return { error: "need { vault: '0x…' } — the vault derived from the delegator" };
    }
    const vault = getAddress(body.vault);
    if (vault !== derived) {
      set.status = 400;
      return {
        error: `vault ${body.vault} is not the canonical vault for delegator ${delegator} (derived: ${derived})`,
      };
    }

    // the delegator's wallet signature over { op, delegator, vault, validatorId }
    // on THIS chain is the enrollment permission — recover and compare
    let recovered: Address;
    try {
      recovered = await recoverTypedDataAddress({
        domain: enrollmentDomain,
        types: ENROLLMENT_TYPES,
        primaryType: "Enrollment",
        message: {
          op,
          delegator,
          vault,
          validatorId: BigInt(body.validatorId),
        } as const,
        signature: body.sig as `0x${string}`,
      });
    } catch {
      recovered = "0x0000000000000000000000000000000000000000";
    }
    if (recovered.toLowerCase() !== delegator.toLowerCase()) {
      set.status = 401;
      return {
        error: `enrollment signature invalid — the delegator's wallet must sign this ${op} request (EIP-712)`,
      };
    }
    // the keeper DB is the enrollment store (D17): the pair row is idempotent
    // (UNIQUE triple), and the keeper manager assigns it to a keeper fleet slot
    if (op === "add") {
      db.addPair({ delegator, vault, validatorId: body.validatorId });
    } else {
      db.removePair(delegator, vault, body.validatorId);
    }
    return listEnrollment(db);
  }

  return app;
}

/** The fully-typed Elysia instance buildApp returns (generic; not bare Elysia). */
export type App = ReturnType<typeof buildApp>;

// ── entry ────────────────────────────────────────────────────────────────────

async function main() {
  const signer = await loadAdminSigner();
  const rpcUrls = getRpcList(NETWORK);
  const provider = createProviderFromList(NETWORK, rpcUrls, signer);
  const chainId = await provider.client.getChainId();
  const geometry = geometryFor(chainId);
  const db = openDb(process.env.KEEPER_DB ?? new URL("./keeper-db.sqlite", import.meta.url).pathname);
  // the fleet mnemonic for /fund (keeper address derivation) — the manager's
  // KEEPER_MNEMONIC, same localnet fallback (keeper/keys.ts)
  const keeperMnemonic =
    process.env.KEEPER_MNEMONIC?.trim() ||
    (NETWORK === Network.MonadLocalnet ? HARDIHAT_MNEMONIC : "");

  console.log(`\n═══ monad-auto-restake server (elysia) ═══`);
  console.log(`network ${NETWORK} · chain id ${chainId} · rpc ${rpcUrls.join(", ")}`);
  console.log(`signer/keeper ${signer.address} · port ${PORT}`);
  console.log(
    `faucet ${FAUCET_ENABLED ? `enabled: ${FAUCET_AMOUNT_MON} MON / ${FAUCET_COOLDOWN_SEC}s per address` : "disabled"}`,
  );
  console.log(
    `rate limit ${RATE_LIMIT_MAX} API / ${RPC_RATE_LIMIT_MAX} rpc req / ${RATE_LIMIT_WINDOW_SEC}s per client IP`,
  );
  console.log(`rpc proxy → ${RPC_PROXY_URLS}`);
  console.log(`enrollment db ${process.env.KEEPER_DB ?? "scripts/backend/keeper-db.sqlite"}`);
  if (STATIC_DIR) console.log(`static UI ${STATIC_DIR}`);
  console.log(`fund page ${keeperMnemonic ? "enabled" : "DISABLED — set KEEPER_MNEMONIC for /fund"}`);

  const app = buildApp({
    provider,
    signer,
    rpcUrl: RPC_PROXY_URLS,
    db,
    chainId,
    geometry,
    keeperMnemonic,
    keeperPm2Prefix: process.env.KEEPER_PM2_PREFIX ?? "restake-keeper",
  });
  app.listen({ port: PORT, hostname: "0.0.0.0" });
  console.log(`listening on http://0.0.0.0:${PORT} · docs http://localhost:${PORT}/swagger\n`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("\n❌ server failed:", error);
    process.exit(1);
  });
}
