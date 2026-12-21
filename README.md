# Auto-Restake for Monad

**Non-custodial auto-compounding for native MON staking.** Each delegator gets a dedicated vault contract that stakes for them, and a keeper compounds their rewards every epoch — no derivative token, no custody, no pooling, plain wallet transactions only.

> **Status: testnet staging (December 2026).** The core service is implemented and verified end-to-end on a Monad localnet; it is now being staged on Monad testnet. An independent audit and mainnet launch are still ahead.

## Why

Monad's staking precompile does not auto-compound: rewards accrue every epoch (~4h12m) but only become stake when the delegator manually calls `compound()` — up to ~2,086 times a year to stay optimal. Auto-Restake removes that chore:

- **Per-user vault** (`AutoCompoundVault`, deterministic CREATE2) is the staking delegator, so the precompile sees the vault as `msg.sender` — the user keeps full ownership of their stake.
- **Keeper** (off-chain bot) watches accrued rewards and calls the vault's permissionless `compoundFor()` at the optimal moment each epoch, gated by six policy rules (timing, minimum stake, reserve, in-flight, interval, funding). Gas is funded by validator operators.
- **Exit anytime:** pause, undelegate, withdraw — all owner-only plain wallet transactions, no cooperation needed.

```mermaid
---
config:
  theme: 'base'
  themeVariables:
    primaryTextColor: '#ffffff'
    primaryColor: '#000000'
---
flowchart LR
    User["Delegator<br/>(any wallet)"] -- "delegate / configure / withdraw<br/>(plain wallet txs)" --> Vault["AutoCompoundVault<br/>(per user, CREATE2)"]
    Keeper["Keeper<br/>(off-chain bot)"] -- "compoundFor()" --> Vault
    Vault -- "msg.sender = vault" --> Precompile["Staking precompile"]
    Operator["Validator operator"] -- "funds gas (V1: off-chain)" --> Keeper
    linkStyle default stroke:green
```

## Repo layout

| Path | What |
|---|---|
| `contracts/src/AutoCompoundVault.sol` | The vault contract (immutable, no upgrade path) |
| `scripts/backend/` | Server (`server-elysia.ts`: API + `/rpc` proxy + static UI), keeper, demo scripts, tests |
| `docs/` | Spec, validator-facing docs, deployment runbook (see below) |
| `deploy/` | Caddyfile template for the VPS deployment |
| `ui-dist/` | Staging area for the built UI (gitignored) |

The frontend lives in a sibling repo: [`monad-auto-restake-ui`](https://github.com/M-Daeva/monad-auto-restake-ui) (Vite + wagmi).

## Quick start

Prereqs: [bun](https://bun.sh), [Foundry](https://getfoundry.sh) (`forge`/`cast`), git.

```bash
git clone --recurse-submodules https://github.com/M-Daeva/monad-auto-restake
cd monad-auto-restake
bun install
bun run build       # forge build + ABI codegen (first run downloads solc 0.8.30)
bun run test-all    # 30 forge tests + 21 keeper-policy vitest cases
```

Local run (localnet needs a Monad node in Docker — **8GB+ RAM**, so not on a small VPS):

```bash
bun run localnet    # start the solonet chain (chain id 20143)
cp env-example .env # local defaults: dev account, server on 8790
bun run server-elysia
bun run keeper
```

For a testnet deployment on a small VPS (the hosted demo setup): **`docs/deployment.md`** — the runbook actually used for the VPS, including pm2, Caddy/TLS, demo scripts, and the staging checklist.

## Docs

- **[`docs/deployment.md`](docs/deployment.md)** — VPS/testnet runbook: repo setup, env, UI build, pm2, Caddy, demo scripts, staging checklist
- **[`docs/validator/README.md`](docs/validator/README.md)** — validator-facing summary: what the service is, economics, risks, testing
- **[`docs/autocompound-spec.md`](docs/autocompound-spec.md)** — normative technical specification (contract, keeper, funding, rollout)
- **[`docs/paper.md`](docs/paper.md)** — problem analysis and competitive landscape

## Security

The vault's only non-owner entry point calls the protocol's own `compound()` on the owner's own stake — the worst a hostile keeper can do is compound at a suboptimal time. Value leaves the vault only through an owner-called withdrawal. No private keys are ever shared; no funds are ever pooled. An independent audit of the contract is planned and committed to before any mainnet opt-in is advertised.
