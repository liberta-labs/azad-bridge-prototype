// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title ISP1Verifier
/// @notice The two interfaces SP1's verifier contract in this folder imports by this file's name.
///         This file is this project's own: it declares what that contract implements and no more.
interface ISP1Verifier {
    /// @notice Checks a proof that a program ran to its end and committed some public values.
    /// @dev Reverts when the proof does not show it.
    /// @param programVKey The key of the program that ran
    /// @param publicValues The bytes the program committed
    /// @param proofBytes The proof, as SP1 writes one for a contract
    function verifyProof(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes) external view;
}

interface ISP1VerifierWithHash is ISP1Verifier {
    /// @notice The SHA-256 of the Groth16 verifying key the contract checks proofs against. A
    ///         proof starts with its first four bytes.
    function VERIFIER_HASH() external pure returns (bytes32);
}
