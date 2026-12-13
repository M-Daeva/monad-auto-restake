// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

/// @notice The ERC20 created by the Minter: 6 decimals (hardcoded, D11), mintable only
/// by the minter, burnable by any holder (burn / burnFrom with allowance — burning is
/// handled by the token itself, not the minter).
///
/// Not upgradeable: the implementation is deployed once as a template; each token is an
/// EIP-1167 minimal proxy clone of it (D13), and `initialize` writes to the clone's
/// storage, not the template's. Upgrading the template in the minter affects only future
/// tokens.
contract IdoToken {
    string public name;
    string public symbol;
    uint8 public constant DECIMALS = 6;
    uint256 public totalSupply;

    /// @dev The Minter proxy — the only address allowed to mint / setMaxSupply (D13).
    address public minter;

    /// @dev 0 = unlimited. Immutable after the first mint ("config immutable on 1st mint").
    uint256 public maxSupply;

    bool private _initialized;
    bool private _mintedOnce;

    mapping(address account => uint256) public balanceOf;
    mapping(address owner => mapping(address spender => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    error AlreadyInitialized();
    error NotMinter();
    error ZeroAddress();
    error InsufficientBalance();
    error InsufficientAllowance();
    error MaxSupplyExceeded();
    error ImmutableAfterFirstMint();

    modifier onlyMinter() {
        if (msg.sender != minter) revert NotMinter();
        _;
    }

    /// @notice Called once right after the clone is deployed (by the minter).
    function initialize(
        string calldata name_,
        string calldata symbol_,
        address minter_,
        uint256 maxSupply_
    ) external {
        if (_initialized) revert AlreadyInitialized();
        if (minter_ == address(0)) revert ZeroAddress();
        _initialized = true;
        name = name_;
        symbol = symbol_;
        minter = minter_;
        maxSupply = maxSupply_;
    }

    /// @dev ABI-identical to ERC20.decimals; constant 6 per D11.
    function decimals() public pure returns (uint8) {
        return DECIMALS;
    }

    function mint(address to, uint256 amount) external onlyMinter {
        if (to == address(0)) revert ZeroAddress();
        if (maxSupply != 0 && totalSupply + amount > maxSupply) revert MaxSupplyExceeded();
        _mintedOnce = true;
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    /// @notice Called by the minter from update_token_config (Rust max_supply option).
    function setMaxSupply(uint256 newMaxSupply) external onlyMinter {
        if (_mintedOnce) revert ImmutableAfterFirstMint();
        maxSupply = newMaxSupply;
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }

    function burnFrom(address account, uint256 amount) external {
        uint256 currentAllowance = allowance[account][msg.sender];
        if (currentAllowance < amount) revert InsufficientAllowance();
        unchecked {
            allowance[account][msg.sender] = currentAllowance - amount;
        }
        _burn(account, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 currentAllowance = allowance[from][msg.sender];
        if (currentAllowance < amount) revert InsufficientAllowance();
        unchecked {
            allowance[from][msg.sender] = currentAllowance - amount;
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        if (from == address(0)) revert ZeroAddress();
        if (to == address(0)) revert ZeroAddress();
        uint256 fromBalance = balanceOf[from];
        if (fromBalance < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = fromBalance - amount;
            balanceOf[to] += amount;
        }
        emit Transfer(from, to, amount);
    }

    function _burn(address account, uint256 amount) internal {
        if (account == address(0)) revert ZeroAddress();
        uint256 accountBalance = balanceOf[account];
        if (accountBalance < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[account] = accountBalance - amount;
            totalSupply -= amount;
        }
        emit Transfer(account, address(0), amount);
    }
}
