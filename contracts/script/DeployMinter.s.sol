// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Minter} from "../src/Minter.sol";
import {IdoToken} from "../src/token/IdoToken.sol";

/// Deploys the IdoToken template + Minter (implementation + ERC1967 proxy) via CREATE2
/// with the salts from docs/09-deployment §4, so the same ADMIN/WHITELIST give the same
/// addresses on every chain.
///
///   ADMIN=0x... WHITELIST_ENABLED=true CREATOR_WHITELIST=0xa,0xb \
///     forge script contracts/script/DeployMinter.s.sol \
///     --rpc-url monad_testnet --broadcast --ledger            # or --account <keystore-name>
///
/// ADMIN should be a Safe multisig (or a hardware wallet), never a server key.
/// The broadcaster only pays for deployment and gets no rights.
contract DeployMinter is Script {
    function run()
        external
        returns (address tokenImplementation, address implementation, address proxy)
    {
        address admin = vm.envAddress("ADMIN");
        bool whitelistEnabled = vm.envOr("WHITELIST_ENABLED", false);
        address[] memory whitelist = parseAddressList(vm.envOr("CREATOR_WHITELIST", string("")));
        bytes32 tokenImplSalt = vm.envOr("TOKEN_IMPL_SALT", keccak256("ido.token.impl.v1"));
        bytes32 implSalt = vm.envOr("IMPL_SALT", keccak256("ido.minter.impl.v1"));
        bytes32 proxySalt = vm.envOr("SALT", keccak256("ido.minter.v1"));

        vm.startBroadcast();
        tokenImplementation = address(new IdoToken{salt: tokenImplSalt}());
        implementation = address(new Minter{salt: implSalt}());
        proxy = address(
            new ERC1967Proxy{salt: proxySalt}(
                implementation,
                abi.encodeCall(
                    Minter.initialize, (admin, whitelistEnabled, whitelist, tokenImplementation)
                )
            )
        );
        vm.stopBroadcast();

        console.log("token implementation:", tokenImplementation);
        console.log("implementation:", implementation);
        console.log("proxy:", proxy);
    }

    /// Comma-separated addresses, with or without 0x and EIP-55 case. Empty string = [].
    function parseAddressList(string memory csv) internal pure returns (address[] memory out) {
        bytes memory b = bytes(csv);
        if (b.length == 0) return out;

        uint256 count = 1;
        for (uint256 i = 0; i < b.length; i++) {
            if (b[i] == ",") count++;
        }
        out = new address[](count);

        uint256 start = 0;
        uint256 idx = 0;
        for (uint256 i = 0; i <= b.length; i++) {
            if (i == b.length || b[i] == ",") {
                out[idx] = parseAddress(b, start, i - start);
                idx++;
                start = i + 1;
            }
        }
    }

    function parseAddress(bytes memory b, uint256 start, uint256 len)
        internal
        pure
        returns (address a)
    {
        if (len == 42 && b[start] == "0" && b[start + 1] == "x") {
            start += 2;
            len -= 2;
        }
        require(len == 40, "bad address in CREATOR_WHITELIST");

        uint256 value;
        for (uint256 i = 0; i < 40; i++) {
            value = (value << 4) | hexNibble(uint8(b[start + i]));
        }
        a = address(uint160(value));
    }

    function hexNibble(uint8 c) internal pure returns (uint8) {
        if (c >= 0x30 && c <= 0x39) return c - 0x30; // 0-9
        if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10; // a-f
        if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10; // A-F
        revert("bad address in CREATOR_WHITELIST");
    }
}
