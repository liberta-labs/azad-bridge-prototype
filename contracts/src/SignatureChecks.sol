// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ISignatureChecks} from "./interfaces/ISignatureChecks.sol";
import {Bip340Lib} from "./libraries/Bip340Lib.sol";
import {MuSig2Lib} from "./libraries/MuSig2Lib.sol";
import {Secp256k1Lib} from "./libraries/Secp256k1Lib.sol";

/// @title SignatureChecks
/// @notice The checks a signing ceremony is judged by: aggregating a committee's key, verifying
///         its final signatures, checking one member's nonce or partial signature, and opening
///         an item a signer posted in a blob.
/// @dev Holds no state and only verifies. It is a contract of its own so the curve arithmetic
///      does not count against the size of the ceremony contract that calls it.
contract SignatureChecks is ISignatureChecks {
    // -------------------- Constants --------------------
    /// @notice The size of one final signature as `firstInvalidFinal` takes it: the message, r, s,
    ///         and the even y coordinate of the point with x coordinate r, 32 bytes each.
    uint256 public constant FINAL_ITEM_SIZE = 128;
    /// @notice The field elements in one blob (EIP-4844).
    uint256 public constant BLOB_ELEMENTS = 4096;
    /// @notice The data bytes one field element carries: its low 31 bytes. A field element is
    ///         below the BLS12-381 scalar field's order, so not every 32-byte value fits in one.
    uint256 public constant ELEMENT_DATA_BYTES = 31;
    /// @notice The data one blob carries.
    uint256 public constant BLOB_DATA_BYTES = BLOB_ELEMENTS * ELEMENT_DATA_BYTES;
    /// @dev The order of the BLS12-381 scalar field.
    uint256 internal constant BLS_MODULUS = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;
    /// @dev 7 to the power (BLS_MODULUS - 1) / 4096: a root of unity of order 4096, the one
    ///      EIP-4844 builds a blob's evaluation points from.
    uint256 internal constant ROOT_OF_UNITY = 0x564c0a11a0f704f4fc3e8acfe0f8245f0ad1347b378fbf96e206da11a5d36306;
    /// @dev BLOB_ELEMENTS is 2 to this power.
    uint256 internal constant ELEMENT_INDEX_BITS = 12;
    address internal constant POINT_EVALUATION = address(0x0a);
    /// @dev A KZG commitment and a KZG proof are each one compressed BLS12-381 G1 point.
    uint256 internal constant G1_SIZE = 48;
    /// @dev An opened field element in an opening: its value, then the proof of that value.
    uint256 internal constant OPENED_ELEMENT_SIZE = 32 + G1_SIZE;

    // -------------------- Functions --------------------

    /// @notice Aggregates a committee's keys and applies the Taproot tweak for an output with no
    ///         script path.
    /// @param keys The compressed member keys, 33 bytes each, in BIP-327 sorted order
    /// @param hints For each key, the x and y of that key times its BIP-327 coefficient, then the
    ///        x and y of the Taproot tweak times the generator
    /// @return The aggregate, whose `outputKeyX` is the key in the committee's Bitcoin output
    function aggregateKey(bytes calldata keys, uint256[] calldata hints)
        external
        view
        returns (MuSig2Lib.KeyAgg memory)
    {
        return MuSig2Lib.aggregate(keys, hints);
    }

    /// @notice Verifies a list of final signatures under one key.
    /// @param outputKeyX The x-only key every signature must verify under
    /// @param items The signatures, `FINAL_ITEM_SIZE` bytes each
    /// @return The position of the first signature that does not verify, or the number of
    ///         signatures when all of them do
    function firstInvalidFinal(bytes32 outputKeyX, bytes calldata items) external view returns (uint256) {
        if (items.length % FINAL_ITEM_SIZE != 0) revert SignatureChecks__BadItems();
        uint256 count = items.length / FINAL_ITEM_SIZE;
        for (uint256 i = 0; i < count; i++) {
            bytes32 m;
            uint256 rx;
            uint256 s;
            uint256 ry;
            assembly ("memory-safe") {
                let at := add(items.offset, mul(i, 128))
                m := calldataload(at)
                rx := calldataload(add(at, 0x20))
                s := calldataload(add(at, 0x40))
                ry := calldataload(add(at, 0x60))
            }
            if (!Bip340Lib.verify(uint256(outputKeyX), m, rx, s, ry)) return i;
        }
        return count;
    }

    /// @notice Whether (r, s) is a valid final signature of `m` under one key.
    /// @dev It works out the point with x coordinate r itself and takes no hint for it, so a false
    ///      answer is about the signature alone. A call that runs short of gas reverts.
    /// @param outputKeyX The x-only key
    /// @param m The 32-byte message
    /// @param r The first half of the signature
    /// @param s The second half of the signature
    function isValidFinal(bytes32 outputKeyX, bytes32 m, bytes32 r, bytes32 s) external view returns (bool) {
        (bool onCurve, uint256 ry) = Secp256k1Lib.decompress(2, uint256(r));
        return onCurve && Bip340Lib.verify(uint256(outputKeyX), m, uint256(r), uint256(s), ry);
    }

    /// @notice Whether 66 bytes are a valid public nonce: two compressed curve points.
    function isValidNonce(bytes calldata nonce) external view returns (bool) {
        return MuSig2Lib.isValidNonce(nonce);
    }

    /// @notice Whether one member's partial signature is valid, as BIP-327 PartialSigVerify
    ///         decides it.
    /// @dev Reverts when a nonce in `nonces` is not two curve points, or the signer's key is not
    ///      a curve point. Neither is a fault of the partial signature.
    /// @param key The committee's aggregated key
    /// @param nonces Every member's public nonce for the message, 66 bytes each
    /// @param signerIndex The position of the signer's nonce in `nonces`
    /// @param signerPrefix The prefix byte of the signer's compressed key
    /// @param signerX The x coordinate of the signer's key
    /// @param s The partial signature
    /// @param m The 32-byte message
    function verifyPartialSignature(
        MuSig2Lib.KeyAgg calldata key,
        bytes calldata nonces,
        uint256 signerIndex,
        uint8 signerPrefix,
        bytes32 signerX,
        bytes32 s,
        bytes32 m
    ) external view returns (bool) {
        return MuSig2Lib.verifyPartialSignature(key, nonces, signerIndex, signerPrefix, signerX, uint256(s), m);
    }

    /// @notice Whether `item` is the run of bytes at `offset` in the data a blob carries.
    /// @dev A blob's data is the low ELEMENT_DATA_BYTES bytes of each of its field elements, in
    ///      element order: element k carries data bytes 31k to 31k + 30. The top byte of each
    ///      element is not data, so every blob reads as data, whatever it holds.
    ///
    ///      Each element the item touches is opened with the point evaluation precompile
    ///      (EIP-4844). Element i of a blob is the blob's polynomial at ROOT_OF_UNITY to the
    ///      power of i's 12 bits reversed, and the point is worked out here, never taken from
    ///      the caller, so a value proven for one element cannot stand for another.
    ///
    ///      The precompile is only trusted when it answers as EIP-4844 says it does: on a chain
    ///      without it, a call to its address finds no code, succeeds, and returns nothing.
    /// @param versionedHash The blob's versioned hash, which the precompile checks the
    ///        commitment against
    /// @param item The bytes to check, at least one
    /// @param offset Where the item starts in the blob's data
    /// @param opening The blob's KZG commitment, then for each element the item touches, in
    ///        order, its 32-byte value and the KZG proof of that value
    /// @return Whether every opening holds and the elements' data at `offset` is `item`. False
    ///         for an item that does not fit in a blob's data or an opening of the wrong length
    function isInBlob(bytes32 versionedHash, bytes calldata item, uint256 offset, bytes calldata opening)
        external
        view
        returns (bool)
    {
        uint256 size = item.length;
        if (size == 0 || size > BLOB_DATA_BYTES || offset > BLOB_DATA_BYTES - size) return false;
        uint256 first = offset / ELEMENT_DATA_BYTES;
        uint256 elements = (offset + size - 1) / ELEMENT_DATA_BYTES - first + 1;
        if (opening.length != G1_SIZE + elements * OPENED_ELEMENT_SIZE) return false;

        // The elements' data, back to back. Each element is written as a whole word moved up one
        // byte, so its top byte drops off and its last byte spills past its data, where the next
        // element's write covers it. The extra byte at the end takes the last spill.
        bytes memory data = new bytes(elements * ELEMENT_DATA_BYTES + 1);
        for (uint256 k = 0; k < elements; k++) {
            (bool ok, bytes32 value) =
                _openElement(versionedHash, first + k, opening, G1_SIZE + k * OPENED_ELEMENT_SIZE);
            if (!ok) return false;
            assembly ("memory-safe") {
                mstore(add(add(data, 0x20), mul(k, ELEMENT_DATA_BYTES)), shl(8, value))
            }
        }
        bytes32 found;
        uint256 from = offset - first * ELEMENT_DATA_BYTES;
        assembly ("memory-safe") {
            found := keccak256(add(add(data, 0x20), from), size)
        }
        return found == keccak256(item);
    }

    /// @dev Opens blob element `index` with the value and proof at `at` in `opening`, against
    ///      the commitment at its start.
    /// @return ok Whether the precompile accepted the opening
    /// @return value The element's value
    function _openElement(bytes32 versionedHash, uint256 index, bytes calldata opening, uint256 at)
        internal
        view
        returns (bool ok, bytes32 value)
    {
        value = bytes32(opening[at:at + 32]);
        bytes memory input = abi.encodePacked(
            versionedHash, _pointOf(index), value, opening[0:G1_SIZE], opening[at + 32:at + OPENED_ELEMENT_SIZE]
        );
        // The call gets all the gas left, not the precompile's price, so a fork that raises the
        // price makes an opening dearer and never makes a valid one fail. A failed opening uses
        // all it was given, but it fails the accusation that sent it anyway.
        bytes memory output;
        (ok, output) = POINT_EVALUATION.staticcall(input);
        if (!ok || output.length != 64) return (false, value);
        (uint256 elementsOut, uint256 modulusOut) = abi.decode(output, (uint256, uint256));
        ok = elementsOut == BLOB_ELEMENTS && modulusOut == BLS_MODULUS;
    }

    /// @dev The point blob element `index` is the blob's polynomial at: ROOT_OF_UNITY to the
    ///      power of `index`'s ELEMENT_INDEX_BITS bits in reverse order.
    function _pointOf(uint256 index) internal pure returns (uint256 point) {
        uint256 exponent;
        for (uint256 bit = 0; bit < ELEMENT_INDEX_BITS; bit++) {
            exponent |= ((index >> bit) & 1) << (ELEMENT_INDEX_BITS - 1 - bit);
        }
        point = 1;
        for (uint256 base = ROOT_OF_UNITY; exponent != 0; exponent >>= 1) {
            if (exponent & 1 != 0) point = mulmod(point, base, BLS_MODULUS);
            base = mulmod(base, base, BLS_MODULUS);
        }
    }
}
