// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {NotAdmin, NotPendingAdmin, RotationExpired, ZeroAddress} from "./Errors.sol";

/// @title TwoStepAdmin — two-step admin rotation with a proposal window (D12)
/// @notice The admin proposes a new admin; the new admin must accept within
/// `ROTATION_PERIOD`. Both steps emit the contract's `ConfigUpdated` via the
/// `_configChanged` hook (D21).
/// Shared by Minter, Presale and Vesting; the state lives at the ERC-7201 namespace
/// `ido.twostepadmin.storage.v1` (D-docs-2), so inheritance linearization can't shift it.
///
/// RotationState layout (docs 02 §4):
///   slot 0: admin (0..20) | rotationExpirationDate (20..28)
///   slot 1: pendingAdmin (0..20)
abstract contract TwoStepAdmin {
    /// @dev Hardcoded proposal validity (D12).
    uint64 public constant ROTATION_PERIOD = 7 days;

    struct RotationState {
        address admin;
        uint64 rotationExpirationDate;
        address pendingAdmin;
    }

    struct TwoStepAdminStorage {
        RotationState rotationState;
    }

    // keccak256(abi.encode(uint256(keccak256("ido.twostepadmin.storage.v1")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION =
        0x61fc448adab03e8e3d6240e9aac04fce66c3b2b9c96cca99f4c497a18ecda100;

    modifier onlyAdmin() {
        if (msg.sender != _getAdminStorage().rotationState.admin) revert NotAdmin();
        _;
    }

    /// @notice Propose a new admin (step 1). Rust: the `admin` option of `update_config`.
    function transferAdminOwnership(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        TwoStepAdminStorage storage $ = _getAdminStorage();
        $.rotationState.pendingAdmin = newAdmin;
        $.rotationState.rotationExpirationDate = uint64(block.timestamp) + ROTATION_PERIOD;
        _configChanged();
    }

    /// @notice Accept the pending admin role (step 2). Rust: `try_confirm_admin_rotation`.
    function acceptAdminOwnership() external {
        TwoStepAdminStorage storage $ = _getAdminStorage();
        if (msg.sender != $.rotationState.pendingAdmin) revert NotPendingAdmin();
        if (block.timestamp > $.rotationState.rotationExpirationDate) revert RotationExpired();
        $.rotationState.admin = $.rotationState.pendingAdmin;
        delete $.rotationState.pendingAdmin;
        $.rotationState.rotationExpirationDate = 0;
        _configChanged();
    }

    function rotationState() external view returns (RotationState memory) {
        return _getAdminStorage().rotationState;
    }

    /// @dev Each contract emits its own `ConfigUpdated` (D21, docs 02 §9.1).
    function _configChanged() internal virtual;

    /// @dev Called once by `initialize` — `initialAdmin` is explicit because the proxy is
    /// deployed by Create2Deployer (the deploy-time `msg.sender` is not the admin).
    function _setInitialAdmin(address admin_) internal {
        if (admin_ == address(0)) revert ZeroAddress();
        _getAdminStorage().rotationState.admin = admin_;
    }

    function _rotationState() internal view returns (RotationState memory) {
        return _getAdminStorage().rotationState;
    }

    function _getAdminStorage() private pure returns (TwoStepAdminStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
