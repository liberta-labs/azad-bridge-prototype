// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Secp256k1Lib} from "./Secp256k1Lib.sol";

/// @title Bip340Lib
/// @notice Verifies BIP-340 Schnorr signatures, the kind Bitcoin's Taproot uses.
/// @dev A signature is (r, s). It is valid for the x-only public key P and message m when
///      s * G - e * P is the point R with x coordinate r and an even y, where e is the challenge
///      hash of r, P and m.
///
///      The caller supplies R's y coordinate, so no square root is needed. The usual path lets
///      the ecrecover precompile compute the address of s * G - e * P and compares it with the
///      address of R. ecrecover cannot do that for every input, and then the same check is made
///      by exact point arithmetic.
library Bip340Lib {
    // -------------------- Constants --------------------
    /// @dev SHA-256 of the tag "BIP0340/challenge".
    bytes32 internal constant CHALLENGE_TAG = 0x7bb52d7a9fef58323eb1bf7a407db382d2f3f2d81bb1224f49fe518f6d48d37c;

    // -------------------- Functions --------------------

    /// @notice The BIP-340 challenge e for a signature's r, a public key and a message.
    /// @param rx The x coordinate of R
    /// @param px The x-only public key
    /// @param m The 32-byte message
    function challenge(uint256 rx, uint256 px, bytes32 m) internal pure returns (uint256) {
        return uint256(sha256(abi.encodePacked(CHALLENGE_TAG, CHALLENGE_TAG, rx, px, m))) % Secp256k1Lib.N;
    }

    /// @notice Whether (rx, s) is a valid BIP-340 signature of `m` under the x-only key `px`.
    /// @param px The x-only public key
    /// @param m The 32-byte message
    /// @param rx The first half of the signature
    /// @param s The second half of the signature
    /// @param ry The even y coordinate of the point with x coordinate `rx`
    function verify(uint256 px, bytes32 m, uint256 rx, uint256 s, uint256 ry) internal view returns (bool) {
        if (px >= Secp256k1Lib.P || s >= Secp256k1Lib.N) return false;
        if ((ry & 1) != 0 || !Secp256k1Lib.isOnCurve(rx, ry)) return false;
        uint256 e = challenge(rx, px, m);
        address viaRecover = Secp256k1Lib.combinationAddress(px, 0, s, Secp256k1Lib.N - e);
        if (viaRecover != address(0)) return viaRecover == Secp256k1Lib.pointAddress(rx, ry);
        return verifyExact(px, e, rx, s, ry);
    }

    /// @notice The same check as `verify`, by exact point arithmetic, for a challenge already
    ///         computed.
    /// @param px The x-only public key
    /// @param e The challenge
    /// @param rx The first half of the signature
    /// @param s The second half of the signature
    /// @param ry The even y coordinate of the point with x coordinate `rx`
    function verifyExact(uint256 px, uint256 e, uint256 rx, uint256 s, uint256 ry) internal view returns (bool) {
        (bool ok, uint256 py) = Secp256k1Lib.decompress(2, px);
        if (!ok) return false;
        Secp256k1Lib.Jacobian memory sum = Secp256k1Lib.mul(Secp256k1Lib.GX, Secp256k1Lib.GY, s);
        (bool noKeyTerm, uint256 tx_, uint256 ty) =
            Secp256k1Lib.toAffine(Secp256k1Lib.mul(px, py, (Secp256k1Lib.N - e) % Secp256k1Lib.N));
        if (!noKeyTerm) Secp256k1Lib.addAffine(sum, tx_, ty);
        (bool isInfinity, uint256 x, uint256 y) = Secp256k1Lib.toAffine(sum);
        return !isInfinity && x == rx && y == ry;
    }
}
