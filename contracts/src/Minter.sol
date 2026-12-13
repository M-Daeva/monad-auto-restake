// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IdoToken} from "./token/IdoToken.sol";
import {TwoStepAdmin} from "./base/TwoStepAdmin.sol";
import {ZeroAddress} from "./base/Errors.sol";
import {MODE_FAUCET, MODE_MINTER, IMinter} from "./interfaces/IMinter.sol";

/// @title Minter — ERC20 factory (Rust: `minter` module)
/// @notice Creates 6-decimal ERC20 tokens (each an EIP-1167 clone of the IdoToken
/// template deployed via CREATE2) and mints them in two modes:
/// - Minter mode (used for IDOs): only whitelisted minters (the vesting contract) can mint;
/// - Faucet mode: anyone can claim a fixed amount per cooldown period.
/// Burning is handled by the token itself (IdoToken.burn / burnFrom).
/// Deployed behind an ERC1967 proxy (UUPS): only the admin can upgrade.
/// Admin rotation is two-step with a 7-day proposal window (TwoStepAdmin, D12).
/// @custom:oz-upgrades
contract Minter is IMinter, TwoStepAdmin, Initializable, UUPSUpgradeable {
    /// @custom:storage-location erc7201:ido.minter.storage.v1
    struct MinterStorage {
        GlobalConfig config;
        mapping(address token => TokenConfig) tokenConfigs;
        mapping(address user => mapping(address token => uint64)) lastMintDate;
        address tokenImplementation;
    }

    // keccak256(abi.encode(uint256(keccak256("ido.minter.storage.v1")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION =
        0x655c44d03618da824f14102dd7b94ffc98b6abb8310a79169ac4e3b4585b8800;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation itself can never be initialized / taken over
        _disableInitializers();
    }

    /// Called atomically by the proxy constructor, so it can't be front-run.
    /// `initialAdmin` is explicit (docs 02 §3); `tokenImplementation` is the IdoToken
    /// template the clones point to.
    function initialize(
        address initialAdmin,
        bool whitelistEnabled,
        address[] calldata whitelist,
        address tokenImplementation_
    ) external initializer {
        if (tokenImplementation_.code.length == 0) {
            revert InvalidConfig();
        }
        _setInitialAdmin(initialAdmin); // reverts ZeroAddress on address(0)

        MinterStorage storage $ = _getStorage();
        $.config.whitelistEnabled = whitelistEnabled;
        $.config.whitelist = whitelist;
        $.tokenImplementation = tokenImplementation_;

        _configChanged(); // D-docs-1: genesis ConfigUpdated for the indexer
    }

    modifier whenNotPaused() {
        if (_getStorage().config.paused) revert Paused();
        _;
    }

    // === admin ===

    /// @inheritdoc IMinter
    function updateConfig(UpdateConfigParams calldata params) external onlyAdmin {
        MinterStorage storage $ = _getStorage();
        bool isUpdated;

        if (params.setWhitelist) {
            $.config.whitelistEnabled = params.whitelistEnabled;
            $.config.whitelist = params.whitelist;
            isUpdated = true;
        }
        if (params.setPaused) {
            $.config.paused = params.paused;
            isUpdated = true;
        }

        // don't allow empty calls
        if (!isUpdated) revert InvalidConfig();
        _configChanged();
    }

    /// @inheritdoc IMinter
    function setTokenImplementation(address newImplementation) external onlyAdmin {
        if (newImplementation.code.length == 0) revert InvalidConfig();
        _getStorage().tokenImplementation = newImplementation;
    }

    // === token creator ===

    /// @inheritdoc IMinter
    function createToken(
        string calldata name,
        string calldata symbol,
        uint8 mode,
        address[] calldata minterWhitelist,
        uint64 claimableAmount,
        uint64 claimCooldown,
        uint256 maxSupply
    ) external whenNotPaused returns (address token) {
        if (bytes(name).length == 0 || bytes(symbol).length == 0) {
            revert EmptyMetadata();
        }
        {
            MinterStorage storage $ = _getStorage();
            if ($.config.whitelistEnabled && !_isInArray($.config.whitelist, msg.sender)) {
                revert NotTokenCreator();
            }
        }
        _validateMode(mode, claimableAmount, claimCooldown);

        // Deterministic address: CREATE2 salt = keccak256(creator, name, symbol) (docs 05
        // §6), so the same tuple gives the same token address on both chains — recreating
        // it reverts with TokenAlreadyExists.
        token = _deployToken(keccak256(abi.encode(msg.sender, name, symbol)));
        IdoToken(token).initialize(name, symbol, address(this), maxSupply);
        _storeTokenConfig(token, msg.sender, mode, minterWhitelist, claimableAmount, claimCooldown);

        emit TokenCreated(token, msg.sender, name, symbol, maxSupply, mode);
    }

    /// @inheritdoc IMinter
    function updateTokenConfig(address token, TokenConfigUpdateParams calldata params)
        external
        whenNotPaused
    {
        MinterStorage storage $ = _getStorage();
        TokenConfig storage c = $.tokenConfigs[token];
        if (!c.initialized) revert UnknownToken();
        if (msg.sender != c.owner) revert NotTokenOwner();
        if (c.isImmutable) revert TokenConfigImmutable();

        if (params.setOwner) {
            if (params.owner == address(0)) revert ZeroAddress();
            c.owner = params.owner;
        }
        if (params.setMode) {
            _validateMode(params.mode, params.claimableAmount, params.claimCooldown);
            c.mode = params.mode;
            c.claimableAmount = params.claimableAmount;
            c.claimCooldown = params.claimCooldown;
            c.minterWhitelist = params.minterWhitelist;
        }
        if (params.setMaxSupply) {
            IdoToken(token).setMaxSupply(params.maxSupply);
        }
        emit TokenConfigUpdated(token);
    }

    // === minters (Minter mode) ===

    /// @inheritdoc IMinter
    function mint(address token, uint256 amount, address recipient) external whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        MinterStorage storage $ = _getStorage();
        TokenConfig storage c = $.tokenConfigs[token];
        if (!c.initialized) revert UnknownToken();
        if (c.mode != MODE_MINTER) revert InvalidMode();
        if (!_isInArray(c.minterWhitelist, msg.sender)) revert NotMinter();

        address to = recipient == address(0) ? msg.sender : recipient;
        if (!c.isImmutable) c.isImmutable = true; // the config freezes on the 1st mint
        IdoToken(token).mint(to, amount);
        emit Minted(token, msg.sender, to, amount);
    }

    // === faucet users (Faucet mode) ===

    /// @inheritdoc IMinter
    function claim(address token, address recipient) external whenNotPaused {
        MinterStorage storage $ = _getStorage();
        TokenConfig storage c = $.tokenConfigs[token];
        if (!c.initialized) revert UnknownToken();
        if (c.mode != MODE_FAUCET) revert InvalidMode();

        if (block.timestamp < uint256($.lastMintDate[msg.sender][token]) + c.claimCooldown) {
            revert FaucetCooldown();
        }

        address to = recipient == address(0) ? msg.sender : recipient;
        $.lastMintDate[msg.sender][token] = uint64(block.timestamp);
        if (!c.isImmutable) c.isImmutable = true; // the config freezes on the 1st mint
        IdoToken(token).mint(to, c.claimableAmount);
        emit FaucetClaimed(token, msg.sender, c.claimableAmount);
    }

    // === queries ===

    /// @inheritdoc IMinter
    function config() external view returns (GlobalConfig memory) {
        return _getStorage().config;
    }

    /// @inheritdoc IMinter
    function tokenConfig(address token) external view returns (TokenConfig memory) {
        return _getStorage().tokenConfigs[token];
    }

    /// @inheritdoc IMinter
    function tokenOwner(address token) external view returns (address) {
        return _getStorage().tokenConfigs[token].owner;
    }

    /// @inheritdoc IMinter
    function tokenImplementation() external view returns (address) {
        return _getStorage().tokenImplementation;
    }

    /// @inheritdoc IMinter
    function lastMintDate(address user, address token) external view returns (uint64) {
        return _getStorage().lastMintDate[user][token];
    }

    function version() external pure virtual returns (string memory) {
        return "1.0.0";
    }

    // === internal ===

    function _authorizeUpgrade(address) internal override onlyAdmin {}

    function _configChanged() internal override {
        TwoStepAdmin.RotationState memory rs = _rotationState();
        emit ConfigUpdated(
            rs.admin,
            rs.pendingAdmin,
            rs.rotationExpirationDate,
            _getStorage().config.whitelist,
            _getStorage().config.paused
        );
    }

    /// @dev Rust: match on the mode enum — MINTER allows an empty whitelist (nobody can
    /// mint); FAUCET requires positive claimableAmount and claimCooldown.
    function _validateMode(uint8 mode, uint64 claimableAmount, uint64 claimCooldown) private pure {
        if (mode == MODE_MINTER) {
            // the minter whitelist may be empty (nobody can mint)
        } else if (mode == MODE_FAUCET) {
            if (claimableAmount == 0 || claimCooldown == 0) revert InvalidMode();
        } else {
            revert InvalidMode();
        }
    }

    function _isInArray(address[] storage arr, address value) private view returns (bool) {
        for (uint256 i = 0; i < arr.length; i++) {
            if (arr[i] == value) {
                return true;
            }
        }
        return false;
    }

    /// @dev Kept out of createToken to keep its stack frame small (7 calldata params).
    function _storeTokenConfig(
        address token,
        address owner,
        uint8 mode,
        address[] calldata minterWhitelist,
        uint64 claimableAmount,
        uint64 claimCooldown
    ) private {
        TokenConfig storage c = _getStorage().tokenConfigs[token];
        c.owner = owner;
        c.mode = mode;
        c.claimableAmount = claimableAmount;
        c.claimCooldown = claimCooldown;
        c.minterWhitelist = minterWhitelist;
        c.initialized = true;
    }

    /// @dev EIP-1167 minimal proxy clone via CREATE2.
    function _deployToken(bytes32 salt) private returns (address token) {
        bytes memory code = abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73",
            _getStorage().tokenImplementation,
            hex"5af43d82803e903d91602b57fd5bf3"
        );
        assembly {
            token := create2(0, add(code, 0x20), mload(code), salt)
        }
        if (token == address(0)) revert TokenAlreadyExists();
    }

    function _getStorage() private pure returns (MinterStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
