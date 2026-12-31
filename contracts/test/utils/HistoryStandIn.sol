// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @dev Stands in for the chain's block-hash history contract: it serves whatever a test stored.
contract HistoryStandIn {
    mapping(uint256 => bytes32) public hashes;

    function set(uint256 number, bytes32 hash) external {
        hashes[number] = hash;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        return abi.encode(hashes[abi.decode(input, (uint256))]);
    }
}
