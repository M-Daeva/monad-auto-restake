# VPS Deployment (testnet demo)

**Status:** Draft · December 2026
**Companion docs:** `autocompound-spec.md` (protocol), `KNOWLEDGE.md` (chain quirks)

Testnet demo topology: the UI backend and the keeper on one VPS (pm2), the UI served from the same origin, the chain itself is the public Monad testnet. One public https origin serves API + JSON-RPC proxy + static UI. Localnet/solonet is out of scope here — it needs an 8GB+ box and a docker build; a small VPS can't run it.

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
    Browser["Browser<br/>(Rabby + UI)"] -- "https · API /rpc /assets" --> Edge["caddy<br/>:443"]
    Edge --> Server["server (SERVER_PORT)<br/>(API · /rpc proxy · static UI)"]
    Keeper["keeper loop"] -- "https" --> Chain["Monad testnet<br/>public RPC"]
    Server -- "https (rpc proxy upstream)" --> Chain
    Server -. "enrollment.json (shared)" .-> Keeper
    linkStyle default stroke:green
```

Why one origin: a browser page on `https://` cannot fetch `http://vps-ip:…` endpoints (mixed content), and routing wallet + UI RPC reads through the server's `/rpc` proxy also sidesteps any CORS limits on the public RPC. Serving the UI from the backend makes everything same-origin; only `:443` is public.

## 2. Prerequisites

- VPS — **1GB is plenty** for this topology (server + keeper + static UI; no chain, no docker)
- ssh access; firewall: allow `22`, `80`, `443` (`80` is needed for Let's Encrypt's HTTP-01 challenge)
- a hostname pointing at the VPS (→ Caddy, §7) — a real domain, or a free
  IP-based hostname (`<ip>.nip.io` / `.sslip.io`): Let's Encrypt
  does NOT issue certs for bare IPs, so no hostname = no trusted https

## 3. Repo setup on the VPS

In order:

```bash
# 1. SSH hardening FIRST (before any keys land on the box)
#    on the desktop:  ssh-copy-id root@<vps>   → verify key login works
#    on the VPS:
passwd                                   # strong root password
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
systemctl restart ssh
apt update && apt install -y fail2ban && systemctl enable --now fail2ban

# 2. bun (standalone installer — no node needed first)
curl -fsSL https://bun.sh/install | bash
source ~/.bashrc                         # installer adds ~/.bun/bin to PATH
bun --version

# 3. pm2 (the only thing that needs node/npm)
apt install -y nodejs npm
npm i -g pm2

# 4. Foundry (forge/cast) — needed for `forge build` only; PATH export BEFORE foundryup
curl -L https://foundry.paradigm.xyz | bash
export PATH="$PATH:$HOME/.foundry/bin"
foundryup
forge --version

# 5. repo
git clone https://github.com/M-Daeva/monad-auto-restake ~/monad-auto-restake && cd ~/monad-auto-restake
git submodule update --init --recursive   # lib/forge-std; or clone with --recurse-submodules
bun install
bun run build           # forge build + codegen. First run downloads solc 0.8.30
                        # (pinned in foundry.toml). out/ is gitignored — the
                        # backend's vault derivation needs this build HERE.
```

## 4. Env file, admin key, funding, factory check

```bash
# the VPS uses its OWN env file — .env-remote (loaded via ENV_FILE, set in the
# pm2 env block; the code's default .env is for local testing only):
cp env-remote-example .env-remote
# edit .env-remote: ADMIN_PRIVATE_KEY (fresh throwaway, below), SERVER_PORT,
# SERVER_STATIC_DIR (/root/monad-auto-restake-ui-dist — the §5 rsync target)

# fresh throwaway TESTNET key, generated ON the VPS, one copy only (.env* is gitignored):
cast wallet new          # prints address + private key → ADMIN_PRIVATE_KEY
# fund it at https://faucet.monad.xyz (captcha, up to 50 MON per 24 h — claim
# a few times over a day or two to cover keeper gas + vault deploys), then verify:
cast balance 0x<admin> --rpc-url https://testnet-rpc.monad.xyz

# no contract deploys: per-user vaults deploy on demand via Arachnid's CREATE2
# factory (vault-address.ts) and the staking precompile is built in — just
# confirm the factory has code on testnet (non-"0x" output = present):
cast code 0x4e59b44847b379578588920cA78FbF26c0B4956C --rpc-url https://testnet-rpc.monad.xyz
```

