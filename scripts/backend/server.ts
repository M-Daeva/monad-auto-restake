// server.ts — the UI backend: faucet, EIP-7702 relay, keeper enrollment API.
//
//   bun run server
//
// One process serves ONE network. The UI talks to one server per deployment
// (localnet on the VPS, testnet, …). Endpoints:
//
//   GET    /info                 network, chain id, canonical AutoCompound,
//                                faucet policy, keeper (signer) address, epoch
//   POST   /faucet               { "address": "0x…" } → drip MON to the address
//   POST   /relay/authorization  { "authorization": {chainId, contractAddress,
//                                nonce, yParity, r, s} } → submit a type-0x04
//                                tx from the server's signer (third-party
//                                submission — the user signs, the server pays
//                                gas; spec §3.1 / D8: plain current nonce)
//   GET    /vault/address        ?owner=0x… → the owner's per-user vault
//                                (derived + deployed state + factory payload)
//   POST   /vault/deploy         { "owner": "0x…" } → deploy the owner's vault
//                                via the CREATE2 factory (admin pays gas,
//                                idempotent; spec §7 fallback)
//   GET    /enrollment           the keeper's enrollment set (pairs)
//   POST   /enrollment           { "delegator": "0x…", "validatorId": 1,
//                                "vault": "0x…"? } — add (vault = spec §7 pair)
//   DELETE /enrollment           { "delegator": "0x…", "validatorId": 1,
//                                "vault": "0x…"? } — remove
//
// The enrollment file is shared with the keeper (KEEPER_ENROLLMENT, default
// scripts/backend/keeper-enrollment.json); the keeper re-reads it every loop.
//
// Env:
//   SERVER_NETWORK        MonadLocalnet | MonadTestnet | Monad (default MonadLocalnet)
//   SERVER_PORT           default 8787
//   SERVER_STATIC_DIR     optional: serve a built UI from this directory
//   SERVER_CORS_ORIGIN    optional: restrict CORS to one origin (default *)
//   FAUCET_ENABLED        default: true on MonadLocalnet, false elsewhere
//   FAUCET_AMOUNT_MON     drip per request (default 30)
//   FAUCET_COOLDOWN_SEC   per-address cooldown (default 60)
import { dirname, join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import {
  createWalletClient,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  isHex,
  parseEther,
  zeroAddress,
  type Address,
  type Authorization,
  type Hex,
} from "viem";
import {
  createProvider,
  handleTx,
  monadStakingAbi,
  Network,
  STAKING_PRECOMPILE,
  waitForBalanceVisibility,
} from "../common";
import { deriveCanonicalAddress } from "./canonical-address";
import { deriveVaultAddress, deployVault, vaultStatus } from "./vault-address";
import { loadAdminSigner } from "./signer.node";
import { getRpc } from "./utils";

const NETWORK = (process.env.SERVER_NETWORK as Network) ?? Network.MonadLocalnet;
const PORT = Number(process.env.SERVER_PORT ?? 8787);
const STATIC_DIR = process.env.SERVER_STATIC_DIR;
const CORS_ORIGIN = process.env.SERVER_CORS_ORIGIN ?? "*";
const FAUCET_AMOUNT_MON = Number(process.env.FAUCET_AMOUNT_MON ?? 30);
const FAUCET_COOLDOWN_SEC = Number(process.env.FAUCET_COOLDOWN_SEC ?? 60);
const FAUCET_ENABLED =
  process.env.FAUCET_ENABLED === undefined
    ? NETWORK === Network.MonadLocalnet
    : process.env.FAUCET_ENABLED === "1" || process.env.FAUCET_ENABLED === "true";

const ENROLLMENT_PATH =
  process.env.KEEPER_ENROLLMENT ??
  new URL("./keeper-enrollment.json", import.meta.url).pathname;

const AUTO_COMPOUND = deriveCanonicalAddress();

// per-chain epoch geometry (mirrors keeper.ts; localnet fast-epoch override)
const EPOCH_GEOMETRY: Record<number, { length: number; delay: number }> = {
  20143: { length: 100, delay: 50 },
  10143: { length: 50_000, delay: 5_000 },
  143: { length: 50_000, delay: 5_000 },
};

// ── tx serialization ─────────────────────────────────────────────────────────

/** Serializes faucet/relay txs so concurrent requests don't race on nonces. */
function makeMutex() {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };
}

// ── enrollment ───────────────────────────────────────────────────────────────

interface Enrollment {
  /** delegator = the user's EOA. vault = optional per-user vault (spec §7):
   * when present, the keeper calls compoundFor on the vault instead. */
  pairs: { delegator: Address; vault?: Address; validatorId: number }[];
}

function readEnrollment(): Enrollment {
  if (!existsSync(ENROLLMENT_PATH)) return { pairs: [] };
  return JSON.parse(readFileSync(ENROLLMENT_PATH, "utf8")) as Enrollment;
}

function writeEnrollment(enrollment: Enrollment) {
  mkdirSync(dirname(ENROLLMENT_PATH), { recursive: true });
  writeFileSync(
    ENROLLMENT_PATH,
    JSON.stringify(
      {
        _note: `Managed by server.ts (network ${NETWORK}). The keeper reloads this file every loop.`,
        pairs: enrollment.pairs,
      },
      null,
      2,
    ),
  );
}

