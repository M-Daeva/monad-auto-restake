# Auto-Restake for Monad

## Non-Custodial Auto-Compounding of Native Staking Rewards via Per-User Vaults

*December 2026*

---

## Abstract

Monad's native staking system deliberately does not auto-compound rewards. Every epoch (~4h12m), delegators must manually call `compound()` on the staking precompile — or their rewards sit idle, earning nothing, and their effective yield decays. Every existing solution to this problem is structurally flawed: manual one-click UIs still require per-epoch action, liquid staking tokens (LSTs) exchange direct delegation for token risk (and hold only ~2% of stake), custodial vaults and exchange products sacrifice self-custody and validator choice, and the only non-custodial automation that exists is an unfinished, self-hosted, key-holding DIY script.

This paper proposes **Auto-Restake for Monad**: a hosted, non-custodial, validator-agnostic auto-compounding service built on **per-user vault contracts**. Each user gets a dedicated, auditable vault that is itself the staking delegator; a keeper network submits compounding transactions on the vault's behalf with gas sponsored by validators. Every user action is a plain wallet transaction — any wallet works. The design mirrors the proven REStake model from the Cosmos ecosystem, adapted to Monad's EVM architecture. It keeps delegators in direct, native staking — no derivative token, no custody, no pooling — and gives validators a delegator acquisition and retention tool that doubles as an ecosystem contribution under Monad's Validator Delegation Program (VDP).

---

## 1. Problem Statement

### 1.1 Monad native staking: how rewards work

Monad implements staking as a **precompile** at address `0x0000000000000000000000000000000000001000`, callable from any EVM contract or EOA. The relevant functions:

| Function | Selector | Gas cost |
|---|---|---|
| `compound(uint64 validatorId)` | `0xb34fea67` | 289,325 |
| `claimRewards(uint64 validatorId)` | `0xa76e2ca5` | 155,375 |
| `delegate(uint64)` | `0x84994fec` | 260,850 |

Two design properties create the problem this paper addresses:

