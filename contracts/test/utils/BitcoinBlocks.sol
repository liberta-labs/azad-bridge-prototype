// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @dev Bitcoin blocks for tests: one real block, helpers that build a block's Merkle tree and
///      header around chosen transaction IDs, and a minimal payment transaction.
abstract contract BitcoinBlocks {
    /// @dev The header of block 100000 of Bitcoin's main chain.
    bytes internal constant REAL_HEADER =
        hex"0100000050120119172a610421a6c3011dd330d9df07b63616c2cc1f1cd00200000000006657a9252aacd5c0b2940996ecff952228c3067cc38d4885efb5a4ac4247e9f337221b4d4c86041b0f2b5710";
    uint64 internal constant REAL_HEIGHT = 100000;
    /// @dev That block's hash and Merkle root as block explorers show them, which is the reverse
    ///      of the order Bitcoin hashes them in.
    bytes32 internal constant REAL_HASH_SHOWN = 0x000000000003ba27aa200b1cecaad478d2b00432346c3f1f3986da1afd33e506;
    bytes32 internal constant REAL_ROOT_SHOWN = 0xf3e94742aca4b5ef85488dc37c06c3282295ffec960994b2c0d5ac2a25a95766;

    /// @dev The four transaction IDs of block 100000, in the order Bitcoin hashes them in.
    function _realTxids() internal pure returns (bytes32[] memory txids) {
        txids = new bytes32[](4);
        txids[0] = _reverse(0x8c14f0db3df150123e6f3dbbf30f8b955a8249b62ac1d1ff16284aefa3d06d87);
        txids[1] = _reverse(0xfff2525b8931402dd09222c50775608f75787bd2b87e56995a7bdd30f79702c4);
        txids[2] = _reverse(0x6359f0868171b1d194cbee1af2f16ea598ae8fad666d9b012c8ed2b79a236ec4);
        txids[3] = _reverse(0xe9a66845e05d5abc0ad04ec80f774a7e585c6e8db975962d069a522137b80c1d);
    }

    /// @dev Turns a hash between the order block explorers show and the order Bitcoin hashes in.
    function _reverse(bytes32 value) internal pure returns (bytes32 reversed) {
        for (uint256 i = 0; i < 32; i++) {
            reversed |= bytes32(uint256(uint8(value[i])) << (8 * i));
        }
    }

    function _hashPair(bytes32 left, bytes32 right) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(abi.encodePacked(left, right))));
    }

    /// @dev The Merkle root of a block with these transaction IDs, and the proof for one of them.
    ///      A level with an odd number of nodes pairs its last node with itself.
    function _tree(bytes32[] memory txids, uint256 index) internal pure returns (bytes32 root, bytes32[] memory proof) {
        uint256 depth = 0;
        for (uint256 n = txids.length; n > 1; n = (n + 1) / 2) {
            depth++;
        }
        proof = new bytes32[](depth);
        bytes32[] memory level = txids;
        for (uint256 d = 0; d < depth; d++) {
            uint256 n = level.length;
            proof[d] = (index ^ 1) < n ? level[index ^ 1] : level[index];
            bytes32[] memory next = new bytes32[]((n + 1) / 2);
            for (uint256 i = 0; i < next.length; i++) {
                next[i] = _hashPair(level[2 * i], 2 * i + 1 < n ? level[2 * i + 1] : level[2 * i]);
            }
            level = next;
            index >>= 1;
        }
        root = level[0];
    }

    /// @dev An 80-byte header with a chosen Merkle root. `salt` goes in the time field, so two
    ///      headers with the same root can have different hashes.
    function _header(bytes32 root, uint32 salt) internal pure returns (bytes memory) {
        return abi.encodePacked(bytes4(0x00000020), bytes32(0), root, bytes4(salt), bytes4(0xffff7f20), bytes4(0));
    }

    function _blockHash(bytes memory header) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(header)));
    }

    /// @dev `count` made-up transaction IDs with `txid` at position `index`.
    function _blockWith(bytes32 txid, uint256 index, uint256 count) internal pure returns (bytes32[] memory txids) {
        txids = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            txids[i] = i == index ? txid : keccak256(abi.encode("another transaction", txid, i));
        }
    }

    /// @dev A Bitcoin payment, without witnesses: one input named by `salt`, an output of
    ///      `amount` to `script`, and a data output carrying `tag`.
    function _payment(bytes memory script, uint64 amount, bytes32 tag, bytes32 salt)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(
            // Version 2 and one input.
            bytes5(0x0200000001),
            salt,
            // Output 0 of that transaction, an empty signature script, the sequence, two outputs.
            bytes10(0x0000000000ffffffff02),
            _le64(amount),
            // forge-lint: disable-next-line(unsafe-typecast)
            uint8(script.length),
            script,
            // No value, and the length of the data script, OP_RETURN and a push of 32 bytes.
            bytes11(0x0000000000000000226a20),
            tag,
            // The lock time.
            bytes4(0)
        );
    }

    function _paymentTxid(bytes memory payment) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(payment)));
    }

    /// @dev A value as the 8 little-endian bytes a transaction output writes it in.
    function _le64(uint64 value) internal pure returns (bytes8 out) {
        for (uint256 i = 0; i < 8; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            out |= bytes8(bytes1(uint8(value >> (8 * i)))) >> (8 * i);
        }
    }
}
