// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {BlockHeaderLib} from "../../src/libraries/BlockHeaderLib.sol";
import {BlockHeaders} from "../utils/BlockHeaders.sol";
import {HistoryStandIn} from "../utils/HistoryStandIn.sol";

contract BlockHeaderLibHarness {
    function numberAndRandom(bytes calldata header) external pure returns (uint256, bytes32) {
        return BlockHeaderLib.numberAndRandom(header);
    }

    function blockHash(uint256 number) external view returns (bytes32) {
        return BlockHeaderLib.blockHash(number);
    }
}

contract BlockHeaderLibTest is Test {
    BlockHeaderLibHarness internal lib;

    function setUp() public {
        lib = new BlockHeaderLibHarness();
    }

    function test_numberAndRandom_readsBothFromAHeader() public view {
        (uint256 number, bytes32 random) = lib.numberAndRandom(BlockHeaders.header(22_431_084, keccak256("random")));
        assertEq(number, 22_431_084);
        assertEq(random, keccak256("random"));
    }

    function test_numberAndRandom_readsBlockZero() public view {
        (uint256 number,) = lib.numberAndRandom(BlockHeaders.header(0, keccak256("random")));
        assertEq(number, 0);
    }

    function testFuzz_numberAndRandom_readsAnyNumberAndValue(uint64 number, bytes32 random) public view {
        (uint256 read, bytes32 value) = lib.numberAndRandom(BlockHeaders.header(number, random));
        assertEq(read, number);
        assertEq(value, random);
    }

    function test_numberAndRandom_refusesBytesPastTheList() public {
        bytes memory header = bytes.concat(BlockHeaders.header(5, keccak256("random")), hex"00");
        vm.expectRevert(BlockHeaderLib.BlockHeaderLib__BadHeader.selector);
        lib.numberAndRandom(header);
    }

    function test_numberAndRandom_refusesAListThatIsCutShort() public {
        bytes memory header = BlockHeaders.header(5, keccak256("random"));
        assembly {
            mstore(header, sub(mload(header), 1))
        }
        vm.expectRevert(BlockHeaderLib.BlockHeaderLib__BadHeader.selector);
        lib.numberAndRandom(header);
    }

    function test_numberAndRandom_refusesARandomValueThatIsNot32Bytes() public {
        vm.expectRevert(BlockHeaderLib.BlockHeaderLib__BadHeader.selector);
        lib.numberAndRandom(BlockHeaders.headerWithRandom(5, new bytes(31)));
    }

    function test_numberAndRandom_refusesWhatIsNotAList() public {
        vm.expectRevert(BlockHeaderLib.BlockHeaderLib__BadHeader.selector);
        lib.numberAndRandom(hex"8180");
    }

    /// @dev `count` fields of one byte each.
    function _oneByteFields(uint256 count) internal pure returns (bytes memory fields) {
        fields = new bytes(count);
        for (uint256 i = 0; i < count; i++) {
            fields[i] = 0x01;
        }
    }

    /// @dev Nothing after the random value is read. A field there that holds a list, which no header
    ///      has had so far, leaves the number and the random value as they are.
    function test_numberAndRandom_readsAHeaderWithAListFieldAfterTheRandomValue() public view {
        (uint256 number, bytes32 random) =
            lib.numberAndRandom(BlockHeaders.headerWithAListField(22_431_084, keccak256("random")));
        assertEq(number, 22_431_084);
        assertEq(random, keccak256("random"));
    }

    /// @dev The same for bytes after the random value that are no field at all: here a byte string
    ///      whose length runs past the end of the list. The caller's check of the header's hash is
    ///      what covers them.
    function test_numberAndRandom_readsNothingAfterTheRandomValue() public view {
        bytes memory header = BlockHeaders.headerWithMore(7, abi.encodePacked(keccak256("random")), hex"b9ffff");
        (uint256 number, bytes32 random) = lib.numberAndRandom(header);
        assertEq(number, 7);
        assertEq(random, keccak256("random"));
    }

    function test_numberAndRandom_readsAListThatEndsWithTheRandomValue() public view {
        // Thirteen fields of one byte, the ninth of which is the number, and the random value.
        bytes memory header = bytes.concat(hex"ee", _oneByteFields(13), hex"a0", keccak256("random"));
        (uint256 number, bytes32 random) = lib.numberAndRandom(header);
        assertEq(number, 1);
        assertEq(random, keccak256("random"));
    }

    function test_numberAndRandom_refusesAListThatEndsBeforeTheRandomValue() public {
        // Thirteen fields of one byte: the list ends where the random value would start.
        bytes memory header = bytes.concat(hex"cd", _oneByteFields(13));
        vm.expectRevert(BlockHeaderLib.BlockHeaderLib__BadHeader.selector);
        lib.numberAndRandom(header);
        // A list of nothing.
        vm.expectRevert(BlockHeaderLib.BlockHeaderLib__BadHeader.selector);
        lib.numberAndRandom(hex"c0");
    }

    /// @dev The fields up to the random value are byte strings in every header there has been, and a
    ///      list among them is still refused.
    function test_numberAndRandom_refusesAListFieldBeforeTheRandomValue() public {
        // The sixth field is a list of nothing.
        bytes memory header =
            bytes.concat(hex"ee", _oneByteFields(5), hex"c0", _oneByteFields(7), hex"a0", keccak256("random"));
        vm.expectRevert(BlockHeaderLib.BlockHeaderLib__BadHeader.selector);
        lib.numberAndRandom(header);
    }

    function test_blockHash_readsTheLast256Blocks() public {
        vm.roll(1000);
        vm.setBlockhash(744, keccak256("block 744"));
        assertEq(lib.blockHash(744), keccak256("block 744"));
    }

    function test_blockHash_isZeroForTheCurrentBlockAndLater() public {
        vm.roll(1000);
        assertEq(lib.blockHash(1000), bytes32(0));
        assertEq(lib.blockHash(1001), bytes32(0));
    }

    function test_blockHash_readsTheHistoryContractFurtherBack() public {
        vm.etch(BlockHeaderLib.HISTORY, address(new HistoryStandIn()).code);
        HistoryStandIn(payable(BlockHeaderLib.HISTORY)).set(1000, keccak256("block 1000"));
        vm.roll(1000 + BlockHeaderLib.HISTORY_BLOCKS);
        assertEq(lib.blockHash(1000), keccak256("block 1000"));
        vm.roll(1001 + BlockHeaderLib.HISTORY_BLOCKS);
        assertEq(lib.blockHash(1000), bytes32(0));
    }
}
