// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {IERC1967} from "@openzeppelin/contracts/interfaces/IERC1967.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {Minter} from "../src/Minter.sol";
import {IdoToken} from "../src/token/IdoToken.sol";
import {MODE_FAUCET, MODE_MINTER, IMinter} from "../src/interfaces/IMinter.sol";
import {TwoStepAdmin} from "../src/base/TwoStepAdmin.sol";
import {NotAdmin, NotPendingAdmin, RotationExpired, ZeroAddress} from "../src/base/Errors.sol";
import {MinterV2Mock} from "./mocks/MinterV2Mock.sol";

contract MinterTest is Test {
    address admin = makeAddr("admin");
    address creator = makeAddr("creator"); // on the global creator whitelist
    address outsider = makeAddr("outsider");
    address minterWhitelisted = makeAddr("minter"); // on the token minter whitelist
    address user = makeAddr("user");
    address alice = makeAddr("alice");

    IdoToken tokenImpl;
    Minter implementation;
    Minter minter; // proxy

    function setUp() public {
        tokenImpl = new IdoToken();
        implementation = new Minter();
        minter = Minter(
            address(
                new ERC1967Proxy(
                    address(implementation),
                    abi.encodeCall(
                        Minter.initialize, (admin, true, _arr(creator), address(tokenImpl))
                    )
                )
            )
        );
    }

    function _arr(address a) internal pure returns (address[] memory r) {
        r = new address[](1);
        r[0] = a;
    }

    function _createMinterToken(string memory name, string memory symbol)
        internal
        returns (address token)
    {
        vm.prank(creator);
        token = minter.createToken(
            name, symbol, MODE_MINTER, _arr(minterWhitelisted), 0, 0, 1_000_000e6
        );
    }

    function _createFaucetToken(string memory name, string memory symbol)
        internal
        returns (address token)
    {
        vm.prank(creator);
        token = minter.createToken(
            name, symbol, MODE_FAUCET, new address[](0), 1000e6, 100, 1_000_000e6
        );
    }

    // === init ===

    function test_Initialize() public view {
        assertEq(minter.rotationState().admin, admin);
        assertEq(minter.rotationState().pendingAdmin, address(0));
        assertEq(minter.rotationState().rotationExpirationDate, 0);

        IMinter.GlobalConfig memory config = minter.config();
        assertTrue(config.whitelistEnabled);
        assertFalse(config.paused);
        assertEq(config.whitelist.length, 1);
        assertEq(config.whitelist[0], creator);

        assertEq(minter.tokenImplementation(), address(tokenImpl));
        assertEq(minter.version(), "1.0.0");
    }

    function test_InitializeEmitsConfigUpdated() public {
        vm.expectEmit();
        emit IERC1967.Upgraded(address(implementation)); // from the proxy constructor
        vm.expectEmit();
        emit IMinter.ConfigUpdated(admin, address(0), 0, _arr(creator), false);

        new ERC1967Proxy(
            address(implementation),
            abi.encodeCall(Minter.initialize, (admin, true, _arr(creator), address(tokenImpl)))
        );
    }

    function test_RevertWhen_InitializedTwice() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        minter.initialize(admin, true, _arr(creator), address(tokenImpl));
    }

    function test_RevertWhen_ImplementationInitialized() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(admin, true, _arr(creator), address(tokenImpl));
    }

    function test_RevertWhen_InitWithZeroAdmin() public {
        Minter impl = new Minter();
        vm.expectRevert(ZeroAddress.selector);
        new ERC1967Proxy(
            address(impl),
            abi.encodeCall(Minter.initialize, (address(0), true, _arr(creator), address(tokenImpl)))
        );
    }

    function test_RevertWhen_InitWithZeroTokenImplementation() public {
        Minter impl = new Minter();
        vm.expectRevert(IMinter.InvalidConfig.selector);
        new ERC1967Proxy(
            address(impl),
            abi.encodeCall(Minter.initialize, (admin, true, _arr(creator), address(0)))
        );
    }

    // === create_token ===

    function test_CreateToken() public {
        address expected = vm.computeCreate2Address(
            keccak256(abi.encode(creator, "Gold", "GLD")),
            keccak256(
                abi.encodePacked(
                    hex"3d602d80600a3d3981f3363d3d373d3d3d363d73",
                    address(tokenImpl),
                    hex"5af43d82803e903d91602b57fd5bf3"
                )
            ),
            address(minter)
        );

        vm.expectEmit(address(minter));
        emit IMinter.TokenCreated(expected, creator, "Gold", "GLD", 1_000_000e6, MODE_MINTER);

        vm.prank(creator);
        address token = minter.createToken(
            "Gold", "GLD", MODE_MINTER, _arr(minterWhitelisted), 0, 0, 1_000_000e6
        );

        assertEq(token, expected); // deterministic per (creator, name, symbol)
        assertEq(_getCloneImpl(token), address(tokenImpl));

        IdoToken t = IdoToken(token);
        assertEq(t.name(), "Gold");
        assertEq(t.symbol(), "GLD");
        assertEq(t.decimals(), 6);
        assertEq(t.minter(), address(minter));
        assertEq(t.maxSupply(), 1_000_000e6);

        IMinter.TokenConfig memory c = minter.tokenConfig(token);
        assertEq(c.owner, creator);
        assertEq(c.mode, MODE_MINTER);
        assertFalse(c.isImmutable);
        assertTrue(c.initialized);
        assertEq(c.minterWhitelist.length, 1);
        assertEq(c.minterWhitelist[0], minterWhitelisted);
        assertEq(minter.tokenOwner(token), creator);
    }

    function test_RevertWhen_CreateTokenNotWhitelisted() public {
        vm.prank(outsider);
        vm.expectRevert(IMinter.NotTokenCreator.selector);
        minter.createToken("Gold", "GLD", MODE_MINTER, new address[](0), 0, 0, 0);
    }

    function test_RevertWhen_CreateTokenWhitelistEmpty() public {
        // whitelistEnabled = true + [] = nobody can create tokens (Rust Some([]))
        vm.prank(admin);
        minter.updateConfig(
            IMinter.UpdateConfigParams({
                setWhitelist: true,
                whitelistEnabled: true,
                whitelist: new address[](0),
                setPaused: false,
                paused: false
            })
        );

        vm.prank(creator);
        vm.expectRevert(IMinter.NotTokenCreator.selector);
        minter.createToken("Gold", "GLD", MODE_MINTER, new address[](0), 0, 0, 0);
    }

    function test_CreateTokenPermissionless() public {
        vm.prank(admin);
        minter.updateConfig(
            IMinter.UpdateConfigParams({
                setWhitelist: true,
                whitelistEnabled: false,
                whitelist: new address[](0),
                setPaused: false,
                paused: false
            })
        );

        vm.prank(outsider);
        address token = minter.createToken("Gold", "GLD", MODE_MINTER, new address[](0), 0, 0, 0);
        assertEq(minter.tokenOwner(token), outsider);
    }

    function test_RevertWhen_CreateTokenEmptyMetadata() public {
        vm.prank(creator);
        vm.expectRevert(IMinter.EmptyMetadata.selector);
        minter.createToken("", "GLD", MODE_MINTER, new address[](0), 0, 0, 0);

        vm.prank(creator);
        vm.expectRevert(IMinter.EmptyMetadata.selector);
        minter.createToken("Gold", "", MODE_MINTER, new address[](0), 0, 0, 0);
    }

    function test_RevertWhen_CreateTokenInvalidMode() public {
        vm.prank(creator);
        vm.expectRevert(IMinter.InvalidMode.selector);
        minter.createToken("Gold", "GLD", 0, new address[](0), 0, 0, 0);

        vm.prank(creator);
        vm.expectRevert(IMinter.InvalidMode.selector);
        minter.createToken("Gold", "GLD", MODE_FAUCET, new address[](0), 0, 100, 0);

        vm.prank(creator);
        vm.expectRevert(IMinter.InvalidMode.selector);
        minter.createToken("Gold", "GLD", MODE_FAUCET, new address[](0), 1000e6, 0, 0);
    }

    function test_RevertWhen_CreateTokenTwice() public {
        _createMinterToken("Gold", "GLD");

        vm.prank(creator);
        vm.expectRevert(IMinter.TokenAlreadyExists.selector);
        minter.createToken("Gold", "GLD", MODE_MINTER, _arr(minterWhitelisted), 0, 0, 0);
    }

    function test_RevertWhen_CreateTokenPaused() public {
        vm.prank(admin);
        minter.updateConfig(
            IMinter.UpdateConfigParams({
                setWhitelist: false,
                whitelistEnabled: false,
                whitelist: new address[](0),
                setPaused: true,
                paused: true
            })
        );

        vm.prank(creator);
        vm.expectRevert(IMinter.Paused.selector);
        minter.createToken("Gold", "GLD", MODE_MINTER, new address[](0), 0, 0, 0);
    }

    // === update_config ===

    function test_UpdateConfig() public {
        address[] memory newWhitelist = _arr(alice);

        vm.expectEmit(address(minter));
        emit IMinter.ConfigUpdated(admin, address(0), 0, newWhitelist, true);

        vm.prank(admin);
        minter.updateConfig(
            IMinter.UpdateConfigParams({
                setWhitelist: true,
                whitelistEnabled: true,
                whitelist: newWhitelist,
                setPaused: true,
                paused: true
            })
        );

        IMinter.GlobalConfig memory config = minter.config();
        assertTrue(config.whitelistEnabled);
        assertTrue(config.paused);
        assertEq(config.whitelist.length, 1);
        assertEq(config.whitelist[0], alice);

        // paused guards first (whenNotPaused runs before the whitelist check)
        vm.prank(creator);
        vm.expectRevert(IMinter.Paused.selector);
        minter.createToken("Gold", "GLD", MODE_MINTER, new address[](0), 0, 0, 0);

        // after unpausing, the new whitelist is in effect, the old one is locked out
        vm.prank(admin);
        minter.updateConfig(
            IMinter.UpdateConfigParams({
                setWhitelist: false,
                whitelistEnabled: false,
                whitelist: new address[](0),
                setPaused: true,
                paused: false
            })
        );
        vm.prank(creator);
        vm.expectRevert(IMinter.NotTokenCreator.selector);
        minter.createToken("Gold", "GLD", MODE_MINTER, new address[](0), 0, 0, 0);

        vm.prank(alice);
        minter.createToken("Gold", "GLD", MODE_MINTER, new address[](0), 0, 0, 0);
    }

    function test_RevertWhen_UpdateConfigEmpty() public {
        vm.prank(admin);
        vm.expectRevert(IMinter.InvalidConfig.selector);
        minter.updateConfig(
            IMinter.UpdateConfigParams({
                setWhitelist: false,
                whitelistEnabled: false,
                whitelist: new address[](0),
                setPaused: false,
                paused: false
            })
        );
    }

    function testFuzz_RevertWhen_UpdateConfigNotAdmin(address sender) public {
        vm.assume(sender != admin);

        vm.prank(sender);
        vm.expectRevert(NotAdmin.selector);
        minter.updateConfig(
            IMinter.UpdateConfigParams({
                setWhitelist: false,
                whitelistEnabled: false,
                whitelist: new address[](0),
                setPaused: true,
                paused: true
            })
        );
    }

    // === set_token_implementation ===

    function test_SetTokenImplementation() public {
        address oldToken = _createMinterToken("Old", "OLD");

        IdoToken newImpl = new IdoToken();
        vm.prank(admin);
        minter.setTokenImplementation(address(newImpl));
        assertEq(minter.tokenImplementation(), address(newImpl));

        // new clones use the new implementation, existing clones keep the old one
        address newToken = _createMinterToken("New", "NEW");
        assertEq(_getCloneImpl(newToken), address(newImpl));
        assertEq(_getCloneImpl(oldToken), address(tokenImpl));
    }

    function test_RevertWhen_SetTokenImplementationNoCode() public {
        vm.prank(admin);
        vm.expectRevert(IMinter.InvalidConfig.selector);
        minter.setTokenImplementation(address(0));

        vm.prank(admin);
        vm.expectRevert(IMinter.InvalidConfig.selector);
        minter.setTokenImplementation(alice); // EOA has no code
    }

    // === mint ===

    function test_Mint() public {
        address token = _createMinterToken("Gold", "GLD");

        vm.expectEmit(address(minter));
        emit IMinter.Minted(token, minterWhitelisted, user, 100e6);

        vm.prank(minterWhitelisted);
        minter.mint(token, 100e6, user);

        assertEq(IdoToken(token).balanceOf(user), 100e6);
        assertEq(IdoToken(token).totalSupply(), 100e6);
        assertTrue(minter.tokenConfig(token).isImmutable); // frozen on the 1st mint
    }

    function test_MintRecipientZeroIsSender() public {
        address token = _createMinterToken("Gold", "GLD");

        vm.prank(minterWhitelisted);
        minter.mint(token, 100e6, address(0));

        assertEq(IdoToken(token).balanceOf(minterWhitelisted), 100e6);
    }

    function test_RevertWhen_MintExceedsMaxSupply() public {
        address token = _createMinterToken("Gold", "GLD"); // cap 1_000_000e6

        vm.startPrank(minterWhitelisted);
        minter.mint(token, 999_999e6, user);
        vm.expectRevert(IdoToken.MaxSupplyExceeded.selector);
        minter.mint(token, 2e6, user);
        vm.stopPrank();
    }

    function testFuzz_RevertWhen_MintNotWhitelisted(address sender) public {
        vm.assume(sender != minterWhitelisted);
        address token = _createMinterToken("Gold", "GLD");

        vm.prank(sender);
        vm.expectRevert(IMinter.NotMinter.selector);
        minter.mint(token, 100e6, user);
    }

    function test_RevertWhen_MintFaucetMode() public {
        address token = _createFaucetToken("Drip", "DRP");

        vm.prank(minterWhitelisted);
        vm.expectRevert(IMinter.InvalidMode.selector);
        minter.mint(token, 100e6, user);
    }

    function test_RevertWhen_MintUnknownToken() public {
        vm.prank(minterWhitelisted);
        vm.expectRevert(IMinter.UnknownToken.selector);
        minter.mint(address(0x1234), 100e6, user);
    }

    function test_RevertWhen_MintZeroAmount() public {
        address token = _createMinterToken("Gold", "GLD");

        vm.prank(minterWhitelisted);
        vm.expectRevert(IMinter.ZeroAmount.selector);
        minter.mint(token, 0, user);
    }

    function test_RevertWhen_MintPaused() public {
        address token = _createMinterToken("Gold", "GLD");
        _pause();

        vm.prank(minterWhitelisted);
        vm.expectRevert(IMinter.Paused.selector);
        minter.mint(token, 100e6, user);
    }

    // === claim ===

    function test_Claim() public {
        address token = _createFaucetToken("Drip", "DRP");
        vm.warp(1_700_000_000);

        vm.expectEmit(address(minter));
        emit IMinter.FaucetClaimed(token, user, 1000e6);

        vm.prank(user);
        minter.claim(token, address(0));

        assertEq(IdoToken(token).balanceOf(user), 1000e6);
        assertEq(minter.lastMintDate(user, token), 1_700_000_000);
        assertTrue(minter.tokenConfig(token).isImmutable); // frozen on the 1st mint
    }

    function test_RevertWhen_ClaimCooldown() public {
        address token = _createFaucetToken("Drip", "DRP"); // cooldown 100s
        vm.warp(1_700_000_000);

        vm.startPrank(user);
        minter.claim(token, address(0));

        vm.expectRevert(IMinter.FaucetCooldown.selector);
        minter.claim(token, address(0));

        vm.warp(1_700_000_000 + 100); // exactly one cooldown later
        minter.claim(token, address(0));
        vm.stopPrank();

        assertEq(IdoToken(token).balanceOf(user), 2 * 1000e6);
    }

    function test_ClaimRecipient() public {
        address token = _createFaucetToken("Drip", "DRP");
        vm.warp(1_700_000_000); // the spec's check is now >= lastMintDate + cooldown (0 + 100)

        vm.prank(user);
        minter.claim(token, alice);

        assertEq(IdoToken(token).balanceOf(alice), 1000e6);
        assertEq(IdoToken(token).balanceOf(user), 0);
        assertEq(minter.lastMintDate(user, token), block.timestamp); // cooldown per claimant
    }

    function test_RevertWhen_ClaimMinterMode() public {
        address token = _createMinterToken("Gold", "GLD");

        vm.prank(user);
        vm.expectRevert(IMinter.InvalidMode.selector);
        minter.claim(token, address(0));
    }

    function test_RevertWhen_ClaimUnknownToken() public {
        vm.prank(user);
        vm.expectRevert(IMinter.UnknownToken.selector);
        minter.claim(address(0x1234), address(0));
    }

    function test_RevertWhen_ClaimPaused() public {
        address token = _createFaucetToken("Drip", "DRP");
        _pause();

        vm.prank(user);
        vm.expectRevert(IMinter.Paused.selector);
        minter.claim(token, address(0));
    }

    // === update_token_config ===

    function test_UpdateTokenConfig() public {
        address token = _createMinterToken("Gold", "GLD"); // cap 1_000_000e6

        vm.expectEmit(address(minter));
        emit IMinter.TokenConfigUpdated(token);

        vm.prank(creator);
        minter.updateTokenConfig(
            token,
            IMinter.TokenConfigUpdateParams({
                setOwner: true,
                owner: alice,
                setMode: true,
                mode: MODE_FAUCET,
                minterWhitelist: new address[](0),
                claimableAmount: 500e6,
                claimCooldown: 60,
                setMaxSupply: true,
                maxSupply: 2_000_000e6
            })
        );

        IMinter.TokenConfig memory c = minter.tokenConfig(token);
        assertEq(c.owner, alice);
        assertEq(c.mode, MODE_FAUCET);
        assertEq(c.claimableAmount, 500e6);
        assertEq(c.claimCooldown, 60);
        assertEq(IdoToken(token).maxSupply(), 2_000_000e6);

        // the new owner can update the config
        vm.prank(alice);
        minter.updateTokenConfig(
            token,
            IMinter.TokenConfigUpdateParams({
                setOwner: true,
                owner: creator,
                setMode: false,
                mode: 0,
                minterWhitelist: new address[](0),
                claimableAmount: 0,
                claimCooldown: 0,
                setMaxSupply: false,
                maxSupply: 0
            })
        );
        assertEq(minter.tokenOwner(token), creator);
    }

    function test_RevertWhen_UpdateTokenConfigNotOwner() public {
        address token = _createMinterToken("Gold", "GLD");

        vm.prank(outsider);
        vm.expectRevert(IMinter.NotTokenOwner.selector);
        minter.updateTokenConfig(
            token,
            IMinter.TokenConfigUpdateParams({
                setOwner: true,
                owner: outsider,
                setMode: false,
                mode: 0,
                minterWhitelist: new address[](0),
                claimableAmount: 0,
                claimCooldown: 0,
                setMaxSupply: false,
                maxSupply: 0
            })
        );
    }

    function test_RevertWhen_UpdateTokenConfigUnknown() public {
        vm.prank(creator);
        vm.expectRevert(IMinter.UnknownToken.selector);
        minter.updateTokenConfig(
            address(0x1234),
            IMinter.TokenConfigUpdateParams({
                setOwner: false,
                owner: address(0),
                setMode: false,
                mode: 0,
                minterWhitelist: new address[](0),
                claimableAmount: 0,
                claimCooldown: 0,
                setMaxSupply: true,
                maxSupply: 1
            })
        );
    }

    function test_RevertWhen_UpdateTokenConfigOwnerZero() public {
        address token = _createMinterToken("Gold", "GLD");

        vm.prank(creator);
        vm.expectRevert(ZeroAddress.selector);
        minter.updateTokenConfig(
            token,
            IMinter.TokenConfigUpdateParams({
                setOwner: true,
                owner: address(0),
                setMode: false,
                mode: 0,
                minterWhitelist: new address[](0),
                claimableAmount: 0,
                claimCooldown: 0,
                setMaxSupply: false,
                maxSupply: 0
            })
        );
    }

    function test_RevertWhen_UpdateTokenConfigImmutableAfterMint() public {
        address token = _createMinterToken("Gold", "GLD");

        vm.prank(minterWhitelisted);
        minter.mint(token, 100e6, user);

        // the minter rejects config updates…
        vm.prank(creator);
        vm.expectRevert(IMinter.TokenConfigImmutable.selector);
        minter.updateTokenConfig(
            token,
            IMinter.TokenConfigUpdateParams({
                setOwner: false,
                owner: address(0),
                setMode: false,
                mode: 0,
                minterWhitelist: new address[](0),
                claimableAmount: 0,
                claimCooldown: 0,
                setMaxSupply: true,
                maxSupply: 1
            })
        );

        // …and so does the token itself (maxSupply is immutable after the 1st mint)
        vm.prank(address(minter));
        vm.expectRevert(IdoToken.ImmutableAfterFirstMint.selector);
        IdoToken(token).setMaxSupply(1);
    }

    function test_RevertWhen_UpdateTokenConfigPaused() public {
        address token = _createMinterToken("Gold", "GLD");
        _pause();

        vm.prank(creator);
        vm.expectRevert(IMinter.Paused.selector);
        minter.updateTokenConfig(
            token,
            IMinter.TokenConfigUpdateParams({
                setOwner: false,
                owner: address(0),
                setMode: false,
                mode: 0,
                minterWhitelist: new address[](0),
                claimableAmount: 0,
                claimCooldown: 0,
                setMaxSupply: false,
                maxSupply: 0
            })
        );
    }

    // === admin rotation ===

    function test_TransferAdminTwoStep() public {
        vm.expectEmit(address(minter));
        emit IMinter.ConfigUpdated(
            admin, alice, uint64(block.timestamp) + 7 days, _arr(creator), false
        );

        vm.prank(admin);
        minter.transferAdminOwnership(alice);

        TwoStepAdmin.RotationState memory rs = minter.rotationState();
        assertEq(rs.admin, admin); // not yet
        assertEq(rs.pendingAdmin, alice);
        assertEq(rs.rotationExpirationDate, uint64(block.timestamp) + 7 days);

        vm.expectEmit(address(minter));
        emit IMinter.ConfigUpdated(alice, address(0), 0, _arr(creator), false);

        vm.prank(alice);
        minter.acceptAdminOwnership();

        rs = minter.rotationState();
        assertEq(rs.admin, alice);
        assertEq(rs.pendingAdmin, address(0));
        assertEq(rs.rotationExpirationDate, 0);
    }

    function test_RevertWhen_TransferAdminByNonAdmin() public {
        vm.prank(alice);
        vm.expectRevert(NotAdmin.selector);
        minter.transferAdminOwnership(alice);
    }

    function test_RevertWhen_TransferAdminToZero() public {
        vm.prank(admin);
        vm.expectRevert(ZeroAddress.selector);
        minter.transferAdminOwnership(address(0));
    }

    function test_RevertWhen_AcceptAdminByStranger() public {
        vm.prank(admin);
        minter.transferAdminOwnership(alice);

        vm.prank(outsider);
        vm.expectRevert(NotPendingAdmin.selector);
        minter.acceptAdminOwnership();
    }

    function test_RevertWhen_AcceptAdminExpired() public {
        vm.prank(admin);
        minter.transferAdminOwnership(alice);

        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(alice);
        vm.expectRevert(RotationExpired.selector);
        minter.acceptAdminOwnership();
    }

    // === upgrades ===

    function test_Upgrade() public {
        address token = _createMinterToken("Gold", "GLD");
        vm.prank(minterWhitelisted);
        minter.mint(token, 42e6, user);

        MinterV2Mock v2 = new MinterV2Mock();
        vm.expectEmit(address(minter));
        emit MinterV2Mock.MigratedToV2();

        vm.prank(admin);
        minter.upgradeToAndCall(address(v2), abi.encodeCall(MinterV2Mock.initializeV2, ()));

        assertEq(minter.version(), "2.0.0");
        // the reinitializer can't run twice
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        MinterV2Mock(address(minter)).initializeV2();
        bytes32 implSlot = vm.load(address(minter), ERC1967Utils.IMPLEMENTATION_SLOT);
        assertEq(address(uint160(uint256(implSlot))), address(v2));
        // state survives
        assertEq(minter.config().whitelist[0], creator);
        assertEq(minter.tokenConfig(token).owner, creator);
        assertEq(IdoToken(token).balanceOf(user), 42e6);
        // and the upgraded contract still mints
        vm.prank(minterWhitelisted);
        minter.mint(token, 1e6, user);
        assertEq(IdoToken(token).balanceOf(user), 43e6);
    }

    function testFuzz_RevertWhen_UpgradeNotAdmin(address sender) public {
        vm.assume(sender != admin);
        MinterV2Mock v2 = new MinterV2Mock();

        vm.prank(sender);
        vm.expectRevert(NotAdmin.selector);
        minter.upgradeToAndCall(address(v2), "");
    }

    // === helpers ===

    /// The implementation address an EIP-1167 clone points to (it sits at offset 10 of the
    /// runtime code: 363d3d373d3d3d363d73 <impl> 5af43d82803e903d91602b57fd5bf3).
    function _getCloneImpl(address token) internal view returns (address impl) {
        bytes memory code = token.code;
        assembly {
            impl := shr(96, mload(add(code, 0x2a))) // 0x20 length prefix + 10
        }
    }

    function _pause() internal {
        vm.prank(admin);
        minter.updateConfig(
            IMinter.UpdateConfigParams({
                setWhitelist: false,
                whitelistEnabled: false,
                whitelist: new address[](0),
                setPaused: true,
                paused: true
            })
        );
    }
}
