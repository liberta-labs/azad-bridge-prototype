// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ISp1Verifier} from "../../src/interfaces/ISp1Verifier.sol";

/// @dev TEST ONLY. Stands in for SP1's verifier contract: it takes a proof when the test said
///      beforehand that this proof shows this program committed these public values, and reverts
///      on anything else. It checks no proof.
contract StandInSp1Verifier is ISp1Verifier {
    error StandInSp1Verifier__NotShown();

    mapping(bytes32 claim => bool) internal _shown;

    /// @dev Says that `proofBytes` shows the program with `programVKey` committed `publicValues`.
    function show(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes) external {
        _shown[keccak256(abi.encode(programVKey, publicValues, proofBytes))] = true;
    }

    /// @inheritdoc ISp1Verifier
    function verifyProof(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes) external view {
        if (!_shown[keccak256(abi.encode(programVKey, publicValues, proofBytes))]) {
            revert StandInSp1Verifier__NotShown();
        }
    }
}
