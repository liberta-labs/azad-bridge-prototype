// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

import {IOperatorKeys} from "./IOperatorKeys.sol";

/// @title IOperatorRegister
/// @notice A bridge version's register of operators, as the contracts beside it use it: the
///         selection contract, which takes an operator place only from an operator on it that can
///         back a request, and the circuit check, which hands it every commit that clears (SPEC.md
///         section 8, settled).
interface IOperatorRegister is IOperatorKeys {
    /// @notice An address's position in the register, plus one. Zero for an address that has not
    ///         registered. A position never changes and fits 32 bits with one added.
    /// @param account The address
    function operatorSlot(address account) external view returns (uint256);

    /// @notice An address's position in the register, plus one, while it can back a request: it has
    ///         registered, it holds a free share of its epoch bond that the opening after the next
    ///         one counts, and it holds a circuit that may still be handed out. Zero otherwise.
    /// @param account The address
    function backedSlot(address account) external view returns (uint256);

    /// @notice Adds a commit that cleared to its operator's stock, at the end of it. Its circuits are
    ///         handed out from the opening after the next one on. Only the circuit check may call it.
    /// @param operator The committing operator's address
    /// @param number The commit's number
    /// @param kept How many copies the commit's draw keeps, each of them a circuit
    /// @param drawBlock The block whose random value drew the copies to open, which the circuits'
    ///        lifetime is counted from
    function addCommit(address operator, uint64 number, uint256 kept, uint64 drawBlock) external;
}
