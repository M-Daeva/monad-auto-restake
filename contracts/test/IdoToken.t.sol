// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IdoToken} from "../src/token/IdoToken.sol";

contract IdoTokenTest is Test {
    address minterAddr = makeAddr("minter");
    address owner = makeAddr("owner");
    address alice = makeAddr("alice");

    IdoToken token;

    function setUp() public {
        token = new IdoToken();
        token.initialize("Gold", "GLD", minterAddr, 1_000_000e6);
    }

    // === init ===

    function test_Initialize() public view {
        assertEq(token.name(), "Gold");
        assertEq(token.symbol(), "GLD");
        assertEq(token.decimals(), 6);
        assertEq(token.minter(), minterAddr);
        assertEq(token.maxSupply(), 1_000_000e6);
        assertEq(token.totalSupply(), 0);
    }

    function test_RevertWhen_InitializedTwice() public {
        vm.expectRevert(IdoToken.AlreadyInitialized.selector);
        token.initialize("Gold", "GLD", minterAddr, 1_000_000e6);
    }

    function test_RevertWhen_InitializeZeroMinter() public {
        IdoToken t = new IdoToken();
        vm.expectRevert(IdoToken.ZeroAddress.selector);
        t.initialize("Gold", "GLD", address(0), 0);
    }

    // === mint ===

    function test_Mint() public {
        vm.expectEmit(address(token));
        emit IdoToken.Transfer(address(0), owner, 100e6);

        vm.prank(minterAddr);
        token.mint(owner, 100e6);

        assertEq(token.balanceOf(owner), 100e6);
        assertEq(token.totalSupply(), 100e6);
    }

    function test_RevertWhen_MintNotMinter() public {
        vm.prank(owner);
        vm.expectRevert(IdoToken.NotMinter.selector);
        token.mint(owner, 100e6);
    }

    function test_RevertWhen_MintToZero() public {
        vm.prank(minterAddr);
        vm.expectRevert(IdoToken.ZeroAddress.selector);
        token.mint(address(0), 100e6);
    }

    function test_RevertWhen_MintExceedsMaxSupply() public {
        vm.startPrank(minterAddr);
        token.mint(owner, 1_000_000e6);
        vm.expectRevert(IdoToken.MaxSupplyExceeded.selector);
        token.mint(owner, 1);
        vm.stopPrank();
    }

    function test_MintUnlimitedSupply() public {
        IdoToken t = new IdoToken();
        t.initialize("Free", "FRE", minterAddr, 0); // 0 = unlimited

        vm.prank(minterAddr);
        t.mint(owner, type(uint256).max / 2);

        assertEq(t.totalSupply(), type(uint256).max / 2);
    }

    // === max supply ===

    function test_SetMaxSupplyBeforeFirstMint() public {
        vm.prank(minterAddr);
        token.setMaxSupply(2_000_000e6);
        assertEq(token.maxSupply(), 2_000_000e6);

        vm.prank(minterAddr);
        token.mint(owner, 1_500_000e6); // fits the new cap
    }

    function test_RevertWhen_SetMaxSupplyAfterFirstMint() public {
        vm.startPrank(minterAddr);
        token.mint(owner, 1e6);
        vm.expectRevert(IdoToken.ImmutableAfterFirstMint.selector);
        token.setMaxSupply(2_000_000e6);
        vm.stopPrank();
    }

    // === burn ===

    function test_Burn() public {
        vm.prank(minterAddr);
        token.mint(owner, 100e6);

        vm.expectEmit(address(token));
        emit IdoToken.Transfer(owner, address(0), 40e6);

        vm.prank(owner);
        token.burn(40e6);

        assertEq(token.balanceOf(owner), 60e6);
        assertEq(token.totalSupply(), 60e6);
    }

    function test_RevertWhen_BurnInsufficientBalance() public {
        vm.prank(owner);
        vm.expectRevert(IdoToken.InsufficientBalance.selector);
        token.burn(1);
    }

    function test_BurnFrom() public {
        vm.prank(minterAddr);
        token.mint(owner, 100e6);

        vm.prank(owner);
        token.approve(alice, 40e6);

        vm.prank(alice);
        token.burnFrom(owner, 30e6);

        assertEq(token.balanceOf(owner), 70e6);
        assertEq(token.allowance(owner, alice), 10e6);
    }

    function test_RevertWhen_BurnFromInsufficientAllowance() public {
        vm.prank(minterAddr);
        token.mint(owner, 100e6);

        vm.prank(owner);
        token.approve(alice, 40e6);

        vm.prank(alice);
        vm.expectRevert(IdoToken.InsufficientAllowance.selector);
        token.burnFrom(owner, 41e6);
    }

    // === erc20 ===

    function test_TransferAndApprove() public {
        vm.prank(minterAddr);
        token.mint(owner, 100e6);

        vm.expectEmit(address(token));
        emit IdoToken.Approval(owner, alice, 50e6);
        vm.prank(owner);
        token.approve(alice, 50e6);

        vm.expectEmit(address(token));
        emit IdoToken.Transfer(owner, alice, 30e6);
        vm.prank(alice);
        token.transferFrom(owner, alice, 30e6);

        assertEq(token.balanceOf(owner), 70e6);
        assertEq(token.balanceOf(alice), 30e6);
        assertEq(token.allowance(owner, alice), 20e6);
    }

    function test_RevertWhen_TransferInsufficientBalance() public {
        vm.prank(owner);
        vm.expectRevert(IdoToken.InsufficientBalance.selector);
        token.transfer(alice, 1);
    }

    function test_RevertWhen_TransferToZero() public {
        vm.prank(minterAddr);
        token.mint(owner, 100e6);

        vm.prank(owner);
        vm.expectRevert(IdoToken.ZeroAddress.selector);
        token.transfer(address(0), 1);
    }
}
