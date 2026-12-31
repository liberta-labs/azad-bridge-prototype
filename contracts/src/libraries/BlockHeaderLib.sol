// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title BlockHeaderLib
/// @notice Reads an Ethereum block's random value from its header, and finds a past block's hash.
/// @dev A header is an RLP list. Its ninth field is the block's number and its fourteenth, once
///      called the mix hash, is the randomness beacon's value for the block. Forks have only ever
///      added fields at the end of the list, so these two stay where they are (SPEC.md section 8,
///      settled). The fields after the fourteenth are not read, so a fork that adds one of any
///      type, a list among them, leaves the reading as it is.
library BlockHeaderLib {
    // -------------------- Errors --------------------
    error BlockHeaderLib__BadHeader();

    // -------------------- Constants --------------------
    /// @dev The contract that serves the hashes of the last 8,191 blocks (EIP-2935).
    address internal constant HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;
    /// @dev How many blocks back the history contract serves.
    uint256 internal constant HISTORY_BLOCKS = 8191;
    uint256 internal constant NUMBER_FIELD = 8;
    uint256 internal constant RANDOM_FIELD = 13;

    // -------------------- Functions --------------------

    /// @notice The number and the random value of the block `header` describes.
    /// @dev Reads the list up to the random value and nothing after it. Reverts on bytes that are
    ///      not one RLP list, on a list that ends before the random value, on a field up to it that
    ///      is not a byte string, on a number longer than 32 bytes, and on a random value that is
    ///      not 32 bytes. The header's hash is not checked here: the caller's check of it covers the
    ///      fields that are not read.
    /// @param header The block's header, RLP-encoded
    /// @return number The block's number
    /// @return random The block's random value
    function numberAndRandom(bytes calldata header) internal pure returns (uint256 number, bytes32 random) {
        uint256 at = _listStart(header);
        for (uint256 field = 0; field <= RANDOM_FIELD; field++) {
            if (at >= header.length) revert BlockHeaderLib__BadHeader();
            (uint256 start, uint256 length) = _item(header, at);
            if (field == NUMBER_FIELD) {
                if (length > 32) revert BlockHeaderLib__BadHeader();
                number = uint256(bytes32(header[start:start + length])) >> (8 * (32 - length));
            } else if (field == RANDOM_FIELD) {
                if (length != 32) revert BlockHeaderLib__BadHeader();
                random = bytes32(header[start:start + 32]);
            }
            at = start + length;
        }
    }

    /// @notice The hash of block `number`, or zero when the chain no longer serves it or it is not
    ///         in the past.
    /// @param number The block's number
    function blockHash(uint256 number) internal view returns (bytes32) {
        if (number >= block.number) return bytes32(0);
        if (block.number - number <= 256) return blockhash(number);
        if (block.number - number > HISTORY_BLOCKS) return bytes32(0);
        (bool ok, bytes memory out) = HISTORY.staticcall(abi.encode(number));
        if (!ok || out.length != 32) return bytes32(0);
        return abi.decode(out, (bytes32));
    }

    /// @dev Where the items of the list that is the whole of `data` start. Reverts unless the
    ///      list's length is exactly what follows its prefix.
    function _listStart(bytes calldata data) private pure returns (uint256) {
        if (data.length == 0) revert BlockHeaderLib__BadHeader();
        uint8 prefix = uint8(data[0]);
        uint256 start;
        uint256 length;
        if (prefix >= 0xc0 && prefix <= 0xf7) {
            start = 1;
            length = prefix - 0xc0;
        } else if (prefix > 0xf7) {
            uint256 lengthBytes = prefix - 0xf7;
            if (data.length < 1 + lengthBytes) revert BlockHeaderLib__BadHeader();
            start = 1 + lengthBytes;
            length = uint256(bytes32(data[1:start])) >> (8 * (32 - lengthBytes));
        } else {
            revert BlockHeaderLib__BadHeader();
        }
        if (start + length != data.length) revert BlockHeaderLib__BadHeader();
        return start;
    }

    /// @dev The payload of the byte string that starts at `at`. Reverts on a list and on an item
    ///      that runs past the end of `data`.
    function _item(bytes calldata data, uint256 at) private pure returns (uint256 start, uint256 length) {
        uint8 prefix = uint8(data[at]);
        if (prefix < 0x80) {
            (start, length) = (at, 1);
        } else if (prefix <= 0xb7) {
            (start, length) = (at + 1, prefix - 0x80);
        } else if (prefix <= 0xbf) {
            uint256 lengthBytes = prefix - 0xb7;
            if (data.length < at + 1 + lengthBytes) revert BlockHeaderLib__BadHeader();
            start = at + 1 + lengthBytes;
            length = uint256(bytes32(data[at + 1:start])) >> (8 * (32 - lengthBytes));
        } else {
            revert BlockHeaderLib__BadHeader();
        }
        if (start + length > data.length) revert BlockHeaderLib__BadHeader();
    }
}
