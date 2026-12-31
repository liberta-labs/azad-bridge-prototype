// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @dev Ethereum block headers for tests, RLP-encoded with the 21 fields a header has since the
///      Prague fork. Only the number and the random value differ from header to header, and what a
///      test asks for after the 21 fields.
library BlockHeaders {
    /// @dev A header for block `number` whose random value is `random`.
    function header(uint256 number, bytes32 random) internal pure returns (bytes memory) {
        return headerWithRandom(number, abi.encodePacked(random));
    }

    /// @dev A header whose random-value field holds `random`, of any length.
    function headerWithRandom(uint256 number, bytes memory random) internal pure returns (bytes memory) {
        return headerWithMore(number, random, "");
    }

    /// @dev A header for block `number` whose random value is `random`, as a later fork could make it:
    ///      after the 21 fields comes one that holds a list of two byte strings.
    function headerWithAListField(uint256 number, bytes32 random) internal pure returns (bytes memory) {
        bytes memory items = bytes.concat(_hash("first of a list"), _string(_number(7)));
        bytes memory list = bytes.concat(_length(0xc0, 0xf7, items.length), items);
        return headerWithMore(number, abi.encodePacked(random), list);
    }

    /// @dev A header whose random-value field holds `random`, of any length, with the bytes of `more`
    ///      after its 21 fields.
    function headerWithMore(uint256 number, bytes memory random, bytes memory more)
        internal
        pure
        returns (bytes memory)
    {
        // Fields 0 to 7: the roots, the beneficiary, the bloom filter and the difficulty.
        bytes memory fields = bytes.concat(
            _hash("parent"),
            _hash("ommers"),
            _string(abi.encodePacked(bytes20(keccak256("beneficiary")))),
            _hash("state")
        );
        fields = bytes.concat(
            fields, _hash("transactions"), _hash("receipts"), _string(new bytes(256)), _string(_number(0))
        );
        // Fields 8 to 13: the number, the gas limit and used, the time, the extra data and the random value.
        fields =
            bytes.concat(fields, _string(_number(number)), _string(_number(36_000_000)), _string(_number(12_345_678)));
        fields = bytes.concat(
            fields, _string(_number(1_765_000_000)), _string(bytes("azad-btc test block")), _string(random)
        );
        // Fields 14 to 20: what the London, Shanghai, Cancun and Prague forks added.
        fields = bytes.concat(fields, _string(new bytes(8)), _string(_number(7)), _hash("withdrawals"));
        fields = bytes.concat(fields, _string(_number(0)), _string(_number(0)), _hash("beacon root"), _hash("requests"));
        fields = bytes.concat(fields, more);
        return bytes.concat(_length(0xc0, 0xf7, fields.length), fields);
    }

    function _hash(string memory label) private pure returns (bytes memory) {
        return _string(abi.encodePacked(keccak256(bytes(label))));
    }

    /// @dev A number as RLP writes it: big-endian with no leading zeros, and zero as nothing.
    function _number(uint256 value) private pure returns (bytes memory out) {
        uint256 length = 0;
        for (uint256 v = value; v != 0; v >>= 8) {
            length++;
        }
        out = new bytes(length);
        for (uint256 i = 0; i < length; i++) {
            // Each byte of the number in turn, the cast keeping its lowest eight bits.
            // forge-lint: disable-next-line(unsafe-typecast)
            out[length - 1 - i] = bytes1(uint8(value >> (8 * i)));
        }
    }

    function _string(bytes memory data) private pure returns (bytes memory) {
        if (data.length == 1 && uint8(data[0]) < 0x80) return data;
        return bytes.concat(_length(0x80, 0xb7, data.length), data);
    }

    function _length(uint8 short, uint8 long, uint256 length) private pure returns (bytes memory) {
        // A short length is at most 55 and a long one's digits at most 32, so each prefix fits a byte.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (length <= 55) return abi.encodePacked(uint8(short + length));
        bytes memory digits = _number(length);
        // forge-lint: disable-next-line(unsafe-typecast)
        return bytes.concat(abi.encodePacked(uint8(long + digits.length)), digits);
    }
}
