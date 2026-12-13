// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {Minter} from "../src/Minter.sol";

/// Deploys a new Minter implementation. Then either:
///   EXECUTE=true  → the broadcaster (must be the admin) calls upgradeToAndCall
///   default       → prints the calldata to submit from the admin Safe
///
///   PROXY=0x... forge script contracts/script/UpgradeMinter.s.sol \
///     --rpc-url monad --broadcast --ledger
///
/// Validate storage compatibility first: bun run validate-upgrades
contract UpgradeMinter is Script {
    function run() external returns (address implementation) {
        address proxy = vm.envAddress("PROXY");
        bool execute = vm.envOr("EXECUTE", false);
        bytes memory initData = vm.envOr("INIT_DATA", bytes(""));

        vm.startBroadcast();
        implementation = address(new Minter());
        if (execute) {
            UUPSUpgradeable(proxy).upgradeToAndCall(implementation, initData);
        }
        vm.stopBroadcast();

        console.log("new implementation:", implementation);
        if (!execute) {
            console.log("submit from admin Safe -> to:", proxy);
            console.logBytes(
                abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (implementation, initData))
            );
        }
    }
}
