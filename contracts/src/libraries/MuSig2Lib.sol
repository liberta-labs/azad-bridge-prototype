// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Bip340Lib} from "./Bip340Lib.sol";
import {Secp256k1Lib} from "./Secp256k1Lib.sol";

/// @title MuSig2Lib
/// @notice The parts of BIP-327 (MuSig2) a contract needs to judge a signing ceremony: key
///         aggregation and the check of one signer's partial signature. It only verifies.
/// @dev Key aggregation follows BIP-327 KeyAgg, then applies one x-only tweak, the BIP-341
///      Taproot tweak for an output with no script path. The result is the key a committee's
///      final signatures verify against.
///
///      Aggregation needs one multiple of each member key. The caller supplies those multiples
///      and the library confirms each one, which costs far less than computing it. The check of a
///      partial signature computes everything itself, so nothing the accuser supplies can make a
///      valid partial signature look invalid.
library MuSig2Lib {
    // -------------------- Errors --------------------
    error MuSig2Lib__BadKeyList();
    error MuSig2Lib__BadHint(uint256 index);
    error MuSig2Lib__KeyAtInfinity();
    error MuSig2Lib__TweakOutOfRange();
    error MuSig2Lib__BadNonceList();
    error MuSig2Lib__InvalidNonce(uint256 index);
    error MuSig2Lib__InvalidSignerKey();

    // -------------------- Constants --------------------
    /// @dev SHA-256 of the tag "KeyAgg list".
    bytes32 internal constant LIST_TAG = 0x481c971c3c0b46d7f0b275ae598d4e2c7ed7319c594a5c6ec79ea0d4990294f0;
    /// @dev SHA-256 of the tag "KeyAgg coefficient".
    bytes32 internal constant COEFFICIENT_TAG = 0xbfc904034d1c88e8c80e22e53d24566d64824ed6427281c09100f94dcd52c981;
    /// @dev SHA-256 of the tag "MuSig/noncecoef".
    bytes32 internal constant NONCE_COEFFICIENT_TAG =
        0x5a6d45f6da29e651cb1ba2b8ac2cdd4ebc15c2fbb289f0cc821bbf0a34095f32;
    /// @dev SHA-256 of the tag "TapTweak".
    bytes32 internal constant TAP_TWEAK_TAG = 0xe80fe1639c9ca050e3af1b39c143c63e429cbceb15d940fbb5c5a1f4af57c5e9;

    uint256 internal constant KEY_SIZE = 33;
    /// @dev A public nonce is two compressed points.
    uint256 internal constant NONCE_SIZE = 66;

    // -------------------- Types --------------------

    /// @notice What a ceremony keeps about an aggregated key.
    /// @param outputKeyX The x-only key final signatures verify against
    /// @param internalKeyX The x-only aggregate before any tweak
    /// @param listHash The BIP-327 hash of the member key list
    /// @param secondKeyX The x coordinate of the list's second distinct key; zero when every key
    ///        in the list is the same
    /// @param secondKeyPrefix The prefix byte of that key; zero when every key is the same
    /// @param accNegated True when the tweak was applied to the negated aggregate, which happens
    ///        when the aggregate before the tweak has an odd y
    /// @param outputKeyOdd True when the point behind `outputKeyX` has an odd y
    struct KeyAgg {
        bytes32 outputKeyX;
        bytes32 internalKeyX;
        bytes32 listHash;
        bytes32 secondKeyX;
        uint8 secondKeyPrefix;
        bool accNegated;
        bool outputKeyOdd;
    }

    /// @dev One signing session as the partial-signature check sees it: the sums of every
    ///      signer's two nonce points, the two points of the signer being checked, and the values
    ///      derived from them. `b` is the nonce coefficient, `finalNonceOdd` the parity of the
    ///      session's final nonce, and `c` the scalar the signer's key is multiplied by.
    struct NonceSums {
        bool firstAtInfinity;
        uint256 firstX;
        uint256 firstY;
        bool secondAtInfinity;
        uint256 secondX;
        uint256 secondY;
        uint256 signerFirstX;
        uint256 signerFirstY;
        uint256 signerSecondX;
        uint256 signerSecondY;
        uint256 b;
        bool finalNonceOdd;
        uint256 c;
    }

    // -------------------- Key aggregation --------------------

    /// @notice The BIP-327 coefficient of one key in a list with hash `listHash`.
    /// @dev The list's second distinct key has coefficient 1; this function gives the hashed
    ///      coefficient every other key has.
    function coefficient(bytes32 listHash, uint256 prefix, bytes32 x) internal pure returns (uint256) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint256(sha256(abi.encodePacked(COEFFICIENT_TAG, COEFFICIENT_TAG, listHash, uint8(prefix), x)))
            % Secp256k1Lib.N;
    }

    /// @notice Aggregates a key list, with no tweak.
    /// @dev `hints` holds, for key i, the x and y of that key times its coefficient at positions
    ///      2i and 2i + 1. For the second distinct key, whose coefficient is 1, that is the key's
    ///      own point. Every hint is confirmed before it is used.
    /// @param keys The compressed member keys, 33 bytes each, in the order BIP-327 KeySort gives
    /// @param hints Two words per key, as described above
    /// @return agg The aggregate, with `outputKeyX` equal to `internalKeyX`
    /// @return qy The y coordinate of the aggregate
    function aggregateInternal(bytes memory keys, uint256[] memory hints)
        internal
        view
        returns (KeyAgg memory agg, uint256 qy)
    {
        uint256 count = keys.length / KEY_SIZE;
        if (count == 0 || keys.length % KEY_SIZE != 0 || hints.length < 2 * count) revert MuSig2Lib__BadKeyList();

        agg.listHash = sha256(abi.encodePacked(LIST_TAG, LIST_TAG, keys));
        (uint256 firstPrefix, bytes32 firstX) = _pointAt(keys, 0);
        for (uint256 i = 1; i < count; i++) {
            (uint256 prefix, bytes32 x) = _pointAt(keys, i * KEY_SIZE);
            if (prefix != firstPrefix || x != firstX) {
                // forge-lint: disable-next-line(unsafe-typecast)
                agg.secondKeyPrefix = uint8(prefix);
                agg.secondKeyX = x;
                break;
            }
        }

        Secp256k1Lib.Jacobian memory sum;
        for (uint256 i = 0; i < count; i++) {
            (uint256 prefix, bytes32 x) = _pointAt(keys, i * KEY_SIZE);
            if (prefix != 2 && prefix != 3) revert MuSig2Lib__BadKeyList();
            uint256 hintX = hints[2 * i];
            uint256 hintY = hints[2 * i + 1];
            bool confirmed;
            if (prefix == agg.secondKeyPrefix && x == agg.secondKeyX) {
                confirmed = Secp256k1Lib.isOnCurve(hintX, hintY) && hintX == uint256(x) && (hintY & 1) == (prefix & 1);
            } else {
                confirmed =
                    Secp256k1Lib.isProduct(uint256(x), prefix & 1, coefficient(agg.listHash, prefix, x), hintX, hintY);
            }
            if (!confirmed) revert MuSig2Lib__BadHint(i);
            Secp256k1Lib.addAffine(sum, hintX, hintY);
        }

        (bool isInfinity, uint256 qx, uint256 y) = Secp256k1Lib.toAffine(sum);
        if (isInfinity) revert MuSig2Lib__KeyAtInfinity();
        agg.internalKeyX = bytes32(qx);
        agg.outputKeyX = bytes32(qx);
        agg.outputKeyOdd = (y & 1) == 1;
        qy = y;
    }

    /// @notice Aggregates a key list and applies the Taproot tweak for an output with no script
    ///         path, so `outputKeyX` is the key that appears in the Bitcoin output.
    /// @dev `hints` holds two words per key as in `aggregateInternal`, followed by the x and y of
    ///      the tweak times the generator.
    /// @param keys The compressed member keys, 33 bytes each, in the order BIP-327 KeySort gives
    /// @param hints Two words per key, then two words for the tweak
    function aggregate(bytes memory keys, uint256[] memory hints) internal view returns (KeyAgg memory agg) {
        uint256 qy;
        (agg, qy) = aggregateInternal(keys, hints);
        uint256 count = keys.length / KEY_SIZE;
        if (hints.length != 2 * count + 2) revert MuSig2Lib__BadKeyList();
        uint256 tweak = uint256(sha256(abi.encodePacked(TAP_TWEAK_TAG, TAP_TWEAK_TAG, agg.internalKeyX)));
        _applyXOnlyTweak(agg, qy, tweak, hints[2 * count], hints[2 * count + 1], count);
    }

    /// @notice Applies one x-only tweak to an untweaked aggregate, as BIP-327 ApplyTweak does.
    /// @param agg The aggregate from `aggregateInternal`; updated in place
    /// @param qy The y coordinate of that aggregate
    /// @param tweak The tweak, which must be below the group order
    /// @param hintX The x coordinate of the tweak times the generator
    /// @param hintY The y coordinate of the tweak times the generator
    function applyXOnlyTweak(KeyAgg memory agg, uint256 qy, uint256 tweak, uint256 hintX, uint256 hintY) internal view {
        _applyXOnlyTweak(agg, qy, tweak, hintX, hintY, type(uint256).max);
    }

    // -------------------- Partial signatures --------------------

    /// @notice Whether one signer's partial signature is valid, as BIP-327 PartialSigVerify
    ///         decides it.
    /// @dev Reverts, instead of returning false, when the inputs do not describe a signing
    ///      session at all: a nonce that is not two curve points, or a signer key that is not a
    ///      curve point. Those are not faults of the partial signature.
    /// @param agg The aggregated key the session signs under
    /// @param nonces Every member's public nonce, 66 bytes each, in any order
    /// @param signerIndex The position of the signer's nonce in `nonces`
    /// @param signerPrefix The prefix byte of the signer's compressed key
    /// @param signerX The x coordinate of the signer's key
    /// @param s The partial signature
    /// @param m The 32-byte message
    function verifyPartialSignature(
        KeyAgg memory agg,
        bytes memory nonces,
        uint256 signerIndex,
        uint256 signerPrefix,
        bytes32 signerX,
        uint256 s,
        bytes32 m
    ) internal view returns (bool) {
        NonceSums memory sums = _sumNonces(nonces, signerIndex);
        if (s >= Secp256k1Lib.N) return false;
        _deriveScalars(sums, agg, signerPrefix, signerX, m);
        return _equalsMultipleOfGenerator(_signerRightSide(sums, signerPrefix, signerX), s);
    }

    /// @notice Whether 66 bytes are a valid public nonce: two compressed curve points.
    function isValidNonce(bytes memory nonce) internal view returns (bool) {
        if (nonce.length != NONCE_SIZE) return false;
        (uint256 firstPrefix, bytes32 firstX) = _pointAt(nonce, 0);
        (bool firstOk,) = Secp256k1Lib.decompress(firstPrefix, uint256(firstX));
        if (!firstOk) return false;
        (uint256 secondPrefix, bytes32 secondX) = _pointAt(nonce, KEY_SIZE);
        (bool secondOk,) = Secp256k1Lib.decompress(secondPrefix, uint256(secondX));
        return secondOk;
    }

    // -------------------- Internal --------------------

    /// @dev `hintIndex` is only used to name the hint in an error.
    function _applyXOnlyTweak(
        KeyAgg memory agg,
        uint256 qy,
        uint256 tweak,
        uint256 hintX,
        uint256 hintY,
        uint256 hintIndex
    ) private view {
        if (tweak >= Secp256k1Lib.N) revert MuSig2Lib__TweakOutOfRange();
        bool negate = (qy & 1) == 1;
        Secp256k1Lib.Jacobian memory sum =
            Secp256k1Lib.Jacobian({x: uint256(agg.internalKeyX), y: negate ? Secp256k1Lib.P - qy : qy, z: 1});
        if (tweak != 0) {
            if (!Secp256k1Lib.isProduct(Secp256k1Lib.GX, 0, tweak, hintX, hintY)) revert MuSig2Lib__BadHint(hintIndex);
            Secp256k1Lib.addAffine(sum, hintX, hintY);
        }
        (bool isInfinity, uint256 x, uint256 y) = Secp256k1Lib.toAffine(sum);
        if (isInfinity) revert MuSig2Lib__KeyAtInfinity();
        agg.outputKeyX = bytes32(x);
        agg.outputKeyOdd = (y & 1) == 1;
        agg.accNegated = negate;
    }

    /// @dev Adds up every signer's two nonce points and keeps the points of signer `signerIndex`.
    function _sumNonces(bytes memory nonces, uint256 signerIndex) private view returns (NonceSums memory sums) {
        uint256 count = nonces.length / NONCE_SIZE;
        if (count == 0 || nonces.length % NONCE_SIZE != 0 || signerIndex >= count) revert MuSig2Lib__BadNonceList();

        Secp256k1Lib.Jacobian memory first;
        Secp256k1Lib.Jacobian memory second;
        for (uint256 i = 0; i < count; i++) {
            (uint256 prefix, bytes32 x) = _pointAt(nonces, i * NONCE_SIZE);
            (bool ok, uint256 y) = Secp256k1Lib.decompress(prefix, uint256(x));
            if (!ok) revert MuSig2Lib__InvalidNonce(i);
            Secp256k1Lib.addAffine(first, uint256(x), y);
            if (i == signerIndex) {
                sums.signerFirstX = uint256(x);
                sums.signerFirstY = y;
            }

            (prefix, x) = _pointAt(nonces, i * NONCE_SIZE + KEY_SIZE);
            (ok, y) = Secp256k1Lib.decompress(prefix, uint256(x));
            if (!ok) revert MuSig2Lib__InvalidNonce(i);
            Secp256k1Lib.addAffine(second, uint256(x), y);
            if (i == signerIndex) {
                sums.signerSecondX = uint256(x);
                sums.signerSecondY = y;
            }
        }
        (sums.firstAtInfinity, sums.firstX, sums.firstY) = Secp256k1Lib.toAffine(first);
        (sums.secondAtInfinity, sums.secondX, sums.secondY) = Secp256k1Lib.toAffine(second);
    }

    /// @dev Fills in `b`, `finalNonceOdd` and `c` for the signer with key (signerPrefix, signerX).
    function _deriveScalars(NonceSums memory sums, KeyAgg memory agg, uint256 signerPrefix, bytes32 signerX, bytes32 m)
        private
        view
    {
        sums.b = uint256(
            sha256(
                abi.encodePacked(
                    NONCE_COEFFICIENT_TAG,
                    NONCE_COEFFICIENT_TAG,
                    _compressed(sums.firstAtInfinity, sums.firstX, sums.firstY),
                    _compressed(sums.secondAtInfinity, sums.secondX, sums.secondY),
                    agg.outputKeyX,
                    m
                )
            )
        ) % Secp256k1Lib.N;

        uint256 rx;
        (rx, sums.finalNonceOdd) = _finalNonce(sums);
        uint256 e = Bip340Lib.challenge(rx, uint256(agg.outputKeyX), m);

        // The signer's coefficient, with the sign the aggregate's parity and its tweak give it.
        uint256 c = (signerPrefix == agg.secondKeyPrefix && signerX == agg.secondKeyX)
            ? e
            : mulmod(e, coefficient(agg.listHash, signerPrefix, signerX), Secp256k1Lib.N);
        if (agg.accNegated != agg.outputKeyOdd) c = (Secp256k1Lib.N - c) % Secp256k1Lib.N;
        sums.c = c;
    }

    /// @dev The session's final nonce R = R1 + b * R2, or the generator when that sum is the
    ///      point at infinity.
    function _finalNonce(NonceSums memory sums) private view returns (uint256 rx, bool rOdd) {
        Secp256k1Lib.Jacobian memory r;
        if (!sums.secondAtInfinity) r = Secp256k1Lib.mul(sums.secondX, sums.secondY, sums.b);
        if (!sums.firstAtInfinity) Secp256k1Lib.addAffine(r, sums.firstX, sums.firstY);
        (bool isInfinity, uint256 x, uint256 y) = Secp256k1Lib.toAffine(r);
        if (isInfinity) return (Secp256k1Lib.GX, false);
        return (x, (y & 1) == 1);
    }

    /// @dev The right side of the signer's equation: the signer's effective nonce plus c times the
    ///      signer's key. The effective nonce is the signer's first nonce point plus b times the
    ///      second, negated when the final nonce has an odd y.
    function _signerRightSide(NonceSums memory sums, uint256 signerPrefix, bytes32 signerX)
        private
        view
        returns (Secp256k1Lib.Jacobian memory right)
    {
        Secp256k1Lib.Jacobian memory effective = Secp256k1Lib.mul(sums.signerSecondX, sums.signerSecondY, sums.b);
        Secp256k1Lib.addAffine(effective, sums.signerFirstX, sums.signerFirstY);
        (bool effectiveAtInfinity, uint256 ex, uint256 ey) = Secp256k1Lib.toAffine(effective);

        (bool ok, uint256 py) = Secp256k1Lib.decompress(signerPrefix, uint256(signerX));
        if (!ok) revert MuSig2Lib__InvalidSignerKey();
        right = Secp256k1Lib.mul(uint256(signerX), py, sums.c);
        if (!effectiveAtInfinity) {
            Secp256k1Lib.addAffine(right, ex, sums.finalNonceOdd ? Secp256k1Lib.P - ey : ey);
        }
    }

    /// @dev Whether `point` equals s times the generator, which is the left side of the signer's
    ///      equation.
    function _equalsMultipleOfGenerator(Secp256k1Lib.Jacobian memory point, uint256 s) private view returns (bool) {
        (bool rightAtInfinity, uint256 rightX, uint256 rightY) = Secp256k1Lib.toAffine(point);
        (bool leftAtInfinity, uint256 leftX, uint256 leftY) =
            Secp256k1Lib.toAffine(Secp256k1Lib.mul(Secp256k1Lib.GX, Secp256k1Lib.GY, s));
        if (leftAtInfinity || rightAtInfinity) return leftAtInfinity && rightAtInfinity;
        return leftX == rightX && leftY == rightY;
    }

    /// @dev The 33-byte encoding BIP-327 uses for a nonce sum: a compressed point, or 33 zero
    ///      bytes for the point at infinity.
    function _compressed(bool isInfinity, uint256 x, uint256 y) private pure returns (bytes memory) {
        if (isInfinity) return new bytes(KEY_SIZE);
        // forge-lint: disable-next-line(unsafe-typecast)
        return abi.encodePacked(uint8(2 + (y & 1)), x);
    }

    /// @dev Reads the compressed point that starts `offset` bytes into `data`.
    function _pointAt(bytes memory data, uint256 offset) private pure returns (uint256 prefix, bytes32 x) {
        assembly ("memory-safe") {
            let at := add(add(data, 0x20), offset)
            prefix := byte(0, mload(at))
            x := mload(add(at, 1))
        }
    }
}