The one key is everything: the server pays vault-deploy gas, the keeper pays `compoundFor` gas. Plaintext in `.env-remote` is fine — it's a worthless testnet key. (Mainnet would use `ADMIN_KEYSTORE` + password file or `forge script --ledger` per `signer.node.ts`.) Keep the key out of `ecosystem.config.cjs`.

## 5. UI: build once, host anywhere

The build is **origin-agnostic**: `VITE_BACKEND_URL=""` (empty → `fetch("/…")` resolves to the page origin — the `??` default in `networks.ts` only fires on *undefined*, not empty) and `VITE_MONAD_TESTNET_RPC="/rpc"` (chain reads + wallet RPC go through the server's proxy — with the env set, the bundle dials ONLY the proxy, no public-RPC fallback from the page). The resulting `dist/` contains no hostname, so the same build works behind any domain.

One command from the main repo does it all (`scripts/deploy-ui.sh`): build the UI in the sibling repo (env passed inline — no `.env` needed there), stage `dist/` into `ui-dist/` (gitignored), rsync to the VPS:

```bash
VPS_SSH=root@<ip> bash scripts/deploy-ui.sh
```

(`UI_REPO` and `VPS_UI_DIR` are overridable; see the script header.) `SERVER_STATIC_DIR` must point at the `dist/` directory itself (not `dist/assets`) and match the rsync target — the script rsyncs into `~/monad-auto-restake-ui-dist`, the same default `ecosystem.config.cjs` uses. Alternatively, if the VPS had ~1GB free RAM, the UI could be built there: `bun install && VITE_BACKEND_URL= VITE_MONAD_TESTNET_RPC=/rpc bun run build`.

## 6. Processes (pm2)

```bash
# edit paths in ecosystem.config.cjs first (server + keeper only — no chain entry)
pm2 delete all
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
pm2 logs restake-server
```

| process | what it runs | notes |
|---|---|---|
| `restake-server` | `bun run server-elysia` | API + `/rpc` + static UI + swagger at `/swagger`; faucet disabled on testnet by design |
| `restake-keeper` | `bun run keeper` | `KEEPER_NETWORK=MonadTestnet`; epoch geometry (50,000 blocks) built in |

The server and keeper share `scripts/backend/keeper-enrollment.json` (and `keeper-state.json`) — run both from the repo root so the default paths line up.

## 7. TLS (Caddy)

```bash
caddy run --config deploy/Caddyfile   # or /etc/caddy/Caddyfile + systemctl reload caddy
```

Let's Encrypt is automatic; `<hostname> → 127.0.0.1:<SERVER_PORT>` is the whole config because `/rpc` and the UI are in-server (the `deploy/Caddyfile` carries this note). No domain? Use the free IP-based hostname `<vps-ip>.nip.io` (or `.sslip.io`) — it resolves to the VPS and Let's Encrypt issues a real cert for it; bare IPs can't get certs. If issuance fails with a rate-limit error (nip.io's LE quota is shared), switch to sslip.io and reload.

`deploy/Caddyfile` is a **tracked template**: substitute the real hostname only in the `/etc/caddy/Caddyfile` copy, never edit the repo file on the server — editing it there makes every future `git pull` conflict (2026-12-21).

## 8. Verification + demo prep

```bash
curl https://api.example.com/info     # network MonadTestnet, chainId 10143, keeper address
curl -X POST https://api.example.com/rpc -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}'
```

- UI loads over https; add the network in Rabby: RPC `https://api.example.com/rpc`, chain id **10143**.
- **Re-verify precompile getter names on testnet** (KNOWLEDGE.md §5): a newer upstream snapshot renamed getters (`getDelegations` → `getValidatorsForDelegator`); `find-validator` and the UI Validators tab use them and fail loudly if renamed. Pick a registered testnet validator via `bun run find-validator` / the Validators tab — you don't need your own.
- **Demo pacing**: testnet epochs are ~4h12m and the keeper compounds once per epoch — nobody watches a compound happen live. Pre-stage: delegate + enroll a demo account before the session; the UI then shows live vault/keeper state, epoch countdown and compound history.
- **Attendee faucet friction**: the backend faucet is disabled on testnet (by design → official faucet, captcha). Pre-fund a couple of demo addresses and hand them out.
- Watch the admin balance: vault deploys + keeper gas all spend from it (in-memory faucet cooldown is localnet-only and irrelevant here).

