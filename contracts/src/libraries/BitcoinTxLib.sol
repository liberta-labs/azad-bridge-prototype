// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title BitcoinTxLib
/// @notice Reads a Bitcoin transaction in its serialization without witnesses: the form its ID is
///         the double SHA-256 of.
/// @dev The form with witnesses is refused. Its marker byte would read as a transaction with no
///      inputs, and its ID is not the hash of those bytes.
library BitcoinTxLib {
    // -------------------- Errors --------------------
    error BitcoinTxLib__Malformed();

    // -------------------- Types --------------------

    /// @param value The output's value, in satoshis
    /// @param scriptHash The keccak256 hash of the output's script
    struct Output {
        uint64 value;
        bytes32 scriptHash;
    }

    // -------------------- Functions --------------------

    /// @notice The transaction's ID, in the byte order Bitcoin hashes it in.
    function txid(bytes calldata raw) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(raw)));
    }

    /// @notice Every output of the transaction, in order. Reverts unless `raw` is exactly one
    ///         transaction with at least one input and one output.
    function outputs(bytes calldata raw) internal pure returns (Output[] memory result) {
        // Version.
        uint256 at = 4;
        uint256 inputCount;
        (inputCount, at) = _compactSize(raw, at);
        if (inputCount == 0) revert BitcoinTxLib__Malformed();
        for (uint256 i = 0; i < inputCount; i++) {
            // The outpoint, then the signature script, then the sequence.
            at += 36;
            uint256 scriptLength;
            (scriptLength, at) = _compactSize(raw, at);
            at += scriptLength + 4;
        }
        uint256 outputCount;
        (outputCount, at) = _compactSize(raw, at);
        if (outputCount == 0) revert BitcoinTxLib__Malformed();
        result = new Output[](outputCount);
        for (uint256 i = 0; i < outputCount; i++) {
            if (at + 8 > raw.length) revert BitcoinTxLib__Malformed();
            uint64 value = _le64(raw[at:at + 8]);
            uint256 scriptLength;
            (scriptLength, at) = _compactSize(raw, at + 8);
            if (at + scriptLength > raw.length) revert BitcoinTxLib__Malformed();
            result[i] = Output({value: value, scriptHash: keccak256(raw[at:at + scriptLength])});
            at += scriptLength;
        }
        // The lock time ends the transaction.
        if (at + 4 != raw.length) revert BitcoinTxLib__Malformed();
    }

    /// @notice Whether an input of the transaction spends the coin `vout` of `prevTxid`. Reverts
    ///         unless `raw` is exactly one transaction with at least one input and one output.
    /// @param raw The transaction without witnesses
    /// @param prevTxid The ID of the transaction that made the coin, in the byte order Bitcoin
    ///        hashes it in
    /// @param vout The coin's output number
    function spends(bytes calldata raw, bytes32 prevTxid, uint32 vout) internal pure returns (bool found) {
        (uint256 inputCount, uint256 at) = _compactSize(raw, 4);
        if (inputCount == 0) revert BitcoinTxLib__Malformed();
        for (uint256 i = 0; i < inputCount; i++) {
            if (at + 36 > raw.length) revert BitcoinTxLib__Malformed();
            if (bytes32(raw[at:at + 32]) == prevTxid && _le32(raw[at + 32:at + 36]) == vout) found = true;
            uint256 scriptLength;
            (scriptLength, at) = _compactSize(raw, at + 36);
            at += scriptLength + 4;
        }
        _requireOutputs(raw, at);
    }

    /// @notice The script of the first output whose script is `length` bytes and starts with
    ///         `prefix`, read in one pass over the outputs, so the cost grows with the length of the
    ///         transaction and no faster. `found` is false when no output's script is such. Reverts
    ///         unless `raw` is exactly one transaction with at least one input and one output.
    /// @param raw The transaction without witnesses
    /// @param prefix The script's first two bytes
    /// @param length The script's length, at least two
    function firstScriptWith(bytes calldata raw, bytes2 prefix, uint256 length)
        internal
        pure
        returns (bool found, bytes calldata script)
    {
        script = raw[0:0];
        uint256 at = _outputsStart(raw);
        uint256 count;
        (count, at) = _compactSize(raw, at);
        if (count == 0) revert BitcoinTxLib__Malformed();
        for (uint256 i = 0; i < count; i++) {
            if (at + 8 > raw.length) revert BitcoinTxLib__Malformed();
            uint256 scriptLength;
            (scriptLength, at) = _compactSize(raw, at + 8);
            if (at + scriptLength > raw.length) revert BitcoinTxLib__Malformed();
            if (!found && scriptLength == length && bytes2(raw[at:at + 2]) == prefix) {
                found = true;
                script = raw[at:at + scriptLength];
            }
            at += scriptLength;
        }
        if (at + 4 != raw.length) revert BitcoinTxLib__Malformed();
    }

    // -------------------- Internal --------------------

    /// @dev Where the output count starts, past the version and every input.
    function _outputsStart(bytes calldata raw) private pure returns (uint256 at) {
        uint256 inputCount;
        (inputCount, at) = _compactSize(raw, 4);
        if (inputCount == 0) revert BitcoinTxLib__Malformed();
        for (uint256 i = 0; i < inputCount; i++) {
            uint256 scriptLength;
            (scriptLength, at) = _compactSize(raw, at + 36);
            at += scriptLength + 4;
        }
    }

    /// @dev Reverts unless the outputs from `at` are at least one, well formed, and followed by
    ///      the lock time and nothing more.
    function _requireOutputs(bytes calldata raw, uint256 at) private pure {
        uint256 count;
        (count, at) = _compactSize(raw, at);
        if (count == 0) revert BitcoinTxLib__Malformed();
        for (uint256 i = 0; i < count; i++) {
            if (at + 8 > raw.length) revert BitcoinTxLib__Malformed();
            uint256 scriptLength;
            (scriptLength, at) = _compactSize(raw, at + 8);
            at += scriptLength;
        }
        if (at + 4 != raw.length) revert BitcoinTxLib__Malformed();
    }

    function _le32(bytes calldata data) private pure returns (uint32 value) {
        for (uint256 i = 0; i < 4; i++) {
            value |= uint32(uint8(data[i])) << (8 * i);
        }
    }

    /// @dev A count as Bitcoin writes it: one byte, or a marker byte and 2, 4 or 8 bytes after it.
    function _compactSize(bytes calldata raw, uint256 at) private pure returns (uint256 value, uint256 next) {
        if (at >= raw.length) revert BitcoinTxLib__Malformed();
        uint8 first = uint8(raw[at]);
        if (first < 0xfd) return (first, at + 1);
        uint256 width = first == 0xfd ? 2 : first == 0xfe ? 4 : 8;
        if (at + 1 + width > raw.length) revert BitcoinTxLib__Malformed();
        for (uint256 i = 0; i < width; i++) {
            value |= uint256(uint8(raw[at + 1 + i])) << (8 * i);
        }
        return (value, at + 1 + width);
    }

    function _le64(bytes calldata data) private pure returns (uint64 value) {
        for (uint256 i = 0; i < 8; i++) {
            value |= uint64(uint8(data[i])) << (8 * i);
        }
    }
}
