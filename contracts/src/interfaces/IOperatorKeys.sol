// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title IOperatorKeys
/// @notice The Bitcoin key each operator's transactions are built with. A circuit's reveal scripts
///         end in a signature check against it, so a rebuild of the circuit needs it (SPEC.md
///         section 8, settled).
interface IOperatorKeys {
    /// @notice An operator's x-only Bitcoin key, or zero for an address that is no operator.
    /// @param operator The operator's Ethereum address
    function keyOf(address operator) external view returns (bytes32);
}
