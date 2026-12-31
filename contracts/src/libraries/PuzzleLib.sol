// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title PuzzleLib
/// @notice The seat-mining puzzle. A miner hashes the epoch's seed, the epoch number, a payout
///         address and a nonce it varies. A solution is a nonce whose hash is below the target,
///         and lower hashes rank higher.
/// @dev The payout address is the address a solution is mined for, which may be a pool's. The
///      puzzle does not name the miner, so a miner first posts `claimHash`, which names it and
///      shows nothing of the solution, and reveals the solution later. The earliest claim of a
///      solution holds its places, so a solution still counts only for whoever found it first
///      (SPEC.md section 8, settled). The signing key is not part of the puzzle either: the
///      miner attaches one when it reveals a solution.
///
///      The inputs are ABI-encoded, four 32-byte words, so the off-chain miner hashes exactly
///      128 bytes and no two different inputs can produce the same encoding. 128 bytes fit in one
///      block of keccak256, so whoever computes a hash knows every byte of its input. A pool
///      therefore cannot hand its members a hash already part-way done with the payout address
///      hidden in it, which would leave a member unable to claim what it finds.
library PuzzleLib {
    /// @notice The seed of an epoch, made from the hash of the block its mining opened in.
    /// @dev The epoch number and the contract address are mixed in so that no two epochs, and no
    ///      two deployments, share a seed. Three ABI-encoded 32-byte words, 96 bytes.
    /// @param seedBlockHash The hash of the epoch's seed block
    /// @param epoch The epoch the seed is for
    /// @param selection The contract mining the epoch's ranking
    function seed(bytes32 seedBlockHash, uint64 epoch, address selection) internal pure returns (bytes32) {
        return keccak256(abi.encode(seedBlockHash, epoch, selection));
    }

    /// @notice The hash a miner is trying to get below the target.
    /// @param epochSeed The epoch's seed, as `seed` makes it
    /// @param epoch The epoch the solution is for
    /// @param payout The address the solution is mined for
    /// @param nonce The value the miner varies to get a new hash on each attempt
    function solutionHash(bytes32 epochSeed, uint64 epoch, address payout, uint256 nonce)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epochSeed, epoch, payout, nonce));
    }

    /// @notice What a miner posts to claim a solution before it shows the solution.
    /// @dev Four ABI-encoded 32-byte words. The miner is in it, so a copy of a claim names the
    ///      same miner, and only that address can reveal under it.
    /// @param epoch The epoch the solution is for
    /// @param nonce The solution's nonce
    /// @param payout The address the solution was mined for
    /// @param miner The address that will reveal the solution and sign for its place
    function claimHash(uint64 epoch, uint256 nonce, address payout, address miner) internal pure returns (bytes32) {
        return keccak256(abi.encode(epoch, nonce, payout, miner));
    }

    /// @notice Whether a hash is low enough to be accepted. A hash equal to the target is not.
    function meetsTarget(bytes32 hash, uint256 target) internal pure returns (bool) {
        return uint256(hash) < target;
    }
}
