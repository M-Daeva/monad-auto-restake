# Auto-Restake for Validators — Setup Guide

> How to run the service (backend + keeper + UI) on Monad testnet and point it at your validator. Companion to `README.md` (what/why/economics/risks) and the normative spec `../autocompound-spec.md`.

---

## 0. Roles and topology

The stack has two backend processes in one repo, plus the frontend in a second repo:

```mermaid
---
config:
  theme: 'base'
  themeVariables:
    primaryTextColor: '#ffffff'
    primaryColor: '#000000'
---
flowchart TB
    Wallet["Delegator's wallet<br/>(Rabby/MetaMask, any injected wallet)"]
    UI["UI — Vite + wagmi<br/>(own repo; served by the backend or a dev server)"]
    Server["server-elysia.ts — UI backend<br/>bun run server-elysia"]
    Keeper["keeper.ts<br/>bun run keeper"]
    Enrollment["keeper-enrollment.json<br/>(shared file, live reload)"]
    Chain["Monad testnet<br/>(chain id 10143 — vaults + staking precompile)"]

    Wallet -- "plain wallet txs (delegate / configure / withdraw, via their vault)" --> Chain
    Wallet <-->|"connect wallet, read state"| UI
    UI -- "/info /faucet /vault/* /enrollment" --> Server
    Server -- "admin key: pays vault deploys" --> Chain
    Server -- "writes" --> Enrollment
    Enrollment -- "reads every loop" --> Keeper
    Keeper -- "admin key: pays compoundFor gas (six policy gates)" --> Chain
    linkStyle default stroke:green
```

Two deployment models:

- **Hosted (what we run today):** the service operator runs all three processes; the validator provides its validator ID, agrees on keeper funding (off-chain, V1), and invites delegators. The validator's only technical task is §9.
- **Self-hosted:** everything is open source, so any validator operator can run the whole stack themselves — this guide covers that too.

**One key account.** Today both the backend and the keeper sign with the same **ADMIN** account (a keystore). It pays for vault deploys (backend) and keeper `compoundFor` gas (keeper). It is **not** the validator's staking/consensus key and must never be a key that holds mainnet funds.

**What the ADMIN key can and cannot do.** Can: deploy delegator vaults (paying gas), enroll pairs, spend its own balance on `compoundFor`. Cannot: move any delegator's stake, unstake, withdraw, or change vault config — all of those are owner-only on-chain. A compromised keeper key drains its funded balance; it cannot touch delegator funds.

---

## 1. Prerequisites

| Tool | Needed for | Version |
|---|---|---|
| `bun` | backend repo: server, keeper, all scripts | any recent (scripts use `import.meta.dirname`) |
| `git` | cloning the repos | — |
| `node` + `npm` | building the UI repo | Node 24 (repo pins 24.12 via volta) |
| Foundry (`forge`, `cast`) | **optional** — building/testing contracts and creating the keystore (`cast wallet import`); the prebuilt artifacts are committed, so the backend runs without it | — |

No local node is needed: testnet is the chain. No Docker.

## 2. Get the code

```bash
git clone <backend-repo-url> monad-auto-restake          # this repo (URL from the operator)
git clone <ui-repo-url> monad-auto-restake-ui            # the frontend
cd monad-auto-restake
bun install
```

## 3. Testnet facts

| Item | Value |
|---|---|
| Chain id | **10143** |
| RPC | `https://testnet-rpc.monad.xyz` (fallback `https://testnet-rpc2.monad.xyz`) — used by default; override with `MONAD_TESTNET_RPC_URL` |
| Explorer | `https://testnet.monadvision.com` (validator pages), `https://testnet.monadscan.com` (txs) |
| Faucet | `https://faucet.monad.xyz` (official; the backend faucet is disabled on testnet by default) |
| Epoch | 50,000 blocks (~4h12m), 5,000-round delay window before each boundary — the keeper's timing gate uses these built-ins for chain 10143 |

## 4. The ADMIN account (do this once)

1. Create a **dedicated testnet account** — never reuse a key with mainnet funds, and never the validator's auth/consensus key (`0xB906…` on the collaborating validator is its auth address — that key must not sign keeper txs).
2. Export its private key once (e.g. from a throwaway Rabby account) and import it into an encrypted keystore:

   ```bash
   cast wallet import admin-testnet --private-key 0x…
   # prints the keystore path (default ~/.foundry/keystores/admin-testnet)
   umask 077 && mkdir -p ~/.secrets
   read -s -p "keystore password: " PW && echo  # read -s: no shell-history exposure
   printf '%s\n' "$PW" > ~/.secrets/admin-testnet.pw && unset PW
   ```

