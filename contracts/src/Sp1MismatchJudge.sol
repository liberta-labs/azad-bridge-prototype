// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IMismatchJudge} from "./interfaces/IMismatchJudge.sol";
import {IOperatorKeys} from "./interfaces/IOperatorKeys.sol";
import {ISp1Verifier} from "./interfaces/ISp1Verifier.sol";

/// @title Sp1MismatchJudge
/// @notice Says what a copy built from its seed holds, on the word of an SP1 proof that the rebuild
///         program ran (SPEC.md section 12, build order step 5). The program rebuilds the circuit
///         from its seed with the code an operator builds it with, and commits what the rebuild
///         depends on and what it gives.
/// @dev No key and no owner: the verifier, the two program keys and the key source are fixed at
///      deployment.
///
///      The public values the proof is checked against are worked out here, from what the caller
///      holds and from what the challenger says the rebuild gave. So a proof of a rebuild for
///      another circuit ID, seed, operator key, operator address or claim program, or one that
///      gave other values than the challenger states, does not check. They are eleven words in
///      Solidity's standard encoding: the claim program's key, the circuit's ID, the seed, the
///      operator's key, the operator's address, the hash of the encrypted tables, the hash of
///      Celestia's commitments to its blobs, the three proof inputs, and the cancel.
contract Sp1MismatchJudge is IMismatchJudge {
    // -------------------- Errors --------------------
    error Sp1MismatchJudge__BadSettings();
    error Sp1MismatchJudge__NoKey(address operator);

    // -------------------- Immutables --------------------
    /// @notice SP1's verifier contract.
    ISp1Verifier public immutable VERIFIER;
    /// @notice The key of the rebuild program, the only program whose proofs are taken.
    bytes32 public immutable PROGRAM_KEY;
    /// @notice The key of the claim program every circuit is built for. A circuit's key is made
    ///         from it and from the circuit's ID, so the rebuild is of a circuit for that program.
    bytes32 public immutable CLAIM_KEY;
    /// @notice Where an operator's Bitcoin key is read.
    IOperatorKeys public immutable KEYS;

    // -------------------- Constructor --------------------
    /// @param verifier SP1's verifier contract
    /// @param programKey The rebuild program's key
    /// @param claimKey The claim program's key
    /// @param keys Where an operator's Bitcoin key is read
    constructor(ISp1Verifier verifier, bytes32 programKey, bytes32 claimKey, IOperatorKeys keys) {
        if (
            address(verifier) == address(0) || programKey == bytes32(0) || claimKey == bytes32(0)
                || address(keys) == address(0)
        ) revert Sp1MismatchJudge__BadSettings();
        VERIFIER = verifier;
        PROGRAM_KEY = programKey;
        CLAIM_KEY = claimKey;
        KEYS = keys;
    }

    // -------------------- Functions --------------------

    /// @inheritdoc IMismatchJudge
    /// @dev `proof` is the standard encoding of what the rebuild gave and of SP1's proof of it. An
    ///      address the key source does not know has no reveal scripts to rebuild, so no rebuild of
    ///      its copies is taken.
    function rebuilt(bytes32 id, address operator, bytes32 seed, bytes calldata proof)
        external
        view
        returns (Rebuilt memory r)
    {
        bytes32 operatorKey = KEYS.keyOf(operator);
        if (operatorKey == bytes32(0)) revert Sp1MismatchJudge__NoKey(operator);
        bytes memory sp1Proof;
        (r, sp1Proof) = abi.decode(proof, (Rebuilt, bytes));
        VERIFIER.verifyProof(
            PROGRAM_KEY,
            abi.encode(CLAIM_KEY, id, seed, operatorKey, operator, r.tables, r.commitments, r.proofInputs, r.cancel),
            sp1Proof
        );
    }
}
