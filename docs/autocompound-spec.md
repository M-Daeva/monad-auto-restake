# Auto-Restake for Monad — Technical Specification

**Component:** `AutoCompound` (EIP-7702 delegation target) + Keeper Network + CompoundFunding
**Status:** Draft v1 · December 2026
**Companion docs:** `paper.md` (problem & competitive analysis), `vdp-contribution.md` (ecosystem proposal)

---

## 1. Overview

This specification describes a non-custodial auto-compounding service for Monad native staking. Users keep their direct `delegate()` positions and validator choice; a permissionless keeper network submits `compound()` calls on their behalf via **EIP-7702-delegated code on the user's EOA**, with gas funded by validator operators.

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
- The full keeper path `compoundFor` (EIP-7702 execution + AutoCompound code + event + precompile compound) charges **558,974** (estimate ≈ 520k — ~206k wrapper overhead over the direct precompile call), stable across the 2026-12-14 and 2026-12-16 measurements.
- Solonet (v0.17.0-patched build) runs **9–17% above the mainnet-doc figures** — expect build drift; re-measure on testnet during staging (§9).
| Epoch / boundary period | 50,000 blocks (~4h12m) | [Staking docs](https://docs.monad.xyz/monad-arch/consensus/staking) |
| Epoch delay | 5,000 rounds (`EPOCH_DELAY_ROUNDS`) | [Staking docs](https://docs.monad.xyz/monad-arch/consensus/staking) |
| Dust threshold | delegations < 1 gwei revert | [Staking docs](https://docs.monad.xyz/monad-arch/consensus/staking) |
| Chain id | 143 (mainnet) · testnet id per [docs](https://docs.monad.xyz/) · **20143 (localnet / solonet)** | — |
| Block reward | 18 MON/block | [Staking docs](https://docs.monad.xyz/monad-arch/consensus/staking) |

### 1.2 Core protocol constraints the design must respect

1. **Sender-scoped compounding.** The precompile resolves the delegator account by `msg.sender`. A third party cannot compound for another address *through the precompile directly*. ⇒ Automation must execute *in the context of the user's address* — via EIP-7702-delegated code on the EOA, or via a per-user vault contract that IS the delegator (§3.6).
2. **Only `CALL` is permitted** to the precompile; `STATICCALL`/`DELEGATECALL`/`CALLCODE` revert. Read functions must be invoked via non-static calls.
3. **Epoch activation timing:** `compound()` activates stake at epoch **n+1** if submitted before the boundary block, at **n+2** if in the boundary block or during the 5,000-round delay window. ⇒ Keepers must never compound during the delay window.
4. **Reserve balance / 10 MON floor:** a 7702-delegated EOA's balance cannot be reduced below 10 MON by its own transactions. Keeper-sponsored transactions do not touch the user's balance and are unaffected. Users must be informed that, while delegated, their own transactions cannot draw their balance below 10 MON; undelegating restores full control. ([EIP-7702 docs](https://docs.monad.xyz/developer-essentials/eip-7702))
5. **`CREATE`/`CREATE2` are banned in delegated-code context.** The implementation contract contains neither.
6. **No arbitrary historic state from full nodes.** ([Historical data](https://docs.monad.xyz/developer-essentials/historical-data)) ⇒ The keeper reads *current* state only; the indexer persists events itself.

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
    subgraph VaultMode["Vault mode — primary (any wallet) · §3.6 / §7.1"]
        User["Delegator<br/>(key holder)"]
        Vault["AutoCompoundVault<br/>(per user, deterministic CREATE2)"]
        User -- "delegate / undelegate / withdraw / configure<br/>(plain wallet txs)" --> Vault
    end
    EOA["EOA + AutoCompound code<br/>(EIP-7702 — advanced, embedded wallets)"]
    User -- "sign 7702 auth" --> EOA
    Keeper["Keeper network<br/>(permissionless)"]
    Keeper -- "compoundFor()" --> Vault
    Keeper -- "compoundFor()" --> EOA
    Vault -- "msg.sender = vault" --> Precompile["Staking precompile<br/>0x…1000"]
    EOA -- "msg.sender = EOA" --> Precompile
    Validator["Validator operator"] -- "funds keepers" --> Keeper
    Keeper -- "compoundFor() tx" --> Indexer["Indexer<br/>(events)"]
    linkStyle default stroke:green
```

**Components:**

1. **`AutoCompound`** — immutable, ~100 LOC, the EIP-7702 delegation target. §3.
2. **`AutoCompoundVault`** — per-user vault for wallets without 7702 support (the primary onboarding path — no mainstream extension wallet can sign 7702 authorizations as of 2026). The vault itself is the delegator; a permissionless `compoundFor` on the vault is the keeper entry point. §3.6.
3. **Keeper** — off-chain policy engine + transaction submitter. §4.
4. **`CompoundFunding`** — on-chain escrow where validators deposit MON and authorizes keeper fees by EIP-712 signature. §5.
5. **Indexer** — persists `AutoCompoundExecuted` events (users, validators, epochs, gas) for the registry dashboard and funding claims. §6.
6. **Registry / dashboard** — public frontend (`~/dev/monad-auto-restake-ui`, Vite + wagmi): validator selection, delegate/undelegate/withdraw/claim, opt-in with per-cluster restake periods (localnet 1m/5m/20m/1h · testnet 1h/6h/24h · mainnet 1w/2w/1mo), keeper enrollment. Backed by `scripts/backend/server.ts` (faucet, 7702 relay, vault deploy/derivation, enrollment API).

---

## 3. `AutoCompound` Contract

### 3.1 Deployment and delegation

- Deployed once at a fixed address (deterministic CREATE2); immutable, no upgrade path, no owner.
- A user opts in by signing an EIP-7702 authorization `(chain_id=143, address=AutoCompound, nonce=EOA nonce)` submitted in a type `0x04` transaction (by the user or anyone). The user's EOA then executes `AutoCompound`'s code in its own context.
- **Revocation:** the user signs a second authorization with `address = 0x000…000` (empty designator) and submits it. Delegation is cleared; the 10 MON floor restriction lifts.
- **Authorization submission nonce rule** (verified on solonet): the tx consumes the *sender's* nonce before authorizations are processed. Self-submission therefore requires the authorization to be signed with `nonce = current nonce + 1`; signing with the current nonce results in a tx that succeeds but leaves the delegation unapplied (the auth is skipped). Third-party submission (keeper submits the user's signed auth, `authority ≠ sender`) uses the plain current nonce — this is the keeper-bootstrap path.

### 3.2 Storage (written to the EOA's own storage)

| Slot | Type | Meaning |
|---|---|---|
| 0 | `bool` | `autoCompoundEnabled` — global opt-in |
| `keccak256(validatorId, BLACKLIST_SLOT)` | `mapping(uint64 => bool)` | per-validator exclusion (default: empty) |
| 2 | `uint64` | `restakeIntervalSeconds` — min wall-clock interval between keeper compounds (0 = keeper default, once per epoch). Read by the keeper through the delegation and converted to blocks via the measured block cadence. |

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

contract AutoCompound {
    // ── user-only administration (msg.sender == address(this)) ──
    // Only the key holder can send a transaction FROM the EOA, so
    // msg.sender == address(this) ⇔ signed by the user.
    function setAutoCompoundEnabled(bool enabled) external;
    function setValidatorExcluded(uint64 validatorId, bool excluded) external;
    function setRestakeInterval(uint64 intervalSeconds) external;
    // one-shot configuration (the UI enable flow sends this single self-tx)
    function configure(bool enabled, uint64 intervalSeconds) external;

    // ── permissionless keeper entry point ──
    // Anyone may call. Must only ever call precompile.compound() for a
    // validator the user actively delegates to.
    function compoundFor(uint64 validatorId) external returns (bool success);

    event AutoCompoundExecuted(address indexed delegator, uint64 indexed validatorId);
    event AutoCompoundConfig(address indexed delegator, bool enabled);
}
```

### 3.4 `compoundFor(uint64 validatorId)` semantics

```
require(autoCompoundEnabled)
require(!validatorExcluded[validatorId])
require(user has an active delegation with validatorId)   // via precompile read
success = IMonadStaking(0x…1000).compound(validatorId)   // CALL, not STATICCALL
emit AutoCompoundExecuted(address(this), validatorId)
return success
```

Notes:

- **No value transfer, no arbitrary call target, no delegatecall, no selfdestruct, no CREATE.** The only external call is the staking precompile, to `compound` (and precompile reads). A bare `receive()` accepts plain ETH deposits so the delegated EOA keeps working as a wallet (verified on solonet: without it, every plain transfer to a delegated EOA reverts — the user could not receive MON while delegated). Value only ever moves *in*; INV-1 holds. There is no fallback — unknown calldata reverts.
- **No keeper permissioning on-chain.** Compounding is monotonic and user-beneficial; an open caller set means even a "hostile" caller can only compound the user's own rewards into the user's own stake. Worst case: suboptimal epoch timing (§4.3 bounds this).
- **Reversion is safe:** if the delegation was removed (undelegated) between keeper read and submit, the precompile reverts and the keeper skips.
- **Dust:** rewards below 1 gwei cause a revert; keepers gate on economics before submitting (§4.2), so users are never charged for pointless calls.

### 3.5 Security invariants

| ID | Invariant |
|---|---|
| INV-1 | Delegated code can never move value out of the EOA (no transfer paths exist). |
| INV-2 | `compoundFor` calls the precompile only with `compound` and only for validators with an active delegation. |
| INV-3 | Config changes require `msg.sender == address(this)` — i.e., the key holder. |
| INV-4 | Revocation is always possible (empty-designator authorization) and requires no keeper cooperation. |
| INV-5 | Keeper actions are idempotent and monotonic: repeated calls compound zero additional rewards or revert. |
| INV-6 | `CompoundFunding` (below) releases funds only against a validator's valid signature, with replay protection. |

### 3.6 `AutoCompoundVault` (fallback for wallets without 7702 support)

No mainstream extension wallet can produce an EIP-7702 authorization as of 2026-12 (Rabby blocks `eth_sign` and refuses type-4 sends; MetaMask rejects external type-4; only embedded wallets like Privy/Dynamic implement `wallet_signAuthorization`). The vault is therefore the **primary onboarding path**; the direct 7702 flow stays available for capable wallets.

**Design:** instead of attaching code to the user's EOA, a dedicated per-user vault contract is the staking delegator itself. The precompile resolves delegators by `msg.sender`, so when the vault calls `delegate`/`compound` from its own context, the vault IS the delegator — no 7702 anywhere, every user step is a plain transaction.

- **Deployment:** deterministic CREATE2 per user — salt = `keccak256("monad-auto-restake/AutoCompoundVault/v1" ‖ owner)`, init code = creation code ‖ `abi.encode(owner)`, Arachnid's factory `0x4e59b44847b379578588920cA78FbF26c0B4956C` (present on localnet/testnet; verify on any new chain). The vault address is derivable from the owner address alone, identically on every chain; anyone may deploy it (first deploy wins — the init code fixes the owner, a front-run only pre-pays gas). Deployed by the UI backend (`POST /vault/deploy`, admin pays gas); `scripts/backend/vault-address.ts` derives/deploys/verifies. The `owner` is immutable — no upgrade path, no ownership transfer; a user wanting a fresh vault deploys into a new one.
- **Funds:** `deposit()` and a bare `receive()` (plain transfers, faucet drips) — value only moves IN through these; `delegate{value}` forwards owner value into staking; `withdrawTo(amount)` is the sole outbound path (owner-only) and pulls the vault balance (unstaked MON, claimed rewards) back to the EOA.
- **Staking (owner-only):** `delegate`, `undelegate`, `withdraw`, `claimRewards` — thin wrappers over the precompile; the precompile records the vault as delegator and pays the vault.
- **Config (owner-only):** `setAutoCompoundEnabled`, `setValidatorExcluded`, `setRestakeInterval`, `configure(bool,uint64)` — same selectors and slot layout as `AutoCompound`, so keeper reads work identically against either target.
- **Keeper entry (permissionless):** `compoundFor(validatorId)` — same guards as §3.4 (enabled, not excluded, active stake) and the same `AutoCompoundExecuted` event. A hostile caller can only compound the owner's own rewards into the owner's own stake (§4.3 bounds).
- **Keeper changes:** none in policy — enrollment pairs may carry a `vault` address; the keeper targets `vault ?? delegator` and the precompile delegator reads use the vault. `delegated` in the policy means "target carries code" (a deployed vault qualifies).
- **Invariants:** same as §3.5 — INV-1: value leaves only via owner-called `withdrawTo()`; INV-2: the only external call target is the precompile; INV-3: `msg.sender == owner` for config and staking; INV-4: unstake + withdrawTo are owner-only; INV-5: compounding is idempotent/monotonic. No 7702, so no 10 MON floor and no CREATE ban apply. No fallback (unknown calldata reverts), no delegatecall/CREATE, no selfdestruct.
- **Verification note:** the artifact's `deployedBytecode` contains immutable placeholders — the deployed code legitimately differs (the constructor patches `owner` in). The canonical check is `owner()` at the derived address, not a bytecode comparison (unlike `AutoCompound`, which has no immutables).
- **Gas:** the keeper path keeper → vault → precompile compound charges ≈ 559k gas limit on solonet (measured 2026-12-16) — parity with the 7702 path's 558,974.

---

## 4. Keeper Specification

### 4.1 Loop

```
for each (delegator, validatorId) in funded enrollment set:
   1. EPOCH TIMING GATE
      read precompile getEpoch() → in_delay_period?
      if in_delay_period or past target window: skip          # avoids n+2 activation
      target window: [boundary_block − MARGIN, boundary_block)
   2. ECONOMICS GATE
      read getDelegator() → accrued rewards
      if rewards < max(10 × estimated_gas_cost, 1 gwei): skip
   3. GAS RESERVE GATE
      if max_fee would violate keeper's own reserve balance: skip
   4. IN-FLIGHT GATE
      if a compoundFor tx for this (delegator, validator) is pending: skip
   5. MIN-INTERVAL GATE
      min_interval = max(1 epoch, user's restakeIntervalSeconds × measured block cadence)
      (default when unset: 1 epoch; a user-set interval REPLACES the per-epoch
      rule — sub-epoch intervals compound multiple times per epoch, long
      intervals skip epochs; the economics gate still bounds waste)
      if time since last successful compound < min_interval: skip
   6. FUNDING GATE
      if validator has no active funding authorization for this delegator: skip

   → submit compoundFor(validatorId) from keeper EOA (gas paid by keeper)
   → await N block confirmations (finality)
   → read AutoCompoundExecuted event; record (delegator, validatorId, epoch, gas used)
   → request fee claim against CompoundFunding (validator-signed authorization)
```

### 4.2 Economics

- Per-epoch yield ≈ 900,000 MON (18/block × 50,000 blocks) ÷ total staked. At ~22.3B staked: **~0.004%/epoch**.
- Compound fixed cost 314,161 gas (solonet-measured execution; mainnet docs 289,325) ⇒ charged ≈ 337,724 with the +7.5% limit margin ⇒ at 1 gwei ≈ 0.00034 MON. Break-even stake for every-epoch compounding ≈ **8–9k MON**; at 10 gwei ≈ 80–90k MON. Below that, gate 2 reduces frequency automatically.
- **Measured on solonet (2026-12-16, deterministic):** the full `compoundFor` path (7702 execution + AutoCompound + event + precompile compound) estimates ≈ 520k gas and charges **558,974** (= estimate × 1.075 — the pipeline's +7.5% limit margin; Monad charges the gas LIMIT, not gas used). The wrapper overhead over a direct precompile compound is ≈ 206k gas. Extrapolated to mainnet (precompile compound at the documented 289,325 + the same ≈ 206k wrapper, × 1.075): charged ≈ 0.00053 MON/tx at 1 gwei → **≈ 1.1 MON/year per delegator** (2,086 txs). Break-even stake ≈ 13–14k MON at 1 gwei. Keepers must measure per chain — solonet's precompile runs 9–17% above the mainnet-doc figures, so the testnet measurement (§9) is the one to trust for mainnet pricing.
- Validator cost to fund a delegator ≈ **1.1 MON/year** at 1 gwei (2,086 txs/year, full wrapper cost — the bare precompile number without wrapper or margin was ~0.3 MON and is not achievable). Keepers charge validators per successful compound (fee authorization, §5); typical fee ≈ gas + margin.
- Keeper tx ordering note: the staking precompile is a serialization point for parallel execution; compound txs for *different* users may contend on precompile state. Monad's throughput makes this a scheduling concern, not a bottleneck.

### 4.3 Bounding keeper misbehavior

| Misbehavior | Bound |
|---|---|
| Compound at suboptimal time (e.g., just after boundary) | One extra epoch of delay on that compounding event; no loss of principal or accrued rewards. |
| Compound too frequently | Wasted gas; gate 5 + economics gate prevent; user loses nothing (rewards simply move into stake). |
| Keeper offline | User's rewards simply stop compounding; another keeper can take over (open network). |
| Malicious funding claims | Bounded by validator deposits (§5); validators cap exposure and can withdraw. |

---

## 5. `CompoundFunding` (keeper fee escrow)

**V1 (recommended first release):** off-chain agreements — validators fund keepers directly per epoch/volume. No on-chain component.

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

### 7.1 Vault mode (primary — any wallet, built 2026-12-16)

1. Connect wallet (Rabby, MetaMask — any wallet; no 7702 anywhere).
2. **Deploy** the user's vault: the UI backend sends the CREATE2 factory tx (admin pays gas; idempotent). The address is shown and is the same on every chain.
3. **Delegate through the vault:** `vault.delegate{value}(validatorId)` — one wallet tx; the MON flows wallet → vault → staking.
4. **Enable:** `vault.configure(true, periodSeconds)` — one wallet tx; the keeper enrollment is synced (backend `POST /enrollment` with the vault).
5. Done. Keeper compounds the vault's rewards; the dashboard shows vault stake/balance and compounding history.
6. **Pause/resume/period:** plain vault txs. **Unstake:** `undelegate` → wait the withdrawal delay → `withdraw` (MON lands in the vault) → `withdrawTo` (back to the wallet). All owner-only.

### 7.2 Direct EIP-7702 mode (advanced — wallets with 7702 signing)

1. Connect a wallet with 7702 support (embedded wallets like Privy/Dynamic; feature-detect).
2. Read current delegations via precompile; user confirms opt-in ("auto-compound my rewards with my current validators"; optional per-validator exclusions).
3. Sign EIP-7702 authorization `(143, AutoCompound, nonce)`; submit type 0x04 tx. (Self-submission signs with `nonce + 1` — see §3.1; keepers may also submit the user's signed auth.)
4. Call `setAutoCompoundEnabled(true)` (self-signed tx).
5. Done. Dashboard shows compounding history, next epoch, enrolled keeper status.
6. **Revoke:** one-click — sign empty-designator authorization.

**Why the vault is primary (verified 2026-12-16):** no mainstream extension wallet can produce a 7702 authorization (Rabby blocks `eth_sign` and refuses type-4 sends; MetaMask rejects external type-4 and exposes no signing path — its `signEIP7702Authorization` is internal-only; only embedded wallets implement `wallet_signAuthorization`). The vault (§3.6) is therefore the onboarding path for normal users; it is non-custodial — only the user's EOA can unstake or withdraw, the keeper can merely compound. Post the Oct-2026 Binance hot-wallet 7702 phishing incidents, wallet operators are actively hardening *against* exposing 7702 authorization signing to dapps — the direct path is expected to stay niche, and the product should not depend on wallets shipping it.

### 7.3 Existing delegations

The precompile resolves delegators by `msg.sender`, so an existing EOA delegation cannot be handed to the vault in place — the only in-protocol mechanism for third-party compounding on existing stake is 7702 (§7.2), blocked for extension wallets. A delegator who wants their existing stake auto-restaked therefore moves it once, manually: **undelegate → wait the withdrawal delay → withdraw → delegate through the vault**. No loss: the withdrawal request keeps earning rewards until it is withdrawn (verified on solonet: a 5 MON request paid out 72 MON after ~2 epochs of the fast-epoch economics) — unlike Cosmos, where unbonding stops earning. New delegations should simply stake through the vault from day one. (A guided in-UI migration flow was built and then removed 2026-12-17 — the user judged it more confusing than the manual sequence, which the staking cards already support.)

---

## 8. Edge Cases & Failure Modes

| Case | Behavior |
|---|---|
| User undelegates all MON | `compoundFor` reverts; keeper drops the pair. |
| Rewards below dust (1 gwei) | Precompile reverts; economics gate prevents submission. |
| Validator leaves active set | Delegator account still exists; compounding remains valid. No in-protocol slashing today ([docs](https://docs.monad.xyz/monad-arch/consensus/staking)) — policy unchanged. |
| Boundary-block race (tx lands in boundary block) | Compound activates n+2, not n+1. Margin M in gate 1 makes this rare; consequence bounded to one epoch of delay. |
| Reorg / uncle | Monad finality is ~1s; keeper awaits N confirmations before recording. |
| User revokes mid-flight | Pending tx reverts; keeper skips. |
| Multiple keepers submit concurrently | One succeeds; others revert or compound zero; harmless (INV-5). |
| User wants to drain EOA while delegated | 10 MON floor blocks self-txs below the floor (verified on solonet); documented: undelegate (one signature) first, then drain. |
| User receives MON while delegated | Plain transfers land via `receive()` (verified on solonet: without it they revert). Unknown calldata still reverts — no fallback. |
| Gas price spike | Economics gate raises threshold; compounding pauses rather than overpaying. |

---

## 9. Testing

- **Unit (Foundry, mocked precompile):** admin authorization (`msg.sender == address(this)`), opt-in/exclusion logic, event emission, no-value-path property (fuzz: no ETH can leave EOA). **Vault (§3.6):** owner-only gates on config/staking/withdrawTo, permissionless compoundFor executing in the vault's context (mock resolves by `msg.sender`), deposit/receive value-in-only, no outbound value except owner withdrawTo (fuzz), precompile-false → revert, staticcall rejection. 51 tests total (2026-12-16).
- **Localnet (Monad solonet — primary integration environment):** a complete Monad network in Docker (`~/dev/monad-solonet`, controlled by `scripts/localnet.sh`), running the same node software as testnet/mainnet — so the **real staking precompile** exists locally. Forked environments **do not** work against the precompile (no code at `0x…1000` in forks) and are not used for precompile tests. All integration flows are **Node.js/TypeScript scripts** (Bun + viem, `scripts/backend/`, entry points via `package.json`): the epoch-timing matrix (`bun run timing-matrix`, verified 2026-12-16: 6/6 — `inDelay=false` at the tx → compound activates n+1, `inDelay=true` → n+2; the delay window is the ~50 rounds BEFORE each boundary), dust reverts, delegate → claim → undelegate → withdraw lifecycle (`bun run staking-demo`), revocation flow, 10 MON floor behavior (EIP-7702). **EIP-7702 verified working on solonet (2026-12-14, `bun run 7702-probe` + `bun run autocompound-demo`):** type-0x04 txs accepted on chain 20143; delegated EOA `getCode` = `0xef0100 ‖ target`; keeper `compoundFor` executes against the real precompile in the user's context (stake growth verified); self-submission requires authorization nonce = current nonce + 1; the 10 MON floor is enforced on devnet; plain ETH transfers to a delegated EOA revert without a `receive()`. Localnet properties: chain id **20143**, 10 pre-funded dev accounts (100 MON each, `test test … junk` mnemonic), unlimited MON / effectively free gas, one auto-registered validator (id 1), epoch ~10,000 blocks (~1h) by default — the demo scripts poll epoch boundaries, so long waits are normal on a fresh chain. State control: `scripts/localnet.sh start|pause|stop` (pause = stop block production, state preserved; stop = reset to genesis). **Delayed execution:** the txpool validates a sender's balance against the state from `EXECUTION_DELAY` (3) blocks back, so transactions from a freshly funded account are dropped with "Signer had insufficient balance" until the funding has aged ~4 blocks — scripts wait via `waitForBalanceVisibility` after funding an account (and the fixed-gas precompile retry must not hardcode a fee cap below the node's base fee). The same delayed view applies to the **10 MON floor check at execution**: a self-tx that drops a recently-revoked EOA below the floor reverts ON-CHAIN (mined, status 0 — not a pool rejection) until the revocation has aged ~4 blocks. Observed: revocation at block 2955, drain at 2957 reverted; the identical drain simulates fine once aged. Scripts wait via `waitForBalanceVisibility` after revocation too.
- **Testnet (Monad testnet — final staging):** the same TS scripts re-run against `MONAD_TESTNET_RPC_URL` with a real keystore signer (§7 flow unchanged) before anything touches mainnet; verifies real-world fees, finality, and wallet support. Also re-verify the `inDelay` semantics and the 10 MON floor on the testnet build (solonet measurements may differ from mainnet's; probe first).
- **Keeper sim:** replay recorded epoch data against policy gates; property: gates never submit inside the delay window; economics gate respects dust and 10× gas rule.
- **Funding:** signature replay, nonce reuse, capped withdrawal, deposit insufficiency.

## 10. Audit Scope

- `AutoCompound` (~100 LOC): full audit — the entire security surface.
- `AutoCompoundVault` (§3.6, ~170 LOC): full audit — it moves value (owner-only paths) and is the keeper's target for vault users.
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
- [EIP-7702 on Monad (10 MON floor, CREATE ban)](https://docs.monad.xyz/developer-essentials/eip-7702)
- [Monad historical data limitations](https://docs.monad.xyz/developer-essentials/historical-data)
- [EIP-7702 (Ethereum standard)](https://eips.ethereum.org/EIPS/eip-7702)
- [stake-compound keeper scaffold (policy design reference)](https://git.ptcookie.net/stake-compound/)
