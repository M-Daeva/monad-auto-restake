// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {AutoCompound, IMonadStaking} from "../src/AutoCompound.sol";
import {MockStaking} from "../src/mocks/MockStaking.sol";

/// @title AutoCompoundTest — unit tests for the EIP-7702 delegation target
/// @notice Simulates the delegated-EOA environment with forge's 7702 cheatcodes:
/// `vm.signAndAttachDelegation` attaches AutoCompound's code to a user EOA, and the
/// staking precompile is mocked by `vm.etch`ing MockStaking's code at 0x…1000 (its
/// real address), so the contract's hardcoded precompile constant stays honest.
/// Integration against the REAL precompile lives in scripts/backend (solonet).
contract AutoCompoundTest is Test {
    AutoCompound public impl;
    MockStaking public staking;

    uint256 public userKey;
    address payable public user;
    address public keeper = makeAddr("keeper");

    uint64 internal constant VALIDATOR = 1;

    function setUp() public {
        impl = new AutoCompound();
        // etch the mock at the real precompile address (anvil has no code there),
        // then talk to the ETCHED copy — it has its own storage
        staking = new MockStaking();
        vm.etch(impl.STAKING_PRECOMPILE(), address(staking).code);
        staking = MockStaking(impl.STAKING_PRECOMPILE());

        (address userAddr, uint256 key) = makeAddrAndKey("user");
        userKey = key;
        user = payable(userAddr);
        vm.deal(user, 100e18);

        // attach AutoCompound to the user EOA (7702)
        vm.signAndAttachDelegation(address(impl), userKey);

        // a valid validator the user actively delegates to
        staking.setValidator(VALIDATOR, true);
        staking.setDelegator(VALIDATOR, user, 10e18, 2e18);
    }

    /// @dev User-signed transaction (msg.sender == address(this) inside the EOA's code).
    function enableAsUser() internal {
        vm.prank(user);
        AutoCompound(user).setAutoCompoundEnabled(true);
    }

    // ── administration (INV-3) ─────────────────────────────────────────────────

    function test_setAutoCompoundEnabled_onlyKeyHolder() public {
        // the key holder's self-signed tx passes
        vm.expectEmit(true, false, false, true, user);
        emit AutoCompound.AutoCompoundConfig(user, true);
        enableAsUser();
        assertTrue(AutoCompound(user).autoCompoundEnabled());

        // a keeper (or any contract) cannot flip it
        vm.expectRevert(AutoCompound.NotDelegator.selector);
        vm.prank(keeper);
        AutoCompound(user).setAutoCompoundEnabled(false);

        // neither can the test contract itself
        vm.expectRevert(AutoCompound.NotDelegator.selector);
        AutoCompound(user).setAutoCompoundEnabled(false);

        // …and the flag is still enabled after the failed attempts
        assertTrue(AutoCompound(user).autoCompoundEnabled());

        // the key holder can disable it again
        vm.prank(user);
        AutoCompound(user).setAutoCompoundEnabled(false);
        assertFalse(AutoCompound(user).autoCompoundEnabled());
    }

    function test_setValidatorExcluded_onlyKeyHolder() public {
        vm.prank(user);
        AutoCompound(user).setValidatorExcluded(VALIDATOR, true);
        assertTrue(AutoCompound(user).validatorExcluded(VALIDATOR));

        vm.expectRevert(AutoCompound.NotDelegator.selector);
        vm.prank(keeper);
        AutoCompound(user).setValidatorExcluded(VALIDATOR, false);

        assertTrue(AutoCompound(user).validatorExcluded(VALIDATOR));

        vm.prank(user);
        AutoCompound(user).setValidatorExcluded(VALIDATOR, false);
        assertFalse(AutoCompound(user).validatorExcluded(VALIDATOR));
    }

    function testFuzz_setValidatorExcluded_roundtrip(uint64 validatorId) public {
        vm.prank(user);
        AutoCompound(user).setValidatorExcluded(validatorId, true);
        assertTrue(AutoCompound(user).validatorExcluded(validatorId));
        vm.prank(user);
        AutoCompound(user).setValidatorExcluded(validatorId, false);
        assertFalse(AutoCompound(user).validatorExcluded(validatorId));
    }

    function test_setRestakeInterval_onlyKeyHolder() public {
        vm.expectEmit(true, false, false, true, user);
        emit AutoCompound.AutoCompoundInterval(user, 3600);
        vm.prank(user);
        AutoCompound(user).setRestakeInterval(3600);
        assertEq(AutoCompound(user).restakeIntervalSeconds(), 3600);

        vm.expectRevert(AutoCompound.NotDelegator.selector);
        vm.prank(keeper);
        AutoCompound(user).setRestakeInterval(0);
        assertEq(AutoCompound(user).restakeIntervalSeconds(), 3600);

        // 0 = keeper default (once per epoch) is a valid value
        vm.prank(user);
        AutoCompound(user).setRestakeInterval(0);
        assertEq(AutoCompound(user).restakeIntervalSeconds(), 0);
    }

    function test_configure_setsEnabledAndInterval() public {
        vm.expectEmit(true, false, false, true, user);
        emit AutoCompound.AutoCompoundConfig(user, true);
        vm.expectEmit(true, false, false, true, user);
        emit AutoCompound.AutoCompoundInterval(user, 300);
        vm.prank(user);
        AutoCompound(user).configure(true, 300);
        assertTrue(AutoCompound(user).autoCompoundEnabled());
        assertEq(AutoCompound(user).restakeIntervalSeconds(), 300);

        vm.expectRevert(AutoCompound.NotDelegator.selector);
        vm.prank(keeper);
        AutoCompound(user).configure(false, 0);
        assertTrue(AutoCompound(user).autoCompoundEnabled());

        vm.prank(user);
        AutoCompound(user).configure(false, 0);
        assertFalse(AutoCompound(user).autoCompoundEnabled());
        assertEq(AutoCompound(user).restakeIntervalSeconds(), 0);
    }

    // ── compoundFor: the happy path (sender-scoped compounding) ───────────────

    function test_compoundFor_compoundsInUserContext() public {
        enableAsUser();

        vm.expectEmit(true, true, false, true, user);
        emit AutoCompound.AutoCompoundExecuted(user, VALIDATOR);
        vm.prank(keeper);
        bool success = AutoCompound(user).compoundFor(VALIDATOR);
        assertTrue(success);

        // the precompile saw msg.sender == the user EOA, NOT the keeper —
        // this is the whole point of EIP-7702 here
        assertEq(staking.lastCompoundSender(), user);
        assertEq(staking.lastCompoundValidatorId(), VALIDATOR);

        // rewards moved into stake
        (uint256 stake,,,,,,) = staking.getDelegator(VALIDATOR, user);
        assertEq(stake, 12e18);
        (, , uint256 unclaimed,,,,) = staking.getDelegator(VALIDATOR, user);
        assertEq(unclaimed, 0);
    }

    function test_compoundFor_onlyTouchesTheRequestedValidator() public {
        enableAsUser();
        staking.setValidator(2, true);
        staking.setDelegator(2, user, 5e18, 1e18);

        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);

        assertEq(staking.lastCompoundValidatorId(), VALIDATOR);
        (uint256 otherStake,,,,,,) = staking.getDelegator(2, user);
        assertEq(otherStake, 5e18, "validator 2 must be untouched");
    }

    // ── compoundFor: gates ─────────────────────────────────────────────────────

    function test_compoundFor_revertsWhenDisabled() public {
        vm.expectRevert(AutoCompound.AutoCompoundDisabled.selector);
        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);

        assertEq(staking.lastCompoundSender(), address(0), "precompile must not be called");
    }

    function test_compoundFor_revertsWhenValidatorExcluded() public {
        enableAsUser();
        vm.prank(user);
        AutoCompound(user).setValidatorExcluded(VALIDATOR, true);

        vm.expectRevert(AutoCompound.ValidatorExcluded.selector);
        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);
    }

    function test_compoundFor_revertsWithoutActiveStake() public {
        enableAsUser();
        // undelegated everything: rewards remain but no active stake
        staking.setDelegator(VALIDATOR, user, 0, 2e18);

        vm.expectRevert(AutoCompound.NoActiveDelegation.selector);
        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);
    }

    function test_compoundFor_revertsWithPendingStakeOnly() public {
        enableAsUser();
        // fresh delegation still pending activation: stake 0, delta pending
        staking.setDelegator(VALIDATOR, user, 0, 0);
        staking.setPendingStake(VALIDATOR, user, 10e18);

        vm.expectRevert(AutoCompound.NoActiveDelegation.selector);
        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);
    }

    function test_compoundFor_revertsOnUnknownValidator() public {
        enableAsUser();
        // no delegation record at all → the active-delegation guard fires first
        vm.expectRevert(AutoCompound.NoActiveDelegation.selector);
        vm.prank(keeper);
        AutoCompound(user).compoundFor(99);

        // delegation record but validator not registered (mock-only edge) →
        // the guard passes and the precompile's own revert propagates
        staking.setDelegator(99, user, 5e18, 0);
        vm.expectRevert(MockStaking.UnknownValidator.selector);
        vm.prank(keeper);
        AutoCompound(user).compoundFor(99);
    }

    function test_compoundFor_revertsWhenPrecompileReverts() public {
        enableAsUser();
        staking.setCompoundBehavior(true, false);

        vm.expectRevert(); // the precompile's revert propagates as-is
        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);
    }

    function test_compoundFor_revertsWhenPrecompileReturnsFalse() public {
        enableAsUser();
        staking.setCompoundBehavior(false, true);

        vm.expectRevert(AutoCompound.CompoundFailed.selector);
        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);
    }

    // ── INV-1: no value can ever leave the EOA ────────────────────────────────

    function test_noEthCanLeaveTheEOA() public {
        uint256 keeperBefore = keeper.balance;
        uint256 precompileBefore = impl.STAKING_PRECOMPILE().balance;

        enableAsUser();
        vm.prank(user);
        AutoCompound(user).setValidatorExcluded(2, true);

        // keeper compounds with rewards present
        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);

        assertEq(user.balance, 100e18, "user balance unchanged");
        assertEq(keeper.balance, keeperBefore, "keeper balance unchanged");
        assertEq(impl.STAKING_PRECOMPILE().balance, precompileBefore, "precompile balance unchanged");
    }

    function testFuzz_compoundFor_neverMovesValueOut(uint64 validatorId) public {
        uint256 before = user.balance;
        enableAsUser();

        if (validatorId == VALIDATOR) {
            vm.prank(keeper);
            AutoCompound(user).compoundFor(validatorId);
        } else {
            vm.expectRevert();
            vm.prank(keeper);
            AutoCompound(user).compoundFor(validatorId);
        }

        assertEq(user.balance, before, "no value may leave the EOA");
        assertEq(impl.STAKING_PRECOMPILE().balance, 0);
    }

    // ── INV-1a: plain ETH deposits keep working while delegated ──────────────

    function test_receive_acceptsPlainTransfers() public {
        uint256 before = user.balance;

        // a plain transfer (empty calldata) hits receive() and lands in the EOA
        (bool ok,) = payable(user).call{value: 1e18}("");
        assertTrue(ok, "plain transfer to a delegated EOA must succeed");
        assertEq(user.balance, before + 1e18, "deposit credited");

        // still: nothing can leave through the delegated code
        enableAsUser();
        staking.setDelegator(VALIDATOR, user, 10e18, 2e18);
        vm.prank(keeper);
        AutoCompound(user).compoundFor(VALIDATOR);
        assertEq(user.balance, before + 1e18, "balance unchanged by compounding");
        assertEq(impl.STAKING_PRECOMPILE().balance, 0, "no value reaches the precompile");
    }

    function test_unknownCalldataStillRejects() public {
        // no fallback: calldata that matches no function still reverts
        vm.expectRevert();
        (bool ok,) = user.call(hex"deadbeef");
        ok;
    }

    // ── value rejection ───────────────────────────────────────────────────────

    function test_nonpayableFunctionsRejectValue() public {
        enableAsUser();

        // low-level calls bypass Solidity's type system; the generated dispatcher
        // must reject value on every nonpayable function
        vm.expectRevert();
        vm.prank(keeper);
        (bool ok1,) = user.call{value: 1}(abi.encodeCall(AutoCompound.compoundFor, (VALIDATOR)));
        ok1;

        vm.expectRevert();
        vm.prank(user);
        (bool ok2,) = user.call{value: 1}(abi.encodeCall(AutoCompound.setAutoCompoundEnabled, (false)));
        ok2;

        vm.expectRevert();
        vm.prank(user);
        (bool ok3,) = user.call{value: 1}(abi.encodeCall(AutoCompound.setValidatorExcluded, (VALIDATOR, true)));
        ok3;

        vm.expectRevert();
        vm.prank(user);
        (bool ok4,) = user.call{value: 1}(abi.encodeCall(AutoCompound.setRestakeInterval, (300)));
        ok4;

        vm.expectRevert();
        vm.prank(user);
        (bool ok5,) = user.call{value: 1}(abi.encodeCall(AutoCompound.configure, (true, 300)));
        ok5;
    }

    // ── the precompile rejects STATICCALL; AutoCompound must use CALL ──────────

    function test_precompileReadsRejectStaticcall() public {
        // sanity: the mock's static-context probe works…
        (bool ok, bytes memory ret) = impl.STAKING_PRECOMPILE().staticcall(
            abi.encodeCall(IMonadStaking.getDelegator, (VALIDATOR, user))
        );
        assertFalse(ok, "staticcall to precompile reads must revert");
        assertEq(ret.length, 0);

        // …and compoundFor (which reads getDelegator internally) succeeds —
        // i.e. AutoCompound calls the precompile with a plain CALL
        enableAsUser();
        vm.prank(keeper);
        assertTrue(AutoCompound(user).compoundFor(VALIDATOR));
    }

    // ── revocation (INV-4) ─────────────────────────────────────────────────────

    function test_revocation_clearsCodeAndStoragePersistsAcrossReattach() public {
        enableAsUser();
        vm.prank(user);
        AutoCompound(user).setValidatorExcluded(2, true);

        // revoke: clear the delegation (empty-designator authorization)
        vm.signAndAttachDelegation(address(0), userKey);

        // with no code, calls to the EOA execute nothing — the precompile is
        // never reached and state cannot change. Low-level call: solc 0.8.30's
        // typed-call EXTCODESIZE check would reject the codeless EOA outright,
        // but real keepers call through viem (no such check) — a no-op.
        staking.setCompoundBehavior(false, false);
        vm.prank(keeper);
        (bool noCodeOk,) = user.call(abi.encodeCall(AutoCompound.compoundFor, (VALIDATOR)));
        assertTrue(noCodeOk, "call to a codeless EOA succeeds as a no-op");
        assertEq(staking.lastCompoundSender(), address(0), "no code, no compound");
        (uint256 stake,,,,,,) = staking.getDelegator(VALIDATOR, user);
        assertEq(stake, 10e18, "stake untouched after revocation");

        // re-attach: storage persists (it lives in the EOA's storage), config intact
        vm.signAndAttachDelegation(address(impl), userKey);
        assertTrue(AutoCompound(user).autoCompoundEnabled());
        assertTrue(AutoCompound(user).validatorExcluded(2));
        vm.prank(keeper);
        assertTrue(AutoCompound(user).compoundFor(VALIDATOR));
        (stake,,,,,,) = staking.getDelegator(VALIDATOR, user);
        assertEq(stake, 12e18);
    }
}
