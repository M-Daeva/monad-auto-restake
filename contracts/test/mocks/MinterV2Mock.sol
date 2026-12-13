// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Minter} from "../../src/Minter.sol";

/// Upgrade template: a new version with its own reinitializer (run via upgradeToAndCall)
/// The proxy is already initialized by V1, so V2 only needs a reinitializer:
/// @custom:oz-upgrades-unsafe-allow missing-initializer
/// @custom:oz-upgrades-from Minter
contract MinterV2Mock is Minter {
    event MigratedToV2();

    function initializeV2() external reinitializer(2) {
        emit MigratedToV2();
    }

    function version() external pure override returns (string memory) {
        return "2.0.0";
    }
}
