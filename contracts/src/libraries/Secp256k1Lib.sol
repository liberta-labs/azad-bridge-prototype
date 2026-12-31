// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title Secp256k1Lib
/// @notice Point arithmetic on secp256k1, the curve Bitcoin uses, for checking signatures on-chain.
///         It only verifies: it never signs and never handles a secret.
/// @dev A compressed point is a prefix byte, 0x02 or 0x03 for an even or odd y, followed by the
///      32-byte x coordinate.
///
///      Sums and multiples are computed in Jacobian coordinates, where (x, y, z) stands for the
///      affine point (x / z^2, y / z^3) and z = 0 is the point at infinity. That keeps modular
///      inversion, the expensive step, to one per result.
///
///      Two kinds of multiplication are offered. `mul` computes a multiple exactly. `isProduct`
///      only confirms a product the caller already knows, using the EVM's ecrecover precompile,
///      which is far cheaper. ecrecover returns a 160-bit address, not the point, so that check
///      is as strong as finding another point with the same address.
library Secp256k1Lib {
    // -------------------- Errors --------------------
    error Secp256k1Lib__ModExpFailed();

    // -------------------- Constants --------------------
    /// @dev The secp256k1 field prime, 2^256 - 2^32 - 977.
    uint256 internal constant P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;
    /// @dev The order of the secp256k1 group.
    uint256 internal constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    /// @dev The generator point G. Its y coordinate is even.
    uint256 internal constant GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798;
    uint256 internal constant GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8;

    // -------------------- Types --------------------
    /// @dev A point in Jacobian coordinates. z = 0 is the point at infinity.
    struct Jacobian {
        uint256 x;
        uint256 y;
        uint256 z;
    }

    // -------------------- Validation --------------------

    /// @notice Whether (prefix, x) is the compressed form of the point (x, y): the point is on the
    ///         curve and the prefix names the parity of its y.
    /// @dev The caller hands in y, so nothing here looks for a square root, the modular
    ///      exponentiation that `decompress` makes.
    /// @param prefix The first byte of the compressed point, 0x02 or 0x03
    /// @param x The 32 bytes that follow it
    /// @param y The point's y coordinate
    function isCompressedFormOf(uint8 prefix, bytes32 x, uint256 y) internal pure returns (bool) {
        return prefix == 2 + (y & 1) && isOnCurve(uint256(x), y);
    }

    /// @notice Whether (x, y) is a point on the curve. The point at infinity is not.
    function isOnCurve(uint256 x, uint256 y) internal pure returns (bool) {
        if (x >= P || y >= P) return false;
        return mulmod(y, y, P) == addmod(mulmod(mulmod(x, x, P), x, P), 7, P);
    }

    /// @notice Recovers the y coordinate of a compressed point.
    /// @dev P is 3 modulo 4, so a square root of a square is its (P + 1) / 4 power.
    /// @param prefix The first byte of the compressed point, 0x02 or 0x03
    /// @param x The x coordinate
    /// @return ok False when the prefix is not 0x02 or 0x03, or no point has this x
    /// @return y The y coordinate whose parity the prefix names
    function decompress(uint256 prefix, uint256 x) internal view returns (bool ok, uint256 y) {
        if ((prefix != 2 && prefix != 3) || x >= P) return (false, 0);
        uint256 rhs = addmod(mulmod(mulmod(x, x, P), x, P), 7, P);
        y = _modExp(rhs, (P + 1) / 4, P);
        if (y == 0 || mulmod(y, y, P) != rhs) return (false, 0);
        if ((y & 1) != (prefix & 1)) y = P - y;
        return (true, y);
    }

    // -------------------- Jacobian arithmetic --------------------

    /// @notice Doubles `p` in place.
    function double(Jacobian memory p) internal pure {
        uint256 z = p.z;
        if (z == 0) return;
        uint256 x = p.x;
        uint256 y = p.y;
        unchecked {
            uint256 a = mulmod(x, x, P);
            uint256 b = mulmod(y, y, P);
            uint256 c = mulmod(b, b, P);
            // d = 2 * ((x + b)^2 - a - c)
            uint256 d = addmod(x, b, P);
            d = addmod(mulmod(d, d, P), P - addmod(a, c, P), P);
            d = addmod(d, d, P);
            uint256 e = mulmod(3, a, P);
            uint256 x3 = addmod(mulmod(e, e, P), P - addmod(d, d, P), P);
            p.z = mulmod(2, mulmod(y, z, P), P);
            p.x = x3;
            p.y = addmod(mulmod(e, addmod(d, P - x3, P), P), P - mulmod(8, c, P), P);
        }
    }

    /// @notice Adds the affine point (x2, y2) to `p` in place.
    /// @dev (x2, y2) must be a point on the curve with both coordinates below P. Every case is
    ///      handled: `p` at infinity, the two points equal, and the two points opposite.
    function addAffine(Jacobian memory p, uint256 x2, uint256 y2) internal pure {
        uint256 z1 = p.z;
        if (z1 == 0) {
            p.x = x2;
            p.y = y2;
            p.z = 1;
            return;
        }
        uint256 x1 = p.x;
        uint256 y1 = p.y;
        unchecked {
            uint256 z1z1 = mulmod(z1, z1, P);
            uint256 h = addmod(mulmod(x2, z1z1, P), P - x1, P);
            uint256 r = addmod(mulmod(y2, mulmod(z1, z1z1, P), P), P - y1, P);
            if (h == 0) {
                if (r == 0) {
                    double(p);
                } else {
                    p.x = 0;
                    p.y = 0;
                    p.z = 0;
                }
                return;
            }
            uint256 h2 = mulmod(h, h, P);
            uint256 h3 = mulmod(h, h2, P);
            uint256 v = mulmod(x1, h2, P);
            uint256 x3 = addmod(addmod(mulmod(r, r, P), P - h3, P), P - addmod(v, v, P), P);
            p.x = x3;
            p.y = addmod(mulmod(r, addmod(v, P - x3, P), P), P - mulmod(y1, h3, P), P);
            p.z = mulmod(h, z1, P);
        }
    }

    /// @notice Computes k times the affine point (x, y), exactly.
    /// @dev (x, y) must be a point on the curve. The result is the point at infinity when k is a
    ///      multiple of the group order.
    function mul(uint256 x, uint256 y, uint256 k) internal pure returns (Jacobian memory result) {
        if (k == 0) return result;
        uint256 bit = 1 << 255;
        while ((k & bit) == 0) bit >>= 1;
        for (; bit != 0; bit >>= 1) {
            double(result);
            if ((k & bit) != 0) addAffine(result, x, y);
        }
    }

    /// @notice Converts a Jacobian point to affine coordinates.
    /// @return isInfinity True for the point at infinity, in which case x and y are zero
    function toAffine(Jacobian memory p) internal view returns (bool isInfinity, uint256 x, uint256 y) {
        if (p.z == 0) return (true, 0, 0);
        uint256 zInv = _modExp(p.z, P - 2, P);
        uint256 zInv2 = mulmod(zInv, zInv, P);
        x = mulmod(p.x, zInv2, P);
        y = mulmod(p.y, mulmod(zInv, zInv2, P), P);
    }

    // -------------------- Checks through ecrecover --------------------

    /// @notice The address form of an affine point: the last 20 bytes of the hash of x and y.
    function pointAddress(uint256 x, uint256 y) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(x, y)))));
    }

    /// @notice The address form of gScalar * G + pScalar * Q, where Q is the point with x
    ///         coordinate `qx` and y parity `qParity`.
    /// @dev ecrecover(z, v, r, s) returns the address of r^-1 * (s * R - z * G), where R is the
    ///      point with x = r. Choosing R = Q, s = pScalar * r and z = -gScalar * r gives the
    ///      combination wanted.
    /// @return The address, or zero when ecrecover cannot compute it: `qx` is not below the group
    ///         order, pScalar is a multiple of the group order, no point has x = `qx`, or the
    ///         result is the point at infinity
    function combinationAddress(uint256 qx, uint256 qParity, uint256 gScalar, uint256 pScalar)
        internal
        pure
        returns (address)
    {
        return ecrecover(
            bytes32(mulmod(N - (gScalar % N), qx, N)),
            // forge-lint: disable-next-line(unsafe-typecast)
            uint8(27 + (qParity & 1)),
            bytes32(qx),
            bytes32(mulmod(pScalar, qx, N))
        );
    }

    /// @notice Whether (tx_, ty) equals k times the point with x coordinate `qx` and y parity
    ///         `qParity`.
    /// @dev Confirmed through ecrecover when it can compute the product, and by exact
    ///      multiplication otherwise.
    function isProduct(uint256 qx, uint256 qParity, uint256 k, uint256 tx_, uint256 ty) internal view returns (bool) {
        if (!isOnCurve(tx_, ty)) return false;
        address viaRecover = combinationAddress(qx, qParity, 0, k);
        if (viaRecover != address(0)) return viaRecover == pointAddress(tx_, ty);

        (bool ok, uint256 qy) = decompress(2 + (qParity & 1), qx);
        if (!ok) return false;
        (bool isInfinity, uint256 x, uint256 y) = toAffine(mul(qx, qy, k % N));
        return !isInfinity && x == tx_ && y == ty;
    }

    // -------------------- Internal --------------------

    function _modExp(uint256 base, uint256 exponent, uint256 modulus) private view returns (uint256 result) {
        (bool ok, bytes memory out) =
            address(0x05).staticcall(abi.encode(uint256(32), uint256(32), uint256(32), base, exponent, modulus));
        if (!ok || out.length != 32) revert Secp256k1Lib__ModExpFailed();
        result = abi.decode(out, (uint256));
    }
}