## 9. Elysia port (`server-elysia.ts`)

A drop-in port of the server with the same endpoints/shapes, plus swagger at `/swagger`, helmet, schema validation and per-client rate limiting. Unit-tested with a fake provider (`scripts/tests/server-elysia.test.ts`).

Rate limiting, exactly:
- Keys on **X-Forwarded-For** (Caddy sets it). Bun's `requestIP()` reports the proxy's own socket address, so without this every visitor would share ONE bucket and 429 the whole site — this was the 2026-12-20 "wallet 429 + empty validator list" outage.
- Two budgets per client: `RATE_LIMIT_MAX` (API, default 300/min) and `RPC_RATE_LIMIT_MAX` (`/rpc`, default 1000/min — wallet traffic is bursty). Static bundle files are exempt. Clients behind one NAT still share an IP: raise the caps for a roomful.
- `/rpc` fails over upstream on 429/5xx/401: `SERVER_RPC_PROXY_URLS` is a comma-separated list, default `<network RPC>,https://monad-testnet.drpc.org` on testnet. Real JSON-RPC errors pass through untouched.

`server-elysia.ts` is the one and only backend (`server.ts` was deleted after the swap); swagger lives at `/swagger`. The pattern mirrors `~/dev/orbit-controller-elysia` (cors/swagger/helmet/rate-limit); deliberately **no prisma** — enrollment stays the JSON file the keeper reads.

## 10. Updating the deployment (redeploys)

Both pm2 processes run from `~/monad-auto-restake`, so shipping a backend change is a pull + restart — bun runs the TS directly, there is no build step for the server/keeper themselves. Rebuild only when an input they read changed:

```bash
cd ~/monad-auto-restake
git pull
bun install           # only when package.json / bun.lock changed
bun run build         # only when contracts changed: the vault derivation reads
                      # out/AutoCompoundVault.json, so a contract change MUST be
                      # rebuilt before the next vault deploy
pm2 restart restake-server restake-keeper
```

- `pm2 restart` loads the new code immediately (autorestart also covers it, but restart is instant). If `ecosystem.config.cjs` itself changed, use `pm2 startOrReload ecosystem.config.cjs && pm2 save` instead.
- **UI changes don't touch the backend**: rebuild + rsync per §5 (`VPS_SSH=root@<ip> bash scripts/deploy-ui.sh`). The server serves the new `dist/` from disk on the next request — no restart needed.
- Verify after a redeploy: `curl https://<hostname>/info` (network, chain id and keeper address must look right), then `pm2 logs restake-server --lines 20`.
- **Vault deploys failing with a cryptic RPC error** (e.g. "Missing or invalid parameters.") almost always means the admin is out of MON: the public testnet RPC rejects an underfunded `sendRawTransaction` with a generic `-32000`. Check `cast balance 0x<admin> --rpc-url https://testnet-rpc.monad.xyz`, fund at faucet.monad.xyz if needed. (The current server surfaces the real reason and refuses with an actionable message when the keeper signer has < 0.2 MON.)
- **`429` from the site's own `/rpc` + empty/truncated validator list**: the rate limiter (see §9) or an upstream throttling the VPS IP. `pm2 logs restake-server` distinguishes them — `[rpc] upstream … answered 429 — failing over` is the upstream, `{"error":"rate limit exceeded…"}` responses are the limiter. The validator list paginates 100/page, so a mid-load RPC failure truncates it and a total failure empties it.
- **`401` / CSP warnings mentioning `testnet-rpc2.monad.xyz`**: that public endpoint is dead (401 for everyone since 2026-12-20). The UI no longer references it, but wallets ship it in their built-in chain RPC lists — remove it from Rabby's Monad Testnet RPC list and keep `https://<hostname>/rpc` (and optionally `https://testnet-rpc.monad.xyz`) as the wallet's endpoints.
