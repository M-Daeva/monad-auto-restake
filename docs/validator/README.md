# Auto-Restake for Validators

> **Status: testnet staging (December 2026).** The core service is implemented and verified end-to-end on a Monad localnet. It is now being staged on Monad testnet, with the first external test on the collaborating validator **cortex-validator-testnet (ID 282)** — listed as [`0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A`](https://testnet.monadvision.com/validator/0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A) on MonadVision, staking auth address `0xAcA6453FD9B6f092A9465774B0bF7253395eFD42`. An independent audit and mainnet launch are still ahead. Testnet funds have no value — this phase is about verifying behavior on the real chain build, not about production risk.

---

## 1. What this service is

**Auto-Restake for Monad** is a hosted, non-custodial auto-compounding service for native MON staking, modeled on the Cosmos [REStake](https://github.com/eco-stake/restake) pattern adapted to Monad's EVM architecture.

Monad's staking precompile deliberately does not auto-compound: rewards accrue every epoch (~4h12m) but only become stake when the delegator manually calls `compound()` — up to ~2,086 times a year to stay optimal. Auto-Restake removes that chore without introducing a derivative token, custody, or pooling:

- **Each delegator gets a dedicated vault contract** (`AutoCompoundVault`, deterministic CREATE2 per owner). The vault — not the user's wallet — is the staking delegator, because the precompile resolves delegators by `msg.sender`.
- **A keeper** (off-chain bot) watches accrued rewards and calls the vault's permissionless `compoundFor()` at the right moment in each epoch, with gas funded by validator operators.
- **The delegator's stake stays direct and native** with their chosen validator. Every user action is a plain wallet transaction; any wallet works. The user can pause or fully exit at any time without anyone's cooperation.

| Property | Auto-Restake | Manual compounding | LSTs | Custodial vaults |
|---|---|---|---|---|
| Set-and-forget | ✅ | ❌ (every epoch) | ✅ | ✅ |
| Non-custodial (your keys) | ✅ | ✅ | ⚠️ token risk | ❌ |
| Direct native stake | ✅ | ✅ | ❌ | ❌ |
| Validator choice | ✅ | ✅ | ⚠️ usually not | ❌ |
| Helpful to small delegators | ✅ (≥ 5 MON, validator-funded) | ❌ (gas eats yield) | ✅ | ✅ |

## 2. Why a validator should care

**For your delegators.** Today, every delegator who wants full yield must transact ~2,086 times a year, forever. Most don't — their rewards sit idle, their effective yield decays, and their "staked balance stopped growing" becomes a reason to redelegate elsewhere. Chorus One, one of Monad's largest validators, publicly built one-click compounding because users were "leaving rewards unrealized." One-click still requires per-epoch action; Auto-Restake is the actual fix.

**For you.** "Auto-compounding included" is a concrete, funded retention feature you can advertise to existing and prospective delegators — the kind of UX difference that decides where marginal stake lands. It also directly serves the small delegators most validators depend on for decentralization of their stake base: below roughly 8–9k MON staked, manual every-epoch compounding *loses money to gas*; Auto-Restake compounds them anyway — sponsored by the validator.

**For the VDP.** Monad's [Validator Delegation Program](https://docs.monad.xyz/node-ops/validator-delegation-program) evaluates ecosystem contributions — explicitly including tools, dashboards, and support for other validators — and its delegation tiers are raised based on measured impact. Auto-Restake is open-source, validator-agnostic tooling that any operator can adopt or self-host. (Note: teams building MON LSTs/LRTs are **ineligible** for the VDP; this service mints no token, holds no funds, and pools nothing. Written Foundation confirmation of this interpretation is an open item before mainnet.)

**The cost is negligible.** Funding compounding for one delegator costs on the order of **~1.1 MON/year** at 1 gwei gas (§5) — against the thousands to millions of MON of stake it retains.

## 3. How it works

```mermaid
---
config:
  theme: 'base'
  themeVariables:
    primaryTextColor: '#ffffff'
    primaryColor: '#000000'
---
flowchart LR
    User["Delegator<br/>(any wallet)"]
    Vault["AutoCompoundVault<br/>(per user, deterministic CREATE2)"]
    User -- "delegate / undelegate / withdraw / configure<br/>(plain wallet txs)" --> Vault
    Keeper["Keeper<br/>(off-chain, funded by validator)"]
    Keeper -- "compoundFor()" --> Vault
    Vault -- "msg.sender = vault" --> Precompile["Staking precompile<br/>0x…1000"]
    Validator["Validator operator"] -- "funds keepers (V1: off-chain)" --> Keeper
    linkStyle default stroke:green
```

**The delegator's flow (all plain wallet transactions):**

1. Deploy their vault — one CREATE2 tx (the backend pays gas; the address is derivable from their wallet alone, identically on every chain).
2. Delegate through the vault: `vault.delegate{value}(validatorId)` — one tx, MON flows wallet → vault → staking.
3. Enable auto-compounding: `vault.configure(true, intervalSeconds)` — one tx. Enrollment is synced to the keeper.
4. Done. The keeper compounds the vault's rewards each epoch; the dashboard shows stake and compounding history.
5. Exit at any time: pause, or `undelegate` → wait the withdrawal delay → `withdraw` (MON lands in the vault) → `withdrawTo` (back to the wallet). All owner-only — no keeper involvement, no cooperation needed.

**What the keeper does.** Before every compound it applies six gates: (1) epoch timing — never inside the 5,000-round delay window or near the boundary block (avoids the n+2 activation trap); (2) minimum stake — positions with ≥ 5 MON active stake compound (configurable; below the precompile's 1 gwei dust the call would revert, so that's guarded too — profitability is deliberately *not* a gate, the validator controls cost by whom they fund); (3) gas reserve — never below the keeper's own reserve balance; (4) in-flight — never two concurrent txs per pair; (5) min interval — at most one compound per epoch by default, or the delegator's chosen restake period; (6) funding — only enrolled pairs whose validator has funded the keeper.

**What the validator does.** Nothing on-chain: the validator ID is a parameter of delegation and enrollment. Operationally: (a) agree with the service operator to fund compounding for your delegators (V1: off-chain — see §5), and (b) point delegators at the opt-in UI. Because the code is open source, an operator can also self-host the entire stack (`../deployment.md`).

**Security posture in one sentence:** the vault's only non-owner entry point calls the protocol's own `compound()` on the owner's own stake with their own validator — the worst a hostile keeper can do is compound at a suboptimal time. Value leaves the vault only through an owner-called withdrawal. No private keys are ever shared; no funds are ever pooled.

## 4. How it was tested

Everything below is real, executed testing — this is not a whitepaper-only design.

| Layer | What | Where | Result |
|---|---|---|---|
| Contract unit tests | 30 Foundry tests against a mocked precompile: owner-only gates on staking/config/withdraw, permissionless `compoundFor` executing in the vault's context, value-in-only deposits, no outbound value except owner `withdrawTo` (fuzz), precompile-false reverts, staticcall rejection | `contracts/test/AutoCompoundVault.t.sol` | ✅ passing |
| Keeper policy | 19 vitest cases: gates never submit inside the delay window, min-stake (5 MON) + dust guards, interval/in-flight/reserve gates | `scripts/tests/keeper-policy.test.ts` | ✅ passing |
| Integration vs the **real precompile** | Full staking lifecycle (delegate → claim → undelegate → withdraw) and the full vault round trip (deploy → deposit → delegate → keeper `compoundFor` → pause/resume → unstake → `withdrawTo`) against the actual staking precompile | Monad solonet — a complete Monad node in Docker running the same software as testnet/mainnet (chain id 20143) | ✅ verified end-to-end |
| Epoch-timing matrix | 6/6 measured: `compound` with `inDelay=false` activates at epoch n+1, `inDelay=true` at n+2; the delay window sits in the last ~50 rounds before each boundary | solonet | ✅ 6/6 — the keeper's timing gate matches measured reality |
| Gas measurements | Deterministic, byte-identical across runs: full keeper path `compoundFor` charges **559,047 gas** (solonet build; includes the +7.5% limit margin — Monad bills the gas *limit*, not gas used) | solonet | ✅ measured (see §5) |
| Frontend | VaultCard flow (deploy → delegate → enable → enrollment), network switcher, balances/stake/epoch views, pause/revoke, per-network restake periods; clean production build | `~/dev/monad-auto-restake-ui` | ✅ build clean; browser pass with Rabby is the first testnet task |

**What has NOT happened yet** (be honest with your delegators about this):

- **Testnet staging** — the same flows re-run against `https://testnet-rpc.monad.xyz` with a real keystore signer. This is the current phase, and the first external test targets the collaborating validator **cortex-validator-testnet (ID 282)**, listed as [`0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A`](https://testnet.monadvision.com/validator/0xB906428D4Bd932C582A75b43B69AA4e8D12BE22A) on MonadVision (staking auth address `0xAcA6…` — registered and active in the precompile).
- **Independent audit** of the contract (~170 LOC, immutable, no upgrade path) — planned and committed to before any mainnet opt-in is advertised.
- **Mainnet launch**, **on-chain keeper funding** (`CompoundFunding` escrow — V1 funding is off-chain agreements), and an **indexer/registry** for public compounding history.

One known build-drift item: solonet runs the precompile 9–17% above the published mainnet gas figures, and a newer upstream snapshot renames some precompile getters (`getDelegations` → `getValidatorsForDelegator`). Both are re-verified against the testnet build during staging before any mainnet numbers are quoted.

## 5. Economics

**What the validator pays.** Validators fund compounding, not delegators (the REStake model). V1 funding is off-chain: the keeper logs a fee-claim line per successful compound (`FEE-CLAIM` in the keeper log — gas × fee per gas per delegator per epoch), and the validator reimburses the keeper account or tops it up periodically. An on-chain escrow (`CompoundFunding`, EIP-712 fee authorizations with replay protection) is spec'd for V2.

Measured on testnet (2026-12-24, 67 real `compoundFor` receipts — staging), the full keeper path (keeper → vault → precompile `compound` + event) charges **559,060 gas** including the +7.5% limit margin — vs 559,047 on solonet, a +0.002% delta, so the solonet number was already quotable. At testnet's 100 gwei base fee (effective 102) each compound costs **0.0570 MON**. Extrapolating at mainnet's 1 gwei: ≈0.000559 MON/tx, i.e. **≈1.17 MON/year per delegator** compounded every epoch (2,086 txs), or ≈4.9 MON/year compounded hourly (a 3600 s restake interval — the interval is the cost dial, not profitability; see `../deployment.md` §12).

Every enrolled position with ≥ 5 MON stake compounds every epoch (or its chosen restake period). Cost control is the validator's: they fund the keeper and choose whom to enroll — the keeper never decides profitability. That is exactly the segment that cannot profitably compound manually at all.

**What the delegator gets.** Compounding adds ~0.3 pp/year of yield at today's ~7.4% APR (it was ~0.9 pp at launch's 13%; the delta shrinks as stake grows). The honest pitch is not yield — it's: zero effort, optimal epoch timing every time (no n+2 trap), and compounding for small stakes. Break-even for every-epoch manual compounding is roughly **8–9k MON** at 1 gwei (direct precompile call); through the vault wrapper it's ~13–14k MON — below that, manual compounding is a net loss for the delegator, and Auto-Restake makes it the validator's sponsored call instead.

**What the validator gains.** Retained stake, a marketed differentiator, a reason for delegators to choose you, and a measured ecosystem contribution for the VDP review cycle — for a cost that rounds to zero relative to the stake it keeps. VDP impact KPIs (delegators served, compounding volume, validators enrolled, retention) are tracked in the VDP proposal prepared for the Foundation review.

## 6. Risks and mitigations

| Risk | Assessment | Mitigation |
|---|---|---|
| Smart-contract risk | The on-chain surface is intentionally tiny: one permissionless entry point, one external call target (the staking precompile), owner-only value exit, immutable, no upgrade path. | Audit before mainnet (§4); testnet staging first; the vault holds only the owner's own stake, so blast radius is one delegator, not a pool. |
| Keeper liveness / single operator today | The keeper network is operated by the service operator; if it goes down, rewards simply stop compounding — no loss, no lock. | The fleet self-scales (D17): a pm2-reconciled hot/cold keeper fleet with per-pair atomic DB claims, RPC-list failover and tx retry; the design is permissionless — any keeper can take over. Open keeper network and multi-keeper funding are on the roadmap. |
| Keeper misbehavior | No theft vector exists (the keeper can only call `compoundFor`). Worst case: a compound at a suboptimal time or wasted gas. | Timing gate + interval gate + dust guard bound both; compounding is idempotent and monotonic. |
| Timing assumption drift across node builds | The n+1/n+2 semantics were measured 6/6 on solonet; the testnet build may differ. | Re-verified against the testnet build during staging (§4) — this is one of the explicit staging tasks. |
| Delegator migration friction | An existing EOA delegation can't be handed to the vault in place; the delegator moves stake once (undelegate → wait → withdraw → delegate through the vault). | No loss during the move: a withdrawal request keeps earning rewards until withdrawn (verified on solonet — unlike Cosmos unbonding). New delegators stake through the vault from day one. |
| Gas price spikes | Compounding gets expensive for the validator (who funds gas). | The reserve gate pauses compounding when the keeper balance runs low; no loss, just a pause. |
| VDP eligibility ambiguity | A non-custodial compounding service could be misread as LST-adjacent. | Written Foundation confirmation requested before mainnet. |
| Testnet staging on your validator | Testnet state resets, RPC/finality quirks, unverified getter names. | This is the point of the phase; testnet funds have no value; `../deployment.md` §12 is the verification checklist. |

## 7. Where we are

- ✅ **Localnet:** contract, keeper network (self-scaling pm2 fleet, SQLite claims, RPC failover, tx retry — D17), backend, UI — all implemented and verified against a real Monad node (chain id 20143).
- 🔵 **Testnet staging (now):** first external test on the collaborating validator **cortex-validator-testnet (ID 282)**. The validator is registered in the staking precompile (2026-12-21 — note its staking auth address `0xAcA6…` differs from the MonadVision listing key; `../deployment.md` §11 explains). First vault live via the UI (2026-12-21): `0x3D51…` deployed, 7 MON delegated to 282 (activates epoch 1803), auto-restake enabled — the `../deployment.md` §12 checklist tracks the rest.
- ⬜ Audit → private beta on the operator's own validator → public launch → on-chain funding (V2).

## 8. Further reading

- **`../deployment.md`** — how to set up and run the service on a VPS against testnet (backend + keeper + UI), the demo scripts, and the staging checklist.
- **`../paper.md`** — problem analysis and competitive landscape.
- **`../autocompound-spec.md`** — the normative technical specification (contract, keeper, funding, rollout).
