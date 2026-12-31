// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title IMismatchJudge
/// @notice What a copy built from its seed should hold, as a proof of the rebuild shows it. The
///         circuit check compares it with what the operator committed (SPEC.md section 8, settled).
interface IMismatchJudge {
    /// @notice What a rebuild of a copy gives: the hashes its entry should hold besides its seed's.
    /// @param tables The SHA-256 of the encrypted tables
    /// @param commitments The SHA-256 of Celestia's commitments to the three blobs the tables are
    ///        cut into, published under the operator's namespace
    /// @param proofInputs The leaf hash of each proof coin's reveal script
    /// @param cancel The SHA-256 of the secret
    struct Rebuilt {
        bytes32 tables;
        bytes32 commitments;
        bytes32[3] proofInputs;
        bytes32 cancel;
    }

    /// @notice What the copy with circuit ID `id`, built from `seed` for `operator`, holds.
    /// @dev Reverts when `proof` does not show it.
    /// @param id The copy's circuit ID
    /// @param operator The operator that committed the copy. Its Bitcoin key ends the copy's reveal
    ///        scripts, and its address names the namespace the copy's blobs are published under.
    /// @param seed The copy's seed
    /// @param proof The proof of the rebuild
    function rebuilt(bytes32 id, address operator, bytes32 seed, bytes calldata proof)
        external
        view
        returns (Rebuilt memory);
}
