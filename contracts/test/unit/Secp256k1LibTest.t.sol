// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {Secp256k1Lib} from "../../src/libraries/Secp256k1Lib.sol";

/// @dev Exposes the library's internal functions to the test.
contract Secp256k1Harness {
    function isCompressedFormOf(uint8 prefix, bytes32 x, uint256 y) external pure returns (bool) {
        return Secp256k1Lib.isCompressedFormOf(prefix, x, y);
    }

    function isOnCurve(uint256 x, uint256 y) external pure returns (bool) {
        return Secp256k1Lib.isOnCurve(x, y);
    }

    function decompress(uint256 prefix, uint256 x) external view returns (bool, uint256) {
        return Secp256k1Lib.decompress(prefix, x);
    }

    function mul(uint256 x, uint256 y, uint256 k) external view returns (bool, uint256, uint256) {
        return Secp256k1Lib.toAffine(Secp256k1Lib.mul(x, y, k));
    }

    function add(uint256 x1, uint256 y1, uint256 x2, uint256 y2) external view returns (bool, uint256, uint256) {
        Secp256k1Lib.Jacobian memory p = Secp256k1Lib.Jacobian({x: x1, y: y1, z: 1});
        Secp256k1Lib.addAffine(p, x2, y2);
        return Secp256k1Lib.toAffine(p);
    }

    /// @dev Adds (x2, y2) to k * (x1, y1), so the first operand has a z other than 1.
    function mulThenAdd(uint256 x1, uint256 y1, uint256 k, uint256 x2, uint256 y2)
        external
        view
        returns (bool, uint256, uint256)
    {
        Secp256k1Lib.Jacobian memory p = Secp256k1Lib.mul(x1, y1, k);
        Secp256k1Lib.addAffine(p, x2, y2);
        return Secp256k1Lib.toAffine(p);
    }

    function combinationAddress(uint256 qx, uint256 qParity, uint256 gScalar, uint256 pScalar)
        external
        pure
        returns (address)
    {
        return Secp256k1Lib.combinationAddress(qx, qParity, gScalar, pScalar);
    }

    function isProduct(uint256 qx, uint256 qParity, uint256 k, uint256 tx_, uint256 ty) external view returns (bool) {
        return Secp256k1Lib.isProduct(qx, qParity, k, tx_, ty);
    }
}

