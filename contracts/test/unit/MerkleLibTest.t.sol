// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {MerkleLib} from "../../src/libraries/MerkleLib.sol";

/// @dev Exposes the library's internal functions to the test.
contract MerkleHarness {
    function root(bytes calldata data, uint256 itemSize) external pure returns (bytes32) {
        return MerkleLib.root(data, itemSize);
    }

    function verify(bytes32 expected, bytes memory item, uint256 index, uint256 count, bytes32[] memory proof)
        external
        pure
        returns (bool)
    {
        return MerkleLib.verify(expected, item, index, count, proof);
    }
}

contract MerkleLibTest is Test {
    MerkleHarness internal merkle;

    function setUp() public {
        merkle = new MerkleHarness();
    }

    function _items(uint256 count, uint256 itemSize) internal pure returns (bytes memory data) {
        for (uint256 i = 0; i < count; i++) {
            data = bytes.concat(data, _item(i, itemSize));
        }
    }

    function _item(uint256 i, uint256 itemSize) internal pure returns (bytes memory item) {
        item = new bytes(itemSize);
        for (uint256 j = 0; j < itemSize; j++) {
            item[j] = bytes1(uint8(uint256(keccak256(abi.encode(i, j)))));
        }
    }

    /// @dev A plain reference: every level as its own array.
    function _referenceLevels(uint256 count, uint256 itemSize) internal pure returns (bytes32[][] memory levels) {
        uint256 depth = 1;
        for (uint256 n = count; n > 1; n = (n + 1) / 2) {
            depth++;
        }
        levels = new bytes32[][](depth);
        levels[0] = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            levels[0][i] = keccak256(_item(i, itemSize));
        }
        for (uint256 d = 1; d < depth; d++) {
            bytes32[] memory below = levels[d - 1];
            levels[d] = new bytes32[]((below.length + 1) / 2);
            for (uint256 i = 0; i < levels[d].length; i++) {
                levels[d][i] =
                    2 * i + 1 < below.length ? keccak256(abi.encode(below[2 * i], below[2 * i + 1])) : below[2 * i];
            }
        }
    }

    function _proof(bytes32[][] memory levels, uint256 index) internal pure returns (bytes32[] memory proof) {
        bytes32[] memory full = new bytes32[](levels.length);
        uint256 used = 0;
        for (uint256 d = 0; d + 1 < levels.length; d++) {
            uint256 sibling = index ^ 1;
            if (sibling < levels[d].length) full[used++] = levels[d][sibling];
            index /= 2;
        }
        proof = new bytes32[](used);
        for (uint256 i = 0; i < used; i++) {
            proof[i] = full[i];
        }
    }

    function test_root_ofOneItemIsItsHash() public view {
        bytes memory item = _item(0, 66);
        assertEq(merkle.root(item, 66), keccak256(item));
    }

    function test_root_matchesTheReferenceForEveryShape() public view {
        for (uint256 count = 1; count <= 17; count++) {
            bytes32[][] memory levels = _referenceLevels(count, 66);
            assertEq(merkle.root(_items(count, 66), 66), levels[levels.length - 1][0], vm.toString(count));
            levels = _referenceLevels(count, 32);
            assertEq(merkle.root(_items(count, 32), 32), levels[levels.length - 1][0], vm.toString(count));
        }
    }

    function test_root_rejectsBadItems() public {
        vm.expectRevert(MerkleLib.MerkleLib__BadItems.selector);
        merkle.root("", 32);
        vm.expectRevert(MerkleLib.MerkleLib__BadItems.selector);
        merkle.root(_items(3, 32), 0);
        vm.expectRevert(MerkleLib.MerkleLib__BadItems.selector);
        merkle.root(_items(2, 64), 64);
        vm.expectRevert(MerkleLib.MerkleLib__BadItems.selector);
        merkle.root(new bytes(65), 32);
    }

    function test_verify_acceptsEveryItemOfEveryShape() public view {
        for (uint256 count = 1; count <= 17; count++) {
            bytes32[][] memory levels = _referenceLevels(count, 66);
            bytes32 expected = merkle.root(_items(count, 66), 66);
            for (uint256 index = 0; index < count; index++) {
                assertTrue(merkle.verify(expected, _item(index, 66), index, count, _proof(levels, index)));
            }
        }
    }

    function test_verify_rejectsTheWrongItemPositionOrProof() public view {
        uint256 count = 11;
        bytes32[][] memory levels = _referenceLevels(count, 66);
        bytes32 expected = merkle.root(_items(count, 66), 66);
        for (uint256 index = 0; index < count; index++) {
            bytes32[] memory proof = _proof(levels, index);
            bytes memory item = _item(index, 66);
            assertFalse(merkle.verify(expected, _item(index + 1, 66), index, count, proof));
            assertFalse(merkle.verify(expected, item, (index + 1) % count, count, proof));
            // A longer list changes the path only for the last item, which then needs a sibling.
            if (index == count - 1) assertFalse(merkle.verify(expected, item, index, count + 1, proof));
            assertFalse(merkle.verify(expected, item, index, count, new bytes32[](0)));
            assertFalse(merkle.verify(bytes32(uint256(expected) ^ 1), item, index, count, proof));
            if (proof.length > 0) {
                proof[0] = bytes32(uint256(proof[0]) ^ 1);
                assertFalse(merkle.verify(expected, item, index, count, proof));
            }
            bytes32[] memory longer = new bytes32[](proof.length + 1);
            assertFalse(merkle.verify(expected, item, index, count, longer));
        }
    }

    function test_verify_rejectsAnIndexPastTheEnd() public view {
        bytes memory item = _item(0, 66);
        assertFalse(merkle.verify(keccak256(item), item, 1, 1, new bytes32[](0)));
        assertFalse(merkle.verify(keccak256(item), item, 0, 0, new bytes32[](0)));
    }

    function test_verify_neverTakesAParentForALeaf() public view {
        // Two leaves whose parent is the root. The 64 bytes that hash to the root are not an item.
        bytes32[][] memory levels = _referenceLevels(2, 66);
        bytes memory inner = abi.encode(levels[0][0], levels[0][1]);
        assertEq(keccak256(inner), levels[1][0]);
        assertFalse(merkle.verify(levels[1][0], inner, 0, 1, new bytes32[](0)));
    }
}
