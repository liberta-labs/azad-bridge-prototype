// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ISelection} from "../interfaces/ISelection.sol";

/// @title KeyListLib
/// @notice The list of signing keys a ranked solution registers at its reveal (SPEC.md rule 9):
///         one key for each draw its credit counts in, the first for the draw after its ranking.
///         The reveal registers the root of a Merkle tree over the list, and each use of a key
///         shows the key with its path to that root: a check-in, the aggregation of a
///         committee's key, and an accusation.
/// @dev The tree has `depth` levels, enough for the list, and a position past the list's end holds
///      the zero leaf. A leaf is keccak256 of 128 bytes and an inner node of 64, so neither passes
///      for the other.
library KeyListLib {
    /// @notice The leaf of the key at `position` of `miner`'s list: keccak256(abi.encode(miner,
    ///         position, prefix, x)). The position is in the leaf, so a key shown for one draw is no
    ///         key for another. So is the miner, so a root copied from another miner's reveal shows
    ///         no key.
    function leaf(address miner, uint256 position, uint8 prefix, bytes32 x) internal pure returns (bytes32 node) {
        assembly ("memory-safe") {
            let m := mload(0x40)
            mstore(m, shr(96, shl(96, miner)))
            mstore(add(m, 0x20), position)
            mstore(add(m, 0x40), and(prefix, 0xff))
            mstore(add(m, 0x60), x)
            node := keccak256(m, 0x80)
        }
    }

    /// @notice Whether `key` is the key at `position` of the list `entry`'s reveal registered, a
    ///         tree of `depth` levels: whether its path takes its leaf to the entry's root. At each
    ///         level the position's bit picks the side: the node so far is on the left when the bit
    ///         is zero.
    function verify(ISelection.Entry calldata entry, uint256 depth, uint256 position, ISelection.Key calldata key)
        internal
        pure
        returns (bool)
    {
        if (key.proof.length != depth || position >> depth != 0) return false;
        bytes32 node = leaf(entry.miner, position, key.prefix, key.x);
        for (uint256 i = 0; i < depth; i++) {
            bytes32 sibling = key.proof[i];
            node = (position >> i) & 1 == 0 ? _hash(node, sibling) : _hash(sibling, node);
        }
        return node == entry.keyRoot;
    }

    /// @notice The number of levels of a tree that holds `length` leaves.
    function depthOf(uint256 length) internal pure returns (uint256 depth) {
        while (uint256(1) << depth < length) depth++;
    }

    function _hash(bytes32 left, bytes32 right) private pure returns (bytes32 node) {
        assembly ("memory-safe") {
            mstore(0x00, left)
            mstore(0x20, right)
            node := keccak256(0x00, 0x40)
        }
    }
}
