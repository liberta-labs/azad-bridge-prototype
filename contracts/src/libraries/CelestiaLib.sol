// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BinaryMerkleProof} from "blobstream-contracts/lib/tree/binary/BinaryMerkleProof.sol";
import {BinaryMerkleTree} from "blobstream-contracts/lib/tree/binary/BinaryMerkleTree.sol";
import {NamespaceMerkleProof} from "blobstream-contracts/lib/tree/namespace/NamespaceMerkleProof.sol";
import {NamespaceMerkleTree} from "blobstream-contracts/lib/tree/namespace/NamespaceMerkleTree.sol";
import {NamespaceNode} from "blobstream-contracts/lib/tree/namespace/NamespaceNode.sol";
import {Namespace} from "blobstream-contracts/lib/tree/Types.sol";

/// @title CelestiaLib
/// @notice Celestia's rules as far as the upload checker relies on them (SPEC.md section 8,
///         settled): how many shares a blob of share version 0 takes, where in a block such a blob
///         may start, the subtrees its commitment is made of, and the commitment a block holds at a
///         place, worked out from the block's data root.
/// @dev The rules follow Celestia's Go libraries go-square and nmt, as `rust/celestia` does, and
///      the Merkle checks are blobstream-contracts' own. The celestia-app settings they read are
///      fixed here. A change to them changes where Celestia starts a blob, which the check of a
///      report when it is posted catches, so the blob cannot be reported (SPEC.md section 8,
///      settled).
///
///      A block's original square is `k` shares wide, a power of two. Its rows' namespaced Merkle
///      trees each have `2k` leaves, the row's shares and the parity shares that extend it, and its
///      data root is the RFC 6962 root over `4k` leaves: the `2k` row roots, then the `2k` column
///      roots. A blob starts at a multiple of its subtree width, which divides `k`, and the sizes
///      of its subtrees fall from that width, so each subtree is aligned to its own size and lies
///      within one row: its root is a node of that row's tree.
library CelestiaLib {
    // -------------------- Errors --------------------
    error CelestiaLib__BadSquareSize(uint256 squareSize);
    error CelestiaLib__BadProofLength();
    error CelestiaLib__BadRow(uint256 row);
    error CelestiaLib__BadSubtree(uint256 index);

    // -------------------- Types --------------------

    /// @notice What a block holds at a place, with the paths that tie it to the block's data root.
    /// @param squareSize The width of the block's original square. The data root's tree has four
    ///        times as many leaves, and a row root's path checks only in a tree of the real size,
    ///        so it fixes the width.
    /// @param rowRoots The roots of the rows the place's subtrees lie in, in order, `NODE_SIZE`
    ///        bytes each; for a place that lies outside the original square, row 0's root alone
    /// @param rowSideNodes Each row root's path to the data root, from the bottom up, one row after
    ///        another
    /// @param subtreeRoots The roots of the subtrees a commitment at the place is made of, in
    ///        order, `NODE_SIZE` bytes each; none for a place outside the original square
    /// @param subtreeSideNodes Each subtree root's path to its row's root, from the bottom up, one
    ///        subtree after another, `NODE_SIZE` bytes each
    struct PlaceProof {
        uint256 squareSize;
        bytes rowRoots;
        bytes32[] rowSideNodes;
        bytes subtreeRoots;
        bytes subtreeSideNodes;
    }

    /// @dev How far a walk over a place's subtrees has got.
    /// @param squareSize The width of the block's original square
    /// @param width The widest subtree's width
    /// @param row The row of the last subtree checked
    /// @param rowsUsed The row roots checked so far
    /// @param sidesUsed The subtree side nodes read so far
    /// @param rowRoot The root of the last subtree's row
    struct Walk {
        uint256 squareSize;
        uint256 width;
        uint256 row;
        uint256 rowsUsed;
        uint256 sidesUsed;
        NamespaceNode rowRoot;
    }

    // -------------------- Constants --------------------
    /// @notice The data bytes of a blob's first share: a share is 512 bytes, and the first holds
    ///         the namespace's 29, an info byte and the blob's length in four before its data.
    uint256 internal constant FIRST_SHARE_DATA = 478;
    /// @notice The data bytes of each later share, after the namespace and the info byte.
    uint256 internal constant CONTINUATION_SHARE_DATA = 482;
    /// @notice celestia-app's `SubtreeRootThreshold`. A commitment is made of about this many
    ///         subtree roots at most, which sets how wide its subtrees are.
    uint256 internal constant SUBTREE_ROOT_THRESHOLD = 64;
    /// @notice A node of a namespaced Merkle tree: the least namespace under it and the greatest,
    ///         29 bytes each, then its digest.
    uint256 internal constant NODE_SIZE = 90;

    // -------------------- Functions --------------------

    /// @notice The number of shares a blob of `length` bytes takes, for a blob of at least one
    ///         byte.
    /// @param length The blob's length in bytes
    function shareCount(uint256 length) internal pure returns (uint256) {
        if (length <= FIRST_SHARE_DATA) return 1;
        return 1 + Math.ceilDiv(length - FIRST_SHARE_DATA, CONTINUATION_SHARE_DATA);
    }

    /// @notice The width of the smallest square that holds `shares` shares: the power of two at or
    ///         above their square root.
    /// @param shares The number of shares
    function minSquareSize(uint256 shares) internal pure returns (uint256) {
        return _roundUpPowerOfTwo(Math.sqrt(shares, Math.Rounding.Ceil));
    }

    /// @notice The width of the widest subtree in the commitment of a blob of `shares` shares: the
    ///         power of two at or above the share count over `SUBTREE_ROOT_THRESHOLD`, but no wider
    ///         than the smallest square that holds the blob. A blob starts at a multiple of it.
    /// @param shares The blob's number of shares
    function subtreeWidth(uint256 shares) internal pure returns (uint256) {
        return Math.min(_roundUpPowerOfTwo(Math.ceilDiv(shares, SUBTREE_ROOT_THRESHOLD)), minSquareSize(shares));
    }

    /// @notice The size of the next subtree of a commitment whose subtrees are at most `width`
    ///         wide, with `left` shares not yet in one: `width` while that many are left, and then
    ///         the largest power of two that fits.
    /// @param left The shares not yet in a subtree, at least one
    /// @param width The widest subtree's width
    function nextTreeSize(uint256 left, uint256 width) internal pure returns (uint256) {
        // forge-lint: disable-next-line(incorrect-shift)
        return left >= width ? width : 1 << Math.log2(left);
    }

    /// @notice The commitment a block holds at a place: the RFC 6962 root over the roots of the
    ///         subtrees that a blob of `shares` shares starting at share `start` is made of, with
    ///         each subtree root's path to its row's root and each row root's path to `dataRoot`
    ///         checked. Reverts when a path does not check.
    /// @dev `start` must be a multiple of the blob's subtree width, as every reported place is.
    /// @param dataRoot The block's data root
    /// @param proof What the block holds at the place, with its paths
    /// @param start The index of the place's first share in the block's original square
    /// @param shares The blob's number of shares
    /// @return inside Whether the place lies inside the block's original square. For one that does
    ///         not, only row 0's path is checked, which fixes the square's width.
    /// @return commitment The commitment at the place, or zero for a place outside the square
    function commitmentAt(bytes32 dataRoot, PlaceProof calldata proof, uint256 start, uint256 shares)
        internal
        pure
        returns (bool inside, bytes32 commitment)
    {
        uint256 k = proof.squareSize;
        if (k == 0 || k & (k - 1) != 0) revert CelestiaLib__BadSquareSize(k);
        if (start + shares > k * k) {
            if (
                proof.rowRoots.length != NODE_SIZE || proof.rowSideNodes.length != _rowLevels(k)
                    || proof.subtreeRoots.length != 0 || proof.subtreeSideNodes.length != 0
            ) revert CelestiaLib__BadProofLength();
            _rowRoot(dataRoot, proof, 0, 0);
            return (false, bytes32(0));
        }
        _checkSubtrees(dataRoot, proof, start, shares);
        return (true, merkleRoot(proof.subtreeRoots, NODE_SIZE));
    }

    /// @notice The RFC 6962 root over `items` cut into items of `itemSize` bytes, the tree
    ///         CometBFT's `merkle.HashFromByteSlices` makes: a leaf is SHA-256 of a zero byte and
    ///         the item, a parent SHA-256 of a one byte and its two children, and a tree splits at
    ///         the largest power of two below its size.
    /// @dev Pairing each level's nodes from the left and moving an odd last node up unchanged
    ///      makes the same tree as splitting at the largest power of two.
    /// @param items The items, back to back, at least one
    /// @param itemSize The size of one item, in bytes
    function merkleRoot(bytes calldata items, uint256 itemSize) internal pure returns (bytes32) {
        uint256 count = items.length / itemSize;
        bytes32[] memory level = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            level[i] = sha256(abi.encodePacked(bytes1(0x00), items[i * itemSize:(i + 1) * itemSize]));
        }
        while (count > 1) {
            for (uint256 i = 0; i < count / 2; i++) {
                level[i] = sha256(abi.encodePacked(bytes1(0x01), level[2 * i], level[2 * i + 1]));
            }
            if (count % 2 == 1) level[count / 2] = level[count - 1];
            count = (count + 1) / 2;
        }
        return level[0];
    }

    /// @notice The node at `index` of `nodes`, which are `NODE_SIZE` bytes each.
    /// @param nodes The nodes, back to back
    /// @param index The node's index
    function nodeAt(bytes calldata nodes, uint256 index) internal pure returns (NamespaceNode memory) {
        bytes calldata n = nodes[index * NODE_SIZE:(index + 1) * NODE_SIZE];
        return NamespaceNode({
            min: Namespace({version: n[0], id: bytes28(n[1:29])}),
            max: Namespace({version: n[29], id: bytes28(n[30:58])}),
            digest: bytes32(n[58:90])
        });
    }

    /// @dev Checks every subtree of a place inside the original square against its row's root,
    ///      and every row root the subtrees lie in against the data root, and that the proof holds
    ///      nothing more.
    function _checkSubtrees(bytes32 dataRoot, PlaceProof calldata proof, uint256 start, uint256 shares) private pure {
        Walk memory walk;
        walk.squareSize = proof.squareSize;
        walk.width = subtreeWidth(shares);
        walk.row = type(uint256).max;
        uint256 offset = 0;
        uint256 index = 0;
        while (offset < shares) {
            uint256 size = nextTreeSize(shares - offset, walk.width);
            uint256 share = start + offset;
            if (share / walk.squareSize != walk.row) {
                walk.row = share / walk.squareSize;
                walk.rowRoot = _rowRoot(dataRoot, proof, walk.rowsUsed++, walk.row);
            }
            _checkSubtree(proof, walk, index++, share % walk.squareSize, size);
            offset += size;
        }
        if (
            walk.rowsUsed * NODE_SIZE != proof.rowRoots.length
                || walk.rowsUsed * _rowLevels(walk.squareSize) != proof.rowSideNodes.length
                || index * NODE_SIZE != proof.subtreeRoots.length
                || walk.sidesUsed * NODE_SIZE != proof.subtreeSideNodes.length
        ) revert CelestiaLib__BadProofLength();
    }

    /// @dev The root of row `row`, the proof's row root at `index`, once its path checks as the
    ///      leaf at `row` of a tree of four times the square's width under `dataRoot`. A path holds
    ///      one side node for each level of that tree, since its size is a power of two.
    function _rowRoot(bytes32 dataRoot, PlaceProof calldata proof, uint256 index, uint256 row)
        private
        pure
        returns (NamespaceNode memory)
    {
        uint256 levels = _rowLevels(proof.squareSize);
        if ((index + 1) * NODE_SIZE > proof.rowRoots.length || (index + 1) * levels > proof.rowSideNodes.length) {
            revert CelestiaLib__BadProofLength();
        }
        bytes32[] memory sideNodes = new bytes32[](levels);
        for (uint256 i = 0; i < levels; i++) {
            sideNodes[i] = proof.rowSideNodes[index * levels + i];
        }
        (bool held,) = BinaryMerkleTree.verify(
            dataRoot,
            BinaryMerkleProof({sideNodes: sideNodes, key: row, numLeaves: 4 * proof.squareSize}),
            proof.rowRoots[index * NODE_SIZE:(index + 1) * NODE_SIZE]
        );
        if (!held) revert CelestiaLib__BadRow(row);
        return nodeAt(proof.rowRoots, index);
    }

    /// @dev Checks that the subtree root at `index` is the node over the `size` leaves from
    ///      `column` of the walk's row tree, which has twice the square's width of leaves. Its
    ///      path holds one side node for each level above the node.
    function _checkSubtree(PlaceProof calldata proof, Walk memory walk, uint256 index, uint256 column, uint256 size)
        private
        pure
    {
        uint256 height = Math.log2(size);
        uint256 count = Math.log2(walk.squareSize) + 1 - height;
        if (
            (index + 1) * NODE_SIZE > proof.subtreeRoots.length
                || (walk.sidesUsed + count) * NODE_SIZE > proof.subtreeSideNodes.length
        ) revert CelestiaLib__BadProofLength();
        NamespaceNode[] memory sideNodes = new NamespaceNode[](count);
        for (uint256 i = 0; i < count; i++) {
            sideNodes[i] = nodeAt(proof.subtreeSideNodes, walk.sidesUsed + i);
        }
        walk.sidesUsed += count;
        bool held = NamespaceMerkleTree.verifyInner(
            walk.rowRoot,
            NamespaceMerkleProof({sideNodes: sideNodes, key: column, numLeaves: 2 * walk.squareSize}),
            nodeAt(proof.subtreeRoots, index),
            height + 1
        );
        if (!held) revert CelestiaLib__BadSubtree(index);
    }

    /// @dev The side nodes of a row root's path to the data root of a square `squareSize` wide: one
    ///      for each level of a tree of `4 * squareSize` leaves.
    function _rowLevels(uint256 squareSize) private pure returns (uint256) {
        return Math.log2(squareSize) + 2;
    }

    /// @dev The least power of two at or above `n`, and one for zero.
    function _roundUpPowerOfTwo(uint256 n) private pure returns (uint256) {
        // forge-lint: disable-next-line(incorrect-shift)
        return 1 << Math.log2(n, Math.Rounding.Ceil);
    }
}
