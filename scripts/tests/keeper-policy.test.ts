// keeper-policy.test.ts — the "keeper sim" from docs/autocompound-spec.md §9:
// replay recorded snapshots against the policy gates. Pure functions, no chain.
import { describe, expect, it } from "vitest";
import { decide, type EpochInfo, type Economics, type PairState } from "../backend/keeper/policy";

const DELEGATOR = "0x1111111111111111111111111111111111111111";
const VAULT = "0x2222222222222222222222222222222222222222";

const epoch = (over: Partial<EpochInfo> = {}): EpochInfo => ({
  epoch: 128n,
  inDelay: false,
  epochStartBlock: 12_800n,
  block: 12_850n,
  epochLength: 100,
  delayLength: 50,
  ...over,
});

const pair = (over: Partial<PairState> = {}): PairState => ({
  delegator: DELEGATOR,
  validatorId: 1n,
  delegated: true,
  autoCompoundEnabled: true,
  validatorExcluded: false,
  activeStake: 1_000n,
  unclaimedRewards: 100n,
  lastCompoundBlock: 0n,
  minIntervalBlocks: 0n,
  inFlight: false,
  ...over,
});

const economics = (over: Partial<Economics> = {}): Economics => ({
  gasCost: 10n,
  dust: 1n,
  keeperBalance: 10_000n,
  reserve: 100n,
  ...over,
});

describe("keeper policy gates", () => {
  it("compounds a healthy pair inside the window", () => {
    const d = decide(pair(), epoch(), economics());
    expect(d).toEqual({ action: "compound", reason: "ok" });
  });

  it("compounds a vault pair exactly like a 7702 pair (spec §7)", () => {
    // the keeper targets the deployed vault: it carries code (delegated = true)
    // and its config/stake reads resolve against the vault address
    const d = decide(pair({ delegator: VAULT }), epoch(), economics());
    expect(d).toEqual({ action: "compound", reason: "ok" });
  });

  it("skips pairs whose EOA is not delegated (code empty)", () => {
    expect(decide(pair({ delegated: false }), epoch(), economics()).reason).toBe("not-delegated");
  });

  it("skips when auto-compound is disabled", () => {
    expect(decide(pair({ autoCompoundEnabled: false }), epoch(), economics()).reason).toBe("disabled");
  });

  it("skips excluded validators", () => {
    expect(decide(pair({ validatorExcluded: true }), epoch(), economics()).reason).toBe("excluded");
  });

  it("skips pairs without active stake (pending-only or undelegated)", () => {
    expect(decide(pair({ activeStake: 0n }), epoch(), economics()).reason).toBe("no-active-stake");
  });

  it("never submits inside the epoch delay window (n+2 activation)", () => {
    expect(decide(pair(), epoch({ inDelay: true, block: 12_810n }), economics()).reason).toBe(
      "delay-window",
    );
  });

  it("never submits within the boundary margin (boundary race → n+2)", () => {
    // boundary at 12_900, margin 5 → blocks ≥ 12_895 are skipped
    expect(decide(pair(), epoch({ block: 12_895n }), economics()).reason).toBe(
      "too-close-to-boundary",
    );
    expect(decide(pair(), epoch({ block: 12_894n }), economics()).reason).toBe("ok");
  });

  it("warms up when the epoch start is unknown (restart mid-epoch)", () => {
    expect(decide(pair(), epoch({ epochStartBlock: 0n }), economics()).reason).toBe("warm-up");
    // stale epoch start (chain resumed after a long pause) → re-observe
    expect(decide(pair(), epoch({ epochStartBlock: 1n, block: 12_850n }), economics()).reason).toBe(
      "warm-up",
    );
  });

  it("compounds at most once per epoch per pair (min-interval gate)", () => {
    expect(
      decide(pair({ lastCompoundBlock: 12_860n }), epoch({ block: 12_870n }), economics()).reason,
    ).toBe("already-compounded-this-epoch");
    // a compound LAST epoch doesn't block this one
    expect(
      decide(pair({ lastCompoundBlock: 12_700n }), epoch(), economics()).reason,
    ).toBe("ok");
  });

  it("skips pairs with an in-flight tx", () => {
    expect(decide(pair({ inFlight: true }), epoch(), economics()).reason).toBe("in-flight");
  });

  it("a user-set restake interval replaces the per-epoch rule", () => {
    // interval 40 blocks: compounded 30 blocks ago → skip, even in a NEW epoch
    // (the per-epoch gate would have allowed it)
    expect(
      decide(
        pair({ lastCompoundBlock: 12_700n, minIntervalBlocks: 40n }),
        epoch({ block: 12_730n, epochStartBlock: 12_700n }),
        economics(),
      ).reason,
    ).toBe("below-interval");
    // …but 40+ blocks ago → ok, within the same epoch
    expect(
      decide(pair({ lastCompoundBlock: 12_700n, minIntervalBlocks: 40n }), epoch(), economics())
        .reason,
    ).toBe("ok");
  });

  it("a long interval skips across epoch boundaries (sub-epoch intervals allowed)", () => {
    // interval 200 blocks, compounded last epoch → still below interval
    expect(
      decide(
        pair({ lastCompoundBlock: 12_500n, minIntervalBlocks: 200n }),
        epoch({ block: 12_600n }),
        economics(),
      ).reason,
    ).toBe("below-interval");
    expect(
      decide(
        pair({ lastCompoundBlock: 12_500n, minIntervalBlocks: 200n }),
        epoch({ block: 12_700n }),
        economics(),
      ).reason,
    ).toBe("ok");
  });

  it("a fresh pair with an interval never blocks the first compound", () => {
    expect(
      decide(pair({ minIntervalBlocks: 40n }), epoch(), economics()).reason,
    ).toBe("ok");
  });

  it("economics gate: rewards must cover 10× gas cost", () => {
    // gasCost 10, multiplier 10 → threshold 100; rewards 99 < 100 → skip
    expect(decide(pair({ unclaimedRewards: 99n }), epoch(), economics()).reason).toBe(
      "below-economics-threshold",
    );
    expect(decide(pair({ unclaimedRewards: 100n }), epoch(), economics()).reason).toBe("ok");
  });

  it("economics gate: the precompile dust floor (1 gwei) is a hard minimum", () => {
    // gas effectively free (gasCost 0) → threshold 0, but dust 1 still applies
    const cheapGas = economics({ gasCost: 0n });
    expect(decide(pair({ unclaimedRewards: 0n }), epoch(), cheapGas).reason).toBe(
      "below-economics-threshold",
    );
    expect(decide(pair({ unclaimedRewards: 1n }), epoch(), cheapGas).reason).toBe("ok");
  });

  it("gas reserve gate: the keeper never spends below its reserve", () => {
    // gasCost 10 + reserve 100 → needs 110; balance 109 → skip
    expect(decide(pair(), epoch(), economics({ keeperBalance: 109n })).reason).toBe(
      "insufficient-keeper-balance",
    );
    expect(decide(pair(), epoch(), economics({ keeperBalance: 110n })).reason).toBe("ok");
  });

  it("gate order: state gates precede timing gates (cheapest first)", () => {
    // undelegated pair inside the delay window → not-delegated, not delay-window
    const d = decide(
      pair({ delegated: false }),
      epoch({ inDelay: true }),
      economics({ keeperBalance: 0n }),
    );
    expect(d.reason).toBe("not-delegated");
  });
});
