# VPS Deployment (live localnet demo)

**Status:** Draft · December 2026
**Companion docs:** `autocompound-spec.md` (protocol), `validator/` (validator ops), `KNOWLEDGE.md` (chain quirks)

This doc covers the live-demo topology: solonet, the UI backend and the keeper on one VPS (pm2), the UI served from the same origin (no Vercel). One public https origin serves API + JSON-RPC proxy + static UI; the chain's RPC ports never face the internet.

## 1. Topology

```mermaid
---
config:
  theme: 'base'
  themeVariables:
    primaryTextColor: '#ffffff'
    primaryColor: '#000000'
---
flowchart LR
    Browser["Browser<br/>(Rabby + UI)"] -- "https · API /rpc /assets" --> Edge["caddy or cloudflared<br/>:443"]
    Edge --> Server["server (SERVER_PORT)<br/>(API · /rpc proxy · static UI)"]
    Server -- "127.0.0.1:48080" --> Node["monad-solonet docker<br/>(RPC :48080 · dashboard :48082)"]
    Keeper["keeper loop"] -- "127.0.0.1:48080" --> Node
    Server -. "enrollment.json (shared)" .-> Keeper
    linkStyle default stroke:green
```

Why one origin: a browser page on `https://` cannot fetch `http://vps-ip:…` endpoints (mixed content) — that kills direct RPC reads *and* backend calls even when CORS is fine. Serving the UI from the backend makes every call same-origin, so CORS and mixed content both disappear; only `:443` is public.

## 2. Prerequisites

- VPS with Docker, bun, pm2 (`npm i -g pm2`), and either:
  - a domain pointing at the VPS (→ Caddy, §7a), or
  - a Cloudflare-managed domain (→ cloudflared named tunnel, §7b)
- ssh access, firewall: allow `22` + `443` only

## 3. Repo setup on the VPS

```bash
git clone <repo> ~/monad-auto-restake && cd ~/monad-auto-restake
bun install
# forge build + codegen (the backend reads out/ artifacts):
bun run build
```

`.env` at the repo root (loaded by `scripts/backend/envs.ts` — cwd-independent):

```bash
# localnet demo: throwaway key is fine. The SAME key is the faucet funder,
# the vault-deploy payer and the keeper.
ADMIN_PRIVATE_KEY=0x…
```

Keep the key out of `ecosystem.config.cjs`; pm2 merges `env` into the process env, `.env` handles the secret.

## 4. Solonet: boot + stage the demo state

The VPS chain is a *fresh* localnet — repeat the local setup once, then freeze it:

```bash
bun run localnet start          # boots the chain (RPC 48080, dashboard 48082)
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:48080 --broadcast  # contracts
# + validator setup / stake (docs/validator/setup.md) and staging:
# enroll a sample pair, fund the faucet admin, warm a vault
bun run localnet pause          # stops block production, PRESERVES state
```

Demo day: `bun run localnet start` resumes the staged chain. (`stop` wipes it — `docs/validator/` and `KNOWLEDGE.md` §4 have the details.)

## 5. UI: build once, host anywhere

The build is **origin-agnostic**: `VITE_BACKEND_URL=""` (empty → `fetch("/…")` resolves to the page origin — the `??` default in `networks.ts` only fires on *undefined*, not empty) and `VITE_MONAD_LOCALNET_RPC="/rpc"`. The resulting `dist/` contains no hostname, so the same build works behind a domain or a tunnel whose URL changes every restart.

Build locally and rsync up (`~/dev/monad-auto-restake-ui/deploy-vps.sh`):

```bash
cd ~/dev/monad-auto-restake-ui && ./deploy-vps.sh
```

(or build on the VPS if it has ~1GB free RAM: `bun install && VITE_BACKEND_URL= VITE_MONAD_LOCALNET_RPC=/rpc bun run build`).

Known cosmetic issue: the localnet "explorer" link in the UI derives from the RPC URL, so it points at the site root. Harmless; if you want the solonet dashboard visible during the demo, route `/dash/*` → `127.0.0.1:48082` in Caddy/cloudflared and hardcode the explorer URL in the UI's `chains.ts`.

## 6. Processes (pm2)

```bash
# edit cwd paths in ecosystem.config.cjs first
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Three processes:

| process | what it runs | notes |
|---|---|---|
| `restake-solonet` | `scripts/localnet.sh start` | prefer docker's restart policy; this entry re-boots after a VPS reboot |
| `restake-server` | `bun run server` (→ `server-elysia` after §9) | API + `/rpc` + static UI; `SERVER_STATIC_DIR` = the rsync target |
| `restake-keeper` | `bun run keeper` | hardcodes `MonadLocalnet` (`keeper.ts`) — matches this demo |

The server and keeper share `scripts/backend/keeper-enrollment.json` (and `keeper-state.json`) on the VPS filesystem — run both from the repo root so the default paths line up.

## 7. TLS in front

### a. Caddy (domain → VPS)

```bash
caddy run --config deploy/Caddyfile   # or /etc/caddy/Caddyfile + systemctl reload caddy
```

Let's Encrypt is automatic; `api.example.com → 127.0.0.1:8787` is the whole config because `/rpc` and the UI are in-server.

### b. cloudflared named tunnel (no open ports)

`deploy/cloudflared.yml` has the full recipe: `tunnel create` + `route dns`, then `cloudflared tunnel --config deploy/cloudflared.yml run` (service-ify it: `cloudflared service install`). Quick tunnels work for ad-hoc demos — the origin-agnostic build (§5) is why the churning URL doesn't matter.

## 8. Demo-day checklist

- [ ] `pm2 status` — three green processes
- [ ] `curl https://api.example.com/info` — epoch + keeper address respond
- [ ] `curl -X POST https://api.example.com/rpc -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}'` — proxied block height
- [ ] UI loads over https; add the network in Rabby (RPC `https://api.example.com/rpc`, chain id **20143**)
- [ ] faucet → delegate → enroll → keeper compounds (~1 min restake periods on the fast-epoch override)
- [ ] keep an eye on the admin's balance (faucet + vault deploys + keeper gas all spend from it) and the in-memory faucet cooldown (per-address, resets on server restart)

## 9. Elysia port (`server-elysia.ts`)

A drop-in port of the server with the same endpoints/shapes, plus swagger at `/swagger`, helmet, schema validation and a per-IP rate limit (`RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_SEC`, defaults 300 req/min — raise it for a roomful of people behind one NAT). Unit-tested with a fake provider (`scripts/tests/server-elysia.test.ts`).

Swap plan: run it on the VPS (`pm2` args → `run server-elysia`) and smoke-test the UI against it; when happy, delete `server.ts` and the old entry. The pattern mirrors `~/dev/orbit-controller-elysia` (cors/swagger/helmet/rate-limit); deliberately **no prisma** — enrollment stays the JSON file the keeper reads.

## 10. Alternative: UI on Vercel

Works, with two extra moving parts:

1. **Build-time env**: set `VITE_BACKEND_URL=https://api.example.com` and `VITE_MONAD_LOCALNET_RPC=https://api.example.com/rpc` in Vercel, rebuild on every URL change.
2. **CORS**: `SERVER_CORS_ORIGIN=https://<app>.vercel.app` (the *page* origin, not the API host).

Mixed content is still solved by §7 — the difference is only where the UI assets live. Vercel's preview branches make this attractive for testnet staging later.
