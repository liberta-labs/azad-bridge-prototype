// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IBitcoinHeaders} from "./interfaces/IBitcoinHeaders.sol";

/// @title StubHeaderSource
/// @notice STUB. Stands in for a Bitcoin light client. One trusted key, the relayer, vouches for
///         each Bitcoin block header, so this must never be used where a mint has value: a
///         relayer that vouches for a block that does not exist lets a deposit be claimed that
///         was never made.
/// @dev Nothing about a header is checked beyond its length: not its proof of work, not signet's
///      block signature, and not that it follows the block before it. The relayer also supplies
///      the height, which a header does not contain.
///
///      The relayer reports blocks in order. The chain's tip is the last block it reported. After
///      a reorganization it reports the new blocks from the height where the chains part, which
///      replaces the old block at each of those heights. A replaced block, and any block above
///      the tip, has no confirmations.
contract StubHeaderSource is IBitcoinHeaders {
    // -------------------- Errors --------------------
    error StubHeaderSource__NotRelayer(address caller);
    error StubHeaderSource__BadHeader();

    // -------------------- Events --------------------
    event HeaderVouched(uint64 indexed height, bytes32 indexed blockHash, bytes32 merkleRoot);

    // -------------------- Types --------------------

    /// @param merkleRoot The Merkle root of the block's transactions
    /// @param height The height the relayer reported the block at
    struct Block {
        bytes32 merkleRoot;
        uint64 height;
    }

    // -------------------- Constants --------------------
    uint256 internal constant HEADER_SIZE = 80;

    // -------------------- Immutables --------------------
    /// @notice The only address allowed to vouch for headers.
    address public immutable RELAYER;

    // -------------------- State --------------------
    /// @notice The height of the last block the relayer reported.
    uint64 public tipHeight;
    /// @notice The time in the header of the last block the relayer reported.
    uint32 public tipTime;
    /// @notice The hash of the block on the chain at a height. Zero when none was reported.
    mapping(uint64 height => bytes32) public hashAt;

    mapping(bytes32 blockHash => Block) internal _blocks;

    // -------------------- Constructor --------------------
    /// @param relayer The address allowed to vouch for headers
    constructor(address relayer) {
        RELAYER = relayer;
    }

    // -------------------- Functions --------------------

    /// @notice Vouches for a Bitcoin block header and makes its block the tip of the chain.
    /// @param header The 80-byte block header
    /// @param height The block's height
    function vouch(bytes calldata header, uint64 height) external {
        if (msg.sender != RELAYER) revert StubHeaderSource__NotRelayer(msg.sender);
        if (header.length != HEADER_SIZE) revert StubHeaderSource__BadHeader();

        bytes32 blockHash = sha256(abi.encodePacked(sha256(header)));
        // The Merkle root follows the version and the previous block's hash.
        bytes32 root = bytes32(header[36:68]);
        _blocks[blockHash] = Block({merkleRoot: root, height: height});
        hashAt[height] = blockHash;
        tipHeight = height;
        // The time follows the Merkle root, least significant byte first.
        tipTime = uint32(uint8(header[68])) | (uint32(uint8(header[69])) << 8) | (uint32(uint8(header[70])) << 16)
            | (uint32(uint8(header[71])) << 24);
        emit HeaderVouched(height, blockHash, root);
    }

    /// @inheritdoc IBitcoinHeaders
    function tip() external view returns (uint64 height, uint32 time) {
        return (tipHeight, tipTime);
    }

    /// @inheritdoc IBitcoinHeaders
    function confirmations(bytes32 blockHash) external view returns (uint256) {
        uint64 height = _blocks[blockHash].height;
        uint64 last = tipHeight;
        if (blockHash == 0 || height > last || hashAt[height] != blockHash) return 0;
        return uint256(last) - height + 1;
    }

    /// @inheritdoc IBitcoinHeaders
    function merkleRoot(bytes32 blockHash) external view returns (bytes32) {
        return _blocks[blockHash].merkleRoot;
    }
}
