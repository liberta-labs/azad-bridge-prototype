// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {BitcoinMerkleLib} from "../../src/libraries/BitcoinMerkleLib.sol";
import {BitcoinBlocks} from "../utils/BitcoinBlocks.sol";

/// @dev Reaches the library's internal functions, which take calldata.
contract BitcoinMerkleHarness {
    function verify(bytes32 root, bytes32 txid, uint256 index, bytes32[] calldata proof) external pure returns (bool) {
        return BitcoinMerkleLib.verify(root, txid, index, proof);
    }
}

contract BitcoinMerkleLibTest is Test, BitcoinBlocks {
    BitcoinMerkleHarness internal lib;

    function setUp() public {
        lib = new BitcoinMerkleHarness();
    }

    function test_verify_acceptsEveryTransactionOfARealBlock() public view {
        bytes32[] memory txids = _realTxids();
        bytes32 realRoot = _reverse(REAL_ROOT_SHOWN);
        for (uint256 i = 0; i < txids.length; i++) {
            (bytes32 root, bytes32[] memory proof) = _tree(txids, i);
            // The helper builds the root Bitcoin itself committed to in the block's header.
            assertEq(root, realRoot);
            assertEq(proof.length, 2);
            assertTrue(lib.verify(realRoot, txids[i], i, proof));
        }
    }

    function test_verify_rejectsAnotherPositionTransactionOrRoot() public view {
        bytes32[] memory txids = _realTxids();
        (bytes32 root, bytes32[] memory proof) = _tree(txids, 2);
        assertTrue(lib.verify(root, txids[2], 2, proof));
        assertFalse(lib.verify(root, txids[2], 3, proof));
        assertFalse(lib.verify(root, txids[1], 2, proof));
        assertFalse(lib.verify(root ^ bytes32(uint256(1)), txids[2], 2, proof));
        proof[0] ^= bytes32(uint256(1));
        assertFalse(lib.verify(root, txids[2], 2, proof));
    }

    function test_verify_rejectsAProofOfTheWrongLength() public view {
        bytes32[] memory txids = _realTxids();
        (bytes32 root, bytes32[] memory proof) = _tree(txids, 3);
        bytes32[] memory short = new bytes32[](1);
        short[0] = proof[0];
        assertFalse(lib.verify(root, txids[3], 3, short));
        // A position past what the proof's length allows is refused, whatever the hashes say.
        assertFalse(lib.verify(root, txids[3], 3 + 4, proof));
        bytes32[] memory long = new bytes32[](3);
        (long[0], long[1], long[2]) = (proof[0], proof[1], bytes32(0));
        assertFalse(lib.verify(root, txids[3], 3, long));
    }

    function test_verify_aBlockWithOneTransaction() public view {
        bytes32 txid = keccak256("the only transaction");
        assertTrue(lib.verify(txid, txid, 0, new bytes32[](0)));
        assertFalse(lib.verify(txid, txid, 1, new bytes32[](0)));
    }

    /// @dev With three transactions the last is paired with itself.
    function test_verify_anOddLevelPairsItsLastNodeWithItself() public view {
        bytes32[] memory txids = new bytes32[](3);
        (txids[0], txids[1], txids[2]) = (keccak256("a"), keccak256("b"), keccak256("c"));
        bytes32 expected = _hashPair(_hashPair(txids[0], txids[1]), _hashPair(txids[2], txids[2]));
        (bytes32 root, bytes32[] memory proof) = _tree(txids, 2);
        assertEq(root, expected);
        assertEq(proof[0], txids[2]);
        assertTrue(lib.verify(root, txids[2], 2, proof));
        // Bitcoin's tree repeats that last transaction at position 3, so the same proof holds
        // there too. The transaction is in the block either way.
        assertTrue(lib.verify(root, txids[2], 3, proof));
        assertFalse(lib.verify(root, txids[2], 1, proof));
    }

    function testFuzz_verify_acceptsEveryPositionOfAnyBlock(uint8 size, uint8 position, bytes32 seed) public view {
        uint256 count = bound(size, 1, 33);
        uint256 index = bound(position, 0, count - 1);
        bytes32 txid = keccak256(abi.encode("the transaction", seed));
        bytes32[] memory txids = _blockWith(txid, index, count);
        (bytes32 root, bytes32[] memory proof) = _tree(txids, index);
        assertTrue(lib.verify(root, txid, index, proof));
        assertFalse(lib.verify(root, txid ^ bytes32(uint256(1)), index, proof));
        // A transaction that is paired with itself also verifies at the position beside it.
        if (count > 1 && proof[0] != txid) assertFalse(lib.verify(root, txid, index ^ 1, proof));
    }
}
