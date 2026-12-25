# Auto-Restake for Monad — Technical Specification

**Component:** `AutoCompoundVault` + Keeper Network + CompoundFunding
**Status:** Draft v1 · December 2026
**Companion docs:** `paper.md` (problem & competitive analysis), `validator/README.md` (validator-facing summary)

---

## 1. Overview

This specification describes a non-custodial auto-compounding service for Monad native staking. Each user gets a dedicated, deterministic **vault contract** that IS the staking delegator: the user stakes through the vault with plain wallet transactions, and a permissionless keeper network submits `compound()` calls on the vault's behalf, with gas funded by validator operators.

### 1.1 Environment constants (mainnet)

| Constant | Value | Source |
|---|---|---|
| Staking precompile address | `0x0000000000000000000000000000000000001000` | [Staking API](https://docs.monad.xyz/reference/staking/api) |
| `delegate(uint64)` selector / gas | `0x84994fec` / 260,850 (docs) · **285,460 solonet-measured** | [Staking API](https://docs.monad.xyz/reference/staking/api) · `bun run gas-measure` |
| `compound(uint64)` selector / gas | `0xb34fea67` / 289,325 (docs) · **314,161 solonet-measured** | [Staking API](https://docs.monad.xyz/reference/staking/api) · `bun run gas-measure` |
| `claimRewards(uint64)` selector / gas | `0xa76e2ca5` / 155,375 (docs) · **179,148 solonet-measured** | [Staking API](https://docs.monad.xyz/reference/staking/api) · `bun run gas-measure` |
| `undelegate(uint64,uint256,uint8)` selector / gas | `0x5cf41514` / **171,793 solonet-measured** (undocumented upstream) | `bun run gas-measure` |
| `withdraw(uint64,uint8)` selector / gas | `0xaed2ee73` / **90,947 solonet-measured** (undocumented upstream) | `bun run gas-measure` |

Gas notes (solonet measurements, 2026-12-16, `bun run gas-measure` — two runs, byte-identical; the precompile charges deterministically):

- The figures above are **execution gas** (`eth_estimateGas`). **Monad bills the gas LIMIT, not gas used** — the repo's tx pipeline adds a +7.5% limit margin (10,750 bps), so the **charged limits** are: delegate 306,870 · compound 337,724 · claimRewards 192,585 · undelegate 184,678 · withdraw 97,769.
- The full keeper path `compoundFor` (keeper → vault → precompile compound + event) charges **559,047** on solonet (~206k wrapper overhead over the direct precompile call, plus the pipeline margin).
- Solonet (v0.17.0-patched build) runs **9–17% above the mainnet-doc figures** — expect build drift; re-measure on testnet during staging (§9). **Testnet re-measurement (2026-12-24, real receipts): the keeper path `compoundFor` charges 559,060 — vs 559,047 on solonet, +0.002%, no drift.** Vault ops on testnet: `deploy` 1,164,485 · `delegate` 444,701 · `configure` 106,248, all billed at the limit @ effective 102 gwei (base fee 100). The direct-precompile ops (claim/undelegate/withdraw) still carry the solonet figures until the unstake round trip is measured (§12 of `deployment.md`).
| Epoch / boundary period | 50,000 blocks (~4h12m) | [Staking docs](https://docs.monad.xyz/monad-arch/consensus/staking) |
| Epoch delay | 5,000 rounds (`EPOCH_DELAY_ROUNDS`) | [Staking docs](https://docs.monad.xyz/monad-arch/consensus/staking) |
| Dust threshold | delegations < 1 gwei revert | [Staking docs](https://docs.monad.xyz/monad-arch/consensus/staking) |
| Chain id | 143 (mainnet) · testnet id per [docs](https://docs.monad.xyz/) · **20143 (localnet / solonet)** | — |
| Block reward | 18 MON/block | [Staking docs](https://docs.monad.xyz/monad-arch/consensus/staking) |

### 1.2 Core protocol constraints the design must respect

1. **Sender-scoped compounding.** The precompile resolves the delegator account by `msg.sender`. A third party cannot compound for another address *through the precompile directly*. ⇒ The vault contract is the delegator itself: keeper calls on the vault execute in the vault's own context.
2. **Only `CALL` is permitted** to the precompile; `STATICCALL`/`DELEGATECALL`/`CALLCODE` revert. Read functions must be invoked via non-static calls.
3. **Epoch activation timing:** `compound()` activates stake at epoch **n+1** if submitted before the boundary block, at **n+2** if in the boundary block or during the 5,000-round delay window. ⇒ Keepers must never compound during the delay window.
4. **No arbitrary historic state from full nodes.** ([Historical data](https://docs.monad.xyz/developer-essentials/historical-data)) ⇒ The keeper reads *current* state only; the indexer persists events itself.

---

## 2. Architecture

```mermaid
---
config:
  theme: 'base'
  themeVariables:
    primaryTextColor: '#ffffff'
    primaryColor: '#000000'
---
flowchart LR
    User["Delegator<br/>(key holder, any wallet)"]
    Vault["AutoCompoundVault<br/>(per user, deterministic CREATE2)"]
    User -- "delegate / undelegate / withdraw / configure<br/>(plain wallet txs)" --> Vault
    Keeper["Keeper network<br/>(permissionless)"]
    Keeper -- "compoundFor()" --> Vault
    Vault -- "msg.sender = vault" --> Precompile["Staking precompile<br/>0x…1000"]
    Validator["Validator operator"] -- "funds keepers" --> Keeper
    Keeper -- "compoundFor() tx" --> Indexer["Indexer<br/>(events)"]
    linkStyle default stroke:green
```

**Components:**

1. **`AutoCompoundVault`** — per-user vault, the staking delegator itself. The vault is the keeper entry point: a permissionless `compoundFor` on the vault compounds the owner's rewards into the owner's stake. §3.
2. **Keeper network** — off-chain policy engine + transaction submitter, scaled by a pm2-reconciled fleet (D17). §4.
3. **`CompoundFunding`** — on-chain escrow where validators deposit MON and authorizes keeper fees by EIP-712 signature. §5.
4. **Indexer** — persists `AutoCompoundExecuted` events (users, validators, epochs, gas) for the registry dashboard and funding claims. §6.
5. **Registry / dashboard** — public frontend (`~/dev/monad-auto-restake-ui`, Vite + wagmi): validator selection, delegate/undelegate/withdraw/claim, opt-in with per-cluster restake periods (localnet 1m/5m/20m/1h · testnet 1h/6h/24h · mainnet 1w/2w/1mo), keeper enrollment. Backed by `scripts/backend/server-elysia.ts` (faucet, vault deploy/derivation, enrollment API, SQLite persistence).

---

## 3. `AutoCompoundVault` Contract

### 3.1 Deployment

- **Deterministic CREATE2 per user** — salt = `keccak256("monad-auto-restake/AutoCompoundVault/v1" ‖ owner)`, init code = creation code ‖ `abi.encode(owner)`, Arachnid's factory `0x4e59b44847b379578588920cA78FbF26c0B4956C` (present on localnet/testnet; verify on any new chain). The vault address is derivable from the owner address alone, identically on every chain; anyone may deploy it (first deploy wins — the init code fixes the owner, a front-run only pre-pays gas). Deployed by the UI backend (`POST /vault/deploy`, admin pays gas); `scripts/backend/vault-address.ts` derives/deploys/verifies.
- The `owner` is immutable — no upgrade path, no ownership transfer; a user wanting a fresh vault deploys into a new one.
- **Verification note:** the artifact's `deployedBytecode` contains immutable placeholders — the deployed code legitimately differs (the constructor patches `owner` in). The canonical check is `owner()` at the derived address, not a bytecode comparison.

### 3.2 Storage

| Slot | Type | Meaning |
|---|---|---|
| 0 | `bool` | `autoCompoundEnabled` — global opt-in |
| `keccak256(validatorId, BLACKLIST_SLOT)` | `mapping(uint64 => bool)` | per-validator exclusion (default: empty) |
| 2 | `uint64` | `restakeIntervalSeconds` — min wall-clock interval between keeper compounds (0 = keeper default, once per epoch). Read by the keeper and converted to blocks via the measured block cadence. |

### 3.3 Interface

```solidity
// SPDX-License-Identifier: MIT
// Illustrative; exact precompile read signatures per the official
// Staking API reference. Known selectors verified: compound 0xb34fea67,
// claimRewards 0xa76e2ca5, delegate 0x84994fec.

interface IMonadStaking {
    // nonpayable: the precompile rejects STATICCALL, so all reads use CALL
    function compound(uint64 validatorId) external returns (bool success);
    function claimRewards(uint64 validatorId) external returns (bool success);
    // delegator state reads — exact return layout per Staking API reference
    function getDelegator(uint64 validatorId, address delegator) external returns (bytes memory);
    function getEpoch() external returns (bytes memory); // epoch, boundary, in_delay_period
}

contract AutoCompoundVault {
    // ── deposits ──
    // Value only ever moves IN through these paths (INV-1).
    function deposit() external payable;
    receive() external payable; // plain transfers (faucet drips) land here

    // ── owner-only staking actions (the vault is the delegator) ──
    // The precompile records the VAULT as delegator and pays the vault.
    function delegate(uint64 validatorId) external payable;
    function undelegate(uint64 validatorId, uint256 amount, uint8 withdrawId) external;
    function withdraw(uint64 validatorId, uint8 withdrawId) external;
    function claimRewards(uint64 validatorId) external;

    // ── owner-only administration ──
    function setAutoCompoundEnabled(bool enabled) external;
    function setValidatorExcluded(uint64 validatorId, bool excluded) external;
    function setRestakeInterval(uint64 intervalSeconds) external;
    // one-shot configuration (the UI enable flow sends this single tx)
    function configure(bool enabled, uint64 intervalSeconds) external;

    // ── owner-only value exit (the sole outbound value path, INV-1) ──
    function withdrawTo(uint256 amount) external;

    // ── permissionless keeper entry point ──
    // Anyone may call. Must only ever call precompile.compound() for a
    // validator the owner actively delegates to.
    function compoundFor(uint64 validatorId) external returns (bool success);

    event AutoCompoundExecuted(address indexed delegator, uint64 indexed validatorId);
    event AutoCompoundConfig(address indexed delegator, bool enabled);
}
```

### 3.4 `compoundFor(uint64 validatorId)` semantics

```
require(autoCompoundEnabled)
require(!validatorExcluded[validatorId])
require(vault has an active delegation with validatorId)   // via precompile read
success = IMonadStaking(0x…1000).compound(validatorId)    // CALL, not STATICCALL
emit AutoCompoundExecuted(address(this), validatorId)
return success
```

Notes:

- **No value transfer, no arbitrary call target, no delegatecall, no selfdestruct, no CREATE.** The only external call is the staking precompile, to `compound` (and precompile reads). No fallback — unknown calldata reverts; a bare `receive()` accepts plain transfers (deposits must be plain sends for any wallet). Value leaves the vault only through the owner-called `withdrawTo()`.
- **No keeper permissioning on-chain.** Compounding is monotonic and user-beneficial; an open caller set means even a "hostile" caller can only compound the user's own rewards into the user's own stake. Worst case: suboptimal epoch timing (§4.3 bounds this).
- **Reversion is safe:** if the delegation was removed (undelegated) between keeper read and submit, the precompile reverts and the keeper skips.
- **Dust:** rewards below 1 gwei cause a revert; keepers gate on the dust floor before submitting (§4.1 gate 2), so users are never charged for pointless calls.

### 3.5 Security invariants

| ID | Invariant |
|---|---|
| INV-1 | Value leaves the vault only through owner-called `withdrawTo()`. Precompile ops move value vault → staking (recoverable by the owner via undelegate/withdraw) and staking → vault. |
| INV-2 | `compoundFor` calls the precompile only with `compound` and only for validators with an active delegation. |
| INV-3 | Config and staking actions require `msg.sender == owner`. |
| INV-4 | Unstaking + `withdrawTo` are owner-only — no keeper cooperation needed. |
| INV-5 | Keeper actions are idempotent and monotonic: repeated calls compound zero additional rewards or revert. |
| INV-6 | `CompoundFunding` (below) releases funds only against a validator's valid signature, with replay protection. |

**Reentrancy note on `withdrawTo`:** a malicious owner *contract* could re-enter and pull again, but it can only move the owner's own funds — no third party is ever harmed.

---

## 4. Keeper Specification

### 4.1 Loop

```
for each (vault, validatorId) in funded enrollment set:
   1. EPOCH TIMING GATE
      read precompile getEpoch() → in_delay_period?
      if in_delay_period or past target window: skip          # avoids n+2 activation
      target window: [boundary_block − MARGIN, boundary_block)
   2. MIN-STAKE GATE
      read getDelegator() → active stake
      if active stake < 5 MON: skip          # the service floor (configurable)
      if accrued rewards < 1 gwei: skip      # dust: the precompile reverts below it
      (profitability is deliberately NOT a gate — D16: the validator controls
       cost via funding/enrollment, the keeper never decides it)
   3. GAS RESERVE GATE
      if max_fee would violate keeper's own reserve balance: skip
   4. IN-FLIGHT GATE
      if a compoundFor tx for this (vault, validator) is pending: skip
   5. MIN-INTERVAL GATE
      min_interval = max(1 epoch, user's restakeIntervalSeconds × measured block cadence)
      (default when unset: 1 epoch; a user-set interval REPLACES the per-epoch
      rule — sub-epoch intervals compound multiple times per epoch, long
      intervals skip epochs; the dust guard still prevents guaranteed reverts,
      and the validator bounds cost via funding, gate 6)
      if time since last successful compound < min_interval: skip
   6. FUNDING GATE
      if validator has no active funding authorization for this delegator: skip

   → ATOMIC DB claim first (compound_log, §4.4) — only the winning keeper submits
   → submit compoundFor(validatorId) on the VAULT (gas paid by keeper);
     transient failures retry with backoff — deterministic reverts never do (§4.4)
   → await N block confirmations (finality)
   → read AutoCompoundExecuted event; record (vault, validatorId, epoch, gas used, duration)
   → request fee claim against CompoundFunding (validator-signed authorization)
```

Plus the on-chain safety gates: vault deployed (code non-empty — a call to a codeless address succeeds without executing anything), enabled, not excluded, active stake.

### 4.2 Economics

- Per-epoch yield ≈ 900,000 MON (18/block × 50,000 blocks) ÷ total staked. At ~22.3B staked: **~0.004%/epoch**.
- Compound fixed cost 314,161 gas (solonet-measured execution; mainnet docs 289,325) ⇒ charged ≈ 337,724 with the +7.5% limit margin ⇒ at 1 gwei ≈ 0.00034 MON. Break-even stake for every-epoch compounding ≈ **8–9k MON**; at 10 gwei ≈ 80–90k MON. Below that, manual compounding is a net loss for the delegator; Auto-Restake compounds every enrolled position ≥ 5 MON regardless (D16 — the validator's funding is the cost control).
- **Measured on solonet (2026-12-16, deterministic):** the full `compoundFor` path (keeper → vault → precompile compound + event) charges **559,047** (= estimate × 1.075 — the pipeline's +7.5% limit margin; Monad charges the gas LIMIT, not gas used). The wrapper overhead over a direct precompile compound is ≈ 206k gas. Extrapolated to mainnet (precompile compound at the documented 289,325 + the same ≈ 206k wrapper, × 1.075): charged ≈ 0.00053 MON/tx at 1 gwei → **≈ 1.1 MON/year per delegator** (2,086 txs). Break-even stake ≈ 13–14k MON at 1 gwei. Keepers must measure per chain — solonet's precompile runs 9–17% above the mainnet-doc figures, so the testnet measurement (§9) is the one to trust for mainnet pricing.
- Validator cost to fund a delegator ≈ **1.1 MON/year** at 1 gwei (2,086 txs/year, full wrapper cost). Keepers charge validators per successful compound (fee authorization, §5); typical fee ≈ gas + margin.
- Keeper tx ordering note: the staking precompile is a serialization point for parallel execution; compound txs for *different* users may contend on precompile state. Monad's throughput makes this a scheduling concern, not a bottleneck.

### 4.3 Bounding keeper misbehavior

| Misbehavior | Bound |
|---|---|
| Compound at suboptimal time (e.g., just after boundary) | One extra epoch of delay on that compounding event; no loss of principal or accrued rewards. |
| Compound too frequently | Wasted gas; gate 5 + the dust guard prevent pointless submissions and validator funding caps the exposure; user loses nothing (rewards simply move into stake). |
| Keeper offline | User's rewards simply stop compounding; another keeper can take over (open network). |
| Malicious funding claims | Bounded by validator deposits (§5); validators cap exposure and can withdraw. |

---

### 4.4 Keeper network: scaling, claims, retry, failover (D17, built 2026-12-22)

The keeper is not a single process: a **keeper manager** reconciles a pm2-managed fleet against a SQLite DB (the only persistent state — the old enrollment/state JSON files are gone, no migration). All three layers share the DB:

- **`pairs`** — the enrollment set (UNIQUE triple), **derived from on-chain vault state** (D20): the server registers deployed vaults in a `vaults` table, and the manager syncs each vault's pairs from `autoCompoundEnabled` + `getDelegations(vault)` — the owner's own txs are the authorization, no wallet signature. A `keeper` column holds the assigned keeper process; NULL = unassigned.
- **`keepers`** — the fleet registry (pm2 name, HD key index, cold/hot role).
- **`compound_log`** — one row per compound attempt, with an **atomic claim**: `INSERT (pair_id, bucket, keeper, 'in-flight') ON CONFLICT DO NOTHING` — only the keeper whose insert wins submits. Double-compound is impossible, pairs can be re-assigned between keepers at any time (the claim lives in the DB, not in a per-keeper state file), and a crashed keeper's in-flight claim is taken over after a staleness timeout. The row carries denormalized delegator/vault/validator, gas, and duration — the per-validator billing statement for funding V2 (§5).
- Claim bucket: `epoch:<n>` for the default interval, `win:<floor(block / minIntervalBlocks)>` for sub-epoch restake intervals (§3.2/D12) — a plain per-epoch key would block a pair's second compound within an epoch.

**Fleet scaling (hot/cold scheme — the user's rule, decided 2026-12-22).** The fleet = N hot keepers (they have handled pairs) + exactly 1 cold keeper (never handled any — pre-spawned so growth never waits on a spawn; the new pair lands on the running cold keeper, which becomes hot, and a new cold is spawned in the background). New pairs go to the hot keeper with the fewest pairs; at capacity the cold absorbs. A hot keeper is dissolved when

```
sum(pairs over hot keepers) < delete_threshold × max_pairs × (hot_count − 1)
```

— the smallest hot keeper is dissolved, its pairs redistributed lowest-first. The two worked examples from the design review (max 4,000, threshold 0.75) are asserted verbatim in `scripts/tests/keeper-fleet.test.ts`.

**Pairs per keeper — measured.** The manager estimates `max_pairs = epoch_seconds ÷ round_trip_EMA × utilization` from the EMA of `compound_log.duration_ms`, clamped (defaults: utilization 0.5, floor 100, ceiling 4,000); `KEEPER_MAX_PAIRS` fixes it if desired. Sanity: at ~2 s measured round trips and a ~4h12m epoch one keeper handles ~3,780 pairs at 50 % utilization — consistent with the §4.2 economics; the real bottlenecks at scale are per-keeper RPC rate limits and gas funding, not compute.

**RPC failover.** Every process (server, manager, keepers) holds a **list** of RPC endpoints (`MONAD_*_RPC_URLS`) and switches from a failed endpoint to a healthy one (viem `fallback`: unhealthy endpoints ranked down, re-probed every 60 s). Previously only the `/rpc` proxy failed over.

**Submit retry.** A compound submit retries transient failures (RPC timeout/connection/429, receipt-wait timeouts) with backoff (`KEEPER_RETRY_MAX`, default 3). A broadcast whose receipt wait timed out is re-waited by tx hash — never resubmitted. Deterministic failures (on-chain revert — e.g. the delegation was removed mid-flight — and fee-cap violations) are never retried; the failed claim blocks the window so gas is not wasted re-submitting a guaranteed revert.

**Keeper keys.** HD-derived from a dedicated fleet mnemonic (m/44'/60'/0'/0/n) — hot keys by definition, separable and minimally funded. Localnet: hardhat dev mnemonic default + automatic funding from the admin account. Testnet/mainnet: fund the derived keys via the unlisted `/fund` page (D19 — ratio water-fill + cold pre-funding of future keys) or the faucet.

**Localnet parity.** The manager runs under pm2 locally too (`ecosystem.local.config.cjs`) — the fleet spawn/allocate/dissolve loop is exercised on localnet exactly as on the VPS.

**Per-pair scheduling (D18, built 2026-12-23).** The keeper does NOT poll every pair every loop (at 100k pairs that is ~50k RPC calls/s against the RPC fleet). Each pair is checked only when due:

- after a compound attempt → next check at `block + minIntervalBlocks` (sub-epoch intervals) or at the next epoch boundary (default once-per-epoch),
- epoch/interval skips (delay-window, too-close-to-boundary, already-compounded, below-interval) → next boundary,
- transient-state skips (dust, stake, config, reserve, warm-up) → retry after `KEEPER_RETRY_BLOCKS` (default epochLength/2 — bounds the latency of user state changes like unpause/re-delegation to half an epoch).

The load drops from ~1,500 checks per pair per epoch (10 s polling over a 4h12m epoch) to ~1–2, and scheduled-out pairs cost zero RPC. The atomic claim still arbitrates any overlap (two keepers can both consider a pair due).

**Retention (D18, built 2026-12-23).** `compound_log` is the only unbounded table: at 100k pairs it grows ~208M rows/year (~50–100 GB raw). The manager prunes it: rows older than `KEEPER_LOG_RETAIN_DAYS` (default 30) are aggregated into **`compound_summary`** — per (validator, epoch): count, gas total (BigInt-safe TEXT arithmetic), duration sum — and deleted, in bounded batches per pass. The latest `done` row per pair always survives (it anchors the interval gate); failed/in-flight rows age out without aggregation (only successes are billable, matching V1 FEE-CLAIM). The summary table grows with validators × epochs (MBs/year) and is the billing statement that survives pruning — funding V2 reads it.

---

## 5. `CompoundFunding` (keeper fee escrow)

**V1 (recommended first release):** off-chain agreements — validators fund keepers directly per epoch/volume. No on-chain component. Operational tool: the unlisted **`/fund` page** (D19, DISCUSSION.md §6) — any wallet can distribute MON across the fleet through the ratio water-fill (`funding_ratio = balance / pairs`; `scripts/backend/keeper/fund.ts`) plus cold-keeper pre-funding of future HD-derived fleet keys; the backend computes plans only and never spends.

**V2 (spec'd for trustless scaling):**

```solidity
contract CompoundFunding {
    mapping(address validator => uint256) public deposits;
    mapping(address validator => mapping(uint256 nonce => bool)) public usedNonces;

    // EIP-712 signed: (delegator, validatorId, epoch, fee, nonce)
    struct FeeAuth { address delegator; uint64 validatorId; uint64 epoch; uint256 fee; uint256 nonce; }

    function deposit() external payable;
    function withdraw(uint256 amount) external;                  // validator-only
    function claim(FeeAuth calldata a, bytes calldata sig) external; // keeper; anyone can claim on keeper's behalf? No — keeper-specified payee
}
```

- Validators deposit MON and sign per-compound fee authorizations for keepers.
- `claim` checks signature, nonce freshness, and deposit sufficiency, then transfers `fee` to the keeper's payee.
- **Replay protection:** nonce map. **Caps:** per-validator withdrawal + per-claim fee caps.
- **V3 (future):** on-chain proof-of-execution via event receipts (zk/optimistic), slashing, keeper reputation.

---

## 6. Indexer

- Subscribes to `AutoCompoundExecuted` and `AutoCompoundConfig` events + staking precompile events (`DelegationIncreased` on compound per [docs](https://docs.monad.xyz/reference/staking/api)).
- Persists: delegator, validator, epoch, tx hash, gas used, rewards compounded (delta of stake pre/post event).
- Feeds: public registry dashboard, validator funding statements, VDP impact reports.
- Constraint: Monad full nodes do not serve arbitrary historic state — the indexer must never depend on re-fetching old state; it derives everything from persisted logs.

---

## 7. Frontend / Opt-in Flow

1. Connect wallet (Rabby, MetaMask — any wallet).
2. **Deploy** the user's vault: the UI backend sends the CREATE2 factory tx (admin pays gas; idempotent). The address is shown and is the same on every chain.
3. **Delegate through the vault:** `vault.delegate{value}(validatorId)` — one wallet tx; the MON flows wallet → vault → staking.
4. **Enable:** `vault.configure(true, periodSeconds)` — one wallet tx, and that is the WHOLE enrollment (D20): the keeper manager derives the pair from the vault's on-chain state (`autoCompoundEnabled` + the owner's own delegations). No second signature, no backend call. Removing a pair is equally on-chain: undelegate/withdraw drops it, pause gates it, `setValidatorExcluded` opts one validator out.
5. Done. Keeper compounds the vault's rewards; the dashboard shows vault stake/balance and compounding history.
6. **Pause/resume/period:** plain vault txs. **Unstake:** `undelegate` → wait the withdrawal delay → `withdraw` (MON lands in the vault) → `withdrawTo` (back to the wallet). All owner-only.

### 7.1 Existing delegations

The precompile resolves delegators by `msg.sender`, so an existing EOA delegation cannot be handed to the vault in place. A delegator who wants their existing stake auto-restaked therefore moves it once, manually: **undelegate → wait the withdrawal delay → withdraw → delegate through the vault**. No loss: the withdrawal request keeps earning rewards until it is withdrawn (verified on solonet: a 5 MON request paid out 72 MON after ~2 epochs of the fast-epoch economics) — unlike Cosmos, where unbonding stops earning. New delegations should simply stake through the vault from day one.

---

## 8. Edge Cases & Failure Modes

| Case | Behavior |
|---|---|
| User undelegates all MON | `compoundFor` reverts; the derivation drops the pair from the enrollment set (D20). |
| Rewards below dust (1 gwei) | Precompile reverts; the dust guard prevents submission. |
| Validator leaves active set | Delegator account still exists; compounding remains valid. No in-protocol slashing today ([docs](https://docs.monad.xyz/monad-arch/consensus/staking)) — policy unchanged. |
| Boundary-block race (tx lands in boundary block) | Compound activates n+2, not n+1. Margin M in gate 1 makes this rare; consequence bounded to one epoch of delay. |
| Reorg / uncle | Monad finality is ~1s; keeper awaits N confirmations before recording. |
| User pauses mid-flight | Pending tx reverts (or compounds one last time); keeper sees the disabled flag and skips. |
| Multiple keepers submit concurrently | One succeeds; others revert or compound zero; harmless (INV-5). |
| Vault registered but owner never enabled | The derived set stays empty for it; registration alone is inert (D20). |
| Vault registered while undeployed | The manager's derivation skips it; nothing is submitted to a codeless address. |
| User sends plain MON to the vault | Lands via `receive()` and is withdrawable by the owner (`withdrawTo`). |
| Gas price spike | The reserve gate pauses compounding when the keeper balance runs low; the validator tops up or reconsiders funding. |

---

## 9. Testing

- **Unit (Foundry, mocked precompile):** owner-only gates on config/staking/withdrawTo, permissionless compoundFor executing in the vault's context (mock resolves by `msg.sender`), deposit/receive value-in-only, no outbound value except owner withdrawTo (fuzz), precompile-false → revert, staticcall rejection. 30 tests.
- **Localnet (Monad solonet — primary integration environment):** a complete Monad network in Docker (`~/dev/monad-solonet`, controlled by `scripts/localnet.sh`), running the same node software as testnet/mainnet — so the **real staking precompile** exists locally. Forked environments **do not** work against the precompile (no code at `0x…1000` in forks) and are not used for precompile tests. All integration flows are **Node.js/TypeScript scripts** (Bun + viem, `scripts/backend/`, entry points via `package.json`): the epoch-timing matrix (`bun run timing-matrix`, verified 2026-12-16: 6/6 — `inDelay=false` at the tx → compound activates n+1, `inDelay=true` → n+2; the delay window is the ~50 rounds BEFORE each boundary), dust reverts, delegate → claim → undelegate → withdraw lifecycle (`bun run staking-demo`), the full vault round trip (`bun run vault-demo`: deploy → deposit → delegate → keeper compound → pause/resume → undelegate → withdraw → withdrawTo, verified against the real precompile + a live keeper compound of a vault pair). Localnet properties: chain id **20143**, 10 pre-funded dev accounts (100 MON each, `test test … junk` mnemonic), unlimited MON / effectively free gas, one auto-registered validator (id 1), epoch ~10,000 blocks (~1h) by default — the demo scripts poll epoch boundaries, so long waits are normal on a fresh chain. State control: `scripts/localnet.sh start|pause|stop` (pause = stop block production, state preserved; stop = reset to genesis). **Delayed execution:** the txpool validates a sender's balance against the state from `EXECUTION_DELAY` (3) blocks back, so transactions from a freshly funded account are dropped with "Signer had insufficient balance" until the funding has aged ~4 blocks — scripts wait via `waitForBalanceVisibility` after funding an account (and the fixed-gas precompile retry must not hardcode a fee cap below the node's base fee).
- **Testnet (Monad testnet — final staging):** the same TS scripts re-run against `MONAD_TESTNET_RPC_URL` with a real keystore signer (§7 flow unchanged) before anything touches mainnet; verifies real-world fees, finality, and wallet support. Also re-verify the `inDelay` semantics on the testnet build (solonet measurements may differ from mainnet's; probe first).
- **Keeper sim:** replay recorded epoch data against policy gates; property: gates never submit inside the delay window; min-stake + dust gates hold (profitability is deliberately not a gate, D16). 19 vitest cases.
- **Keeper DB (D17):** schema, pair CRUD, the atomic claim (second keeper loses to in-flight; settled windows block; stale in-flight takeover), finish/fail, billing columns, estimator input — `keeper-db.test.ts`, 12 cases, against a real SQLite file. The whole vitest suite runs under BOTH runtimes (`test-vitest` Node → node:sqlite; `test-vitest-bun` Bun → bun:sqlite, the production driver) — the two drivers' `null`/`undefined` divergence for missing rows is normalized inside the DB module, and a live-verified bug (hasFreshInFlight true on an empty table under Bun, invisible to the Node-only tests) is why the dual run exists.
- **Fleet logic (D17):** allocation (lowest hot keeper; cold absorption at capacity), dissolve rule, lowest-first redistribution, the estimator — `keeper-fleet.test.ts`; the design review's worked examples are asserted verbatim.
- **Submit retry (D17):** transient retry with backoff, no-retry classification (revert / fee-cap), attempt budget, same-hash re-wait — `keeper-submit.test.ts`.
- **Funding:** signature replay, nonce reuse, capped withdrawal, deposit insufficiency.

## 10. Audit Scope

- `AutoCompoundVault` (~170 LOC): full audit — it moves value (owner-only paths) and is the keeper's target for every user.
- `CompoundFunding` (V2, ~150 LOC): signature scheme, nonce, caps.
- Keeper: code review only (no fund custody; bounded misbehavior §4.3).
- Report published; audit completed **before** mainnet opt-in is advertised.

## 11. Rollout

| Phase | Scope |
|---|---|
| P0 — Localnet | Contract + keeper + test suite on Monad localnet (solonet); epoch-timing verification, then the same suite on Monad testnet |
| P1 — Audit | Independent audit; fixes |
| P2 — Private beta | Our own delegators (limit ~50 addresses); keeper funding by our validator |
| P3 — Public launch | Open opt-in; enrollment open to other validators; dashboard public |
| P4 — Funding V2 | `CompoundFunding` on-chain escrow; keeper onboarding docs |

---

## 12. References

- [Monad staking precompile / API reference](https://docs.monad.xyz/reference/staking/api)
- [Monad staking — consensus docs](https://docs.monad.xyz/monad-arch/consensus/staking)
- [Monad staking contract source (GPL-3)](https://github.com/category-labs/monad/blob/7dc5df89224171b3e6b68bfae9dbdc01ca6ef85a/category/execution/monad/staking/staking_contract.cpp)
- [Monad historical data limitations](https://docs.monad.xyz/developer-essentials/historical-data)
- [stake-compound keeper scaffold (policy design reference)](https://git.ptcookie.net/stake-compound/)
