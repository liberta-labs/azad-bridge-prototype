// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title BitcoinMerkleLib
/// @notice Checks that a transaction is in a Bitcoin block, against the block's Merkle root.
/// @dev Bitcoin's tree hashes each pair of nodes with SHA-256 twice. A level with an odd number
///      of nodes pairs its last node with itself, so the sibling of such a node is the node.
///
///      A proof cannot tell a transaction from an inner node of the tree: both are 32-byte
///      hashes. The caller must therefore never let whoever supplies the proof choose the
///      transaction ID. Here it is always an ID the caller derived itself.
library BitcoinMerkleLib {
    /// @notice Whether transaction `txid` is at position `index` of a block with Merkle root
    ///         `root`.
    /// @dev Each level uses up one bit of `index`, lowest first. The bits must be used up exactly,
    ///      so a proof of the wrong length for the position fails.
    ///
    ///      A transaction that Bitcoin's tree pairs with itself also verifies at the position
    ///      beside its own, where the tree repeats it. It is in the block either way, so the
    ///      answer is still right, but `index` must not be relied on to be unique.
    /// @param root The block's Merkle root
    /// @param txid The transaction ID, in the byte order Bitcoin hashes it in
    /// @param index The transaction's position in the block, from zero
    /// @param proof The sibling at every level, from the transaction's level up to below the root
    function verify(bytes32 root, bytes32 txid, uint256 index, bytes32[] calldata proof) internal pure returns (bool) {
        bytes32 node = txid;
        for (uint256 i = 0; i < proof.length; i++) {
            node = index & 1 == 0 ? hashPair(node, proof[i]) : hashPair(proof[i], node);
            index >>= 1;
        }
        return index == 0 && node == root;
    }

    /// @notice The parent of two nodes: SHA-256, twice, of the left node then the right.
    function hashPair(bytes32 left, bytes32 right) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(abi.encodePacked(left, right))));
    }
}
