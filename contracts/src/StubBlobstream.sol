// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {DataRootTuple} from "blobstream-contracts/DataRootTuple.sol";
import {BinaryMerkleProof} from "blobstream-contracts/lib/tree/binary/BinaryMerkleProof.sol";
import {BinaryMerkleTree} from "blobstream-contracts/lib/tree/binary/BinaryMerkleTree.sol";
import {ICelestiaRoots} from "./interfaces/ICelestiaRoots.sol";

/// @title StubBlobstream
/// @notice STUB. Stands in for the light client that brings Celestia's data roots to L1 (SPEC.md
///         section 2.7 and section 8, settled). One trusted key, the relayer, posts each range of
///         data roots, so this must never be used where a bond has value: a relayer that posts a
///         false root can have an honest operator's report proven false and its bond taken.
/// @dev Nothing about Celestia's headers or its validators' signatures is checked. The light client
///      the design calls for is a copy of SP1 Blobstream with no owner, which anyone updates with a
///      proof of Celestia's headers, behind the same interface.
///
///      A range's root is the RFC 6962 root over its blocks' tuples, each the standard encoding of
///      the block's height and data root, in order of height. The first range starts where the
///      relayer says, and each later one where the last ended, so the ranges leave no gap. A tuple
///      is taken only at the place its height has in its range, in a tree of the range's size, so
///      a range's root vouches for no block outside the range.
contract StubBlobstream is ICelestiaRoots {
    // -------------------- Errors --------------------
    error StubBlobstream__NotRelayer(address caller);
    error StubBlobstream__NotNext(uint64 expected, uint64 startBlock);
    error StubBlobstream__EmptyRange(uint64 startBlock, uint64 endBlock);

    // -------------------- Events --------------------
    /// @notice The relayer posted `dataCommitment`, the root over the tuples of the blocks from
    ///         `startBlock` up to, not including, `endBlock`, under `proofNonce`.
    event DataCommitmentStored(uint256 proofNonce, uint64 startBlock, uint64 endBlock, bytes32 indexed dataCommitment);

    // -------------------- Types --------------------

    /// @param root The root over the range's tuples
    /// @param startBlock The height of the range's first block
    /// @param endBlock The height after the range's last block
    struct Range {
        bytes32 root;
        uint64 startBlock;
        uint64 endBlock;
    }

    // -------------------- Immutables --------------------
    /// @notice The only address allowed to post ranges.
    address public immutable RELAYER;

    // -------------------- State --------------------
    /// @inheritdoc ICelestiaRoots
    uint64 public firstBlock;
    /// @inheritdoc ICelestiaRoots
    uint64 public latestBlock;
    /// @notice The nonce the next range is kept under. The first is kept under 1.
    uint256 public proofNonce = 1;

    mapping(uint256 nonce => Range) internal _ranges;

    // -------------------- Constructor --------------------
    /// @param relayer The address allowed to post ranges
    constructor(address relayer) {
        RELAYER = relayer;
    }

    // -------------------- Functions --------------------

    /// @notice Keeps `root` as the root over the tuples of the blocks from `startBlock` up to, not
    ///         including, `endBlock`, under the next nonce. Every range but the first starts at
    ///         `latestBlock`.
    /// @param startBlock The height of the range's first block
    /// @param endBlock The height after the range's last block
    /// @param root The root over the range's tuples
    function postRange(uint64 startBlock, uint64 endBlock, bytes32 root) external {
        if (msg.sender != RELAYER) revert StubBlobstream__NotRelayer(msg.sender);
        if (proofNonce == 1) firstBlock = startBlock;
        else if (startBlock != latestBlock) revert StubBlobstream__NotNext(latestBlock, startBlock);
        if (endBlock <= startBlock) revert StubBlobstream__EmptyRange(startBlock, endBlock);
        uint256 nonce = proofNonce++;
        _ranges[nonce] = Range({root: root, startBlock: startBlock, endBlock: endBlock});
        latestBlock = endBlock;
        emit DataCommitmentStored(nonce, startBlock, endBlock, root);
    }

    /// @notice The range kept under `nonce`, which is all zeros if none is.
    /// @param nonce The range's nonce
    function rangeOf(uint256 nonce) external view returns (Range memory) {
        return _ranges[nonce];
    }

    /// @notice Whether `tuple` is in the range kept under `nonce`, with `proof` its path to the
    ///         range's root.
    /// @param nonce The range's nonce
    /// @param tuple A block's height and data root
    /// @param proof The tuple's path to the range's root, with its key and the range's size
    /// @return Whether the range holds the tuple
    function verifyAttestation(uint256 nonce, DataRootTuple memory tuple, BinaryMerkleProof memory proof)
        external
        view
        returns (bool)
    {
        Range memory range = _ranges[nonce];
        // A kept range always ends above zero, since it ends above where it starts.
        if (range.endBlock == 0 || tuple.height < range.startBlock || tuple.height >= range.endBlock) return false;
        if (proof.key != tuple.height - range.startBlock || proof.numLeaves != range.endBlock - range.startBlock) {
            return false;
        }
        (bool held,) = BinaryMerkleTree.verify(range.root, proof, abi.encode(tuple));
        return held;
    }
}
