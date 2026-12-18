// server.ts — the UI backend: faucet, vault deploy/derivation, keeper enrollment.
//
//   bun run server
//
// One process serves ONE network. The UI talks to one server per deployment
// (localnet on the VPS, testnet, …). Endpoints:
//
//   GET    /info                 network, chain id, faucet policy, keeper
//                                (signer) address, epoch
//   POST   /faucet               { "address": "0x…" } → drip MON to the address
//   GET    /vault/address        ?owner=0x… → the owner's per-user vault
//                                (derived + deployed state + factory payload)
//   POST   /vault/deploy         { "owner": "0x…" } → deploy the owner's vault
//                                via the CREATE2 factory (admin pays gas,
//                                idempotent; spec §3)
//   GET    /enrollment           the keeper's enrollment set (pairs)
//   POST   /enrollment           { "delegator": "0x…", "vault": "0x…",
//                                "validatorId": 1 } — add a vault pair
//   DELETE /enrollment           { "delegator": "0x…", "vault": "0x…",
//                                "validatorId": 1 } — remove
//   POST   /rpc                  JSON-RPC proxy to the chain (VPS deployments):
//                                point VITE_MONAD_LOCALNET_RPC here — a browser
//                                can't reach http://vps-ip:48080 from an https
//                                page (mixed content) and 48080 sends no CORS
//                                headers; this server-side hop has neither
//                                problem (docs/deployment.md)
//
// The enrollment file is shared with the keeper (KEEPER_ENROLLMENT, default
// scripts/backend/keeper-enrollment.json); the keeper re-reads it every loop.
//
// Env:
//   SERVER_NETWORK        MonadLocalnet | MonadTestnet | Monad (default MonadLocalnet)
//   SERVER_PORT           default 8787
//   SERVER_STATIC_DIR     optional: serve a built UI from this directory
//   SERVER_CORS_ORIGIN    optional: restrict CORS to one origin (default *)
//   SERVER_RPC_PROXY_URL  optional: upstream JSON-RPC for /rpc (default: the
//                                network's RPC)
//   FAUCET_ENABLED        default: true on MonadLocalnet, false elsewhere
//   FAUCET_AMOUNT_MON     drip per request (default 30)
//   FAUCET_COOLDOWN_SEC   per-address cooldown (default 60)
import { dirname, join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import {
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  isAddress,
  parseEther,
  type Address,
} from "viem";
import {
  createProvider,
  handleTx,
  monadStakingAbi,
  Network,
  STAKING_PRECOMPILE,
  waitForBalanceVisibility,
} from "../common";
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

// per-chain epoch geometry (mirrors keeper.ts; localnet fast-epoch override)
const EPOCH_GEOMETRY: Record<number, { length: number; delay: number }> = {
  20143: { length: 100, delay: 50 },
  10143: { length: 50_000, delay: 5_000 },
  143: { length: 50_000, delay: 5_000 },
};

// ── tx serialization ─────────────────────────────────────────────────────────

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

interface Enrollment {
  /** delegator = the user's EOA (owner; display + fee-claim only).
   * vault = the per-user vault (spec §3): the keeper calls compoundFor on the
   * vault — the vault is the staking delegator. */
  pairs: { delegator: Address; vault: Address; validatorId: number }[];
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
  const rpcUrl = getRpc(NETWORK);
  const proxyRpcUrl = process.env.SERVER_RPC_PROXY_URL?.trim() || rpcUrl;
  const provider = createProvider(NETWORK, rpcUrl, signer);
  const { client } = provider;
  const withTxLock = makeMutex();

  const chainId = await client.getChainId();
  const geometry = EPOCH_GEOMETRY[chainId];
  if (!geometry) throw new Error(`no epoch geometry for chain id ${chainId}`);

  // per-address faucet cooldown
  const faucetCooldown = new Map<Address, number>();

  console.log(`\n═══ monad-auto-restake server ═══`);
  console.log(`network ${NETWORK} · chain id ${chainId} · rpc ${rpcUrl}`);
  console.log(`signer/keeper ${signer.address} · port ${PORT}`);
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

        // ── vault (spec §3) ─────────────────────────────────────────────────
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
          // every pair is a vault pair: the vault must be the one derived from
          // the delegator — anything else would enroll a keeper call to the
          // wrong contract
          const derived = deriveVaultAddress(delegator);
          if (!body.vault || !isAddress(body.vault)) {
            return json(400, { error: "need { vault: '0x…' } — the vault derived from the delegator" }, cors);
          }
          if (getAddress(body.vault) !== derived) {
            return json(400, {
              error: `vault ${body.vault} is not the canonical vault for delegator ${delegator} (derived: ${derived})`,
            }, cors);
          }
          const vault = derived;
          const samePair = (p: Enrollment["pairs"][number]) =>
            p.delegator.toLowerCase() === delegator.toLowerCase() &&
            p.vault.toLowerCase() === vault.toLowerCase() &&
            p.validatorId === body.validatorId;
          const enrollment = readEnrollment();
          const exists = enrollment.pairs.some(samePair);
          if (req.method === "POST" && !exists) {
            enrollment.pairs.push({ delegator, vault, validatorId: body.validatorId! });
            writeEnrollment(enrollment);
          }
          if (req.method === "DELETE" && exists) {
            enrollment.pairs = enrollment.pairs.filter((p) => !samePair(p));
            writeEnrollment(enrollment);
          }
          return json(200, { pairs: enrollment.pairs }, cors);
        }

        // ── /rpc: JSON-RPC proxy (VPS deployments, docs/deployment.md) ─────
        if (req.method === "POST" && url.pathname === "/rpc") {
          const body = await req.text();
          try {
            JSON.parse(body);
          } catch {
            return json(400, { error: "invalid JSON-RPC body" }, cors);
          }
          const upstream = await fetch(proxyRpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          });
          return new Response(await upstream.text(), {
            status: upstream.status,
            headers: {
              "content-type": "application/json",
              "access-control-allow-origin": cors,
              "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
              "access-control-allow-headers": "content-type",
            },
          });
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
