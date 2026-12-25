# VPS Deployment (testnet demo)

**Status:** Draft · December 2026
**Companion docs:** `autocompound-spec.md` (protocol), `KNOWLEDGE.md` (chain quirks), `validator/README.md` (validator-facing summary)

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
    Server -. "vault registry (SQLite, shared)" .-> Keeper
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
# edit paths in ecosystem.config.cjs first (server + manager only — the
# keeper fleet is spawned BY the manager, no static keeper entries)
pm2 delete all
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
pm2 logs restake-server
```

| process | what it runs | notes |
|---|---|---|
| `restake-server` | `bun run server-elysia` | API + `/rpc` + static UI + swagger at `/swagger`; faucet disabled on testnet by design; keeps the vault registry in the keeper SQLite DB |
| `restake-manager` | `bun run keeper-manager` | reconciles the keeper fleet (D17): spawns/stops `restake-keeper-*` processes via the pm2 API, allocates pairs, estimates pairs-per-keeper from measured compound round trips |

The server, manager and keepers share one **SQLite DB** (`KEEPER_DB`, default `scripts/backend/keeper-db.sqlite`; WAL). The old `keeper-enrollment.json` / `keeper-state.json` files are **gone** (D17, no migration). The whole fleet story is §13.

**Enrollment is derived from chain state (D20) — no wallet signature, no second tx.** The server keeps only a **vault registry** (`vaults` table; written at `POST /vault/deploy`, lazily by `GET /vault/address`, or explicitly via the signature-free `POST /vault/register` for vaults deployed elsewhere — registration alone is inert). The manager derives the `pairs` table from each registered vault's on-chain state every `KEEPER_DERIVE_INTERVAL_MS` (default 30 s): while `autoCompoundEnabled` is true, each validator in `getDelegations(vault)` becomes a pair (delegator = the vault's immutable `owner()`). Enable = the owner's single `configure(true, period)` tx; remove = undelegate/withdraw (the pair drops out), pause (the keeper's `disabled` gate skips it), or `setValidatorExcluded` (on-chain opt-out). The old EIP-712-signed `POST`/`DELETE /enrollment` are gone; `GET /enrollment` remains as the read-only view.

## 7. TLS (Caddy)

Install the apt package first — it creates `/etc/caddy/Caddyfile`, the `caddy` system user and the systemd unit (there is no install step elsewhere in this doc):

```bash
apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian/deb-any-version.list' -o /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy
```

Then adopt the template (from the repo root) and reload:

```bash
cp deploy/Caddyfile /etc/caddy/Caddyfile
sed -i 's/<ip>\.nip\.io/<vps-ip>.nip.io/' /etc/caddy/Caddyfile   # your real IP (or .sslip.io)
systemctl reload caddy
```

(Without the apt package — e.g. a standalone binary — `caddy run --config deploy/Caddyfile` works but there is no systemd service, so no reload/boot-start.)

Let's Encrypt is automatic; `<hostname> → 127.0.0.1:<SERVER_PORT>` is the whole config because `/rpc` and the UI are in-server (the `deploy/Caddyfile` carries this note). No domain? Use the free IP-based hostname `<vps-ip>.nip.io` (or `.sslip.io`) — it resolves to the VPS and Let's Encrypt issues a real cert for it; bare IPs can't get certs. If issuance fails with a rate-limit error (nip.io's LE quota is shared), switch to sslip.io and reload.

`deploy/Caddyfile` is a **tracked template**: substitute the real hostname only in the `/etc/caddy/Caddyfile` copy, never edit the repo file on the server — editing it there makes every future `git pull` conflict (2026-12-21).

## 8. Verification + demo prep

```bash
curl https://api.example.com/info     # network MonadTestnet, chainId 10143, keeper address
curl -X POST https://api.example.com/rpc -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}'
```

- UI loads over https; add the network in Rabby: RPC `https://api.example.com/rpc`, chain id **10143**.
- **Re-verify precompile getter names on testnet** (KNOWLEDGE.md §5): a newer upstream snapshot renamed getters (`getDelegations` → `getValidatorsForDelegator`); `find-validator` and the UI Validators tab use them and fail loudly if renamed. The staging validator is **cortex-validator-testnet (ID 282)** — see §11 for how it was found.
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

