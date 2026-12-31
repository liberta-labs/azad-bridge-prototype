// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

/// @title IBitcoinHeaders
/// @notice What the portal asks about Bitcoin's block chain: whether a block is on it, how deep
///         it is, and the Merkle root of its transactions.
/// @dev Block hashes and Merkle roots are in the byte order Bitcoin hashes them in, which is the
///      reverse of what block explorers show.
interface IBitcoinHeaders {
    /// @notice The number of confirmations a block has: 1 for the tip of the chain, 2 for the
    ///         block before it, and so on. Zero for a block that is not on the chain.
    function confirmations(bytes32 blockHash) external view returns (uint256);

    /// @notice The Merkle root of a block's transactions. Zero for a block never seen.
    function merkleRoot(bytes32 blockHash) external view returns (bytes32);

    /// @notice The height of the chain's tip, and the time in its header.
    function tip() external view returns (uint64 height, uint32 time);
}
