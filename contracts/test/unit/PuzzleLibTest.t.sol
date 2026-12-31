// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {PuzzleLib} from "../../src/libraries/PuzzleLib.sol";

/// @dev Exposes the library's internal functions to the test.
contract PuzzleHarness {
    function seed(bytes32 seedBlockHash, uint64 epoch, address selection) external pure returns (bytes32) {
        return PuzzleLib.seed(seedBlockHash, epoch, selection);
    }

    function solutionHash(bytes32 epochSeed, uint64 epoch, address payout, uint256 nonce)
        external
        pure
        returns (bytes32)
    {
        return PuzzleLib.solutionHash(epochSeed, epoch, payout, nonce);
    }

    function claimHash(uint64 epoch, uint256 nonce, address payout, address miner) external pure returns (bytes32) {
        return PuzzleLib.claimHash(epoch, nonce, payout, miner);
    }

    function meetsTarget(bytes32 hash, uint256 target) external pure returns (bool) {
        return PuzzleLib.meetsTarget(hash, target);
    }
}

contract PuzzleLibTest is Test {
    PuzzleHarness internal puzzle;

    bytes32 internal constant SEED = keccak256("seed");
    uint64 internal constant EPOCH = 7;
    address internal constant PAYOUT = address(0xB001);
    address internal constant MINER = address(0xA11CE);
    bytes32 internal constant BLOCK_HASH = keccak256("block");
    address internal constant SELECTION = address(0x5E1EC7);

    function setUp() public {
        puzzle = new PuzzleHarness();
    }

    function test_seed_isKeccakOfThreeAbiEncodedWords() public view {
        bytes memory encoded = abi.encode(BLOCK_HASH, EPOCH, SELECTION);
        assertEq(encoded.length, 96);
        assertEq(puzzle.seed(BLOCK_HASH, EPOCH, SELECTION), keccak256(encoded));
    }

    function test_seed_changesWithEveryInput() public view {
        bytes32 base = puzzle.seed(BLOCK_HASH, EPOCH, SELECTION);
        assertNotEq(puzzle.seed(keccak256("other block"), EPOCH, SELECTION), base);
        assertNotEq(puzzle.seed(BLOCK_HASH, EPOCH + 1, SELECTION), base);
        assertNotEq(puzzle.seed(BLOCK_HASH, EPOCH, address(0x5E1EC8)), base);
    }

    function test_solutionHash_isKeccakOfFourAbiEncodedWords() public view {
        bytes memory encoded = abi.encode(SEED, EPOCH, PAYOUT, uint256(42));
        assertEq(encoded.length, 128);
        assertEq(puzzle.solutionHash(SEED, EPOCH, PAYOUT, 42), keccak256(encoded));
    }

    function test_solutionHash_changesWithEveryInput() public view {
        bytes32 base = puzzle.solutionHash(SEED, EPOCH, PAYOUT, 42);
        assertNotEq(puzzle.solutionHash(keccak256("other seed"), EPOCH, PAYOUT, 42), base);
        assertNotEq(puzzle.solutionHash(SEED, EPOCH + 1, PAYOUT, 42), base);
        assertNotEq(puzzle.solutionHash(SEED, EPOCH, address(0xB0B), 42), base);
        assertNotEq(puzzle.solutionHash(SEED, EPOCH, PAYOUT, 43), base);
    }

    function test_claimHash_isKeccakOfFourAbiEncodedWords() public view {
        bytes memory encoded = abi.encode(EPOCH, uint256(42), PAYOUT, MINER);
        assertEq(encoded.length, 128);
        assertEq(puzzle.claimHash(EPOCH, 42, PAYOUT, MINER), keccak256(encoded));
    }

    function test_claimHash_changesWithEveryInput() public view {
        bytes32 base = puzzle.claimHash(EPOCH, 42, PAYOUT, MINER);
        assertNotEq(puzzle.claimHash(EPOCH + 1, 42, PAYOUT, MINER), base);
        assertNotEq(puzzle.claimHash(EPOCH, 43, PAYOUT, MINER), base);
        assertNotEq(puzzle.claimHash(EPOCH, 42, address(0xB0B), MINER), base);
        assertNotEq(puzzle.claimHash(EPOCH, 42, PAYOUT, address(0xB0B)), base);
    }

    function test_meetsTarget_isStrictlyBelow() public view {
        bytes32 hash = bytes32(uint256(1000));
        assertTrue(puzzle.meetsTarget(hash, 1001));
        assertFalse(puzzle.meetsTarget(hash, 1000));
        assertFalse(puzzle.meetsTarget(hash, 999));
        assertFalse(puzzle.meetsTarget(bytes32(0), 0));
        assertTrue(puzzle.meetsTarget(bytes32(0), 1));
    }

    function testFuzz_solutionHash_isBoundToThePayout(bytes32 seed, uint64 epoch, address a, address b, uint256 nonce)
        public
        view
    {
        vm.assume(a != b);
        assertNotEq(puzzle.solutionHash(seed, epoch, a, nonce), puzzle.solutionHash(seed, epoch, b, nonce));
    }

    function testFuzz_claimHash_isBoundToTheMiner(uint64 epoch, uint256 nonce, address payout, address a, address b)
        public
        view
    {
        vm.assume(a != b);
        assertNotEq(puzzle.claimHash(epoch, nonce, payout, a), puzzle.claimHash(epoch, nonce, payout, b));
    }

    function testFuzz_meetsTarget_matchesIntegerComparison(bytes32 hash, uint256 target) public view {
        assertEq(puzzle.meetsTarget(hash, target), uint256(hash) < target);
    }
}
