// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title AutoCompound — EIP-7702 delegation target for auto-restaking Monad staking rewards
/// @notice Deployed once at a fixed address (deterministic CREATE2), then attached to a
/// user's EOA via an EIP-7702 authorization. A permissionless keeper calls
/// `compoundFor()` on the user's EOA; the staking precompile resolves the delegator by
/// `msg.sender`, so the compound executes in the user's own account context.
///
/// Design: docs/autocompound-spec.md §3. Storage lives in the EOA's own storage
/// (plain slots, stable layout — no upgrades, no initialization):
///   slot 0: autoCompoundEnabled     (bool)
///   slot 1: validatorExcluded       (mapping(uint64 => bool))
///   slot 2: restakeIntervalSeconds  (uint64 — 0 = keeper default, once per epoch)
///
/// Security invariants (spec §3.5):
///   INV-1: no value can ever leave the EOA — there are no transfer paths.
///   INV-2: the only external call target is the staking precompile, and only
///          `compound` for a validator with an active delegation.
///   INV-3: config changes require msg.sender == address(this) — the key holder.
///   INV-4: revocation is an empty-designator authorization; no keeper cooperation.
///   INV-5: compounding is idempotent and monotonic.
///   No CREATE/CREATE2 (banned in delegated context), no delegatecall/callcode,
///   no fallback (unknown calldata is rejected; a bare receive() accepts plain
///   ETH deposits — value only ever moves IN), no selfdestruct.
contract AutoCompound {
    /// @dev Monad native staking precompile (docs/autocompound-spec.md §1.1).
    ///      Getters are `nonpayable` (STATICCALL reverts) — called via plain CALL here.
    address public constant STAKING_PRECOMPILE = 0x0000000000000000000000000000000000001000;

    // ── storage (lives in the user EOA's storage) ──────────────────────────────

    /// @notice Global opt-in, set by the key holder only.
    /// @dev slot 0
    bool public autoCompoundEnabled;

    /// @notice Per-validator exclusion, set by the key holder only.
    /// @dev slot 1 (mapping layout: keccak256(abi.encode(validatorId, 1)))
    mapping(uint64 validatorId => bool excluded) public validatorExcluded;

    /// @notice Minimum wall-clock interval between keeper compounds, set by the
    /// key holder only. 0 = keeper default (at most one compound per epoch).
    /// The keeper reads this through the delegation and converts it to blocks
    /// using the measured block cadence of the chain it runs on.
    /// @dev slot 2
    uint64 public restakeIntervalSeconds;

    // ── events ─────────────────────────────────────────────────────────────────

    /// @notice A keeper successfully compounded rewards into stake for the delegator.
    event AutoCompoundExecuted(address indexed delegator, uint64 indexed validatorId);

    /// @notice The key holder changed the global opt-in.
    event AutoCompoundConfig(address indexed delegator, bool enabled);

    /// @notice The key holder changed a per-validator exclusion.
    event AutoCompoundValidatorExcluded(
        address indexed delegator, uint64 indexed validatorId, bool excluded
    );

    /// @notice The key holder changed the restake interval.
    event AutoCompoundInterval(address indexed delegator, uint64 intervalSeconds);

    // ── errors ─────────────────────────────────────────────────────────────────

    error NotDelegator();
    error AutoCompoundDisabled();
    error ValidatorExcluded();
    error NoActiveDelegation();
    error CompoundFailed();

    /// @dev Only the key holder can send a transaction FROM the EOA, so
    ///      msg.sender == address(this) ⇔ the transaction was signed by the user
    ///      (INV-3). Calls from contracts or keepers never satisfy this.
    modifier onlyDelegator() {
        if (msg.sender != address(this)) revert NotDelegator();
        _;
    }

    // ── user-only administration ──────────────────────────────────────────────

    /// @notice Enable or disable auto-compounding. Self-signed transaction.
    function setAutoCompoundEnabled(bool enabled) external onlyDelegator {
        autoCompoundEnabled = enabled;
        emit AutoCompoundConfig(address(this), enabled);
    }

    /// @notice Exclude (or re-include) one validator. Self-signed transaction.
    function setValidatorExcluded(uint64 validatorId, bool excluded) external onlyDelegator {
        validatorExcluded[validatorId] = excluded;
        emit AutoCompoundValidatorExcluded(address(this), validatorId, excluded);
    }

    /// @notice Set the restake interval. Self-signed transaction.
    function setRestakeInterval(uint64 intervalSeconds) external onlyDelegator {
        restakeIntervalSeconds = intervalSeconds;
        emit AutoCompoundInterval(address(this), intervalSeconds);
    }

    /// @notice One-shot configuration (the UI's enable flow sends this single
    /// self-tx instead of two). Self-signed transaction.
    function configure(bool enabled, uint64 intervalSeconds) external onlyDelegator {
        autoCompoundEnabled = enabled;
        restakeIntervalSeconds = intervalSeconds;
        emit AutoCompoundConfig(address(this), enabled);
        emit AutoCompoundInterval(address(this), intervalSeconds);
    }

    /// @notice Accept plain ETH transfers so the delegated EOA keeps working as a
    /// wallet (deposits, exchange withdrawals). Verified on solonet: without this,
    /// every plain transfer to a delegated EOA reverts. Value only ever moves IN —
    /// INV-1 holds: there are still no outbound transfer paths.
    receive() external payable {}

    // ── permissionless keeper entry point ─────────────────────────────────────

    /// @notice Compound accrued rewards into the delegator's stake. Anyone may call;
    /// the worst a hostile caller can do is compound the user's own rewards into the
    /// user's own stake at a suboptimal time (bounded by spec §4.3).
    /// @param validatorId The validator the user actively delegates to.
    /// @return success Always true; a failure reverts so keepers see it as a skip.
    function compoundFor(uint64 validatorId) external returns (bool success) {
        if (!autoCompoundEnabled) revert AutoCompoundDisabled();
        if (validatorExcluded[validatorId]) revert ValidatorExcluded();

        // INV-2: only compound for a validator the user has ACTIVE stake with.
        // (Pending-only state is excluded: keepers retry once the stake activates.)
        (uint256 stake,,,,,,) = IMonadStaking(STAKING_PRECOMPILE).getDelegator(
            validatorId, address(this)
        );
        if (stake == 0) revert NoActiveDelegation();

        // CALL, not STATICCALL (the precompile rejects static context). The
        // precompile resolves the delegator by msg.sender = the user EOA.
        success = IMonadStaking(STAKING_PRECOMPILE).compound(validatorId);
        if (!success) revert CompoundFailed();

        emit AutoCompoundExecuted(address(this), validatorId);
    }
}

/// @notice Minimal view of the Monad staking precompile (0x…1000).
/// Return layouts verified against the hand-written ABI in
/// scripts/common/schema/monad-staking.ts (selectors: compound 0xb34fea67).
interface IMonadStaking {
    function compound(uint64 validatorId) external returns (bool success);

    function getDelegator(uint64 validatorId, address delegator)
        external
        returns (
            uint256 stake,
            uint256 accRewardPerToken,
            uint256 unclaimedRewards,
            uint256 deltaStake,
            uint256 nextDeltaStake,
            uint64 deltaEpoch,
            uint64 nextDeltaEpoch
        );
}
