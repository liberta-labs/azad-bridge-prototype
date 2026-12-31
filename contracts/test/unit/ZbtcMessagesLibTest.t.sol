// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {ZbtcMessagesLib} from "../../src/libraries/ZbtcMessagesLib.sol";
import {ZbtcContents} from "../utils/MockAztecMessages.sol";

/// @dev The contents are built here from hand-written bytes, apart from the library's code.
contract ZbtcMessagesLibTest is Test {
    ZbtcContents internal contents;

    function setUp() public {
        contents = new ZbtcContents();
    }

    function test_mintContent_matchesItsLayout() public view {
        // "azad-btc/zbtc/mint", then 5,000,000 as 8 bytes.
        bytes memory raw = abi.encodePacked(hex"617a61642d6274632f7a6274632f6d696e74", hex"00000000004c4b40");
        assertEq(contents.mintContent(5_000_000), _sha256ToField(raw));
    }

    function test_refundContent_matchesItsLayout() public view {
        // "azad-btc/zbtc/refund", then 5,012,500 as 8 bytes.
        bytes memory raw = abi.encodePacked(hex"617a61642d6274632f7a6274632f726566756e64", hex"00000000004c7c14");
        assertEq(contents.refundContent(5_012_500), _sha256ToField(raw));
    }

    function test_burnContent_matchesItsLayout() public view {
        bytes memory script = abi.encodePacked(hex"0014", bytes20(0x1111111111111111111111111111111111111111));
        bytes32 refundHash = bytes32(uint256(0xaaaa));
        bytes32 secretHash = bytes32(uint256(0xbbbb));
        // "azad-btc/zbtc/burn", the fee 10,000 as 8 bytes, the length 22, the script padded to 34
        // bytes, then the two hashes.
        bytes memory raw = abi.encodePacked(
            hex"617a61642d6274632f7a6274632f6275726e",
            hex"0000000000002710",
            hex"16",
            hex"0014",
            bytes20(0x1111111111111111111111111111111111111111),
            bytes12(0),
            refundHash,
            secretHash
        );
        assertEq(contents.burnContent(script, 10_000, refundHash, secretHash), _sha256ToField(raw));
    }

    function test_burnContent_refusesALongScript() public {
        vm.expectRevert(abi.encodeWithSelector(ZbtcMessagesLib.ZbtcMessagesLib__ScriptTooLong.selector, 35));
        contents.burnContent(new bytes(35), 0, 0, 0);
    }

    function _sha256ToField(bytes memory data) internal pure returns (bytes32) {
        return sha256(data) >> 8;
    }
}
