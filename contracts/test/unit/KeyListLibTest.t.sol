// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ISelection} from "../../src/interfaces/ISelection.sol";
import {KeyListLib} from "../../src/libraries/KeyListLib.sol";
import {KeyListBook} from "../utils/KeyListBook.sol";

/// @dev The list of signing keys against the root and paths the TypeScript tools make
///      (src/keyList.ts), so a key the tools show is one the contracts take. The list is MINER's and
///      holds the public keys of the secret keys 1, 2 and 3.
contract KeyListLibTest is KeyListBook {
    bytes32 internal constant ROOT = 0xe8755253deb635ef8bacd1bb3ec85b6f1d4dd2a3c5384d34c2ee0b236a73c20a;
    bytes32 internal constant FIRST_LEAF = 0x266165bdfb44550b45964803d3dfb8b88fe0fe0efe92c59080033bffae0d3487;
    bytes32 internal constant SECOND_LEAF = 0x6baa067e94070b86a74a85e6befd9cf81ee5ee39b8415e2f4b951f415e5368dd;
    bytes32 internal constant THIRD_LEAF = 0x648e52efdf8c06cf1014381a8a96d3b730cb1c49c7529f2b270429c4580c2764;
    bytes32 internal constant LEFT = 0xf9bb58aff69e80c022de21462854881a8df7e36a3d9456ed3d3c8e0043ce0142;
    bytes32 internal constant RIGHT = 0x74514d211878ba4d6c6696131ec2c05950a1cae73078921e70710bf93471f857;
    uint256 internal constant DEPTH = 2;
    address internal constant MINER = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;

    bytes32[3] internal xs;

    function setUp() public {
        for (uint256 i = 0; i < 3; i++) {
            xs[i] = bytes32(vm.createWallet(i + 1).publicKeyX);
        }
    }

    /// @dev The library takes the entry and the key from calldata, so the checks call it from
    ///      outside.
    function verify(ISelection.Entry calldata entry, uint256 depth, uint256 position, ISelection.Key calldata key)
        external
        pure
        returns (bool)
    {
        return KeyListLib.verify(entry, depth, position, key);
    }

    /// @dev An entry whose reveal `miner` sent with the list under `root`.
    function _entry(address miner, bytes32 root) internal pure returns (ISelection.Entry memory entry) {
        (entry.miner, entry.keyRoot) = (miner, root);
    }

    function _key(uint8 prefix, bytes32 x, bytes32[] memory proof) internal pure returns (ISelection.Key memory) {
        return ISelection.Key({prefix: prefix, x: x, proof: proof});
    }

    function _path(bytes32 sibling, bytes32 above) internal pure returns (bytes32[] memory proof) {
        proof = new bytes32[](2);
        proof[0] = sibling;
        proof[1] = above;
    }

    function test_verify_takesTheRootAndPathsTheToolsMake() public view {
        assertEq(KeyListLib.leaf(MINER, 0, 2, xs[0]), FIRST_LEAF);
        assertEq(KeyListLib.leaf(MINER, 1, 2, xs[1]), SECOND_LEAF);
        assertEq(KeyListLib.leaf(MINER, 2, 2, xs[2]), THIRD_LEAF);
        ISelection.Entry memory entry = _entry(MINER, ROOT);
        assertTrue(this.verify(entry, DEPTH, 0, _key(2, xs[0], _path(SECOND_LEAF, RIGHT))));
        assertTrue(this.verify(entry, DEPTH, 1, _key(2, xs[1], _path(FIRST_LEAF, RIGHT))));
        assertTrue(this.verify(entry, DEPTH, 2, _key(2, xs[2], _path(bytes32(0), LEFT))));
    }

    function test_verify_refusesAKeyAtAnotherPlaceOfItsList() public view {
        ISelection.Key memory key = _key(2, xs[0], _path(SECOND_LEAF, RIGHT));
        for (uint256 position = 1; position < 8; position++) {
            assertFalse(this.verify(_entry(MINER, ROOT), DEPTH, position, key));
        }
    }

    function test_verify_refusesAKeyOfARootCopiedFromAnotherMiner() public view {
        ISelection.Key memory key = _key(2, xs[0], _path(SECOND_LEAF, RIGHT));
        assertFalse(this.verify(_entry(address(0xB0B), ROOT), DEPTH, 0, key));
    }

    function test_verify_refusesTheOtherPointOfAnX() public view {
        assertFalse(this.verify(_entry(MINER, ROOT), DEPTH, 0, _key(3, xs[0], _path(SECOND_LEAF, RIGHT))));
    }

    function test_verify_needsTheWholePathAndNoMore() public view {
        bytes32[] memory short = new bytes32[](1);
        short[0] = LEFT;
        assertFalse(this.verify(_entry(MINER, ROOT), DEPTH, 2, _key(2, xs[2], short)));
        bytes32[] memory long = new bytes32[](3);
        (long[0], long[1]) = (bytes32(0), LEFT);
        assertFalse(this.verify(_entry(MINER, ROOT), DEPTH, 2, _key(2, xs[2], long)));
    }

    function test_depthOf_holdsTheList() public pure {
        assertEq(KeyListLib.depthOf(1), 0);
        assertEq(KeyListLib.depthOf(2), 1);
        assertEq(KeyListLib.depthOf(3), 2);
        assertEq(KeyListLib.depthOf(8), 3);
        assertEq(KeyListLib.depthOf(9), 4);
        assertEq(KeyListLib.depthOf(1022), 10);
    }

    function testFuzz_verify_takesEveryKeyOfAListAtItsOwnPlaceOnly(uint8 length, uint8 at, uint8 shownAt) public {
        uint256 size = bound(length, 1, 9);
        uint256 position = bound(at, 0, size - 1);
        bytes32 root = _keyList(MINER, size);
        ISelection.Key memory key = _keyAt(root, position);
        uint256 depth = KeyListLib.depthOf(size);
        assertTrue(this.verify(_entry(MINER, root), depth, position, key));
        uint256 other = bound(shownAt, 0, 15);
        assertEq(this.verify(_entry(MINER, root), depth, other, key), other == position);
    }
}
