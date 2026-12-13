// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

// Public API of the Minter: types, events, errors and the interface other contracts
// compile against (the vesting uses `mint` + `tokenOwner`). Admin/rotation functions
// live in TwoStepAdmin, upgrade functions in OZ's UUPSUpgradeable.

// Minter mode: only whitelisted minters can mint (IDO flow: the vesting contract)
uint8 constant MODE_MINTER = 1;

// Faucet mode: anyone can claim `claimableAmount` per `claimCooldown`
uint8 constant MODE_FAUCET = 2;

interface IMinter {
    /// Rust: GlobalConfig { admin, whitelist: Option<Vec>, is_paused }.
    /// `whitelistEnabled == false` = permissionless token creation (Rust None);
    /// `whitelistEnabled == true` + empty list = nobody can create tokens (Rust Some([])).
    struct GlobalConfig {
        bool whitelistEnabled;
        bool paused;
        address[] whitelist; // who can create tokens (if enabled)
    }

    /// Rust: TokenConfig { owner, mode, is_immutable } + Mode::Minter(MinterOptions) /
    /// Mode::Faucet(FaucetOptions). The enum is flattened into `mode` + option fields.
    struct TokenConfig {
        address owner;
        uint8 mode; // MODE_MINTER | MODE_FAUCET
        bool isImmutable; // becomes true on the 1st mint
        uint64 claimableAmount; // MODE_FAUCET
        uint64 claimCooldown; // MODE_FAUCET, seconds
        bool initialized; // existence flag
        address[] minterWhitelist; // MODE_MINTER — who can mint
    }

    /// Optional fields: the `setX` flags tell which values to apply (docs 02 §7).
    struct UpdateConfigParams {
        bool setWhitelist;
        bool whitelistEnabled;
        address[] whitelist;
        bool setPaused;
        bool paused;
    }

    /// Rust: try_update_token_config(owner, mode, max_supply).
    struct TokenConfigUpdateParams {
        bool setOwner;
        address owner;
        bool setMode;
        uint8 mode;
        address[] minterWhitelist;
        uint64 claimableAmount;
        uint64 claimCooldown;
        bool setMaxSupply;
        uint256 maxSupply;
    }

    /// Full resulting config + rotation payload (docs 02 §9.1, D21); also emitted at the
    /// end of `initialize` (D-docs-1).
    event ConfigUpdated(
        address indexed admin,
        address pendingNewAdmin,
        uint64 rotationExpirationDate,
        address[] whitelist,
        bool isPaused
    );
    event TokenCreated(
        address indexed token,
        address indexed owner,
        string name,
        string symbol,
        uint256 maxSupply,
        uint8 mode
    );
    event TokenConfigUpdated(address indexed token);
    event Minted(address indexed token, address indexed minter, address indexed to, uint256 amount);
    event FaucetClaimed(address indexed token, address indexed user, uint256 amount);

    error Paused();
    error InvalidConfig();
    error InvalidMode();
    error NotTokenCreator();
    error TokenAlreadyExists();
    error UnknownToken();
    error NotTokenOwner();
    error TokenConfigImmutable();
    error NotMinter();
    error EmptyMetadata();
    error FaucetCooldown();
    error ZeroAmount();

    function initialize(
        address initialAdmin,
        bool whitelistEnabled,
        address[] calldata whitelist,
        address tokenImplementation
    ) external;

    /// Admin only (emits `ConfigUpdated`)
    function updateConfig(UpdateConfigParams calldata params) external;

    /// Admin only — future clones only (existing clones keep their implementation)
    function setTokenImplementation(address newImplementation) external;

    /// Creator only (global whitelist applies) — `msg.sender` becomes the token owner
    function createToken(
        string calldata name,
        string calldata symbol,
        uint8 mode,
        address[] calldata minterWhitelist,
        uint64 claimableAmount,
        uint64 claimCooldown,
        uint256 maxSupply
    ) external returns (address token);

    /// Token owner only, before the 1st mint
    function updateTokenConfig(address token, TokenConfigUpdateParams calldata params) external;

    /// MODE_MINTER only, whitelisted minters (the vesting contract)
    function mint(address token, uint256 amount, address recipient) external;

    /// MODE_FAUCET only, per-user cooldown
    function claim(address token, address recipient) external;

    function config() external view returns (GlobalConfig memory);

    function tokenConfig(address token) external view returns (TokenConfig memory);

    /// @dev Used by the vesting to check that `msg.sender` owns the vesting token.
    function tokenOwner(address token) external view returns (address);

    function lastMintDate(address user, address token) external view returns (uint64);

    function tokenImplementation() external view returns (address);
}
