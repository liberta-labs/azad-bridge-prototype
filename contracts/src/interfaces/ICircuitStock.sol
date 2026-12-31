// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

/// @title ICircuitStock
/// @notice What the stage 2 transaction set reads of the circuit check: what a commit holds, to check
///         a circuit's entry against it. The set keeps the order the commits cleared in itself
///         (IOperatorRegister.addCommit).
interface ICircuitStock {
    /// @notice What a commit holds for the stock.
    /// @param root The root over the copies' entries
    /// @param kept A bitmap over positions of the copies the draw keeps
    /// @param copies How many copies the commit holds
    struct Stock {
        bytes32 root;
        uint256[2] kept;
        uint16 copies;
    }

    /// @notice The copies the draw keeps of every `COPIES_PER_KEPT` committed, rounded down.
    function COPIES_PER_KEPT() external view returns (uint256);

    /// @notice What a commit holds for the stock.
    /// @param operator The committing operator
    /// @param number The commit's number
    function stockOf(address operator, uint64 number) external view returns (Stock memory);
}
