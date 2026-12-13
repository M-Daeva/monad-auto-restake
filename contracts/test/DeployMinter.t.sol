// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {DeployMinter} from "../script/DeployMinter.s.sol";
import {Minter} from "../src/Minter.sol";
import {IMinter} from "../src/interfaces/IMinter.sol";

contract DeployMinterTest is Test {
    // Both passes live in ONE test: forge runs test functions in parallel threads and
    // vm.setEnv writes to the shared process env, so two tests setting the same key would
    // race (observed: values leak across tests under default --threads).
    function test_DeployScript() public {
        address admin = makeAddr("admin");
        address creator = makeAddr("creator");

        // pass 1: whitelist enabled
        vm.setEnv("ADMIN", vm.toString(admin));
        vm.setEnv("WHITELIST_ENABLED", "true");
        vm.setEnv("CREATOR_WHITELIST", vm.toString(creator));

        (address tokenImpl,, address proxy) = new DeployMinter().run();

        assertGt(tokenImpl.code.length, 0);
        assertEq(Minter(proxy).tokenImplementation(), tokenImpl);
        assertEq(Minter(proxy).rotationState().admin, admin);

        IMinter.GlobalConfig memory config = Minter(proxy).config();
        assertTrue(config.whitelistEnabled);
        assertFalse(config.paused);
        assertEq(config.whitelist.length, 1);
        assertEq(config.whitelist[0], creator);

        // pass 2: permissionless (whitelist disabled, empty list). Different salts — the
        // fixed CREATE2 salts make a second deploy at the same addresses collide.
        vm.setEnv("WHITELIST_ENABLED", "false");
        vm.setEnv("CREATOR_WHITELIST", "");
        vm.setEnv("TOKEN_IMPL_SALT", vm.toString(bytes32(uint256(1))));
        vm.setEnv("IMPL_SALT", vm.toString(bytes32(uint256(2))));
        vm.setEnv("SALT", vm.toString(bytes32(uint256(3))));

        (,, proxy) = new DeployMinter().run();

        config = Minter(proxy).config();
        assertFalse(config.whitelistEnabled);
        assertEq(config.whitelist.length, 0);
    }
}
