// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {BitcoinTxLib} from "../../src/libraries/BitcoinTxLib.sol";

/// @dev The library reads calldata, so the tests call it through a contract.
contract BitcoinTxLibHarness {
    function txid(bytes calldata raw) external pure returns (bytes32) {
        return BitcoinTxLib.txid(raw);
    }

    function outputs(bytes calldata raw) external pure returns (BitcoinTxLib.Output[] memory) {
        return BitcoinTxLib.outputs(raw);
    }

    function firstScriptWith(bytes calldata raw, bytes2 prefix, uint256 length)
        external
        pure
        returns (bool found, bytes memory script)
    {
        return BitcoinTxLib.firstScriptWith(raw, prefix, length);
    }
}

/// @dev The fixture's transactions are encoded by the client's Bitcoin library.
contract BitcoinTxLibTest is Test {
    using stdJson for string;

    BitcoinTxLibHarness internal lib;
    string internal json;

    function setUp() public {
        lib = new BitcoinTxLibHarness();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile("test/fixtures/bitcointx.json");
    }

    function test_outputs_readsEveryOutputTheLibraryWrote() public view {
        for (uint256 i = 0; vm.keyExistsJson(json, string.concat(".valid[", vm.toString(i), "]")); i++) {
            string memory at = string.concat(".valid[", vm.toString(i), "]");
            bytes memory raw = json.readBytes(string.concat(at, ".raw"));
            uint256[] memory values = json.readUintArray(string.concat(at, ".values"));
            bytes[] memory scripts = json.readBytesArray(string.concat(at, ".scripts"));

            assertEq(lib.txid(raw), json.readBytes32(string.concat(at, ".txid")), at);
            BitcoinTxLib.Output[] memory outs = lib.outputs(raw);
            assertEq(outs.length, scripts.length, at);
            for (uint256 j = 0; j < outs.length; j++) {
                assertEq(outs[j].value, values[j], at);
                assertEq(outs[j].scriptHash, keccak256(scripts[j]), at);
            }
        }
    }

    function test_outputs_refusesTheWitnessFormAndTrailingBytes() public {
        bytes[] memory refused = json.readBytesArray(".refused");
        assertEq(refused.length, 2);
        for (uint256 i = 0; i < refused.length; i++) {
            vm.expectRevert(BitcoinTxLib.BitcoinTxLib__Malformed.selector);
            lib.outputs(refused[i]);
        }
    }

    function test_outputs_refusesATransactionCutShort() public {
        bytes memory raw = json.readBytes(".valid[0].raw");
        // Every length short of the whole: inside the version, an input, an output or the lock time.
        for (uint256 length = 0; length < raw.length; length++) {
            bytes memory cut = new bytes(length);
            for (uint256 k = 0; k < length; k++) {
                cut[k] = raw[k];
            }
            vm.expectRevert(BitcoinTxLib.BitcoinTxLib__Malformed.selector);
            lib.outputs(cut);
        }
    }

    function test_outputs_refusesACountThatRunsPastTheEnd() public {
        // Version 2, then the marker of a 2-, 4- or 8-byte input count with one byte too few after it.
        bytes memory twoBytes = abi.encodePacked(bytes4(0x02000000), bytes2(0xfd01));
        bytes memory fourBytes = abi.encodePacked(bytes4(0x02000000), bytes4(0xfe010000));
        bytes memory eightBytes = abi.encodePacked(bytes4(0x02000000), bytes8(0xff01000000000000));
        vm.expectRevert(BitcoinTxLib.BitcoinTxLib__Malformed.selector);
        lib.outputs(twoBytes);
        vm.expectRevert(BitcoinTxLib.BitcoinTxLib__Malformed.selector);
        lib.outputs(fourBytes);
        vm.expectRevert(BitcoinTxLib.BitcoinTxLib__Malformed.selector);
        lib.outputs(eightBytes);
    }

    function test_outputs_refusesNoOutputs() public {
        // Version 2, one input with an empty signature script, no outputs, lock time 0.
        bytes memory raw = abi.encodePacked(
            bytes4(0x02000000),
            bytes1(0x01),
            bytes32(0),
            bytes4(0),
            bytes1(0x00),
            bytes4(0xffffffff),
            bytes1(0x00),
            bytes4(0)
        );
        vm.expectRevert(BitcoinTxLib.BitcoinTxLib__Malformed.selector);
        lib.outputs(raw);
    }

    function test_firstScriptWith_findsTheFirstScriptOfThatPrefixAndLength() public view {
        for (uint256 i = 0; vm.keyExistsJson(json, string.concat(".valid[", vm.toString(i), "]")); i++) {
            string memory at = string.concat(".valid[", vm.toString(i), "]");
            bytes memory raw = json.readBytes(string.concat(at, ".raw"));
            bytes[] memory scripts = json.readBytesArray(string.concat(at, ".scripts"));
            for (uint256 j = 0; j < scripts.length; j++) {
                if (scripts[j].length < 2) continue;
                bytes2 prefix = bytes2(abi.encodePacked(scripts[j][0], scripts[j][1]));
                (bool found, bytes memory script) = lib.firstScriptWith(raw, prefix, scripts[j].length);
                assertTrue(found, at);
                // The first output with the same prefix and length, which may come before this one.
                for (uint256 k = 0; k <= j; k++) {
                    if (
                        scripts[k].length == scripts[j].length
                            && bytes2(abi.encodePacked(scripts[k][0], scripts[k][1])) == prefix
                    ) {
                        assertEq(script, scripts[k], at);
                        break;
                    }
                }
            }
            (bool none,) = lib.firstScriptWith(raw, bytes2(0xfefe), 22);
            assertFalse(none, at);
        }
    }

    function test_firstScriptWith_findsTheLastOfManyOutputs() public view {
        bytes memory raw = _manyOutputs(300);
        (bool found, bytes memory script) = lib.firstScriptWith(raw, bytes2(0x6a14), 22);
        assertTrue(found);
        assertEq(script, abi.encodePacked(bytes2(0x6a14), bytes20(uint160(0xbeef))));
    }

    function test_firstScriptWith_costGrowsWithTheOutputsAndNoFaster() public view {
        bytes memory few = _manyOutputs(500);
        bytes memory many = _manyOutputs(1000);
        uint256 before = gasleft();
        lib.firstScriptWith(few, bytes2(0x6a14), 22);
        uint256 forFew = before - gasleft();
        before = gasleft();
        lib.firstScriptWith(many, bytes2(0x6a14), 22);
        uint256 forMany = before - gasleft();
        // Twice the outputs costs about twice as much; a read that walked the outputs again for
        // each output would cost four times as much.
        assertLt(forMany, (forFew * 5) / 2);
    }

    function test_firstScriptWith_refusesATransactionCutShort() public {
        bytes memory raw = json.readBytes(".valid[0].raw");
        for (uint256 length = 0; length < raw.length; length++) {
            bytes memory cut = new bytes(length);
            for (uint256 k = 0; k < length; k++) {
                cut[k] = raw[k];
            }
            vm.expectRevert(BitcoinTxLib.BitcoinTxLib__Malformed.selector);
            lib.firstScriptWith(cut, bytes2(0x6a14), 22);
        }
    }

    /// @dev Version 3, one input, `count` pay-to-witness-key-hash outputs and then a data output
    ///      naming 0xbeef, and lock time 0.
    function _manyOutputs(uint256 count) internal pure returns (bytes memory raw) {
        uint256 outputBytes = 8 + 1 + 22;
        raw = new bytes(4 + 1 + 41 + 3 + (count + 1) * outputBytes + 4);
        raw[0] = 0x03;
        // One input: a zero outpoint, an empty signature script and a final sequence.
        raw[4] = 0x01;
        for (uint256 k = 0; k < 4; k++) {
            raw[5 + 36 + 1 + k] = 0xff;
        }
        // The output count, as a two-byte compact size.
        uint256 at = 46;
        raw[at] = 0xfd;
        // forge-lint: disable-next-line(unsafe-typecast)
        raw[at + 1] = bytes1(uint8((count + 1) & 0xff));
        // forge-lint: disable-next-line(unsafe-typecast)
        raw[at + 2] = bytes1(uint8((count + 1) >> 8));
        at += 3;
        for (uint256 i = 0; i <= count; i++) {
            // A value of one satoshi, then the script's length.
            raw[at] = 0x01;
            raw[at + 8] = bytes1(uint8(22));
            // The output's number is far below 2^160.
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes20 hash = bytes20(uint160(i + 1));
            bytes memory script = i < count
                ? abi.encodePacked(bytes2(0x0014), hash)
                : abi.encodePacked(bytes2(0x6a14), bytes20(uint160(0xbeef)));
            for (uint256 k = 0; k < 22; k++) {
                raw[at + 9 + k] = script[k];
            }
            at += outputBytes;
        }
    }
}
