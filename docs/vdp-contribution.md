# Ecosystem Contribution Proposal — Auto-Restake for Monad

**Submitted by:** [VALIDATOR NAME / MONIKER] · **Contact:** [CONTACT]
**Program:** Monad Foundation Validator Delegation Program (VDP)
**Date:** December 2026

---

## 1. Executive Summary

[VALIDATOR NAME] proposes to build and operate **Auto-Restake for Monad** — an open-source, non-custodial auto-compounding service for native MON staking, built on per-user vault contracts. It solves a real, protocol-level friction that affects every native delegator on Monad: rewards never compound automatically, and the protocol's short epochs (~4h12m) turn "stake and forget" into a permanent manual chore.

The service is deliberately designed to complement the VDP's goals rather than compete with them: it is **not an LST, not a vault, and not custodial**. It keeps delegators in direct native staking with their chosen validators — including small and mid-size validators that otherwise lose delegators to larger operators with better staking UX.

We are seeking: (1) written confirmation that a non-custodial compounding service is compatible with VDP eligibility, and (2) consideration of this contribution in the VDP's evaluation and tiering.

---

## 2. Who We Are

We are [VALIDATOR NAME], a Monad validator operator. Our engineering team consists of senior smart-contract and infrastructure developers with deep experience across Cosmos and Solana ecosystems, including shipping user-facing applications and validator tooling.

We know this problem class first-hand: in Cosmos, the REStake protocol (authz-based auto-compounding) became standard infrastructure for validator operators, and operators who funded auto-restaking for their delegators measurably improved retention. We intend to bring the same operator-grade tooling to Monad — adapted to its EVM architecture — and to open-source it for the entire validator community.

---

## 3. The Problem

Monad's staking precompile deliberately does not auto-compound. Rewards accrue each epoch, but they become stake only when the delegator manually calls `compound()`:

- To maximize yield, a delegator must transact ~2,086 times per year — once every ~4h12m, indefinitely.
- Unclaimed rewards earn nothing. Chorus One, one of Monad's largest validators, publicly acknowledged building one-click compounding because users were "leaving rewards unrealized."
- A protocol timing trap (compound in or after a boundary block activates at epoch n+2, not n+1) penalizes casual users who act at the "wrong" time.
- Small delegators — the segment that makes the validator set more than a foundation-funded monolith — cannot compound profitably at all: gas costs exceed the marginal yield below a few thousand MON staked.

The result: compounding is a privilege of sophisticated, large, and attentive delegators. Everyone else earns less than the advertised rate, through no fault of their own — and validators quietly lose delegators to whichever operator ships the best staking UX.

## 4. The Contribution: Auto-Restake for Monad

A hosted, **non-custodial, validator-agnostic auto-compounding service** for direct native staking.

**How it works (plain wallet transactions, no custody):**

1. A delegator deploys a dedicated vault contract (`AutoCompoundVault`, deterministic per-user CREATE2 — our open-source, audited module) and stakes through it. Keys and ownership never leave the user; every staking and config action on the vault is owner-only.
2. A keeper network monitors accrued rewards and submits compounding transactions on the vault's behalf, gas-sponsored by their validator.
3. The delegation stays direct and native — the vault is a first-class delegator with the user's chosen validator. No derivative token, no pooling, no liquidity risk.
4. Exit needs no cooperation: the user can pause auto-compounding, undelegate, and withdraw at any time. The vault's only non-owner entry point calls `compound()` toward validators the user delegates to; it has no ability to move funds out.

**Who pays:** validators, not delegators. Operators fund compounding for their own delegators (≈0.6 MON/year per delegator — negligible against retained stake), making "auto-compounding included" a concrete, funded retention feature.

**Full technical design:** see `paper.md` (problem analysis and competitive landscape) and `autocompound-spec.md` (contract and keeper specification) in this repository.

## 5. Alignment with VDP Evaluation Criteria

The VDP evaluates ecosystem contributions by their measured impact. This contribution maps to the named categories as follows:

