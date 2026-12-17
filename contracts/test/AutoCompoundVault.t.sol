// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {AutoCompoundVault} from "../src/AutoCompoundVault.sol";
import {MockStaking} from "../src/mocks/MockStaking.sol";

/// @title AutoCompoundVaultTest — unit tests for the spec §7 vault fallback
/// @notice The vault is the delegator itself (no EIP-7702): the staking
/// precompile is mocked by `vm.etch`ing MockStaking's code at 0x…1000 (its
/// real address), and the mock resolves delegators by msg.sender — so these
/// tests prove the compound executes in the VAULT's context, not the keeper's.
/// Integration against the REAL precompile lives in scripts/backend (solonet).
contract AutoCompoundVaultTest is Test {
    AutoCompoundVault public vault;
    MockStaking public staking;

    address public user;
    address public keeper = makeAddr("keeper");
    address public stranger = makeAddr("stranger");

    uint64 internal constant VALIDATOR = 1;

    function setUp() public {
        user = makeAddr("user");
        vm.deal(user, 100e18);

        vault = new AutoCompoundVault(user);

        // etch the mock at the real precompile address (anvil has no code there),
        // then talk to the ETCHED copy — it has its own storage
        staking = new MockStaking();
        vm.etch(vault.STAKING_PRECOMPILE(), address(staking).code);
        staking = MockStaking(vault.STAKING_PRECOMPILE());

        // a valid validator the vault actively delegates to
        staking.setValidator(VALIDATOR, true);
        staking.setDelegator(VALIDATOR, address(vault), 10e18, 2e18);
    }

    /// @dev Owner-signed transaction on the vault.
    function asUser() internal {
        vm.prank(user);
    }

    // ── ownership ──────────────────────────────────────────────────────────────

    function test_ownerIsSet() public view {
        assertEq(vault.owner(), user);
    }

    // ── deposits (INV-1: value only moves IN here) ─────────────────────────────

    function test_deposit_anyone() public {
        vm.deal(stranger, 5e18);
        vm.expectEmit(true, false, false, true, address(vault));
        emit AutoCompoundVault.VaultDeposited(user, 5e18);
        vm.prank(stranger);
        vault.deposit{value: 5e18}();
        assertEq(address(vault).balance, 5e18);
    }

    function test_receive_plainTransfer() public {
        vm.deal(stranger, 1e18);
        vm.expectEmit(true, false, false, true, address(vault));
        emit AutoCompoundVault.VaultDeposited(user, 1e18);
        vm.prank(stranger);
        (bool ok,) = address(vault).call{value: 1e18}("");
        assertTrue(ok);
        assertEq(address(vault).balance, 1e18);
    }

    function test_unknownCalldataReverts() public {
        // no fallback: calldata that matches no function still reverts
        vm.expectRevert();
        (bool ok,) = address(vault).call(hex"deadbeef");
        ok;
    }

    // ── withdrawTo (INV-1: the only outbound value path, owner-only) ───────────

    function test_withdrawTo_onlyOwner() public {
        vm.deal(address(vault), 7e18);

        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vm.prank(keeper);
        vault.withdrawTo(1e18);

        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vault.withdrawTo(1e18);

        assertEq(address(vault).balance, 7e18);
        assertEq(user.balance, 100e18);
    }

    function test_withdrawTo_pullsBalance() public {
        vm.deal(address(vault), 7e18);
        vm.expectEmit(true, false, false, true, address(vault));
        emit AutoCompoundVault.VaultWithdrawn(user, 3e18);
        asUser();
        vault.withdrawTo(3e18);

        assertEq(address(vault).balance, 4e18);
        assertEq(user.balance, 100e18 + 3e18);
    }

    function testFuzz_withdrawTo_partialPulls(uint256 amount) public {
        vm.assume(amount <= 100e18);
        vm.deal(address(vault), 100e18);
        asUser();
        vault.withdrawTo(amount);
        assertEq(address(vault).balance, 100e18 - amount);
        assertEq(user.balance, 100e18 + amount);
    }

    // ── delegate (owner-only; the value flows owner → vault → staking) ─────────

    function test_delegate_onlyOwner() public {
        // the NotOwner check fires before any value forwarding, so no value needed
        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vm.prank(keeper);
        vault.delegate(VALIDATOR);
    }

    function test_delegate_forwardsValueAndValidator() public {
        vm.deal(address(vault), 5e18);
        asUser();
        vault.delegate{value: 5e18}(VALIDATOR);

        assertEq(staking.lastDelegateSender(), address(vault), "precompile must see the VAULT as sender");
        assertEq(staking.lastDelegateValidatorId(), VALIDATOR);
        assertEq(staking.lastDelegateValue(), 5e18);
        // the mock staked the forwarded value for the vault
        (uint256 stake,,,,,,) = staking.getDelegator(VALIDATOR, address(vault));
        assertEq(stake, 10e18 + 5e18);
    }

    function test_delegate_precompileFalseReverts() public {
        staking.setDelegateBehavior(true);
        vm.deal(address(vault), 5e18);
        asUser();
        vm.expectRevert(AutoCompoundVault.PrecompileFailed.selector);
        vault.delegate{value: 5e18}(VALIDATOR);
    }

    // ── unstake / withdraw / claim (owner-only) ────────────────────────────────

    function test_undelegate_recordsArgs() public {
        asUser();
        vault.undelegate(VALIDATOR, 3e18, 2);
        assertEq(staking.lastUndelegateSender(), address(vault));
        assertEq(staking.lastUndelegateValidatorId(), VALIDATOR);
        assertEq(staking.lastUndelegateAmount(), 3e18);
        assertEq(staking.lastUndelegateWithdrawId(), 2);
    }

    function test_undelegate_onlyOwner() public {
        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vm.prank(keeper);
        vault.undelegate(VALIDATOR, 1e18, 0);
    }

    function test_undelegate_precompileFalseReverts() public {
        staking.setUndelegateBehavior(true);
        asUser();
        vm.expectRevert(AutoCompoundVault.PrecompileFailed.selector);
        vault.undelegate(VALIDATOR, 1e18, 0);
    }

    function test_withdraw_recordsArgs() public {
        asUser();
        vault.withdraw(VALIDATOR, 2);
        assertEq(staking.lastWithdrawSender(), address(vault));
        assertEq(staking.lastWithdrawValidatorId(), VALIDATOR);
        assertEq(staking.lastWithdrawWithdrawId(), 2);
    }

    function test_withdraw_onlyOwner() public {
        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vm.prank(keeper);
        vault.withdraw(VALIDATOR, 2);
    }

    function test_withdraw_precompileFalseReverts() public {
        staking.setWithdrawBehavior(true);
        asUser();
        vm.expectRevert(AutoCompoundVault.PrecompileFailed.selector);
        vault.withdraw(VALIDATOR, 2);
    }

    function test_claimRewards_onlyOwner() public {
        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vm.prank(keeper);
        vault.claimRewards(VALIDATOR);
        asUser();
        vault.claimRewards(VALIDATOR);
    }

    // ── config (INV-3, owner-only) ─────────────────────────────────────────────

    function test_setAutoCompoundEnabled_onlyOwner() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit AutoCompoundVault.AutoCompoundConfig(address(vault), true);
        asUser();
        vault.setAutoCompoundEnabled(true);
        assertTrue(vault.autoCompoundEnabled());

        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vm.prank(keeper);
        vault.setAutoCompoundEnabled(false);
        assertTrue(vault.autoCompoundEnabled());

        asUser();
        vault.setAutoCompoundEnabled(false);
        assertFalse(vault.autoCompoundEnabled());
    }

    function test_setValidatorExcluded_onlyOwner_roundtrip() public {
        vm.prank(keeper);
        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vault.setValidatorExcluded(VALIDATOR, true);

        asUser();
        vault.setValidatorExcluded(VALIDATOR, true);
        assertTrue(vault.validatorExcluded(VALIDATOR));

        asUser();
        vault.setValidatorExcluded(VALIDATOR, false);
        assertFalse(vault.validatorExcluded(VALIDATOR));
    }

    function testFuzz_setValidatorExcluded_roundtrip(uint64 validatorId) public {
        asUser();
        vault.setValidatorExcluded(validatorId, true);
        assertTrue(vault.validatorExcluded(validatorId));
        asUser();
        vault.setValidatorExcluded(validatorId, false);
        assertFalse(vault.validatorExcluded(validatorId));
    }

    function test_configure_setsBothAndEmits() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit AutoCompoundVault.AutoCompoundConfig(address(vault), true);
        vm.expectEmit(true, false, false, true, address(vault));
        emit AutoCompoundVault.AutoCompoundInterval(address(vault), 300);

        asUser();
        vault.configure(true, 300);
        assertTrue(vault.autoCompoundEnabled());
        assertEq(vault.restakeIntervalSeconds(), 300);

        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vm.prank(keeper);
        vault.configure(false, 0);
    }

    function test_setRestakeInterval_onlyOwner() public {
        vm.expectRevert(AutoCompoundVault.NotOwner.selector);
        vm.prank(keeper);
        vault.setRestakeInterval(60);

        asUser();
        vault.setRestakeInterval(60);
        assertEq(vault.restakeIntervalSeconds(), 60);
    }

    // ── compoundFor (permissionless; msg.sender in the precompile = the vault) ─

    function test_compoundFor_disabledReverts() public {
        vm.expectRevert(AutoCompoundVault.AutoCompoundDisabled.selector);
        vm.prank(keeper);
        vault.compoundFor(VALIDATOR);
    }

    function test_compoundFor_excludedReverts() public {
        asUser();
        vault.setAutoCompoundEnabled(true);
        asUser();
        vault.setValidatorExcluded(VALIDATOR, true);

        vm.expectRevert(AutoCompoundVault.ValidatorExcluded.selector);
        vm.prank(keeper);
        vault.compoundFor(VALIDATOR);
    }

    function test_compoundFor_noActiveStakeReverts() public {
        asUser();
        vault.setAutoCompoundEnabled(true);
        staking.setDelegator(VALIDATOR, address(vault), 0, 0);

        vm.expectRevert(AutoCompoundVault.NoActiveDelegation.selector);
        vm.prank(keeper);
        vault.compoundFor(VALIDATOR);
    }

    function test_compoundFor_compoundsInVaultContext() public {
        asUser();
        vault.setAutoCompoundEnabled(true);

        vm.expectEmit(true, true, false, true, address(vault));
        emit AutoCompoundVault.AutoCompoundExecuted(address(vault), VALIDATOR);
        vm.prank(keeper);
        bool success = vault.compoundFor(VALIDATOR);
        assertTrue(success);

        // the mock resolved the delegator by msg.sender — it must have seen the VAULT
        assertEq(staking.lastCompoundSender(), address(vault));
        assertEq(staking.lastCompoundValidatorId(), VALIDATOR);
        // rewards moved into stake (mock semantics)
        (uint256 stake,, uint256 unclaimed,,,,) = staking.getDelegator(VALIDATOR, address(vault));
        assertEq(stake, 10e18 + 2e18);
        assertEq(unclaimed, 0);
    }

    function test_compoundFor_precompileFalseReverts() public {
        asUser();
        vault.setAutoCompoundEnabled(true);
        staking.setCompoundBehavior(false, true);

        vm.expectRevert(AutoCompoundVault.CompoundFailed.selector);
        vm.prank(keeper);
        vault.compoundFor(VALIDATOR);
    }

    function test_compoundFor_precompileRevertBubbles() public {
        asUser();
        vault.setAutoCompoundEnabled(true);
        staking.setCompoundBehavior(true, false);

        vm.expectRevert();
        vm.prank(keeper);
        vault.compoundFor(VALIDATOR);
    }

    // ── INV-1/INV-2: keeper actions cannot move the vault's balance or stake ───

    function test_keeperCompoundCannotMoveBalance() public {
        asUser();
        vault.setAutoCompoundEnabled(true);
        vm.deal(address(vault), 42e18);

        vm.prank(keeper);
        vault.compoundFor(VALIDATOR);

        // rewards moved into STAKE, but no MON left the vault (the mock doesn't
        // model payouts; the real precompile credits the vault address)
        assertEq(address(vault).balance, 42e18);
    }

    /// The keeper cannot route the compound through a STATICCALL either: the
    /// precompile's getters reject static context (TSTORE probe in the mock).
    function test_staticcallCompoundReverts() public {
        asUser();
        vault.setAutoCompoundEnabled(true);

        (bool ok,) = address(vault).staticcall(
            abi.encodeCall(AutoCompoundVault.compoundFor, (VALIDATOR))
        );
        assertFalse(ok);
        assertEq(staking.lastCompoundSender(), address(0), "compound must not have run");
    }
}
