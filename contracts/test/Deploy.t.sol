// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {Oracle} from "../src/Oracle.sol";

contract DeployTest is Test {
    function test_DeployScript() public {
        address admin = makeAddr("admin");
        address worker = makeAddr("worker");
        vm.setEnv("ADMIN", vm.toString(admin));
        vm.setEnv("WORKER", vm.toString(worker));

        (, address proxy) = new Deploy().run();

        assertEq(Oracle(proxy).config().admin, admin);
        assertEq(Oracle(proxy).config().worker, worker);
    }
}
