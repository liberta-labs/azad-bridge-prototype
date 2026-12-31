// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IDAOracle} from "blobstream-contracts/IDAOracle.sol";

/// @title ICelestiaRoots
/// @notice A light client of Celestia's data roots in Blobstream's shape (SPEC.md section 8,
///         settled). It keeps the root of each range of Celestia blocks' data roots it is given,
///         under a nonce, and every root it keeps stays. Its ranges follow one another with no gap,
///         so every block from `firstBlock` up to, not including, `latestBlock` has its data root
///         in one of them. `verifyAttestation` says whether a block's height and data root are in
///         the range kept under a nonce.
interface ICelestiaRoots is IDAOracle {
    /// @notice The height of the first block of the first range.
    function firstBlock() external view returns (uint64);

    /// @notice The height after the last range's last block. No block from here on has its data
    ///         root in a range yet.
    function latestBlock() external view returns (uint64);
}
