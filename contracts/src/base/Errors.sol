// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

// Shared errors (the `base` package of the Solana version).
// Ownership errors come from OpenZeppelin's Ownable / Ownable2Step:
// OwnableUnauthorizedAccount, OwnableInvalidOwner.

/// Sender doesn't have access permissions
error Unauthorized(address sender);

/// A required address is zero
error ZeroAddress();

/// The operation is disabled on purpose
error Disabled();

// TwoStepAdmin errors (docs 02 §4), shared by Minter, Presale and Vesting.

/// Sender is not the admin
error NotAdmin();

/// Sender is not the pending admin
error NotPendingAdmin();

/// The rotation proposal window has expired
error RotationExpired();