All pm2 processes run from `~/monad-auto-restake`, so shipping a backend change is a pull + restart — bun runs the TS directly, there is no build step for the server/manager/keepers themselves. Rebuild only when an input they read changed:

```bash
cd ~/monad-auto-restake
git pull
bun install               # only when package.json / bun.lock changed
bun run build             # only when contracts changed: the vault derivation reads
                          # out/AutoCompoundVault.json, so a contract change MUST be
                          # rebuilt before the next vault deploy

# restart only what changed:
pm2 restart restake-server           # API + /rpc proxy + static UI
pm2 restart restake-manager          # the fleet owner (§13)
pm2 restart /restake-keeper/         # the whole keeper fleet (regex: every
                                     # restake-keeper-* — use your KEEPER_PM2_PREFIX
                                     # if overridden)
```

- `pm2 restart` loads the new code immediately (autorestart also covers it, but restart is instant). If `ecosystem.config.cjs` itself changed, use `pm2 startOrReload ecosystem.config.cjs && pm2 save` instead.
- **The manager does NOT restart running keepers** — its reconcile (§13) only spawns keepers missing from pm2 and deletes stale `restake-keeper-*` processes, so keeper-loop changes need the explicit fleet restart above; a manager-only change needs only `pm2 restart restake-manager`. Restarting keepers mid-run is safe: pair assignments live in the SQLite DB and an in-flight compound claim is taken over after `KEEPER_CLAIM_STALE_MS`.
- **UI changes don't touch the backend**: build once on the desktop and rsync per §5 — `VPS_SSH=root@<ip> bash scripts/deploy-ui.sh`. The script builds the sibling UI repo with `VITE_BACKEND_URL=""` + `VITE_MONAD_TESTNET_RPC="/rpc"`, stages `dist/` into `ui-dist/`, and rsyncs it to `~/monad-auto-restake-ui-dist` on the VPS (`SERVER_STATIC_DIR`). The server serves the new `dist/` from disk on the next request — no restart needed.
- Verify after a redeploy: `pm2 list` (server + manager + the keeper fleet all online), `curl https://<hostname>/info` (network, chain id and keeper address must look right), then `pm2 logs restake-server --lines 20`.
- **Vault deploys failing with a cryptic RPC error** (e.g. "Missing or invalid parameters.") almost always means the admin is out of MON: the public testnet RPC rejects an underfunded `sendRawTransaction` with a generic `-32000`. Check `cast balance 0x<admin> --rpc-url https://testnet-rpc.monad.xyz`, fund at faucet.monad.xyz if needed. (The current server surfaces the real reason and refuses with an actionable message when the keeper signer has < 0.2 MON.)
- **`429` from the site's own `/rpc` + empty/truncated validator list**: the rate limiter (see §9) or an upstream throttling the VPS IP. `pm2 logs restake-server` distinguishes them — `[rpc] upstream … answered 429 — failing over` is the upstream, `{"error":"rate limit exceeded…"}` responses are the limiter. The validator list paginates 100/page, so a mid-load RPC failure truncates it and a total failure empties it.
- **`401` / CSP warnings mentioning `testnet-rpc2.monad.xyz`**: that public endpoint is dead (401 for everyone since 2026-12-20). The UI no longer references it, but wallets ship it in their built-in chain RPC lists — remove it from Rabby's Monad Testnet RPC list and keep `https://<hostname>/rpc` (and optionally `https://testnet-rpc.monad.xyz`) as the wallet's endpoints.

## 11. Demo scripts (end-to-end verification)

The repo's demo scripts run the complete staking lifecycle against the real chain. On testnet they need the validator ID and the funded ADMIN account (§4):