1. **No auto-compounding.** Rewards accrue via an accumulator, but they only become stake when the delegator explicitly calls `compound()`. Until then, rewards earn nothing and contribute nothing to stake weight. There is no protocol-level compounding, by design ([Monad docs](https://docs.monad.xyz/monad-arch/consensus/staking)).

2. **Short epochs and a timing trap.** Epochs last 50,000 blocks (~4h12m). A `compound()` call activates stake:
   - in epoch **n+1** if submitted before the boundary block; but
   - in epoch **n+2** if submitted *in* the boundary block or during the 5,000-round delay window after it.

   The optimal strategy is "compound just before the boundary block" — a schedule no ordinary user can be expected to track. Casual users who compound "whenever" systematically lose an extra epoch of yield on every compounding event.

Critically, the precompile resolves the compounded account **by `msg.sender`** ([source](https://github.com/category-labs/monad/blob/7dc5df89224171b3e6b68bfae9dbdc01ca6ef85a/category/execution/monad/staking/staking_contract.cpp)): a third-party relayer *cannot* compound for someone else through the precompile directly. Any automation must execute in the context of an account the user controls.

### 1.2 Quantifying the problem

The yield delta of compounding is modest — and shrinking as staking grows:

| Compounding frequency | APR 13% (launch) | APR ~7.4% (Dec 2026) |
|---|---|---|
| Never | 13.00% | 7.40% |
| Monthly | 13.80% | 7.66% |
| Weekly | 13.84% | 7.67% |
| Every epoch / continuous | 13.88% | 7.68% |
| **Max delta** | **~0.9 pp/yr** | **~0.3 pp/yr** |

Total stake grew to ~22.3B MON during 2026 and the reward rate is fixed (18 MON/block), so APR fell from ~13–15% at launch to ~7.4%. **The yield argument alone will not sell this product.** The real problem is friction:

- **Perpetual manual action.** To maximize yield, a delegator must transact ~2,086 times per year, every ~4h12m, forever. No other L1 with a comparable staking base imposes this cadence.
- **Visible stagnation.** The most cited complaint is that staked balance "stops growing" once rewards are left unclaimed. Chorus One — one of Monad's largest validators — explicitly acknowledges building one-click compounding because users were "leaving rewards unrealized" ([Chorus One](https://chorus.one/articles/monad-staking-explained-how-chorus-one-is-powering-the-next-generation-evm-layer-1)).
- **The timing trap.** The n+1 vs n+2 activation rule means uninformed users lose an entire epoch (~4h) of yield per compounding event even when they *do* act.
- **Small stakers are structurally penalized.** Below a few thousand MON staked, compounding every epoch costs more in gas than it earns. These delegators need an optimizer, not a button.
- **Accountability and bookkeeping.** Unclaimed rewards are hard to track for accounting/tax purposes; community demand for better tooling is documented ([CoinTracker request](https://feedback.cointracker.com/product-feedback/p/add-monad-evm-chain)).

### 1.3 Demand signals and market size

- Community posts actively promote third-party compounding help ([1](https://www.htx.com/zh-tc/feed/community/22120368?comment=1), [2](https://www.htx.com/zh-tc/feed/community/22168250?comment=1)).
- Multiple validator teams (Chorus One, Cortex Global) have invested engineering into compounding UX — evidence that operators consider it a retention feature.
- At least one independent developer has started building a personal compounding keeper ("stake-compound", §2.6) — demand validated by an independent builder, while confirming the idea remains unserved by any production service.
- Market size: ~22.3B MON staked (~22% of supply). ~78% is Foundation-linked (VDP), 11% Backpack delegators, 9% other delegators (~2B MON), 2% LSTs ([TokenPost Q3 2026](https://www.tokenpost.kr/research/1551)). The retail delegator base is small today — most validators have 12–79 delegators ([Stake Manager](https://mon.stake-manager.net/validators/)) — but it is the segment validators compete for, it is growing with token unlocks, and the proposed business model (§5) does not depend on user payments.

---

## 2. Existing Solutions and Why They Fall Short

| # | Solution | Type | Structural flaw |
|---|---|---|---|
| 1 | MonadVision (official dashboard) | Manual claim/compound buttons | The same friction, with better buttons. Requires per-epoch action. |
| 2 | Chorus One staking dApp | Manual one-click compound | Still manual every epoch; operated by one validator for its own delegation. |
| 3 | LSTs: sMON (Kintsu), aprMON (aPriori), gMON (Magma), shMON (FastLane) | Liquid staking, auto-compounds by design | Token risk (depeg, smart-contract risk), loss of direct delegation and validator choice. **Despite a year of incentives, LSTs hold only ~2% of staked MON** — the market has clearly not accepted them as a substitute for native staking. |
| 4 | Kintsu SuperMON | Custodial yield vault (strategy rotation across LST/DEX/lending) | Custody; exposure beyond staking; aimed at points-farmers, not stakers. |
| 5 | WaterleM0N (Cortex Global) | Custodial savings app | Pre-launch/waitlist; deposit-based custody; not for users who hold their own keys. |
| 6 | Exchange staking (Kraken, Bitget) | Custodial staking | Custody, KYC, no validator choice; irrelevant to on-chain delegators. |
| 7 | stake-compound (personal project) | Self-hosted keeper bot | Closest to the proposed model, but: an unfinished scaffold ("chain adapters still stubs, no funds moved"), requires running your own server **with your own private keys**, no UI, no hosted service ([repo](https://git.ptcookie.net/stake-compound/)). Not a product. |

**The gap:** no solution offers *non-custodial + automatic + direct native staking + validator choice*. Every option sacrifices at least one of the four.

---

## 3. Proposed Solution: Auto-Restake for Monad

A hosted, non-custodial, validator-agnostic auto-compounding service modeled on the Cosmos **REStake** design ([eco-stake/restake](https://github.com/eco-stake/restake)), adapted to Monad's EVM architecture.

### 3.1 Design principles

1. **Non-custodial.** The service never holds user keys, never takes custody of principal, and never intermediates the staking position. The vault's staking actions are owner-only: only the user can unstake or withdraw.
2. **Direct native staking.** No derivative token, no pooling, no liquidity risk. The vault's delegation is a first-class native delegation, visible to the staking protocol and its dashboards.
3. **Validator choice preserved.** Users compound with the validator(s) they already delegate to.
4. **Minimal trust.** The on-chain component is a tiny, auditable, purpose-built contract. Off-chain, the keeper is economically constrained and can be replaced.
5. **Validator-funded.** Validator operators pay for the service (REStake model), not delegators.

### 3.2 Architecture

**The key insight:** the precompile resolves delegators **by `msg.sender`**, so automation must execute in the context of an account the user controls. The design gives each user a **dedicated vault contract** (`AutoCompoundVault`) that IS the delegator: the user stakes through the vault with plain wallet transactions, and when the keeper calls the vault's `compoundFor`, the vault calls the precompile from its own context — satisfying the precompile's sender-scoping without any key sharing, custody, or meta-transaction support in the protocol.

**Components:**

1. **`AutoCompoundVault` (per-user, immutable, minimal, audited).** Deployed deterministically per user (CREATE2; the address is derivable from the owner alone on every chain). Its entire logic:
   - Expose `compoundFor(validatorId)` callable by any keeper.
   - Enforce a **whitelist**: only compound toward validators the user has explicitly enabled (by default: their current delegation set).
   - Call `IMonadStaking(0x…1000).compound(validatorId)`.
   - **Owner-only staking and config; value leaves only through owner-called `withdrawTo()`; no arbitrary calls, no delegatecall, no CREATE.**
2. **Keeper network (off-chain).** Open, permissionless, economic-minority trusted: keepers watch accrued rewards across registered vaults, apply a compounding policy (§3.3), and submit `compoundFor` transactions with gas sponsored by the validator (per validator's opt-in funding).
3. **Registry / dashboard.** Public frontend listing enrolled validators, funded keepers, user opt-in flow (plain wallet transactions), and per-user compounding history. Open-source, validator-branded.
4. **Indexer.** Tracks delegations, accrued rewards, and epoch boundaries to feed the policy engine. (Note: Monad full nodes do not serve arbitrary historic state ([docs](https://docs.monad.xyz/developer-essentials/historical-data)); the indexer persists events itself.)

### 3.3 Compounding policy (the "six gates")

The keeper only compounds when **all** conditions hold — adapted from the stake-compound scaffold's validated policy design ([repo](https://git.ptcookie.net/stake-compound/)):

1. **Epoch timing:** never compound inside the 5,000-round delay window or boundary block (avoids n+2 activation); target shortly before the next boundary.
2. **Minimum stake:** active stake ≥ 5 MON (the service floor; below the precompile's 1 gwei dust the call would revert, so that is guarded too — profitability is deliberately *not* a gate, the validator controls cost by whom they fund).
3. **Gas reserve:** the transaction's max fee must not violate the keeper's own reserve balance.
4. **In-flight check:** no prior pending compound for the same (delegator, validator) pair.
5. **Min interval:** respect a per-user minimum compounding interval (default: one per epoch).
6. **Funding:** the target validator has funded the keeper for this delegator.

### 3.4 Keeper economics

- Per-epoch yield ≈ 900,000 MON (18 MON/block × 50,000 blocks) ÷ total stake. At ~22.3B staked: **~0.004%/epoch**.
- Compound costs 289,325 gas. At 1 gwei (baseline assumption; Monad gas prices fluctuate), that is ~0.00029 MON → break-even for every-epoch compounding ≈ **7–8k MON staked** (≈70–80k MON at 10 gwei). Below that, manual compounding is a net loss for the delegator — Auto-Restake compounds them anyway, sponsored by the validator (the keeper's floor is 5 MON; profitability is deliberately not a gate, D16).
- **Validator-funded model:** a validator subsidizing compounding for one delegator pays on the order of **0.6 MON/year** (2,086 txs × 289,325 gas × 1 gwei) — negligible against the delegation it retains. Validators opt in per-delegator or per-address-list, mirroring REStake's operator-funded design. This makes "auto-compounding included" a concrete, funded retention feature rather than a promise.

### 3.5 Security model

**On-chain surface (minimal by construction).** The `AutoCompoundVault` contract has one permissionless entry point, one external call target (the staking precompile), and value leaves it only through owner-called `withdrawTo()`. Compounding is idempotent and monotonic: the worst-case keeper misbehavior is a premature compound call — which still only adds the user's own rewards to their own stake with their own validator. There is no vector for theft, partial withdrawals, or re-delegation elsewhere.

**Custody boundaries handled explicitly:**

- **Owner-only staking and config.** `delegate`, `undelegate`, `withdraw`, `claimRewards`, config changes, and `withdrawTo` all require the owner's signature — the keeper can only ever call the permissionless `compoundFor`.
- **Exit without cooperation.** The owner can pause auto-compounding (`configure(false, …)`) or undelegate and withdraw at any time; no keeper can block this.

**Contrast with incumbents.** The Guardian security review of FastLane's shMON found reward-settlement bugs across its compounding layer — double-booked revenue, JIT-capturable unstake fees, stranded coinbase rewards, crank-liveness underflows ([Guardian](https://guardian.security/portfolio/fastlane/shmonad-updates-2026-08-21/)). These classes of bug are *structural* to pooled/custodial designs: they require internal ledgers, cohorts, and settlement cranks. The proposed design has none of these — it calls the protocol's own `compound()` on the user's own position and performs no internal accounting whatsoever.

---

## 4. Why This Solution Is Better

| Criterion | Manual UI (MonadVision, Chorus One) | LSTs (sMON, aprMON, gMON, shMON) | Custodial (SuperMON, WaterleM0N, CEX) | DIY bot (stake-compound) | **Auto-Restake for Monad** |
|---|---|---|---|---|---|
| Automatic (set-and-forget) | ❌ | ✅ | ✅ | ✅ (self-run) | ✅ |
| Non-custodial | ✅ | ⚠️ (token, not keys) | ❌ | ⚠️ (keys on your server) | ✅ (keys never shared) |
| Direct native staking | ✅ | ❌ | ❌ | ✅ | ✅ |
| Validator choice | ⚠️ (locked to operator's validator) | ⚠️ (usually not) | ❌ | ✅ | ✅ |
| No token/depeg risk | ✅ | ❌ | ⚠️ | ✅ | ✅ |
| Optimizes gas & epoch timing | ❌ | n/a | n/a | ✅ | ✅ |
| Hosted, no infrastructure | n/a | ✅ | ✅ | ❌ | ✅ |
| Works for small stakers | ❌ (gas eats yield) | ✅ | ✅ | ⚠️ | ✅ (≥ 5 MON, validator-funded) |
| On-chain attack surface | none | **large** (audited pools still ship bugs) | **large** (all funds) | none (own keys) | **minimal** (one-call contract) |
| Business model for validators | retention feature, manual | ✗ ineligible for VDP teams | ✗ | — | **funded retention tool + VDP contribution** |

The differentiating claim in one sentence: **the safety of direct native staking with the convenience of an LST, without the token, the custody, or the pool.**

---

## 5. Ecosystem Alignment (Monad VDP)

Monad's Validator Delegation Program evaluates validators on — among other things — **ecosystem contributions, explicitly including "tools, dashboards, integrations" and "support for other validators"** ([VDP docs](https://docs.monad.xyz/node-ops/validator-delegation-program)), and delegation tiers can be raised based on the measured impact of those contributions. Teams building MON LSTs/LRTs or MEV systems are **ineligible** for the VDP — which rules out the most obvious auto-compounding approaches for a validator team, and leaves the non-custodial design as the eligible path.

The proposed service aligns on three axes:

1. **Tooling:** an open-source protocol tool that solves a real, documented friction for every native delegator on the network.
2. **Support for other validators:** keepers and funding are open to all validators, not just the builder's — the service is a public good with an operator-branded front door.
3. **Stake attraction (a separate VDP requirement):** "auto-compounding included" is a concrete delegator-retention feature that helps the operator attract non-Foundation stake — which the VDP explicitly incentivizes (Foundation delegation is reduced/removed as validators attract outside stake).

*Open item:* obtain written confirmation from the Monad Foundation that a non-custodial compounding service is not treated as LST/LRT-adjacent for VDP eligibility purposes before mainnet launch of the service. (The design contains no token, no pool, and no custody, so it should not fall under the exclusion — but eligibility decisions are the Foundation's.)

---

## 6. Risks and Mitigations

| Risk | Assessment | Mitigation |
|---|---|---|
| Yield delta shrinks further (APR falls as stake grows) | Likely; already fell 13%→7.4% | Position on UX/retention, not yield; validator-funded model unaffected by user yield expectations |
| Small retail delegator base today (~9% of stake) | Real | Target validator operators as the paying customer; grow with unlock-driven staking demand |
| Existing delegators must move stake into a vault once (undelegate → withdraw → re-delegate) | One-time friction | No loss during the move (withdrawal requests keep earning, verified on solonet); new delegations stake through the vault from day one |
| Per-user vault deployment cost (operator pays gas) | Negligible | One deterministic CREATE2 deploy per user, amortized; Monad gas is cheap |
| Foundation eligibility ambiguity (LST-adjacent?) | Low but existential for VDP teams | Written confirmation before launch (§5); fall back to positioning as validator-internal tooling |
| Keeper liveness / censorship | Low (permissionless, replaceable) | Open keeper network; multiple funded keepers per validator; public status page |
| Idea is "in the air" (DIY scaffold exists; validators build one-click UIs) | Medium | Ship fast; open-source the contract so forks accrue to the standard, not against it |

---

## 7. Roadmap

1. **Spec & confirm eligibility** — publish this design; get Foundation's position on VDP compatibility.
2. **Contract + tests** — `AutoCompoundVault` implementation (per-user, owner-only staking, permissionless compoundFor), exhaustive tests against the precompile on testnet; independent audit (small scope: ~170 LOC).
3. **Keeper v1** — policy engine (six gates), epoch-boundary tracking, funding accounting per validator.
4. **Frontend** — opt-in flow (plain wallet transactions), validator enrollment, compounding history; validator-branded, open-source.
5. **Launch** — deploy to Monad mainnet; onboard the operator's own validator and delegators first; then open keeper funding to other validators.
6. **Measure & report** — compounding volume, retained delegation, uptime; package as VDP impact documentation for the 6-month review cycle.

---

## 8. References

- [Monad staking precompile — function reference](https://monad-docs.vercel.app/developer-essentials/staking/staking-precompile)
- [Monad staking — consensus docs](https://docs.monad.xyz/monad-arch/consensus/staking)
- [Monad staking contract source (GPL-3)](https://github.com/category-labs/monad/blob/7dc5df89224171b3e6b68bfae9dbdc01ca6ef85a/category/execution/monad/staking/staking_contract.cpp)
- [Monad historical data limitations](https://docs.monad.xyz/developer-essentials/historical-data)
- [Chorus One — Monad staking explained](https://chorus.one/articles/monad-staking-explained-how-chorus-one-is-powering-the-next-generation-evm-layer-1)
- [Kintsu SuperMON announcement](https://www.kintsu.xyz/blog/introducing-supermon-kintsu-s-automated-yield-engine-built-for-monad)
- [Kintsu LST — Nethermind audit](https://www.nethermind.io/audits/kintsu-liquid-staking)
- [Guardian — FastLane shMON updates review](https://guardian.security/portfolio/fastlane/shmonad-updates-2026-08-21/)
- [stake-compound (DIY keeper scaffold)](https://git.ptcookie.net/stake-compound/)
- [TokenPost — Monad Q3 2026 research](https://www.tokenpost.kr/research/1551)
- [Stake Manager — Monad validator rankings](https://mon.stake-manager.net/validators/)
- [Monad VDP — Validator Delegation Program](https://docs.monad.xyz/node-ops/validator-delegation-program)
- [eco-stake/REStake (Cosmos reference model)](https://github.com/eco-stake/restake)