// ── responses ────────────────────────────────────────────────────────────────

function json(status: number, body: unknown, cors: string) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": cors,
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": "content-type",
    },
  });
}

async function readBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new Error("invalid JSON body");
  }
}

// ── server ───────────────────────────────────────────────────────────────────

async function main() {
  const signer = await loadAdminSigner();
  const provider = createProvider(NETWORK, getRpc(NETWORK), signer);
  const { client } = provider;
  const withTxLock = makeMutex();

  const chainId = await client.getChainId();
  const geometry = EPOCH_GEOMETRY[chainId];
  if (!geometry) throw new Error(`no epoch geometry for chain id ${chainId}`);
  const code = (await client.getCode({ address: AUTO_COMPOUND })) ?? "0x";
  if (code === "0x" && NETWORK !== Network.Monad) {
    console.warn(
      `⚠ AutoCompound canonical ${AUTO_COMPOUND} is EMPTY on ${NETWORK} — ` +
        `deploy it first: DEPLOY_CANONICAL=1 DEPLOY_NETWORK=${NETWORK} bun run canonical-address`,
    );
  }

  const wallet = createWalletClient({
    account: signer,
    chain: provider.chain,
    transport: http(getRpc(NETWORK)),
  });

  // per-address faucet cooldown
  const faucetCooldown = new Map<Address, number>();

  console.log(`\n═══ monad-auto-restake server ═══`);
  console.log(`network ${NETWORK} · chain id ${chainId} · rpc ${getRpc(NETWORK)}`);
  console.log(`signer/keeper ${signer.address} · port ${PORT}`);
  console.log(`AutoCompound ${AUTO_COMPOUND} (${code === "0x" ? "NOT deployed" : "deployed"})`);
  console.log(`faucet ${FAUCET_ENABLED ? `enabled: ${FAUCET_AMOUNT_MON} MON / ${FAUCET_COOLDOWN_SEC}s per address` : "disabled"}`);
  console.log(`enrollment ${ENROLLMENT_PATH}`);
  if (STATIC_DIR) console.log(`static UI ${STATIC_DIR}`);

  const server = Bun.serve({
    port: PORT,
    async fetch(req) {
      const url = new URL(req.url);
      const cors = CORS_ORIGIN;
      if (req.method === "OPTIONS") return json(204, {}, cors);

      try {
        // ── GET /info ──────────────────────────────────────────────────────
        if (req.method === "GET" && url.pathname === "/info") {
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
          return json(200, {
            network: NETWORK,
            chainId,
            block: block.toString(),
            epoch: epoch === null ? null : { epoch: epoch.toString(), inDelay, length: geometry.length, delay: geometry.delay },
            autoCompound: AUTO_COMPOUND,
            autoCompoundDeployed: code !== "0x",
            faucet: { enabled: FAUCET_ENABLED, amountMon: FAUCET_AMOUNT_MON, cooldownSec: FAUCET_COOLDOWN_SEC },
            keeper: signer.address,
            enrollment: readEnrollment().pairs,
          }, cors);
        }

        // ── faucet ─────────────────────────────────────────────────────────
        if (req.method === "POST" && url.pathname === "/faucet") {
          if (!FAUCET_ENABLED) return json(403, { error: "faucet disabled on this network — use the official faucet: https://faucet.monad.xyz" }, cors);
          const body = (await readBody(req)) as { address?: string };
          if (!body.address || !isAddress(body.address)) return json(400, { error: "invalid address" }, cors);
          const address = getAddress(body.address);

          const now = Date.now();
          const last = faucetCooldown.get(address) ?? 0;
          if (now - last < FAUCET_COOLDOWN_SEC * 1000) {
            return json(429, { error: `cooldown: try again in ${Math.ceil((FAUCET_COOLDOWN_SEC * 1000 - (now - last)) / 1000)}s` }, cors);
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
          return json(200, { txHash: receipt.transactionHash, amountMon: FAUCET_AMOUNT_MON, address }, cors);
        }

        // ── 7702 relay ─────────────────────────────────────────────────────
        if (req.method === "POST" && url.pathname === "/relay/authorization") {
          // the authorization arrives in viem's SignedAuthorization shape
          // (field `address` — the EIP-7702 wire name `contractAddress` is only
          // used in the JSON-RPC wallet_signAuthorization params)
          const body = (await readBody(req)) as { authorization?: Partial<Authorization> };
          const a = body.authorization;
          if (
            !a ||
            typeof a.chainId !== "number" ||
            !isAddress(a.address as Address) ||
            typeof a.nonce !== "number" ||
            typeof a.yParity !== "number" ||
            !isHex(a.r as Hex) ||
            !isHex(a.s as Hex)
          ) {
            return json(400, { error: "malformed authorization" }, cors);
          }
          if (a.chainId !== chainId) {
            return json(400, { error: `authorization chain id ${a.chainId} ≠ server chain id ${chainId}` }, cors);
          }
          const target = getAddress(a.address as Address);
          // only AutoCompound attaches / empty-designator revocations — bounds
          // what a hostile caller can make the server pay gas for
          if (target !== AUTO_COMPOUND && target !== zeroAddress) {
            return json(400, { error: "authorization target is not the canonical AutoCompound (or zero = revocation)" }, cors);
          }
          if (a.nonce < 0 || !Number.isInteger(a.nonce)) {
            return json(400, { error: "invalid nonce" }, cors);
          }

          const authorization = {
            address: target,
            chainId: a.chainId,
            nonce: a.nonce,
            yParity: a.yParity,
            r: a.r as Hex,
            s: a.s as Hex,
          } as Authorization;

          const hash = await withTxLock(() =>
            wallet.sendTransaction({
              to: signer.address,
              value: 0n,
              data: "0x",
              authorizationList: [authorization],
            }),
          );
          const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1 });
          return json(200, {
            txHash: hash,
            blockNumber: receipt.blockNumber.toString(),
            status: receipt.status,
            authorityNonce: a.nonce,
          }, cors);
        }

        // ── vault (spec §7 fallback) ───────────────────────────────────────
        if (req.method === "GET" && url.pathname === "/vault/address") {
          const owner = url.searchParams.get("owner") ?? "";
          if (!isAddress(owner)) return json(400, { error: "need ?owner=0x…" }, cors);
          const status = await vaultStatus(provider, getAddress(owner));
          return json(200, {
            owner: status.owner,
            vault: status.vault,
            deployed: status.deployed,
            codeMatches: status.codeMatches,
            deployData: status.deployData,
          }, cors);
        }
        if (req.method === "POST" && url.pathname === "/vault/deploy") {
          const body = (await readBody(req)) as { owner?: string };
          if (!body.owner || !isAddress(body.owner)) {
            return json(400, { error: "need { owner: '0x…' }" }, cors);
          }
          const owner = getAddress(body.owner);
          const result = await withTxLock(() => deployVault(NETWORK, owner));
          return json(200, {
            owner,
            vault: result.vault,
            alreadyDeployed: result.alreadyDeployed,
            txHash: result.txHash ?? null,
          }, cors);
        }

        // ── enrollment ─────────────────────────────────────────────────────
        if (req.method === "GET" && url.pathname === "/enrollment") {
          return json(200, { pairs: readEnrollment().pairs }, cors);
        }
        if ((req.method === "POST" || req.method === "DELETE") && url.pathname === "/enrollment") {
          const body = (await readBody(req)) as {
            delegator?: string;
            vault?: string;
            validatorId?: number;
          };
          if (!body.delegator || !isAddress(body.delegator) || !Number.isInteger(body.validatorId)) {
            return json(400, { error: "need { delegator: '0x…', validatorId: <uint64> }" }, cors);
          }
          const delegator = getAddress(body.delegator);
          // a vault pair must name the vault derived from the delegator —
          // anything else would enroll a keeper call to the wrong contract
          const vault =
            body.vault !== undefined
              ? (() => {
                  if (!isAddress(body.vault)) throw new Error("vault must be an address");
                  const derived = deriveVaultAddress(delegator);
                  if (getAddress(body.vault) !== derived) {
                    throw new Error(
                      `vault ${body.vault} is not the canonical vault for delegator ${delegator} (derived: ${derived})`,
                    );
                  }
                  return derived;
                })()
              : undefined;
          const samePair = (p: Enrollment["pairs"][number]) =>
            p.delegator.toLowerCase() === delegator.toLowerCase() &&
            (p.vault ?? "").toLowerCase() === (vault ?? "").toLowerCase() &&
            p.validatorId === body.validatorId;
          const enrollment = readEnrollment();
          const exists = enrollment.pairs.some(samePair);
          if (req.method === "POST" && !exists) {
            enrollment.pairs.push({ delegator, ...(vault ? { vault } : {}), validatorId: body.validatorId! });
            writeEnrollment(enrollment);
          }
          if (req.method === "DELETE" && exists) {
            enrollment.pairs = enrollment.pairs.filter((p) => !samePair(p));
            writeEnrollment(enrollment);
          }
          return json(200, { pairs: enrollment.pairs }, cors);
        }

        // ── static UI (optional, for VPS deployments) ──────────────────────
        if (STATIC_DIR && req.method === "GET") {
          const rel = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
          const file = Bun.file(join(STATIC_DIR, rel));
          if (await file.exists()) {
            return new Response(file, {
              headers: { "access-control-allow-origin": cors },
            });
          }
          const index = Bun.file(join(STATIC_DIR, "index.html"));
          if (await index.exists()) {
            return new Response(index, {
              headers: { "access-control-allow-origin": cors },
            });
          }
        }

        return json(404, { error: "not found" }, cors);
      } catch (error) {
        console.error(`✗ ${req.method} ${url.pathname}:`, (error as Error).message.split("\n")[0]);
        return json(500, { error: (error as Error).message.split("\n")[0] }, cors);
      }
    },
  });

  console.log(`listening on http://localhost:${server.port}\n`);
}

main().catch((error) => {
  console.error("\n❌ server failed:", error);
  process.exit(1);
});