1. **Validator ID:** search by the staking **auth address** — not the MonadVision listing key. The two can differ: the staging validator cortex-validator-testnet is listed as `0xB906…` on MonadVision, but its staking auth address is `0xAcA6…`:

   ```bash
   bun run find-validator 0xAcA6453FD9B6f092A9465774B0bF7253395eFD42
   # ✓ validator ID: 282 (in the ACTIVE validator set)
   ```

   `find-validator` (read-only, no signer) pages `getExecutionValidatorSet` and matches `getValidator().authAddress`, and — if the validator is not in the active set — scans registered IDs (IDs are assigned sequentially at registration; the precompile has no address→id lookup).
   **Prerequisite: the validator must actually be registered in the staking precompile** (via `staking-cli` register, per the [Monad validator docs](https://docs.monad.xyz/node-ops/staking/register)) with the address you search for as its **auth address**. A page existing on MonadVision is *not* sufficient — the explorer can list validators the precompile does not know. If `find-validator` prints "not registered in the staking precompile on this network", check: (a) was the registration tx sent on *this* network (testnet chain id 10143), (b) does the auth address differ from the address you searched (the staking auth key is what `getValidator` returns — it can differ from the MonadVision listing key; that's exactly what happened with cortex-validator-testnet), (c) if the ID space grew past the scan's margin, raise `FIND_SCAN_MARGIN`.
   Fallbacks: the operator's registration output (staking-cli prints the ID), the UI's **Validators** tab (active set with IDs and auth addresses), or MonadVision's validator page. If the testnet build renamed the getters, the script and the UI will fail loudly and need the ABI synced — see §12.
2. **Point the demo scripts at the validator** — `VALIDATOR_ID` is an env override (default `1` = solonet's single validator), so no source edits: the steps below just prefix it.
3. **Plain delegator round trip** (delegate → claim → undelegate → withdraw, direct against the precompile):

   ```bash
   VALIDATOR_ID=282 bun run staking-demo
   ```

4. **Full vault round trip** (deploy → deposit → delegate through the vault → keeper `compoundFor` → pause/resume probes → unstake → `withdrawTo`):

   ```bash
   VALIDATOR_ID=282 bun run vault-demo    # VAULT_FUND_MON=20 VAULT_STAKE_MON=2 by default
   ```

   The script prints the enrollment hint at the end. To leave the vault enrolled for the keeper instead of unstaking it:

   ```bash
   VALIDATOR_ID=282 VAULT_KEEP_DELEGATED=1 bun run vault-demo
   # then register the vault (no signature needed — D20): the manager derives
   # the pair from the vault's on-chain state (enabled + delegations) and
   # assigns it to the fleet (§13).
   curl -X POST http://<server>/vault/register -H 'content-type: application/json' -d '{"owner": "0x…"}'
   ```
   Localnet only: `bun run fleet-demo` does the whole enroll flow for a fresh key and is the repeatable fleet test.

5. **Watch the keeper compound it.** The keeper log shows the gate decisions per pair and the compound confirmation (`✓ compounded … FEE-CLAIM …`). On testnet the keeper compounds any enrolled position with ≥ 5 MON active stake (`KEEPER_MIN_STAKE_MON`, D16) outside the delay window — use `VAULT_STAKE_MON=5` or more so the pair also passes the VPS keeper's min-stake gate.
6. **Verify on the explorer.** The vault's stake on the validator's [MonadVision page](https://testnet.monadvision.com/validator/0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A) (keyed by its listing address — it shows ID 282) grows by the compounded rewards; tx links: `https://testnet.monadscan.com/tx/<hash>`.

Keeper env knobs (all optional; set them in `.env-remote` or the pm2 env block):

| Var | Default | Meaning |
|---|---|---|
| `KEEPER_INTERVAL_MS` | 10000 | poll interval |
| `KEEPER_RESERVE_MON` | 1 | never spend the keeper below this balance (gate 3) |
| `KEEPER_MIN_STAKE_MON` | 5 | minimum active stake to compound (gate 2, D16 — profitability is not a gate) |
| `KEEPER_MARGIN_BLOCKS` | 5 | don't compound within N blocks of the epoch boundary |
| `KEEPER_COMPOUND_GAS` | 600000 | compoundFor gas limit (measured 559,047 on solonet) |
| `KEEPER_MAX_COMPOUNDS` | 0 (unlimited) | exit after N successful compounds (dry runs) |
| `KEEPER_RETRY_MAX` / `KEEPER_RETRY_BACKOFF_MS` | 3 / 2000 | compound submit retries (transient failures only — §13) |
| `KEEPER_CLAIM_STALE_MS` | 300000 | takeover of a crashed keeper's in-flight claim |
| `KEEPER_RETRY_BLOCKS` | epochLength/2 | per-pair scheduling (D18): re-check a skipped pair after N blocks |
| `KEEPER_DB` | `scripts/backend/keeper-db.sqlite` | the shared SQLite DB (server + manager + keepers) |
| `KEEPER_EPOCH_LENGTH` / `KEEPER_EPOCH_DELAY` | per chain id | override epoch geometry |

Fleet knobs (the manager; see §13 and `manager.ts` header): `KEEPER_MNEMONIC` (required off-localnet), `KEEPER_MAX_PAIRS` (0 = measured), `KEEPER_MAX_PAIRS_FLOOR`/`_CEIL` (100/4000), `KEEPER_UTILIZATION` (0.5), `KEEPER_DELETE_THRESHOLD` (0.75), `KEEPER_PM2_PREFIX`, `KEEPER_LOG_RETAIN_DAYS` (30 — D18 retention: older `compound_log` rows aggregate into `compound_summary` and are deleted), `KEEPER_PRUNE_BATCH`/`_BUDGET`/`_INTERVAL_MS`, `MANAGER_INTERVAL_MS`.

Every successful compound logs a `FEE-CLAIM (V1, off-chain)` line — validator, delegator, vault, epoch, gas × fee per gas — and records the same in `compound_log`, which is the queryable billing statement (keep the DB; §12 backups).

## 12. Staging checklist (collaborating validator)

Target: **cortex-validator-testnet, ID 282** on Monad testnet — MonadVision listing key [`0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A`](https://testnet.monadvision.com/validator/0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A), staking auth address `0xAcA6453FD9B6f092A9465774B0bF7253395eFD42`.

- [x] ADMIN account created (fresh throwaway key, §4), funded, balance visible — `0x03e2…`, 4.88 MON (2026-12-21); at the 100 gwei base fee that funds ~60 compounds before the reserve gate pauses it (2026-12-24: **1.06 MON left** after deploy + 67 compounds — reserve gate imminent, see the D16 item)
- [x] `SERVER_NETWORK=MonadTestnet` — `/info` returns chainId 10143, epoch 1802 (`inDelay=false`), keeper `0x03e2…` (2026-12-21)
- [x] The validator is **registered in the staking precompile on testnet** — `find-validator 0xAcA6…` (auth address, 2026-12-21) → ID 282, active set. Search by the auth address, not the MonadVision listing key (see §11).
- [x] Precompile getters re-verified on the testnet build (2026-12-21, read-only probe): `getExecutionValidatorSet`, `getValidator`, `getEpoch`, `getDelegator`, `getDelegations` all decode with the repo layouts (`scripts/common/schema/monad-staking.ts`). **The testnet build keeps the OLD names** — `getValidatorsForDelegator` reverts "method not supported", so no ABI/UI sync needed. The rename exists only in a newer upstream snapshot; re-check before mainnet.
- [x] **First vault live via the UI** (2026-12-21 — user decision: verify through the UI, not the demo scripts): vault `0x3D51…` (owner `0x96D5…`) deployed via `POST /vault/deploy`, 7 MON delegated to validator 282 (activates at epoch 1803), `configure(true, 3600)`, and the 282 pair is in the VPS enrollment. (`staking-demo`/`vault-demo` remain available in §11 but are not required for staging.)
- [x] **Staging economics finding resolved — D16** (2026-12-21): testnet base fee is 100 gwei, so each compound costs ~0.06 MON — the old economics gate (rewards ≥ 10× gas) made demo-sized stakes never compound. Replaced by a minimum-stake gate (`KEEPER_MIN_STAKE_MON`, default 5 MON): the keeper compounds any enrolled position ≥ 5 MON regardless of profitability; the validator's funding/enrollment is the cost control. Keep the admin topped up (reserve gate pauses at ~60 compounds). **Measured 2026-12-24:** with `configure(true, 3600)` the keeper compounds hourly regardless of reward size — 67 compounds cost **3.82 MON** to compound **0.035 MON** of rewards on the 7 MON stake (~105× negative at testnet's 100 gwei; at mainnet's 1 gwei ≈ 0.00056 MON/compound, near break-even on this stake). The **restake interval is the cost dial**, not enrollment alone.
- [ ] `inDelay` semantics re-verified on testnet (solonet: `inDelay=false` → n+1, `true` → n+2 — re-probe before trusting the keeper's timing gate here). Read-only part confirmed: `getEpoch` decodes (`inDelay=false` at epoch 1802, ~24k blocks before the delay window). **n+1 confirmed on-chain (2026-12-24/25):** all 67 keeper compounds were submitted with `inDelay=false` (the keeper's gate 1 never submits in-delay) and each activated at the next boundary — the last one (submitted in epoch 1819, `deltaEpoch=1820`) activated at 1820 exactly: the undelegated full stake 7.0371 MON = 7.0352 active + the 0.0019 pending delta. Also observed: per-delegator state (`getDelegator`) is written at the mid-epoch staking snapshot (epoch-1802 snapshot = block 90054976), not at the delegate tx itself. The **n+2 case remains unobserved by design** — one deliberate in-delay probe is still needed.
- [x] Keeper compounds at least one pair on validator 282 — **67 `compoundFor` txs on-chain from keeper `0x03e2…`** (2026-12-24), hourly per the vault's 3600 s restake interval: first at block 90105284 right after the epoch-1803 activation, latest 90927102; every one billed 559,060 gas @ 102 gwei. (The `FEE-CLAIM` line from the VPS keeper log / `compound_log` still to be pulled and filed.)
- [x] Gas re-measured on testnet (2026-12-24/25 — real receipts for all 71 vault txs, pulled from the public RPC via `scripts/tests/tmp-vault-txs-testnet.ts`; the multi-epoch `gas-measure` flow was not needed for these): **`deploy` 1,164,485 gas** (CREATE2 via 0x4e59b4) → 0.1188 MON, `delegate` **444,701** → 0.0454 MON, `configure` **106,248** → 0.0108 MON, `compoundFor` **559,060** → 0.0570 MON, `setAutoCompoundEnabled` **51,585** → 0.0053 MON, `undelegate` **259,109** → 0.0264 MON, `withdrawTo` **48,575** → 0.0050 MON — all billed at the limit, effective 102 gwei (base fee 100). **No 9–17% build drift on the keeper path: solonet 559,047 vs testnet 559,060 = +13 gas (+0.002%)** — the solonet compound number was already quotable. Every vault op is now measured; the direct-precompile op matrix (`bun run gas-measure`) is optional polish.
- [x] Rabby UI pass — deploy → delegate → enable (2026-12-21, wallet `0x96D5…`)
- [ ] Rabby UI pass — the unstake round trip done (2026-12-25, see below); one more person repeating the full flow still pending
- [x] Explorer verification — monadscan: delegate + configure receipts verified 2026-12-21; all 71 vault txs now have hashes pulled from chain (`cache/vault-txs-scan.json`), spot-checkable at `https://testnet.monadscan.com/tx/<hash>`. Stake growth confirmed ON-CHAIN (2026-12-24): 7 → 7.0371 MON on validator 282 (67 compounds + rewards), fully undelegated 2026-12-25. Eyeballing the validator's [MonadVision page](https://testnet.monadvision.com/validator/0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A) still needs a browser (Cloudflare blocks automated fetches) — expect the vault `0x3D51…` listed as delegator with the stake history.
- [x] Unstake round trip from the UI (pause → undelegate → wait → withdrawTo) with the delegator's own wallet (2026-12-25, wallet `0x96D5…`): `setAutoCompoundEnabled(false)` block 90980253, `undelegate` of the full 7.0371 MON block 90980275, `withdrawTo` owner block 91197795 — vault stake 0, unclaimed 0.0027 MON left claimable. (`undelegate` emits no vault-attributed logs, so the log scan can't see it — found via state-based block search. The whole round trip cost 359,269 gas ≈ 0.037 MON.)

**Backups:** the keeper SQLite DB (`keeper-db.sqlite*` — WAL sidecar files included), the admin key (off the server), and the keeper logs (funding statements — also queryable from `compound_log`).

## 13. The keeper fleet (automatic scaling, D17)

The old manual sharding (JSON files + jq + cron) is **gone**. One process — `restake-manager` — owns the fleet, running under pm2 itself (locally too: `ecosystem.local.config.cjs`; the manager spawns keepers through the pm2 API in exactly the same way on localnet and on the VPS).

**The scheme (hot/cold, the user's rule).** The fleet = N **hot** keepers (they have handled pairs) + exactly 1 **cold** keeper (never handled any — pre-spawned and running, so fleet growth never waits on a spawn: the new pair lands on the running cold keeper, which becomes hot, and a new cold keeper is spawned in the background; a failed spawn only degrades the cold invariant, never service).

- **Enrollment derivation (D20):** the `pairs` table is derived from on-chain vault state — the server keeps a vault registry, and the manager syncs each vault's pairs (enabled → its `getDelegations` validators; undelegated validators drop out), throttled per vault (`KEEPER_DERIVE_INTERVAL_MS`, default 30 s). No wallet signature: the owner's configure/delegate txs ARE the authorization.
- **Allocation:** each derived pair (unassigned in the DB) goes to the **hot keeper with the fewest pairs**. When every hot keeper is at `max_pairs_per_keeper`, the cold keeper absorbs it.
- **Dissolve:** a hot keeper is removed when `sum(pairs over hot keepers) < KEEPER_DELETE_THRESHOLD × max_pairs × (hot_count − 1)` — the smallest hot keeper is dissolved and its pairs redistributed lowest-first. (Worked examples with max 4,000 / threshold 0.75 are asserted verbatim in `scripts/tests/keeper-fleet.test.ts`.)
- **Atomic claims:** before submitting, a keeper inserts `(pair_id, bucket)` into `compound_log` (`ON CONFLICT DO NOTHING`) — only the winner proceeds, so double-compounding is impossible and pairs can be re-assigned between keepers at any time. A crashed keeper's in-flight claim is taken over after `KEEPER_CLAIM_STALE_MS`.
- **Pairs per keeper — measured, not guessed:** the manager computes `max_pairs = epoch_seconds ÷ round_trip_EMA × KEEPER_UTILIZATION` (EMA over `compound_log.duration_ms`; clamps `KEEPER_MAX_PAIRS_FLOOR`..`KEEPER_MAX_PAIRS_CEIL`, defaults 100..4,000). A fixed `KEEPER_MAX_PAIRS` overrides the estimator.

**Fleet keys.** Derived from a dedicated mnemonic — `KEEPER_MNEMONIC` in `.env-remote`, viem path `m/44'/60'/0'/0/<n>`. These are hot keys by definition, minimally funded. On localnet the hardhat dev mnemonic is the default and the manager **auto-funds** every fleet key from the admin account; on testnet/mainnet the manager never sends funds — derive the keys once and top each up at the faucet:

```bash
cast wallet import --mnemonic "<KEEPER_MNEMONIC>" --derivation-path "m/44'/60'/0'/0/0"  # key #0, repeat for n
cast balance 0x<derived> --rpc-url https://testnet-rpc.monad.xyz
```

**The /fund page** (unlisted — no nav link) replaces manual faucet top-ups with a one-click distribution from any wallet: the backend computes the plan, the connected wallet sends the transfers — permissionless, no auth, the admin signer never spends. Route split: the **page owns `GET /fund`** (SPA fallback — an API handler there would shadow it and return JSON to the browser); the API lives at `GET /fund/state` + `POST /fund/plan`. The deposit is water-filled across hot keepers so balances end up proportional to pair counts (`funding_ratio = balance / pairs` — lift the most underfunded keeper(s) toward the next ratio; when the deposit runs out first, the remainder stays in the lowest group, minimizing divergence from the proportional target). Cold keepers are funded separately: the page pre-funds the current 0-pair keepers plus the next derivable fleet keys (`coldCount × coldAmountMon`), so a freshly spawned keeper has MON the moment it turns hot. `GET /fund/state` lists every DB keeper plus future fleet keys **with their real balances** — the preview floor is `FUND_COLD_PREVIEW` (default 3), raised by the last plan's `coldCount` (meta `fund_last_cold_count`), and any future key already holding a balance is always included (funded keys are never invisible; capped at 20). The server derives keeper addresses from `KEEPER_MNEMONIC` — without it the /fund endpoints answer 503 (localnet falls back to the hardhat dev mnemonic). All math lives in `scripts/backend/keeper/fund.ts` (pure, exact bigint wei arithmetic; the user's worked examples are asserted verbatim in `scripts/tests/keeper-fund.test.ts`). **Build gotcha:** the UI must build with `VITE_BACKEND_URL=` (empty → same-origin fetches; deploy-ui.sh does) — a plain `bun run build` bakes `http://localhost:8787` into the bundle and breaks every fetch on a different port/host.

**Resilience.** Keepers crash → pm2 `autorestart` (the manager spawns them with it). The manager crashes → pm2 restarts it; meanwhile keepers keep compounding their current assignments. RPC trouble → every process fails over across `MONAD_TESTNET_RPC_URLS` (comma-separated list; unhealthy endpoints are re-probed every 60 s), and compound submits retry transient failures with backoff (`KEEPER_RETRY_MAX`, default 3 — deterministic reverts are never retried). Private RPC keys (Alchemy etc.) just go in that list: `MONAD_TESTNET_RPC_URLS=https://monad-testnet.g.alchemy.com/v2/<key>,…` — per-pair scheduling (D18) keeps the request volume tiny, so a free tier goes far; if an endpoint 429s, the fleet rotates to the next one and re-probes, so upgrade to a paid tier only when the list as a whole starts throttling.

**Localnet (pm2 too — the D17 requirement).** Local testing uses the same process shape as the VPS:

```bash
bash scripts/localnet.sh start            # the chain
pm2 start ecosystem.local.config.cjs      # restake-server + restake-manager
pm2 logs                                  # fleet spawns, funding, compounds
bun run fleet-demo                        # enroll a real pair end-to-end
bun run fleet-demo-remove                 # opposite: remove a random pair
pm2 delete all                            # teardown: pm2 stack FIRST …
bash scripts/localnet.sh stop             # … then the chain (clears the keeper DB
                                          # with it — pause/start preserve both)
```

The keeper SQLite DB is app state tied to the chain: `stop`'s genesis reset clears it automatically (`KEEPER_DB`-aware; it refuses while restake pm2 processes are still online — that's why the teardown order above is pm2 first). `pause` and `start` preserve the DB, including across WSL reboots (Docker volumes intact = chain state intact).

Watching a keeper actually be DELETED (dissolve) needs the fleet below the trigger `sum < threshold × max × (hot − 1)` — with default knobs (max ≥ 100) a handful of localnet pairs never dissolves. Test it with the manager knobs (see `fleet-demo-remove.ts` header): restart the manager with `KEEPER_MAX_PAIRS=1 KEEPER_DELETE_THRESHOLD=2`, create two pairs (`fleet-demo` twice with different `FLEET_USER_KEY`), remove one.

`pm2 save && pm2 startup` (§6) are **VPS-only boot-survival steps** — not part of localnet testing. On the dev machine they'd resurrect the pm2 stack on every boot against a chain that isn't running (solonet is Docker, not pm2-managed), so skip them locally; `pm2 cleardump` undoes an accidental `pm2 save`.

(`KEEPER_*` set in the pm2 env block beats the dotenv file — dotenv never overrides already-set vars.)
