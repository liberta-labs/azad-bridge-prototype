// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {KeyListLib} from "../../src/libraries/KeyListLib.sol";
import {Secp256k1Lib} from "../../src/libraries/Secp256k1Lib.sol";

/// @dev Lists of signing keys for the credits tests mine (SPEC.md rule 9): one key for each draw a
///      credit counts in, under the root its reveal registers. A test makes a list for each reveal
///      and shows a credit's key for a draw, with its path, wherever the contracts ask for it.
abstract contract KeyListBook is Test {
    /// @dev Every key of each list, by its root, and the miner it belongs to.
    mapping(bytes32 root => address) internal listMiner;
    mapping(bytes32 root => uint8[]) internal listPrefixes;
    mapping(bytes32 root => bytes32[]) internal listKeys;
    uint256 internal keyListsMade;

    /// @dev A list of `length` keys of their own for `miner`, and its root. Where `fixedPrefix` is
    ///      not zero, the key at `at` is the one given.
    function _keyList(address miner, uint256 length, uint256 at, uint8 fixedPrefix, bytes32 fixedX)
        internal
        returns (bytes32 root)
    {
        uint8[] memory prefixes = new uint8[](length);
        bytes32[] memory xs = new bytes32[](length);
        for (uint256 i = 0; i < length; i++) {
            if (fixedPrefix != 0 && i == at) {
                (prefixes[i], xs[i]) = (fixedPrefix, fixedX);
                continue;
            }
            (prefixes[i], xs[i]) = _freshKey();
        }
        return _keyListOf(miner, prefixes, xs);
    }

    /// @dev A list of `length` positions that all hold one key, for `miner`, and its root. Each
    ///      position still has a leaf of its own, so a key shown for one draw is no key for another.
    function _repeatedKeyList(address miner, uint256 length, uint8 prefix, bytes32 x) internal returns (bytes32) {
        uint8[] memory prefixes = new uint8[](length);
        bytes32[] memory xs = new bytes32[](length);
        for (uint256 i = 0; i < length; i++) {
            (prefixes[i], xs[i]) = (prefix, x);
        }
        return _keyListOf(miner, prefixes, xs);
    }

    /// @dev The list of the keys given, for `miner`, and its root.
    function _keyListOf(address miner, uint8[] memory prefixes, bytes32[] memory xs) internal returns (bytes32 root) {
        root = _rootOf(miner, prefixes, xs);
        listMiner[root] = miner;
        listPrefixes[root] = prefixes;
        listKeys[root] = xs;
    }

    /// @dev A list of `length` keys of their own for `miner`, and its root.
    function _keyList(address miner, uint256 length) internal returns (bytes32) {
        return _keyList(miner, length, 0, 0, bytes32(0));
    }

    /// @dev The key at `position` of the list under `root`, with its path, or an empty key where the
    ///      book has no such list or the list no such position.
    function _keyAt(bytes32 root, uint256 position) internal view returns (ISelection.Key memory key) {
        bytes32[] memory xs = listKeys[root];
        if (position >= xs.length) return key;
        uint8[] memory prefixes = listPrefixes[root];
        key.prefix = prefixes[position];
        key.x = xs[position];
        key.proof = _pathOf(_leavesOf(listMiner[root], prefixes, xs), position);
    }

    /// @dev The y coordinate a check-in hands in with `key`; zero where the key is no point.
    function _yOf(ISelection.Key memory key) internal view returns (uint256 y) {
        (, y) = Secp256k1Lib.decompress(key.prefix, uint256(key.x));
    }

    function _rootOf(address miner, uint8[] memory prefixes, bytes32[] memory xs) internal pure returns (bytes32) {
        bytes32[] memory level = _leavesOf(miner, prefixes, xs);
        while (level.length > 1) {
            level = _parents(level);
        }
        return level[0];
    }

    /// @dev The leaves of the tree over a list of `miner`'s, as many as its levels hold.
    function _leavesOf(address miner, uint8[] memory prefixes, bytes32[] memory xs)
        internal
        pure
        returns (bytes32[] memory leaves)
    {
        leaves = new bytes32[](uint256(1) << KeyListLib.depthOf(xs.length));
        for (uint256 i = 0; i < xs.length; i++) {
            leaves[i] = KeyListLib.leaf(miner, i, prefixes[i], xs[i]);
        }
    }

    /// @dev The path from the leaf at `index` to the root of the tree over `level`.
    function _pathOf(bytes32[] memory level, uint256 index) internal pure returns (bytes32[] memory path) {
        path = new bytes32[](KeyListLib.depthOf(level.length));
        for (uint256 d = 0; level.length > 1; d++) {
            path[d] = level[index ^ 1];
            level = _parents(level);
            index >>= 1;
        }
    }

    /// @dev The level of a tree above `level`: the hash of each pair of its nodes.
    function _parents(bytes32[] memory level) internal pure returns (bytes32[] memory above) {
        above = new bytes32[](level.length / 2);
        for (uint256 i = 0; i < above.length; i++) {
            above[i] = keccak256(abi.encode(level[2 * i], level[2 * i + 1]));
        }
    }

    function _freshKey() internal returns (uint8 prefix, bytes32 x) {
        Vm.Wallet memory wallet = vm.createWallet(uint256(keccak256(abi.encode("key list", keyListsMade++))));
        return (uint8(2 + (wallet.publicKeyY & 1)), bytes32(wallet.publicKeyX));
    }
}