3. Fund it from the [official faucet](https://faucet.monad.xyz). Budget for the staging run: keeper reserve (default 1 MON) + compounding gas + vault deploys + demo funding (a `vault-demo` run funds its test user 20 MON by default).
4. **Wait a few blocks before the first transaction.** Monad's txpool validates balances against state from a few blocks back; a freshly funded account's txs are dropped with `Signer had insufficient balance` until the funding ages (observed on solonet — expect the same on testnet).

The private key itself is only ever in the keystore (and never written to a file); the plaintext only existed during step 2.

## 5. Configure `.env` (backend repo)

Copy `.env.example` and set:

```bash
# ── signer (the ADMIN account from §4) ─────────────────────────────
# NB: absolute paths — .env values are read literally (no ~ expansion)
ADMIN_SOURCE=keystore
ADMIN_KEYSTORE=/home/<user>/.foundry/keystores/admin-testnet
ADMIN_KEYSTORE_PASSWORD_FILE=/home/<user>/.secrets/admin-testnet.pw

# ── testnet RPC (optional — defaults to the viem testnet RPC) ──────
# MONAD_TESTNET_RPC_URL=https://testnet-rpc.monad.xyz

# ── server ─────────────────────────────────────────────────────────
SERVER_NETWORK=MonadTestnet
# SERVER_PORT=8787
# SERVER_STATIC_DIR=/abs/path/to/monad-auto-restake-ui/dist   # §7
# SERVER_CORS_ORIGIN=https://your-ui-domain.example           # default: *
```

`ADMIN_PRIVATE_KEY=` is for local dev chains only — on testnet use the keystore. (If `.env.example` has `ADMIN_PRIVATE_KEY` for the localnet dev account, leave it: `ADMIN_SOURCE=keystore` wins.)

## 6. Start the backend

```bash
bun run server-elysia
```

Verify: `curl -s localhost:8787/info | jq .` shows `network: "MonadTestnet"`, `chainId: 10143`, the `keeper` address (= your ADMIN address), the current `epoch` (with `inDelay`), and the enrollment pairs.

The backend exposes: `GET /info`, `GET /vault/address?owner=0x…`, `POST /vault/deploy {owner}` (admin pays gas, idempotent), `GET|POST|DELETE /enrollment` (validates that the vault is the canonical CREATE2 vault derived from the delegator), and `POST /faucet` (disabled on testnet). Run it behind a reverse proxy if it's public; set `SERVER_CORS_ORIGIN` to your UI origin.

## 7. Build and serve the UI

```bash
cd ../monad-auto-restake-ui
npm install
VITE_MONAD_TESTNET_RPC=https://testnet-rpc.monad.xyz \
VITE_BACKEND_URL=http://<backend-host>:8787 \
  npm run build
```

Then point the backend at the build (`SERVER_STATIC_DIR=/abs/path/to/monad-auto-restake-ui/dist`) — it serves the SPA on the same port as the API, which keeps the UI's default `VITE_BACKEND_URL` working. For local development, `npm run dev` (Vite on :5173) with the defaults is enough.

Testnet restake-period options in the UI are 1h / 6h / 24h. If you change the vault contract ABI, keep `src/abis.ts` in the UI repo in sync with `AutoCompoundVault.sol` (the server and keeper validate against it).

## 8. Start the keeper

```bash
bun run keeper
```

It reads `scripts/backend/keeper-enrollment.json` (reloaded every loop — the backend edits it live when users opt in through the UI) and writes `keeper-state.json` (last-compound block per pair + history with gas used — the funding-statement source).

Keeper env knobs (all optional):

| Var | Default | Meaning |
|---|---|---|
| `KEEPER_INTERVAL_MS` | 10000 | poll interval |
| `KEEPER_RESERVE_MON` | 1 | never spend the keeper below this balance (gate 3) |
| `KEEPER_MARGIN_BLOCKS` | 5 | don't compound within N blocks of the epoch boundary |
| `KEEPER_COMPOUND_GAS` | 600000 | gas-limit bound for the economics gate (measured 559,047 on solonet) |
| `KEEPER_MAX_COMPOUNDS` | 0 (unlimited) | exit after N successful compounds (dry runs) |
| `KEEPER_ENROLLMENT` / `KEEPER_STATE` | repo paths | override the JSON locations |
| `KEEPER_EPOCH_LENGTH` / `KEEPER_EPOCH_DELAY` | per chain id | override epoch geometry |

Every successful compound logs a `FEE-CLAIM (V1, off-chain)` line: validator, delegator, vault, epoch, gas × fee per gas. That is the validator's billing statement — keep the logs.

**Keeper funding (V1, off-chain):** keep the ADMIN account topped up above `KEEPER_RESERVE_MON` + expected compounding gas. The validator reimburses per the FEE-CLAIM lines (§5 of `README.md`). On-chain `CompoundFunding` escrow is spec'd for V2.

## 9. Point everything at your validator (validator's only step)

Everything targets a validator by its **uint64 validator ID**, not by address. Find yours:

```bash
bun run find-validator 0x…authAddress
# FIND_NETWORK=MonadTestnet is the default; ✓ validator ID: <N>
```

`find-validator` (read-only, no signer) pages `getExecutionValidatorSet` and matches `getValidator().authAddress`, and — if the validator is not in the active set — scans registered IDs (IDs are assigned sequentially at registration; the precompile has no address→id lookup).

**Prerequisite: the validator must actually be registered in the staking precompile** (via `staking-cli` register, per the [Monad validator docs](https://docs.monad.xyz/node-ops/staking/register)) with the address you search for as its **auth address**. A page existing on MonadVision is *not* sufficient — the explorer can list validators the precompile does not know. If `find-validator` prints "not registered in the staking precompile on this network", check: (a) was the registration tx sent on *this* network (testnet chain id 10143), (b) does the auth address differ from the address you searched (the staking auth key is what `getValidator` returns — it can differ from e.g. a MonadVision listing key), (c) if the ID space grew past the scan's margin, raise `FIND_SCAN_MARGIN`.

Fallbacks: the operator's registration output (staking-cli prints the ID), the UI's **Validators** tab (active set with IDs and auth addresses), or MonadVision's validator page. If the testnet build renamed the getters, the script and the UI will fail loudly and need the ABI synced — see §14.

Record the ID — delegations, enrollment pairs, and demo scripts all use it.

## 10. First end-to-end verification — scripted path (operator)

The repo's demo scripts run the complete lifecycle against the real chain. On testnet they need the validator ID and the ADMIN account funded (§4):

1. **Validator ID:** `bun run find-validator 0xB906…` → note `<N>`.
2. **Edit the demo scripts:** in `scripts/backend/vault-demo.ts` and `scripts/backend/staking-demo.ts` change `const VALIDATOR_ID = 1n;` to `= <N>n;` (the solonet default is validator 1).
3. **Plain delegator round trip** (delegate → claim → undelegate → withdraw, direct against the precompile):

   ```bash
   bun run staking-demo
   ```

4. **Full vault round trip** (deploy → deposit → delegate through the vault → keeper `compoundFor` → pause/resume probes → unstake → `withdrawTo`):

   ```bash
   bun run vault-demo            # VAULT_FUND_MON=20 VAULT_STAKE_MON=2 by default
   ```

   The script prints the enrollment entry at the end. To leave the vault enrolled for the keeper instead of unstaking it:

   ```bash
   VAULT_KEEP_DELEGATED=1 bun run vault-demo
   # copy the printed enrollment entry into scripts/backend/keeper-enrollment.json
   # (or POST it to the backend: {"delegator": "0x…", "vault": "0x…", "validatorId": <N>})
   ```

5. **Watch the keeper compound it.** The keeper log shows the gate decisions per pair and the compound confirmation (`✓ compounded … FEE-CLAIM …`). On testnet, compounding fires when the economics gate is satisfied (rewards ≥ 10× gas) outside the delay window — with a 2 MON stake this can take a while; larger `VAULT_STAKE_MON` compounds sooner.
6. **Verify on the explorer.** The vault's stake on the [validator page](https://testnet.monadvision.com/validator/0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A) grows by the compounded rewards; tx links: `https://testnet.monadscan.com/tx/<hash>`.

## 11. First end-to-end verification — UI path (delegator experience)

The path a real delegator takes (also the Rabby browser pass):

1. Connect wallet (Rabby/MetaMask; EIP-6963 discovery needs no config), switch to **Monad Testnet** (the app adds chain 10143 via `wallet_addEthereumChain`).
2. Faucet: testnet links to `https://faucet.monad.xyz`.
3. VaultCard: **Deploy** (backend pays gas) → **Delegate** through the vault to your validator → **Enable** with a restake period (1h/6h/24h on testnet) → enrollment is synced to the keeper automatically.
4. The keeper compounds it per the gates; pause/resume and unstake (`undelegate` → wait ~2 epochs → `withdraw` → `withdrawTo`) are all plain wallet txs.
5. Check the keeper log and the validator page on MonadVision.

## 12. Onboarding the first delegators (testnet beta)

Be explicit about status: **testnet beta — funds have no value, contract unaudited, keeper is a single operator.** That framing is honest and keeps expectations right for a staging test. Point them at the UI with a one-line pitch: *"Auto-compound included — your rewards restake automatically every epoch, no token, no custody, your keys stay yours; you can pause or exit any time."*

If a delegator already stakes from their wallet directly, their stake must move once: `undelegate` → wait the withdrawal delay → `withdraw` → delegate through the vault. Nothing is lost during the move — the withdrawal request keeps earning until withdrawn (verified on solonet). New stake should go through the vault from day one.

## 13. Day-to-day operations

- **Run as services.** `bun run server-elysia` and `bun run keeper` under systemd/pm2/docker with log rotation; both are single-file Node/Bun processes with no build step.
- **Backups:** `keeper-enrollment.json`, `keeper-state.json`, the keystore (off the server), and the keeper logs (funding statements).
- **Funds:** monitor the ADMIN balance; top up before it approaches `KEEPER_RESERVE_MON`; the economics gate pauses compounding rather than overpaying on gas spikes.
- **Upgrades:** `git pull` both repos; re-run `bun install`/`npm install`; **keep the UI `abis.ts` and the backend vault ABI in sync with `AutoCompoundVault.sol`** if the contract changes.
- **Key hygiene:** keystore on disk, password in a 600-perm file, never the validator's auth key, never reused on mainnet; rotate = deploy a new ADMIN account and point both processes at it (nothing on-chain depends on the keeper's identity — the keeper is replaceable by design).

## 14. Testnet staging checklist (collaborating validator)

Target: validator [`0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A`](https://testnet.monadvision.com/validator/0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A) on Monad testnet.

- [ ] ADMIN account created (keystore), funded, balance visible (§4)
- [ ] `SERVER_NETWORK=MonadTestnet` — `/info` returns chain 10143 + epoch
- [ ] The validator is **registered in the staking precompile on testnet** — `find-validator 0xB906…` returns an ID (an explorer page alone is not enough; if it's not found, re-check the network, the auth address, and the registration tx — see §9)
- [ ] Demo scripts patched to the found ID
- [ ] Precompile getters re-verified on the testnet build — **solonet's names may differ**: the newer upstream snapshot renames `getDelegations` → `getValidatorsForDelegator`; confirm `getExecutionValidatorSet`, `getValidator`, `getEpoch`, `getDelegator` still return the layouts in `scripts/common/schema/monad-staking.ts`, and sync the ABI + UI if not
- [ ] `inDelay` semantics re-verified on testnet (solonet: `inDelay=false` → n+1, `true` → n+2 — re-probe before trusting the keeper's timing gate here)
- [ ] `staking-demo` and `vault-demo` pass against testnet (real fees, finality, funded-account delay confirmed)
- [ ] First vaults deployed for the test delegators (`POST /vault/deploy`); keeper compounds at least one pair on validator `<N>`; `FEE-CLAIM` line recorded
- [ ] Gas re-measured on testnet (`GAS_MEASURE_NETWORK=MonadTestnet GAS_MEASURE_VALIDATOR_ID=<N> bun run gas-measure`) — solonet runs 9–17% above mainnet-doc figures; testnet is the number to quote for mainnet pricing
- [ ] Rabby browser pass of the full UI flow (§11) by at least two people
- [ ] Explorer verification: vault stake visible and growing on the validator's MonadVision page; txs on monadscan
- [ ] Unstake round trip from the UI (undelegate → wait → withdraw → withdrawTo) with the delegator's own wallet