| VDP criterion | How Auto-Restake for Monad delivers |
|---|---|
| **Tools / integrations** | A protocol-level utility that integrates with the staking precompile and serves every native delegator, built open-source. |
| **Dashboards** | Public registry and per-validator dashboard: enrolled delegators, compounding activity, funded keepers, compounding history. |
| **Support for other validators** | The service is validator-agnostic by design. Any operator can fund compounding for their delegators — small and mid-size validators gain a retention tool previously available only to operators with bespoke engineering teams. |
| **Community activation** | User onboarding flows, documentation, and educational content about staking economics; direct community outreach in the delegator segments we serve. |
| **Stake attraction (non-Foundation)** | "Set-and-forget staking" is a delegator-acquisition feature. It helps operators — including us — attract the outside stake the VDP explicitly incentivizes. |

**Eligibility note:** VDP rules exclude teams building MON LSTs/LRTs or MEV systems. Our service is explicitly none of these: it mints no token, holds no funds, and intermediates no positions. We request written confirmation of this interpretation before mainnet deployment.

## 6. Public-Good Commitment

- **Open source:** the `AutoCompoundVault` contract, keeper, and frontend will be released under a permissive license (MIT) so any operator or team can run, fork, or audit them.
- **Validator-agnostic:** keeper funding and enrollment are open to all validators; we will publish onboarding documentation for other operators.
- **Audited:** the on-chain surface is intentionally tiny (~170 LOC, one permissionless entry point, one external call target, owner-only value exit). We will commission an independent audit and publish the report.

## 7. Deliverables & Timeline

| Milestone | Timeline | Deliverable |
|---|---|---|
| M1 — Spec & eligibility | Month 1 | This proposal + technical spec; Foundation confirmation of eligibility |
| M2 — Contract & testnet | Months 1–2 | `AutoCompoundVault` deployed on Monad testnet; exhaustive epoch-timing tests |
| M3 — Audit | Month 3 | Independent audit of the contract; report published |
| M4 — Keeper & frontend | Months 3–4 | Keeper v1 (policy engine), registry dashboard, opt-in UI |
| M5 — Mainnet launch | Month 4 | Live service for our delegators; open keeper funding to other validators |
| M6 — Impact report | Month 6 | VDP review documentation: adoption, retention, and validator enrollment metrics |

## 8. Measurable Impact (KPIs)

We commit to report, at each VDP evaluation cycle:

- **Delegators served:** number of unique addresses using auto-compounding (target: 100+ in the first evaluation cycle).
- **Compounding volume:** MON compounded per epoch/month and number of compounding transactions.
- **Validators enrolled:** operators (beyond ourselves) funding keepers through the service (target: 5+).
- **Retention:** delegated stake retained and growth of non-Foundation stake at our validator.
- **Open-source adoption:** stars, forks, and downstream integrations of the published components.

## 9. Why Us

- **Domain expertise:** we have shipped staking-adjacent user applications and validator tooling in Cosmos and Solana; our team includes senior engineers who understand delegated-proof-of-stake dynamics from the operator side.
- **REStake lineage:** we know the reference model (Cosmos REStake) that this design adapts, including its economics, failure modes, and operator funding mechanics.
- **Operator perspective:** as validators ourselves, we are building the tool we need — and the tool we believe every Monad validator needs. Our incentive is aligned with the program's goals: a healthier, more decentralized delegator base.

## 10. Request

1. **Written confirmation** that a non-custodial auto-compounding service (no token, no pool, no custody) does not fall under the VDP's LST/LRT exclusion.
2. **Consideration of this contribution** in the VDP evaluation, including tiering, at the appropriate review cycle.
3. **Introductions** to Foundation ecosystem teams for technical review of the spec and potential co-promotion at launch.

---

*Attachments: `paper.md` — problem analysis, competitive landscape, solution design. `autocompound-spec.md` — contract, keeper, and security specification.*
