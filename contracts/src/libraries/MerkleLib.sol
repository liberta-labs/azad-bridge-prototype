// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title MerkleLib
/// @notice Merkle roots over a list of equal-sized items, and proofs that one item is in a list.
/// @dev A leaf is the hash of one item. A parent is the hash of its two children. A level with an
///      odd number of nodes passes its last node up unchanged.
///
///      Leaves and parents are told apart by length: a parent hashes exactly 64 bytes, so the item
///      size must never be 64.
library MerkleLib {
    // -------------------- Errors --------------------
    error MerkleLib__BadItems();

    // -------------------- Functions --------------------

    /// @notice The root over `data` cut into items of `itemSize` bytes.
    /// @param data The items, back to back; its length must be a non-zero multiple of `itemSize`
    /// @param itemSize The size of one item, in bytes; not 64
    function root(bytes calldata data, uint256 itemSize) internal pure returns (bytes32 result) {
        if (itemSize == 0 || itemSize == 64 || data.length == 0 || data.length % itemSize != 0) {
            revert MerkleLib__BadItems();
        }
        uint256 count = data.length / itemSize;
        bytes32[] memory level = new bytes32[](count);
        assembly ("memory-safe") {
            // One item is copied to the memory past the free pointer, hashed, and overwritten by
            // the next. Each level is then folded into the front of the array that held it.
            let scratch := mload(0x40)
            let base := add(level, 0x20)
            let from := data.offset
            for { let i := 0 } lt(i, count) { i := add(i, 1) } {
                calldatacopy(scratch, add(from, mul(i, itemSize)), itemSize)
                mstore(add(base, shl(5, i)), keccak256(scratch, itemSize))
            }
            for {} gt(count, 1) {} {
                let pairs := shr(1, count)
                for { let i := 0 } lt(i, pairs) { i := add(i, 1) } {
                    mstore(add(base, shl(5, i)), keccak256(add(base, shl(6, i)), 0x40))
                }
                if and(count, 1) {
                    mstore(add(base, shl(5, pairs)), mload(add(base, shl(5, sub(count, 1)))))
                    pairs := add(pairs, 1)
                }
                count := pairs
            }
            result := mload(base)
        }
    }

    /// @notice The root over `data` cut into items of `itemSize` bytes, for data in memory. Gives
    ///         the same root as `root` gives for the same bytes.
    /// @param data The items, back to back; its length must be a non-zero multiple of `itemSize`
    /// @param itemSize The size of one item, in bytes; not 64
    function rootOf(bytes memory data, uint256 itemSize) internal pure returns (bytes32 result) {
        if (itemSize == 0 || itemSize == 64 || data.length == 0 || data.length % itemSize != 0) {
            revert MerkleLib__BadItems();
        }
        uint256 count = data.length / itemSize;
        bytes32[] memory level = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            bytes32 leaf;
            assembly ("memory-safe") {
                leaf := keccak256(add(add(data, 0x20), mul(i, itemSize)), itemSize)
            }
            level[i] = leaf;
        }
        while (count > 1) {
            uint256 pairs = count / 2;
            for (uint256 i = 0; i < pairs; i++) {
                level[i] = _parent(level[2 * i], level[2 * i + 1]);
            }
            if (count % 2 == 1) {
                level[pairs] = level[count - 1];
                pairs++;
            }
            count = pairs;
        }
        return level[0];
    }

    /// @notice Whether `item` is the item at position `index` of a list of `count` items with
    ///         root `expected`.
    /// @param expected The root to check against
    /// @param item The item's bytes
    /// @param index The item's position in the list
    /// @param count The number of items in the list
    /// @param proof The sibling hashes from the leaf up, leaving out the levels where the node
    ///        has no sibling
    function verify(bytes32 expected, bytes memory item, uint256 index, uint256 count, bytes32[] memory proof)
        internal
        pure
        returns (bool)
    {
        (bool fits, bytes32 found) = rootFrom(item, index, count, proof);
        return fits && found == expected;
    }

    /// @notice The root of the list of `count` items that has `item` at position `index` and whose other
    ///         items `proof` stands for.
    /// @param item The item's bytes
    /// @param index The item's position in the list
    /// @param count The number of items in the list
    /// @param proof The sibling hashes from the leaf up, as `verify` takes them
    /// @return fits Whether a list of `count` items has such a position and a proof of this length.
    ///         The root means nothing when it is false
    /// @return node The root
    function rootFrom(bytes memory item, uint256 index, uint256 count, bytes32[] memory proof)
        internal
        pure
        returns (bool fits, bytes32 node)
    {
        if (index >= count || item.length == 64) return (false, node);
        node = keccak256(item);
        uint256 used = 0;
        while (count > 1) {
            // The last node of an odd level has no sibling and moves up unchanged.
            if (index != count - 1 || count % 2 == 0) {
                if (used == proof.length) return (false, node);
                bytes32 sibling = proof[used++];
                node = index % 2 == 0 ? _parent(node, sibling) : _parent(sibling, node);
            }
            index /= 2;
            count = (count + 1) / 2;
        }
        fits = used == proof.length;
    }

    function _parent(bytes32 left, bytes32 right) private pure returns (bytes32 result) {
        assembly ("memory-safe") {
            mstore(0x00, left)
            mstore(0x20, right)
            result := keccak256(0x00, 0x40)
        }
    }
}
