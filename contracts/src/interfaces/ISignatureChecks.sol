// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

import {MuSig2Lib} from "../libraries/MuSig2Lib.sol";

/// @title ISignatureChecks
/// @notice The checks the ceremony contract relies on, kept in a contract of their own.
/// @dev Declares every function and error in SignatureChecks' ABI.
interface ISignatureChecks {
    // -------------------- Errors --------------------

    error SignatureChecks__BadItems();

    // -------------------- Functions --------------------

    function aggregateKey(bytes calldata keys, uint256[] calldata hints) external view returns (MuSig2Lib.KeyAgg memory);

    function firstInvalidFinal(bytes32 outputKeyX, bytes calldata items) external view returns (uint256);

    function isValidFinal(bytes32 outputKeyX, bytes32 m, bytes32 r, bytes32 s) external view returns (bool);

    function isValidNonce(bytes calldata nonce) external view returns (bool);

    function verifyPartialSignature(
        MuSig2Lib.KeyAgg calldata key,
        bytes calldata nonces,
        uint256 signerIndex,
        uint8 signerPrefix,
        bytes32 signerX,
        bytes32 s,
        bytes32 m
    ) external view returns (bool);

    function isInBlob(bytes32 versionedHash, bytes calldata item, uint256 offset, bytes calldata opening)
        external
        view
        returns (bool);
}
