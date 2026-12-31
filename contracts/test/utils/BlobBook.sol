// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {SignatureChecks} from "../../src/SignatureChecks.sol";
import {ISignatureChecks} from "../../src/interfaces/ISignatureChecks.sol";
import {MuSig2Lib} from "../../src/libraries/MuSig2Lib.sol";

/// @dev The signature checks, with blobs a test writes down. A blob written here has a versioned hash
///      made from its data, and an item is in it when the data says so, whatever the opening holds. Any
///      other blob goes to the real check with its KZG openings, and so does every check of a nonce or
///      a signature.
contract BlobBook is ISignatureChecks {
    SignatureChecks internal immutable REAL = new SignatureChecks();
    mapping(bytes32 versionedHash => bytes) internal _data;

    /// @dev Writes a blob whose data starts with `data`, and returns its versioned hash.
    function write(bytes calldata data) external returns (bytes32 versionedHash) {
        versionedHash = bytes32((uint256(sha256(data)) & (type(uint256).max >> 8)) | (uint256(1) << 248));
        _data[versionedHash] = data;
    }

    function isInBlob(bytes32 versionedHash, bytes calldata item, uint256 offset, bytes calldata opening)
        external
        view
        returns (bool)
    {
        bytes memory data = _data[versionedHash];
        if (data.length == 0) return REAL.isInBlob(versionedHash, item, offset, opening);
        if (item.length == 0 || offset + item.length > data.length) return false;
        for (uint256 i = 0; i < item.length; i++) {
            if (data[offset + i] != item[i]) return false;
        }
        return true;
    }

    function aggregateKey(bytes calldata keys, uint256[] calldata hints)
        external
        view
        returns (MuSig2Lib.KeyAgg memory)
    {
        return REAL.aggregateKey(keys, hints);
    }

    function firstInvalidFinal(bytes32 outputKeyX, bytes calldata items) external view returns (uint256) {
        return REAL.firstInvalidFinal(outputKeyX, items);
    }

    function isValidFinal(bytes32 outputKeyX, bytes32 m, bytes32 r, bytes32 s) external view returns (bool) {
        return REAL.isValidFinal(outputKeyX, m, r, s);
    }

    function isValidNonce(bytes calldata nonce) external view returns (bool) {
        return REAL.isValidNonce(nonce);
    }

    function verifyPartialSignature(
        MuSig2Lib.KeyAgg calldata key,
        bytes calldata nonces,
        uint256 signerIndex,
        uint8 signerPrefix,
        bytes32 signerX,
        bytes32 s,
        bytes32 m
    ) external view returns (bool) {
        return REAL.verifyPartialSignature(key, nonces, signerIndex, signerPrefix, signerX, s, m);
    }
}
