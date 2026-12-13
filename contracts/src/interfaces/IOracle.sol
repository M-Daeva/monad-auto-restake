// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

// Public API of the Oracle (the `oracle-api` package of the Solana version):
// types, events, errors and the interface other contracts compile against.

// Max length of Record.data in bytes
uint256 constant DATA_MAX_LEN = 32;

interface IOracle {
    struct Config {
        address admin;
        address worker;
    }

    struct Record {
        string data;
        uint64 ts;
    }

    /// Optional fields: the zero value means "keep the current one"
    struct UpdateConfigParams {
        address worker;
    }

    event ConfigUpdated(address indexed worker);
    event RecordUpdated(string data, uint64 ts);

    /// Parameters are not provided
    error NoParameters();

    error DataTooLong(uint256 length, uint256 maxLength);

    /// Admin only
    function updateConfig(UpdateConfigParams calldata params) external;

    /// Worker only
    function updateRecord(string calldata data) external;

    function config() external view returns (Config memory);

    function record() external view returns (Record memory);
}
