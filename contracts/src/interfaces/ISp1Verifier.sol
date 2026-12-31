// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title ISp1Verifier
/// @notice The one call of SP1's verifier contract that the judges make (SPEC.md section 12, build
///         order step 5).
interface ISp1Verifier {
    /// @notice Checks a proof that a program ran to its end and committed some public values.
    /// @dev Reverts when the proof does not show it.
    /// @param programVKey The key of the program that ran
    /// @param publicValues The bytes the program committed
    /// @param proofBytes The proof, as SP1 writes one for a contract
    function verifyProof(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes) external view;
}
