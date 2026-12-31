// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Bip340Lib} from "../../src/libraries/Bip340Lib.sol";
import {Secp256k1Lib} from "../../src/libraries/Secp256k1Lib.sol";

/// @dev Exposes the library's internal functions to the test. A signature arrives as r and s,
///      and the y coordinate the library wants is recovered here.
contract Bip340Harness {
    function verify(uint256 px, bytes32 m, uint256 rx, uint256 s) external view returns (bool) {
        (bool ok, uint256 ry) = Secp256k1Lib.decompress(2, rx);
        return ok && Bip340Lib.verify(px, m, rx, s, ry);
    }

    function verifyWithY(uint256 px, bytes32 m, uint256 rx, uint256 s, uint256 ry) external view returns (bool) {
        return Bip340Lib.verify(px, m, rx, s, ry);
    }

    /// @dev The same range checks as `verify`, then the exact path only.
    function verifyExact(uint256 px, bytes32 m, uint256 rx, uint256 s) external view returns (bool) {
        (bool ok, uint256 ry) = Secp256k1Lib.decompress(2, rx);
        if (!ok || px >= Secp256k1Lib.P || s >= Secp256k1Lib.N) return false;
        return Bip340Lib.verifyExact(px, Bip340Lib.challenge(rx, px, m), rx, s, ry);
    }
}

contract Bip340LibTest is Test {
    using stdJson for string;

    Bip340Harness internal bip340;
    string internal json;

    function setUp() public {
        bip340 = new Bip340Harness();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile("test/fixtures/crypto.json");
    }

    function _case(uint256 i) internal view returns (uint256 px, bytes32 m, uint256 rx, uint256 s, bool valid) {
        string memory at = string.concat(".bip340[", vm.toString(i), "]");
        bytes memory sig = json.readBytes(string.concat(at, ".sig"));
        px = uint256(json.readBytes32(string.concat(at, ".pk")));
        m = json.readBytes32(string.concat(at, ".msg"));
        valid = json.readBool(string.concat(at, ".valid"));
        assembly ("memory-safe") {
            rx := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
        }
    }

    function _count() internal view returns (uint256 count) {
        while (vm.keyExistsJson(json, string.concat(".bip340[", vm.toString(count), "]"))) count++;
    }

    function test_challengeTag_isTheHashOfItsName() public pure {
        assertEq(Bip340Lib.CHALLENGE_TAG, sha256("BIP0340/challenge"));
    }

    function test_verify_officialVectors() public view {
        uint256 count = _count();
        assertEq(count, 15);
        for (uint256 i = 0; i < count; i++) {
            (uint256 px, bytes32 m, uint256 rx, uint256 s, bool valid) = _case(i);
            assertEq(bip340.verify(px, m, rx, s), valid, string.concat("vector ", vm.toString(i)));
        }
    }

    function test_verifyExact_officialVectors() public view {
        uint256 count = _count();
        for (uint256 i = 0; i < count; i++) {
            (uint256 px, bytes32 m, uint256 rx, uint256 s, bool valid) = _case(i);
            assertEq(bip340.verifyExact(px, m, rx, s), valid, string.concat("vector ", vm.toString(i)));
        }
    }

    function test_verify_rejectsTheOddY() public view {
        (uint256 px, bytes32 m, uint256 rx, uint256 s,) = _case(1);
        (, uint256 ry) = Secp256k1Lib.decompress(2, rx);
        assertTrue(bip340.verifyWithY(px, m, rx, s, ry));
        assertFalse(bip340.verifyWithY(px, m, rx, s, Secp256k1Lib.P - ry));
        assertFalse(bip340.verifyWithY(px, m, rx, s, ry + 2));
    }

    function testFuzz_verify_rejectsAChangedSignature(uint256 which, uint256 bit) public view {
        which = bound(which, 0, 3);
        bit = bound(bit, 0, 255);
        (uint256 px, bytes32 m, uint256 rx, uint256 s,) = _case(1);
        if (which == 0) px ^= uint256(1) << bit;
        if (which == 1) m ^= bytes32(uint256(1) << bit);
        if (which == 2) rx ^= uint256(1) << bit;
        if (which == 3) s ^= uint256(1) << bit;
        assertFalse(bip340.verify(px, m, rx, s));
        assertFalse(bip340.verifyExact(px, m, rx, s));
    }
}
