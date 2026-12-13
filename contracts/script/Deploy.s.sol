// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Oracle} from "../src/Oracle.sol";

/// Deploys Oracle (implementation + ERC1967 proxy) through the CREATE2 factory,
/// so the same SALT/ADMIN/WORKER give the same addresses on every chain.
///
///   ADMIN=0x... WORKER=0x... forge script contracts/script/Deploy.s.sol \
///     --rpc-url monad_testnet --broadcast --ledger            # or --account <keystore-name>
///
/// ADMIN should be a Safe multisig (or a hardware wallet), never a server key.
/// The broadcaster only pays for deployment and gets no rights.
contract Deploy is Script {
    function run() external returns (address implementation, address proxy) {
        address admin = vm.envAddress("ADMIN");
        address worker = vm.envAddress("WORKER");
        bytes32 salt = vm.envOr("SALT", bytes32(0));

        vm.startBroadcast();
        implementation = address(new Oracle{salt: salt}());
        proxy = address(
            new ERC1967Proxy{salt: salt}(
                implementation, abi.encodeCall(Oracle.initialize, (admin, worker))
            )
        );
        vm.stopBroadcast();

        console.log("implementation:", implementation);
        console.log("proxy (put it in CONTRACT.ORACLE):", proxy);
    }
}
