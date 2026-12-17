// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title AutoCompoundVault — per-user vault for auto-restaking Monad staking rewards
/// @notice The spec §7 fallback for wallets that cannot sign EIP-7702 authorizations
/// (no mainstream extension wallet can, as of 2026 — Rabby blocks eth_sign and type-4
/// sends, MetaMask rejects external type-4). Instead of attaching AutoCompound code to
/// the user's EOA, the user gets a dedicated vault contract:
///
///   deposit → the vault calls delegate() from ITS OWN context → the vault IS the
///   delegator (the staking precompile resolves by msg.sender) → a permissionless
///   keeper calls compoundFor() on the vault → the user unstakes + withdraws
///   through the vault. Every user action is a plain transaction — any wallet works.
///
/// Per-user deterministic CREATE2 deployment (scripts/backend/vault-address.ts):
/// salt = keccak256("monad-auto-restake/AutoCompoundVault/v1" ‖ owner), init code =
/// creation code ‖ owner — so a user's vault address is derivable from the owner
/// alone, on every chain. Deployed once by anyone (first deploy wins; the init
/// code fixes the owner, so a front-run only pays the gas). Immutable, no upgrade
/// path, no owner change (owner is immutable — for upgrade/ownership concerns the
/// user simply deploys a fresh vault).
///
/// Config storage mirrors AutoCompound's layout so keeper reads use the same
/// selectors against either target:
///   slot 0: autoCompoundEnabled     (bool)
///   slot 1: validatorExcluded       (mapping(uint64 => bool))
///   slot 2: restakeIntervalSeconds  (uint64 — 0 = keeper default, once per epoch)
///
/// Security invariants (mirroring AutoCompound's, spec §3.5):
///   INV-1: value leaves the vault only through owner-called withdrawTo(). The
///          precompile ops move value vault → staking (recoverable by the owner
///          via undelegate/withdraw) and staking → vault.
///   INV-2: the only external call target is the staking precompile, and only
///          compound for a validator with an active delegation.
///   INV-3: config and staking actions require msg.sender == owner.
///   INV-4: unstaking + withdrawTo are owner-only — no keeper cooperation needed.
///   INV-5: compounding is idempotent and monotonic.
///   No CREATE/CREATE2, no delegatecall/callcode, no fallback (unknown calldata is
///   rejected; a bare receive() accepts plain transfers — deposits must be plain
///   sends for any wallet), no selfdestruct.
contract AutoCompoundVault {
    /// @dev Monad native staking precompile (docs/autocompound-spec.md §1.1).
    ///      Getters are `nonpayable` (STATICCALL reverts) — called via plain CALL here.
    address public constant STAKING_PRECOMPILE = 0x0000000000000000000000000000000000001000;

    /// @notice The user's EOA — the only address that can move value or change config.
    address public immutable owner;

    // ── storage (mirrors AutoCompound's slot layout) ─────────────────────────

    /// @notice Global opt-in, set by the owner only.
    /// @dev slot 0
    bool public autoCompoundEnabled;

    /// @notice Per-validator exclusion, set by the owner only.
    /// @dev slot 1 (mapping layout: keccak256(abi.encode(validatorId, 1)))
    mapping(uint64 validatorId => bool excluded) public validatorExcluded;

    /// @notice Minimum wall-clock interval between keeper compounds, set by the
    /// owner only. 0 = keeper default (at most one compound per epoch).
    /// @dev slot 2
    uint64 public restakeIntervalSeconds;

    // ── events ─────────────────────────────────────────────────────────────────

    /// @notice A keeper successfully compounded rewards into stake for the vault.
    event AutoCompoundExecuted(address indexed delegator, uint64 indexed validatorId);

    /// @notice The owner changed the global opt-in.
    event AutoCompoundConfig(address indexed delegator, bool enabled);

    /// @notice The owner changed a per-validator exclusion.
    event AutoCompoundValidatorExcluded(
        address indexed delegator, uint64 indexed validatorId, bool excluded
    );

    /// @notice The owner changed the restake interval.
    event AutoCompoundInterval(address indexed delegator, uint64 intervalSeconds);

    /// @notice MON entered the vault (deposit() or a plain transfer).
    event VaultDeposited(address indexed owner, uint256 amount);

    /// @notice The owner pulled vault balance back to their EOA.
    event VaultWithdrawn(address indexed owner, uint256 amount);

    // ── errors ─────────────────────────────────────────────────────────────────

    error NotOwner();
    error AutoCompoundDisabled();
    error ValidatorExcluded();
    error NoActiveDelegation();
    error CompoundFailed();
    error PrecompileFailed();
    error NativeTransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_) payable {
        owner = owner_;
    }

    // ── deposits ──────────────────────────────────────────────────────────────

    /// @notice Explicit deposit. Permissionless: anyone can donate — value only
    /// ever moves IN through this path (INV-1).
    function deposit() external payable {
        emit VaultDeposited(owner, msg.value);
    }

    /// @notice Plain transfers (faucet drips, exchange withdrawals) land here.
    receive() external payable {
        emit VaultDeposited(owner, msg.value);
    }

    /// @notice Pull vault balance (claimed rewards, unstaked MON, deposits) back
    /// to the owner's EOA. Owner-only — the only outbound value path (INV-1).
    /// Reentrancy note: a malicious owner CONTRACT could re-enter and pull again,
    /// but it can only move the owner's own funds — no third party is ever harmed.
    function withdrawTo(uint256 amount) external onlyOwner {
        emit VaultWithdrawn(owner, amount);
        (bool ok,) = owner.call{value: amount}("");
        if (!ok) revert NativeTransferFailed();
    }

    // ── owner-only staking actions (the vault is the delegator) ──────────────

    /// @notice Delegate MON to a validator. The value flows owner → vault →
    /// staking precompile in one transaction; the precompile records the VAULT
    /// as the delegator (msg.sender = address(this)).
    function delegate(uint64 validatorId) external payable onlyOwner {
        bool success = IMonadStaking(STAKING_PRECOMPILE).delegate{value: msg.value}(validatorId);
        if (!success) revert PrecompileFailed();
    }

    /// @notice Start an unstake (creates a withdrawal request, claimable one
    /// epoch later via withdraw()).
    function undelegate(uint64 validatorId, uint256 amount, uint8 withdrawId) external onlyOwner {
        bool success = IMonadStaking(STAKING_PRECOMPILE).undelegate(validatorId, amount, withdrawId);
        if (!success) revert PrecompileFailed();
    }

    /// @notice Claim a matured withdrawal request — the precompile pays the
    /// vault; the owner then pulls it with withdrawTo().
    function withdraw(uint64 validatorId, uint8 withdrawId) external onlyOwner {
        bool success = IMonadStaking(STAKING_PRECOMPILE).withdraw(validatorId, withdrawId);
        if (!success) revert PrecompileFailed();
    }

    /// @notice Claim rewards without restaking — they are credited to the vault
    /// (the delegator); the owner then pulls them with withdrawTo().
    function claimRewards(uint64 validatorId) external onlyOwner {
        bool success = IMonadStaking(STAKING_PRECOMPILE).claimRewards(validatorId);
        if (!success) revert PrecompileFailed();
    }

    // ── owner-only configuration ──────────────────────────────────────────────

    /// @notice Enable or disable auto-compounding.
    function setAutoCompoundEnabled(bool enabled) external onlyOwner {
        autoCompoundEnabled = enabled;
        emit AutoCompoundConfig(address(this), enabled);
    }

    /// @notice Exclude (or re-include) one validator.
    function setValidatorExcluded(uint64 validatorId, bool excluded) external onlyOwner {
        validatorExcluded[validatorId] = excluded;
        emit AutoCompoundValidatorExcluded(address(this), validatorId, excluded);
    }

    /// @notice Set the restake interval.
    function setRestakeInterval(uint64 intervalSeconds) external onlyOwner {
        restakeIntervalSeconds = intervalSeconds;
        emit AutoCompoundInterval(address(this), intervalSeconds);
    }

    /// @notice One-shot configuration (the UI's enable flow sends this single
    /// tx instead of two).
    function configure(bool enabled, uint64 intervalSeconds) external onlyOwner {
        autoCompoundEnabled = enabled;
        restakeIntervalSeconds = intervalSeconds;
        emit AutoCompoundConfig(address(this), enabled);
        emit AutoCompoundInterval(address(this), intervalSeconds);
    }

    // ── permissionless keeper entry point ─────────────────────────────────────

    /// @notice Compound accrued rewards into the vault's stake. Anyone may call;
    /// the worst a hostile caller can do is compound the owner's own rewards into
    /// the owner's own stake at a suboptimal time (bounded by spec §4.3).
    /// @param validatorId The validator the vault actively delegates to.
    /// @return success Always true; a failure reverts so keepers see it as a skip.
    function compoundFor(uint64 validatorId) external returns (bool success) {
        if (!autoCompoundEnabled) revert AutoCompoundDisabled();
        if (validatorExcluded[validatorId]) revert ValidatorExcluded();

        // INV-2: only compound for a validator the VAULT has ACTIVE stake with.
        (uint256 stake,,,,,,) = IMonadStaking(STAKING_PRECOMPILE).getDelegator(
            validatorId, address(this)
        );
        if (stake == 0) revert NoActiveDelegation();

        // CALL, not STATICCALL (the precompile rejects static context). The
        // precompile resolves the delegator by msg.sender = the vault.
        success = IMonadStaking(STAKING_PRECOMPILE).compound(validatorId);
        if (!success) revert CompoundFailed();

        emit AutoCompoundExecuted(address(this), validatorId);
    }
}

/// @notice Minimal view of the Monad staking precompile (0x…1000).
/// Return layouts verified against the hand-written ABI in
/// scripts/common/schema/monad-staking.ts (selectors: compound 0xb34fea67,
/// delegate 0x84994fec, undelegate 0x5cf41514, withdraw 0xaed2ee73,
/// claimRewards 0xa76e2ca5).
interface IMonadStaking {
    function compound(uint64 validatorId) external returns (bool success);

    function delegate(uint64 validatorId) external payable returns (bool success);

    function undelegate(uint64 validatorId, uint256 amount, uint8 withdrawId)
        external
        returns (bool success);

    function withdraw(uint64 validatorId, uint8 withdrawId) external returns (bool success);

    function claimRewards(uint64 validatorId) external returns (bool success);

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