contract Secp256k1LibTest is Test {
    Secp256k1Harness internal curve;

    uint256 internal constant GX = Secp256k1Lib.GX;
    uint256 internal constant GY = Secp256k1Lib.GY;
    uint256 internal constant P = Secp256k1Lib.P;
    uint256 internal constant N = Secp256k1Lib.N;
    /// @dev The x coordinate of a point whose y is 1.
    uint256 internal constant X_OF_Y_ONE = 0x1fe1e5ef3fceb5c135ab7741333ce5a6e80d68167653f6b2b24bcbcfaaaff507;

    function setUp() public {
        curve = new Secp256k1Harness();
    }

    /// @dev The public key of `secret`, from the test framework's own curve code.
    function _point(uint256 secret) internal returns (uint256 x, uint256 y) {
        Vm.Wallet memory wallet = vm.createWallet(secret);
        return (wallet.publicKeyX, wallet.publicKeyY);
    }

    function _scalar(uint256 seed) internal pure returns (uint256) {
        return bound(seed, 1, N - 1);
    }

    // -------------------- isCompressedFormOf --------------------

    function test_isCompressedFormOf_takesTheGeneratorWithTheYItsPrefixNames() public view {
        assertTrue(curve.isCompressedFormOf(2, bytes32(GX), GY));
        assertTrue(curve.isCompressedFormOf(3, bytes32(GX), P - GY));
        assertFalse(curve.isCompressedFormOf(3, bytes32(GX), GY));
        assertFalse(curve.isCompressedFormOf(2, bytes32(GX), P - GY));
    }

    function test_isCompressedFormOf_refusesOtherPrefixes() public view {
        uint8[6] memory others = [0, 1, 4, 5, 254, 255];
        for (uint256 i = 0; i < others.length; i++) {
            assertFalse(curve.isCompressedFormOf(others[i], bytes32(GX), GY));
            assertFalse(curve.isCompressedFormOf(others[i], bytes32(GX), P - GY));
        }
    }

    /// @dev No point has x = 5, nor x = 0, whatever y comes with it.
    function testFuzz_isCompressedFormOf_refusesAnXNoPointHas(uint256 y) public view {
        for (uint8 prefix = 2; prefix <= 3; prefix++) {
            assertFalse(curve.isCompressedFormOf(prefix, bytes32(uint256(5)), y));
            assertFalse(curve.isCompressedFormOf(prefix, bytes32(0), y));
        }
    }

    /// @dev A coordinate has one form. The field prime more than it is the same number to the curve, and
    ///      is refused.
    function test_isCompressedFormOf_refusesACoordinateAtOrAboveTheFieldPrime() public view {
        (bool ok, uint256 y) = curve.decompress(2, 1);
        assertTrue(ok);
        assertTrue(curve.isCompressedFormOf(2, bytes32(uint256(1)), y));
        // x = P + 1 is 1 to the curve.
        assertFalse(curve.isCompressedFormOf(2, bytes32(P + 1), y));
        assertFalse(curve.isCompressedFormOf(2, bytes32(P), y));
        assertFalse(curve.isCompressedFormOf(2, bytes32(GX), P));
        assertFalse(curve.isCompressedFormOf(3, bytes32(GX), type(uint256).max));
        // The point with y = 1: P + 1 still fits a word.
        assertTrue(curve.isCompressedFormOf(3, bytes32(X_OF_Y_ONE), 1));
        assertFalse(curve.isCompressedFormOf(2, bytes32(X_OF_Y_ONE), P + 1));
        assertFalse(curve.isCompressedFormOf(3, bytes32(X_OF_Y_ONE), P + 1));
    }

    /// @dev A public key passes with its own y, and with no other under either prefix. Its x has one more
    ///      point, which is the other prefix's.
    function testFuzz_isCompressedFormOf_takesARealPublicKeyWithItsOwnYAlone(uint256 secret, uint256 other) public {
        (uint256 x, uint256 y) = _point(_scalar(secret));
        uint8 prefix = uint8(2 + (y & 1));
        assertTrue(curve.isCompressedFormOf(prefix, bytes32(x), y));
        assertFalse(curve.isCompressedFormOf(5 - prefix, bytes32(x), y));
        assertFalse(curve.isCompressedFormOf(prefix, bytes32(x), P - y));
        assertTrue(curve.isCompressedFormOf(5 - prefix, bytes32(x), P - y));
        vm.assume(other != y && other != P - y);
        assertFalse(curve.isCompressedFormOf(prefix, bytes32(x), other));
        assertFalse(curve.isCompressedFormOf(5 - prefix, bytes32(x), other));
    }

    /// @dev Whatever prefix and x are, the y that `decompress` finds is the one that passes, and where it
    ///      finds none there is none.
    function testFuzz_isCompressedFormOf_agreesWithDecompress(uint8 prefix, uint256 x, uint256 y) public view {
        prefix = uint8(bound(prefix, 0, 5));
        (bool ok, uint256 found) = curve.decompress(prefix, x);
        assertEq(curve.isCompressedFormOf(prefix, bytes32(x), found), ok);
        assertEq(curve.isCompressedFormOf(prefix, bytes32(x), y), ok && y == found);
    }

    // -------------------- isOnCurve and decompress --------------------

    function test_isOnCurve_acceptsTheGeneratorOnly() public view {
        assertTrue(curve.isOnCurve(GX, GY));
        assertTrue(curve.isOnCurve(GX, P - GY));
        assertFalse(curve.isOnCurve(GX, GY + 1));
        assertFalse(curve.isOnCurve(0, 0));
        assertFalse(curve.isOnCurve(P, GY));
        assertFalse(curve.isOnCurve(GX, P));
    }

    function test_decompress_returnsTheYThePrefixNames() public view {
        (bool ok, uint256 y) = curve.decompress(2, GX);
        assertTrue(ok);
        assertEq(y, GY);
        (ok, y) = curve.decompress(3, GX);
        assertTrue(ok);
        assertEq(y, P - GY);
    }

    function test_decompress_rejectsWhatIsNotAPoint() public view {
        (bool ok,) = curve.decompress(2, 5);
        assertFalse(ok);
        (ok,) = curve.decompress(2, 0);
        assertFalse(ok);
        (ok,) = curve.decompress(2, P);
        assertFalse(ok);
        (ok,) = curve.decompress(4, GX);
        assertFalse(ok);
        (ok,) = curve.decompress(0, GX);
        assertFalse(ok);
    }

    function testFuzz_decompress_matchesRealPublicKeys(uint256 secret) public {
        (uint256 x, uint256 y) = _point(_scalar(secret));
        (bool ok, uint256 got) = curve.decompress(2 + (y & 1), x);
        assertTrue(ok);
        assertEq(got, y);
        (ok, got) = curve.decompress(3 - (y & 1), x);
        assertTrue(ok);
        assertEq(got, P - y);
    }

    // -------------------- mul --------------------

    function test_mul_smallMultiplesOfTheGenerator() public {
        for (uint256 k = 1; k <= 20; k++) {
            (uint256 x, uint256 y) = _point(k);
            (bool isInfinity, uint256 gotX, uint256 gotY) = curve.mul(GX, GY, k);
            assertFalse(isInfinity);
            assertEq(gotX, x);
            assertEq(gotY, y);
        }
    }

    function test_mul_edgesOfTheGroupOrder() public view {
        (bool isInfinity,,) = curve.mul(GX, GY, 0);
        assertTrue(isInfinity);
        (isInfinity,,) = curve.mul(GX, GY, N);
        assertTrue(isInfinity);
        uint256 x;
        uint256 y;
        (isInfinity, x, y) = curve.mul(GX, GY, N + 1);
        assertFalse(isInfinity);
        assertEq(x, GX);
        assertEq(y, GY);
        (isInfinity, x, y) = curve.mul(GX, GY, N - 1);
        assertFalse(isInfinity);
        assertEq(x, GX);
        assertEq(y, P - GY);
    }

    function testFuzz_mul_ofTheGeneratorMatchesRealPublicKeys(uint256 secret) public {
        uint256 k = _scalar(secret);
        (uint256 x, uint256 y) = _point(k);
        (bool isInfinity, uint256 gotX, uint256 gotY) = curve.mul(GX, GY, k);
        assertFalse(isInfinity);
        assertEq(gotX, x);
        assertEq(gotY, y);
    }

    function testFuzz_mul_ofAnyPoint(uint256 a, uint256 k) public {
        a = _scalar(a);
        k = _scalar(k);
        (uint256 ax, uint256 ay) = _point(a);
        (uint256 x, uint256 y) = _point(mulmod(a, k, N));
        (bool isInfinity, uint256 gotX, uint256 gotY) = curve.mul(ax, ay, k);
        assertFalse(isInfinity);
        assertEq(gotX, x);
        assertEq(gotY, y);
    }

    // -------------------- addAffine --------------------

    function testFuzz_add_twoDifferentPoints(uint256 a, uint256 b) public {
        a = _scalar(a);
        b = _scalar(b);
        vm.assume(a != b && addmod(a, b, N) != 0);
        (uint256 ax, uint256 ay) = _point(a);
        (uint256 bx, uint256 by) = _point(b);
        (uint256 x, uint256 y) = _point(addmod(a, b, N));
        (bool isInfinity, uint256 gotX, uint256 gotY) = curve.add(ax, ay, bx, by);
        assertFalse(isInfinity);
        assertEq(gotX, x);
        assertEq(gotY, y);
    }

    function testFuzz_add_aPointToItselfDoublesIt(uint256 a) public {
        a = _scalar(a);
        vm.assume(addmod(a, a, N) != 0);
        (uint256 ax, uint256 ay) = _point(a);
        (uint256 x, uint256 y) = _point(addmod(a, a, N));
        (bool isInfinity, uint256 gotX, uint256 gotY) = curve.add(ax, ay, ax, ay);
        assertFalse(isInfinity);
        assertEq(gotX, x);
        assertEq(gotY, y);
    }

    function testFuzz_add_aPointToItsOppositeIsInfinity(uint256 a) public {
        (uint256 ax, uint256 ay) = _point(_scalar(a));
        (bool isInfinity, uint256 gotX, uint256 gotY) = curve.add(ax, ay, ax, P - ay);
        assertTrue(isInfinity);
        assertEq(gotX, 0);
        assertEq(gotY, 0);
    }

    function testFuzz_add_toAMultiple(uint256 a, uint256 k, uint256 b) public {
        a = _scalar(a);
        k = _scalar(k);
        b = _scalar(b);
        uint256 ak = mulmod(a, k, N);
        vm.assume(ak != b && addmod(ak, b, N) != 0);
        (uint256 ax, uint256 ay) = _point(a);
        (uint256 bx, uint256 by) = _point(b);
        (uint256 x, uint256 y) = _point(addmod(ak, b, N));
        (bool isInfinity, uint256 gotX, uint256 gotY) = curve.mulThenAdd(ax, ay, k, bx, by);
        assertFalse(isInfinity);
        assertEq(gotX, x);
        assertEq(gotY, y);
    }

    function testFuzz_add_theSamePointToAMultipleDoublesIt(uint256 a, uint256 k) public {
        a = _scalar(a);
        k = _scalar(k);
        uint256 ak = mulmod(a, k, N);
        vm.assume(addmod(ak, ak, N) != 0);
        (uint256 ax, uint256 ay) = _point(a);
        (uint256 px, uint256 py) = _point(ak);
        (uint256 x, uint256 y) = _point(addmod(ak, ak, N));
        // k * A, held with a z other than 1, plus the same point in affine form.
        (bool isInfinity, uint256 gotX, uint256 gotY) = curve.mulThenAdd(ax, ay, k, px, py);
        assertFalse(isInfinity);
        assertEq(gotX, x);
        assertEq(gotY, y);
        (isInfinity,,) = curve.mulThenAdd(ax, ay, k, px, P - py);
        assertTrue(isInfinity);
    }

    function test_add_toInfinityGivesThePoint() public view {
        (bool isInfinity, uint256 x, uint256 y) = curve.mulThenAdd(GX, GY, 0, GX, GY);
        assertFalse(isInfinity);
        assertEq(x, GX);
        assertEq(y, GY);
    }

    // -------------------- ecrecover checks --------------------

    function testFuzz_combinationAddress_matchesTheRealPoint(uint256 q, uint256 gScalar, uint256 pScalar) public {
        q = _scalar(q);
        gScalar = bound(gScalar, 0, N - 1);
        pScalar = _scalar(pScalar);
        uint256 total = addmod(gScalar, mulmod(q, pScalar, N), N);
        vm.assume(total != 0);
        (uint256 qx, uint256 qy) = _point(q);
        vm.assume(qx < N);
        (uint256 x, uint256 y) = _point(total);
        assertEq(curve.combinationAddress(qx, qy & 1, gScalar, pScalar), Secp256k1Lib.pointAddress(x, y));
    }

    function test_combinationAddress_isZeroWhenTheResultIsInfinity() public view {
        // 1 * G + (N - 1) * G
        assertEq(curve.combinationAddress(GX, 0, 1, N - 1), address(0));
        // A multiple of the group order cannot be passed as ecrecover's s.
        assertEq(curve.combinationAddress(GX, 0, 5, N), address(0));
    }

    function testFuzz_isProduct_acceptsOnlyTheRealProduct(uint256 q, uint256 k) public {
        q = _scalar(q);
        k = _scalar(k);
        (uint256 qx, uint256 qy) = _point(q);
        (uint256 x, uint256 y) = _point(mulmod(q, k, N));
        assertTrue(curve.isProduct(qx, qy & 1, k, x, y));
        assertFalse(curve.isProduct(qx, qy & 1, k, x, P - y));
        assertFalse(curve.isProduct(qx, 1 - (qy & 1), k, x, y));
        assertFalse(curve.isProduct(qx, qy & 1, addmod(k, 1, N), x, y));
        assertFalse(curve.isProduct(qx, qy & 1, k, x, addmod(y, 1, P)));
    }

    /// @dev ecrecover cannot take an x coordinate at or above the group order, so these go down
    ///      the exact path. The points are found by decompressing; nobody knows their secret.
    function test_isProduct_isExactForAnXAtOrAboveTheGroupOrder() public view {
        uint256 found = 0;
        for (uint256 x = N; found < 3; x++) {
            (bool ok, uint256 y) = curve.decompress(2, x);
            if (!ok) continue;
            found++;
            assertEq(curve.combinationAddress(x, 0, 0, 7), address(0));
            assertTrue(curve.isProduct(x, 0, 1, x, y));
            assertTrue(curve.isProduct(x, 0, N + 1, x, y));
            assertTrue(curve.isProduct(x, 1, N - 1, x, y));
            assertFalse(curve.isProduct(x, 0, N - 1, x, y));
            (bool isInfinity, uint256 dx, uint256 dy) = curve.add(x, y, x, y);
            assertFalse(isInfinity);
            assertTrue(curve.isProduct(x, 0, 2, dx, dy));
            assertFalse(curve.isProduct(x, 0, 3, dx, dy));
            // A product that is the point at infinity has no coordinates to confirm.
            assertFalse(curve.isProduct(x, 0, N, x, y));
        }
    }

    function test_isProduct_rejectsAPointOffTheCurve() public view {
        assertFalse(curve.isProduct(GX, 0, 1, GX, GY + 1));
        assertFalse(curve.isProduct(GX, 0, 1, 0, 0));
    }
}
