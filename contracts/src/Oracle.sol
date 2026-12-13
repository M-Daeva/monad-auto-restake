// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {
    Ownable2StepUpgradeable
} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {DATA_MAX_LEN, IOracle} from "./interfaces/IOracle.sol";
import {Disabled, Unauthorized, ZeroAddress} from "./base/Errors.sol";

/// @title Oracle
/// @notice Admin (owner) sets the worker; the worker pushes records.
/// Deployed behind an ERC1967 proxy (UUPS): only the admin can upgrade.
/// Admin transfer is two-step (transferOwnership → acceptOwnership).
/// @custom:oz-upgrades
contract Oracle is IOracle, Initializable, Ownable2StepUpgradeable, UUPSUpgradeable {
    /// @custom:storage-location erc7201:oracle.storage.main
    struct OracleStorage {
        address worker;
        Record record;
    }

    // keccak256(abi.encode(uint256(keccak256("oracle.storage.main")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION =
        0xec032fd6ba2ab801c1cab212a78309373d78699d4ba346c9281a928918edfd00;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation itself can never be initialized / taken over
        _disableInitializers();
    }

    /// Called atomically by the proxy constructor, so it can't be front-run
    /// (unlike Solana's `init`, no hardcoded per-cluster admin is needed)
    function initialize(address admin, address worker) external initializer {
        if (worker == address(0)) revert ZeroAddress();

        __Ownable_init(admin); // reverts OwnableInvalidOwner on address(0)
        __Ownable2Step_init();

        _getStorage().worker = worker;
        emit ConfigUpdated(worker);
    }

    modifier onlyWorker() {
        if (msg.sender != _getStorage().worker) revert Unauthorized(msg.sender);
        _;
    }

    // === admin ===

    /// @inheritdoc IOracle
    function updateConfig(UpdateConfigParams calldata params) external onlyOwner {
        OracleStorage storage $ = _getStorage();
        bool isUpdated;

        if (params.worker != address(0)) {
            $.worker = params.worker;
            isUpdated = true;
            emit ConfigUpdated(params.worker);
        }

        // don't allow empty calls
        if (!isUpdated) revert NoParameters();
    }

    /// Renouncing would make the oracle unmanageable and non-upgradeable forever
    function renounceOwnership() public view override onlyOwner {
        revert Disabled();
    }

    // === worker ===

    /// @inheritdoc IOracle
    function updateRecord(string calldata data) external onlyWorker {
        uint256 length = bytes(data).length;
        if (length > DATA_MAX_LEN) revert DataTooLong(length, DATA_MAX_LEN);

        uint64 ts = uint64(block.timestamp);
        _getStorage().record = Record({data: data, ts: ts});
        emit RecordUpdated(data, ts);
    }

    // === queries ===

    /// @inheritdoc IOracle
    function config() external view returns (Config memory) {
        return Config({admin: owner(), worker: _getStorage().worker});
    }

    /// @inheritdoc IOracle
    function record() external view returns (Record memory) {
        return _getStorage().record;
    }

    function version() external pure virtual returns (string memory) {
        return "1.0.0";
    }

    // === internal ===

    function _authorizeUpgrade(address) internal override onlyOwner {}

    function _getStorage() private pure returns (OracleStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
