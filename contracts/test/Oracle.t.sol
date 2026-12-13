// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {
    OwnableUpgradeable
} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {Oracle} from "../src/Oracle.sol";
import {DATA_MAX_LEN, IOracle} from "../src/interfaces/IOracle.sol";
import {Disabled, Unauthorized, ZeroAddress} from "../src/base/Errors.sol";
import {OracleV2Mock} from "./mocks/OracleV2Mock.sol";

contract OracleTest is Test {
    address admin = makeAddr("admin");
    address worker = makeAddr("worker");
    address alice = makeAddr("alice");

    Oracle implementation;
    Oracle oracle; // proxy

    function setUp() public {
        implementation = new Oracle();
        oracle = Oracle(
            address(
                new ERC1967Proxy(
                    address(implementation), abi.encodeCall(Oracle.initialize, (admin, worker))
                )
            )
        );
    }

    // === init ===

    function test_Initialize() public view {
        IOracle.Config memory config = oracle.config();
        assertEq(config.admin, admin);
        assertEq(config.worker, worker);

        IOracle.Record memory record = oracle.record();
        assertEq(record.data, "");
        assertEq(record.ts, 0);
        assertEq(oracle.version(), "1.0.0");
    }

    function test_RevertWhen_InitializedTwice() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        oracle.initialize(alice, alice);
    }

    function test_RevertWhen_ImplementationInitialized() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(alice, alice);
    }

    function test_RevertWhen_InitWithZeroWorker() public {
        Oracle impl = new Oracle();
        vm.expectRevert(ZeroAddress.selector);
        new ERC1967Proxy(address(impl), abi.encodeCall(Oracle.initialize, (admin, address(0))));
    }

    function test_RevertWhen_InitWithZeroAdmin() public {
        Oracle impl = new Oracle();
        vm.expectRevert(
            abi.encodeWithSelector(OwnableUpgradeable.OwnableInvalidOwner.selector, address(0))
        );
        new ERC1967Proxy(address(impl), abi.encodeCall(Oracle.initialize, (address(0), worker)));
    }

    // === update_record ===

    function test_UpdateRecord() public {
        vm.warp(1_700_000_000);

        vm.expectEmit(address(oracle));
        emit IOracle.RecordUpdated("123", 1_700_000_000);

        vm.prank(worker);
        oracle.updateRecord("123");

        IOracle.Record memory record = oracle.record();
        assertEq(record.data, "123");
        assertEq(record.ts, 1_700_000_000);
    }

    function testFuzz_RevertWhen_UpdateRecordNotWorker(address sender) public {
        vm.assume(sender != worker);

        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector, sender));
        oracle.updateRecord("123");
    }

    function testFuzz_UpdateRecordLength(bytes calldata raw) public {
        string memory data = string(raw);

        if (raw.length > DATA_MAX_LEN) {
            vm.expectRevert(
                abi.encodeWithSelector(IOracle.DataTooLong.selector, raw.length, DATA_MAX_LEN)
            );
        }

        vm.prank(worker);
        oracle.updateRecord(data);

        if (raw.length <= DATA_MAX_LEN) assertEq(oracle.record().data, data);
    }

    // === update_config ===

    function test_UpdateConfig() public {
        vm.expectEmit(address(oracle));
        emit IOracle.ConfigUpdated(alice);

        vm.prank(admin);
        oracle.updateConfig(IOracle.UpdateConfigParams({worker: alice}));
        assertEq(oracle.config().worker, alice);

        // the old worker is locked out, the new one works
        vm.prank(worker);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector, worker));
        oracle.updateRecord("1");

        vm.prank(alice);
        oracle.updateRecord("1");
    }

    function test_RevertWhen_UpdateConfigEmpty() public {
        vm.prank(admin);
        vm.expectRevert(IOracle.NoParameters.selector);
        oracle.updateConfig(IOracle.UpdateConfigParams({worker: address(0)}));
    }

    function testFuzz_RevertWhen_UpdateConfigNotAdmin(address sender) public {
        vm.assume(sender != admin);

        vm.prank(sender);
        vm.expectRevert(
            abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, sender)
        );
        oracle.updateConfig(IOracle.UpdateConfigParams({worker: alice}));
    }

    // === admin rotation ===

    function test_TransferAdminTwoStep() public {
        vm.prank(admin);
        oracle.transferOwnership(alice);
        assertEq(oracle.config().admin, admin); // not yet
        assertEq(oracle.pendingOwner(), alice);

        vm.prank(alice);
        oracle.acceptOwnership();
        assertEq(oracle.config().admin, alice);
    }

    function test_RevertWhen_AcceptAdminByStranger() public {
        vm.prank(admin);
        oracle.transferOwnership(alice);

        vm.prank(worker);
        vm.expectRevert(
            abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, worker)
        );
        oracle.acceptOwnership();
    }

    function test_RevertWhen_RenounceAdmin() public {
        vm.prank(admin);
        vm.expectRevert(Disabled.selector);
        oracle.renounceOwnership();
    }

    // === upgrades ===

    function test_Upgrade() public {
        vm.prank(worker);
        oracle.updateRecord("42");

        OracleV2Mock v2 = new OracleV2Mock();
        vm.expectEmit(address(oracle));
        emit OracleV2Mock.MigratedToV2();

        vm.prank(admin);
        oracle.upgradeToAndCall(address(v2), abi.encodeCall(OracleV2Mock.initializeV2, ()));

        assertEq(oracle.version(), "2.0.0");
        // the reinitializer can't run twice
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        OracleV2Mock(address(oracle)).initializeV2();
        bytes32 implSlot = vm.load(address(oracle), ERC1967Utils.IMPLEMENTATION_SLOT);
        assertEq(address(uint160(uint256(implSlot))), address(v2));
        // state survives
        assertEq(oracle.record().data, "42");
        assertEq(oracle.config().admin, admin);
        assertEq(oracle.config().worker, worker);
    }

    function testFuzz_RevertWhen_UpgradeNotAdmin(address sender) public {
        vm.assume(sender != admin);
        OracleV2Mock v2 = new OracleV2Mock();

        vm.prank(sender);
        vm.expectRevert(
            abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, sender)
        );
        oracle.upgradeToAndCall(address(v2), "");
    }
}
