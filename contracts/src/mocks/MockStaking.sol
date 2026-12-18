// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title MockStaking — a faithful-enough mock of the Monad staking precompile (0x…1000)
/// @notice Used by AutoCompoundVault unit tests. Reproduces the two precompile behaviors the
/// design depends on:
///   1. Getters reject STATICCALL (they perform a no-op TSTORE, which reverts in static
///      context per EIP-1153) — so tests prove AutoCompoundVault calls them via plain CALL.
///   2. `compound()` resolves the delegator by `msg.sender` — so tests prove the compound
///      executes in the vault's context, not the keeper's.
/// In tests this is `vm.etch`ed at the real precompile address, keeping
/// `AutoCompoundVault.STAKING_PRECOMPILE` hardcoded as in production.
contract MockStaking {
    error UnknownValidator();

    struct Delegator {
        uint256 stake;
        uint256 accRewardPerToken;
        uint256 unclaimedRewards;
        uint256 deltaStake;
        uint256 nextDeltaStake;
        uint64 deltaEpoch;
        uint64 nextDeltaEpoch;
    }

    mapping(uint64 validatorId => bool registered) public validators;
    mapping(uint64 validatorId => mapping(address delegator => Delegator)) public delegators;

    // test probes
    address public lastCompoundSender;
    uint64 public lastCompoundValidatorId;
    bool public compoundReverts;
    bool public compoundReturnsFalse;

    address public lastDelegateSender;
    uint64 public lastDelegateValidatorId;
    uint256 public lastDelegateValue;
    bool public delegateReturnsFalse;

    address public lastUndelegateSender;
    uint64 public lastUndelegateValidatorId;
    uint256 public lastUndelegateAmount;
    uint8 public lastUndelegateWithdrawId;
    bool public undelegateReturnsFalse;

    address public lastWithdrawSender;
    uint64 public lastWithdrawValidatorId;
    uint8 public lastWithdrawWithdrawId;
    bool public withdrawReturnsFalse;

    uint64 public currentEpoch;
    bool public inDelayPeriod;

    /// @dev Any TSTORE reverts in STATICCALL context — mirrors the precompile's
    ///      rejection of static calls, without persisting state in the getters.
    function _staticContextProbe() internal {
        assembly {
            tstore(0, tload(0))
        }
    }

    // ── test setup knobs ───────────────────────────────────────────────────────

    function setValidator(uint64 validatorId, bool registered) external {
        validators[validatorId] = registered;
    }

    function setDelegator(uint64 validatorId, address delegator, uint256 stake_, uint256 rewards)
        external
    {
        delegators[validatorId][delegator].stake = stake_;
        delegators[validatorId][delegator].unclaimedRewards = rewards;
    }

    function setPendingStake(uint64 validatorId, address delegator, uint256 pending) external {
        delegators[validatorId][delegator].deltaStake = pending;
    }

    function setEpoch(uint64 epoch, bool inDelay) external {
        currentEpoch = epoch;
        inDelayPeriod = inDelay;
    }

    function setCompoundBehavior(bool reverts_, bool returnsFalse_) external {
        compoundReverts = reverts_;
        compoundReturnsFalse = returnsFalse_;
    }

    function setDelegateBehavior(bool returnsFalse_) external {
        delegateReturnsFalse = returnsFalse_;
    }

    function setUndelegateBehavior(bool returnsFalse_) external {
        undelegateReturnsFalse = returnsFalse_;
    }

    function setWithdrawBehavior(bool returnsFalse_) external {
        withdrawReturnsFalse = returnsFalse_;
    }

    // ── precompile surface ─────────────────────────────────────────────────────

    function compound(uint64 validatorId) external returns (bool success) {
        if (!validators[validatorId]) revert UnknownValidator();
        // the precompile resolves the delegator by msg.sender — record it for assertions
        lastCompoundSender = msg.sender;
        lastCompoundValidatorId = validatorId;
        if (compoundReverts) revert("mock compound revert");
        if (compoundReturnsFalse) return false;
        Delegator storage d = delegators[validatorId][msg.sender];
        d.stake += d.unclaimedRewards;
        d.unclaimedRewards = 0;
        return true;
    }

    function claimRewards(uint64) external pure returns (bool success) {
        return true;
    }

    function delegate(uint64 validatorId) external payable returns (bool success) {
        lastDelegateSender = msg.sender;
        lastDelegateValidatorId = validatorId;
        lastDelegateValue = msg.value;
        if (delegateReturnsFalse) return false;
        Delegator storage d = delegators[validatorId][msg.sender];
        d.stake += msg.value;
        return true;
    }

    function undelegate(uint64 validatorId, uint256 amount, uint8 withdrawId)
        external
        returns (bool success)
    {
        lastUndelegateSender = msg.sender;
        lastUndelegateValidatorId = validatorId;
        lastUndelegateAmount = amount;
        lastUndelegateWithdrawId = withdrawId;
        if (undelegateReturnsFalse) return false;
        return true;
    }

    function withdraw(uint64 validatorId, uint8 withdrawId) external returns (bool success) {
        lastWithdrawSender = msg.sender;
        lastWithdrawValidatorId = validatorId;
        lastWithdrawWithdrawId = withdrawId;
        if (withdrawReturnsFalse) return false;
        return true;
    }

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
        )
    {
        _staticContextProbe();
        Delegator storage d = delegators[validatorId][delegator];
        return (
            d.stake,
            d.accRewardPerToken,
            d.unclaimedRewards,
            d.deltaStake,
            d.nextDeltaStake,
            d.deltaEpoch,
            d.nextDeltaEpoch
        );
    }

    function getEpoch() external returns (uint64 epoch, bool inEpochDelayPeriod) {
        _staticContextProbe();
        return (currentEpoch, inDelayPeriod);
    }
}
