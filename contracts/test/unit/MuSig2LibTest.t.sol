// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Bip340Lib} from "../../src/libraries/Bip340Lib.sol";
import {MuSig2Lib} from "../../src/libraries/MuSig2Lib.sol";

/// @dev Exposes the library's internal functions to the test.
contract MuSig2Harness {
    function aggregateInternal(bytes memory keys, uint256[] memory hints)
        external
        view
        returns (MuSig2Lib.KeyAgg memory agg, uint256 qy)
    {
        return MuSig2Lib.aggregateInternal(keys, hints);
    }

    function aggregate(bytes memory keys, uint256[] memory hints) external view returns (MuSig2Lib.KeyAgg memory) {
        return MuSig2Lib.aggregate(keys, hints);
    }

    function aggregateWithTweak(bytes memory keys, uint256[] memory hints, uint256 tweak, uint256 hintX, uint256 hintY)
        external
        view
        returns (MuSig2Lib.KeyAgg memory agg)
    {
        uint256 qy;
        (agg, qy) = MuSig2Lib.aggregateInternal(keys, hints);
        MuSig2Lib.applyXOnlyTweak(agg, qy, tweak, hintX, hintY);
    }

    function verifyPartial(
        MuSig2Lib.KeyAgg memory agg,
        bytes memory nonces,
        uint256 signerIndex,
        bytes memory signerKey,
        uint256 s,
        bytes32 m
    ) external view returns (bool) {
        return MuSig2Lib.verifyPartialSignature(agg, nonces, signerIndex, uint8(signerKey[0]), _x(signerKey), s, m);
    }

    function isValidNonce(bytes memory nonce) external view returns (bool) {
        return MuSig2Lib.isValidNonce(nonce);
    }

    function verifyFinal(bytes32 outputKeyX, bytes memory item) external view returns (bool) {
        (bytes32 m, uint256 rx, uint256 s, uint256 ry) = abi.decode(item, (bytes32, uint256, uint256, uint256));
        return Bip340Lib.verify(uint256(outputKeyX), m, rx, s, ry);
    }

    function _x(bytes memory key) private pure returns (bytes32 x) {
        assembly ("memory-safe") {
            x := mload(add(key, 0x21))
        }
    }
}

contract MuSig2LibTest is Test {
    using stdJson for string;

    MuSig2Harness internal musig;
    string internal json;

    function setUp() public {
        musig = new MuSig2Harness();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile("test/fixtures/crypto.json");
    }

    // -------------------- Fixture access --------------------

    function _at(string memory list, uint256 i) internal pure returns (string memory) {
        return string.concat(".", list, "[", vm.toString(i), "]");
    }

    function _count(string memory list) internal view returns (uint256 count) {
        while (vm.keyExistsJson(json, _at(list, count))) count++;
    }

    function _words(string memory path) internal view returns (uint256[] memory words) {
        bytes32[] memory raw = json.readBytes32Array(path);
        words = new uint256[](raw.length);
        for (uint256 i = 0; i < raw.length; i++) {
            words[i] = uint256(raw[i]);
        }
    }

    function _slice(bytes memory data, uint256 from, uint256 size) internal pure returns (bytes memory out) {
        out = new bytes(size);
        for (uint256 i = 0; i < size; i++) {
            out[i] = data[from + i];
        }
    }

    /// @dev A Taproot session from the fixture: the aggregate, and one of its messages.
    function _taproot(uint256 i, uint256 session)
        internal
        view
        returns (
            MuSig2Lib.KeyAgg memory agg,
            bytes memory keys,
            bytes memory nonces,
            bytes32[] memory partials,
            bytes32 m
        )
    {
        return _sessionOf(_at("taproot", i), session);
    }

    /// @dev The same for the session at `at` in the fixture.
    function _sessionOf(string memory at, uint256 session)
        internal
        view
        returns (
            MuSig2Lib.KeyAgg memory agg,
            bytes memory keys,
            bytes memory nonces,
            bytes32[] memory partials,
            bytes32 m
        )
    {
        keys = json.readBytes(string.concat(at, ".keys"));
        agg = musig.aggregate(keys, _words(string.concat(at, ".hints")));
        string memory s = string.concat(at, ".sessions[", vm.toString(session), "]");
        nonces = json.readBytes(string.concat(s, ".nonces"));
        partials = json.readBytes32Array(string.concat(s, ".partials"));
        m = json.readBytes32(string.concat(s, ".msg"));
    }

    // -------------------- Tags --------------------

    function test_tags_areTheHashesOfTheirNames() public pure {
        assertEq(MuSig2Lib.LIST_TAG, sha256("KeyAgg list"));
        assertEq(MuSig2Lib.COEFFICIENT_TAG, sha256("KeyAgg coefficient"));
        assertEq(MuSig2Lib.NONCE_COEFFICIENT_TAG, sha256("MuSig/noncecoef"));
        assertEq(MuSig2Lib.TAP_TWEAK_TAG, sha256("TapTweak"));
    }

    // -------------------- Key aggregation --------------------

    function test_aggregateInternal_officialVectors() public view {
        uint256 count = _count("keyAgg");
        assertEq(count, 5);
        uint256 withARepeat;
        uint256 ofOneKey;
        for (uint256 i = 0; i < count; i++) {
            string memory at = _at("keyAgg", i);
            bytes memory keys = json.readBytes(string.concat(at, ".keys"));
            (MuSig2Lib.KeyAgg memory agg,) = musig.aggregateInternal(keys, _words(string.concat(at, ".hints")));
            assertEq(agg.internalKeyX, json.readBytes32(string.concat(at, ".expected")), vm.toString(i));
            assertEq(agg.outputKeyX, agg.internalKeyX);
            assertFalse(agg.accNegated);
            if (_holdsAKeyTwice(keys)) withARepeat++;
            if (agg.secondKeyPrefix == 0) ofOneKey++;
        }
        // Two of BIP-327's cases name a key more than once: one key three times, and two keys twice each.
        assertEq(withARepeat, 2);
        assertEq(ofOneKey, 1);
    }

    function _keyAt(bytes memory keys, uint256 member) internal pure returns (bytes memory) {
        return _slice(keys, member * 33, 33);
    }

    /// @dev Another member of `keys` that holds the key of member `member`, or `member` itself where none does.
    function _twinOf(bytes memory keys, uint256 member) internal pure returns (uint256) {
        bytes32 key = keccak256(_keyAt(keys, member));
        for (uint256 other = 0; other < keys.length / 33; other++) {
            if (other != member && keccak256(_keyAt(keys, other)) == key) return other;
        }
        return member;
    }

    function _holdsAKeyTwice(bytes memory keys) internal pure returns (bool) {
        for (uint256 member = 0; member < keys.length / 33; member++) {
            if (_twinOf(keys, member) != member) return true;
        }
        return false;
    }

    function test_aggregateInternal_rejectsAWrongHint() public {
        string memory at = _at("keyAgg", 0);
        bytes memory keys = json.readBytes(string.concat(at, ".keys"));
        uint256[] memory hints = _words(string.concat(at, ".hints"));
        for (uint256 i = 0; i < hints.length; i++) {
            uint256 kept = hints[i];
            hints[i] = kept ^ 1;
            vm.expectRevert(abi.encodeWithSelector(MuSig2Lib.MuSig2Lib__BadHint.selector, i / 2));
            musig.aggregateInternal(keys, hints);
            hints[i] = kept;
        }
    }

    function test_aggregateInternal_rejectsHintsOfAnotherKey() public {
        string memory at = _at("keyAgg", 0);
        bytes memory keys = json.readBytes(string.concat(at, ".keys"));
        uint256[] memory hints = _words(string.concat(at, ".hints"));
        // Swap the hints of the first and third key. Both are valid points, for the wrong keys.
        (hints[0], hints[4]) = (hints[4], hints[0]);
        (hints[1], hints[5]) = (hints[5], hints[1]);
        vm.expectRevert(abi.encodeWithSelector(MuSig2Lib.MuSig2Lib__BadHint.selector, 0));
        musig.aggregateInternal(keys, hints);
    }

    function test_aggregateInternal_rejectsAMalformedList() public {
        string memory at = _at("keyAgg", 0);
        bytes memory keys = json.readBytes(string.concat(at, ".keys"));
        uint256[] memory hints = _words(string.concat(at, ".hints"));

        vm.expectRevert(MuSig2Lib.MuSig2Lib__BadKeyList.selector);
        musig.aggregateInternal("", hints);
        vm.expectRevert(MuSig2Lib.MuSig2Lib__BadKeyList.selector);
        musig.aggregateInternal(_slice(keys, 0, keys.length - 1), hints);
        vm.expectRevert(MuSig2Lib.MuSig2Lib__BadKeyList.selector);
        musig.aggregateInternal(keys, new uint256[](hints.length - 1));

        keys[0] = 0x04;
        vm.expectRevert(MuSig2Lib.MuSig2Lib__BadKeyList.selector);
        musig.aggregateInternal(keys, hints);
    }

    function test_aggregate_matchesTheSignerLibrary() public view {
        uint256 count = _count("taproot");
        assertEq(count, 6);
        uint256 negated;
        for (uint256 i = 0; i < count; i++) {
            string memory at = _at("taproot", i);
            MuSig2Lib.KeyAgg memory agg =
                musig.aggregate(json.readBytes(string.concat(at, ".keys")), _words(string.concat(at, ".hints")));
            assertEq(agg.outputKeyX, json.readBytes32(string.concat(at, ".outputKey")), vm.toString(i));
            assertEq(agg.internalKeyX, json.readBytes32(string.concat(at, ".internalKey")), vm.toString(i));
            assertEq(agg.accNegated, json.readBool(string.concat(at, ".accNegated")), vm.toString(i));
            if (agg.accNegated) negated++;
        }
        // Both parities of the aggregate must be covered: each takes a different sign.
        assertGt(negated, 0);
        assertLt(negated, count);
    }

    function test_aggregate_rejectsAWrongTweakHint() public {
        string memory at = _at("taproot", 1);
        bytes memory keys = json.readBytes(string.concat(at, ".keys"));
        uint256[] memory hints = _words(string.concat(at, ".hints"));
        uint256 last = hints.length - 1;
        hints[last] ^= 1;
        vm.expectRevert(abi.encodeWithSelector(MuSig2Lib.MuSig2Lib__BadHint.selector, keys.length / 33));
        musig.aggregate(keys, hints);
    }

    function test_aggregate_rejectsTheWrongNumberOfHints() public {
        string memory at = _at("taproot", 1);
        bytes memory keys = json.readBytes(string.concat(at, ".keys"));
        uint256[] memory hints = _words(string.concat(at, ".hints"));
        uint256[] memory longer = new uint256[](hints.length + 1);
        for (uint256 i = 0; i < hints.length; i++) {
            longer[i] = hints[i];
        }
        vm.expectRevert(MuSig2Lib.MuSig2Lib__BadKeyList.selector);
        musig.aggregate(keys, longer);
    }

    // -------------------- Partial signatures: official vectors --------------------

    function test_verifyPartialSignature_officialVectors() public {
        uint256 count = _count("partial");
        assertEq(count, 9);
        for (uint256 i = 0; i < count; i++) {
            string memory at = _at("partial", i);
            (MuSig2Lib.KeyAgg memory agg,) =
                musig.aggregateInternal(json.readBytes(string.concat(at, ".keys")), _words(string.concat(at, ".hints")));
            bytes memory nonces = json.readBytes(string.concat(at, ".nonces"));
            uint256 signerIndex = json.readUint(string.concat(at, ".signerIndex"));
            bytes memory signerKey = json.readBytes(string.concat(at, ".signerKey"));
            uint256 s = uint256(json.readBytes32(string.concat(at, ".sig")));
            bytes32 m = json.readBytes32(string.concat(at, ".msg"));
            string memory outcome = json.readString(string.concat(at, ".outcome"));

            if (keccak256(bytes(outcome)) == keccak256("badNonce")) {
                vm.expectPartialRevert(MuSig2Lib.MuSig2Lib__InvalidNonce.selector);
                musig.verifyPartial(agg, nonces, signerIndex, signerKey, s, m);
            } else {
                bool expected = keccak256(bytes(outcome)) == keccak256("valid");
                assertEq(musig.verifyPartial(agg, nonces, signerIndex, signerKey, s, m), expected, vm.toString(i));
            }
        }
    }

    function test_verifyPartialSignature_officialTweakVector() public view {
        assertEq(_count("tweak"), 1);
        string memory at = _at("tweak", 0);
        uint256[] memory tweakHint = _words(string.concat(at, ".tweakHint"));
        MuSig2Lib.KeyAgg memory agg = musig.aggregateWithTweak(
            json.readBytes(string.concat(at, ".keys")),
            _words(string.concat(at, ".hints")),
            uint256(json.readBytes32(string.concat(at, ".tweak"))),
            tweakHint[0],
            tweakHint[1]
        );
        assertTrue(
            musig.verifyPartial(
                agg,
                json.readBytes(string.concat(at, ".nonces")),
                json.readUint(string.concat(at, ".signerIndex")),
                json.readBytes(string.concat(at, ".signerKey")),
                uint256(json.readBytes32(string.concat(at, ".sig"))),
                json.readBytes32(string.concat(at, ".msg"))
            )
        );
    }

    // -------------------- Partial signatures: whole sessions --------------------

    function test_verifyPartialSignature_acceptsEveryMemberOfEverySession() public view {
        // The 20-member session is covered on its own, below.
        for (uint256 i = 0; i < 5; i++) {
            for (uint256 session = 0; vm.keyExistsJson(json, _sessionPath(i, session)); session++) {
                (
                    MuSig2Lib.KeyAgg memory agg,
                    bytes memory keys,
                    bytes memory nonces,
                    bytes32[] memory partials,
                    bytes32 m
                ) = _taproot(i, session);
                for (uint256 member = 0; member < partials.length; member++) {
                    assertTrue(
                        musig.verifyPartial(
                            agg, nonces, member, _slice(keys, member * 33, 33), uint256(partials[member]), m
                        ),
                        string.concat(vm.toString(i), "/", vm.toString(session), "/", vm.toString(member))
                    );
                }
            }
        }
    }

    function test_verifyPartialSignature_acceptsMembersOfAFullCommittee() public view {
        (MuSig2Lib.KeyAgg memory agg, bytes memory keys, bytes memory nonces, bytes32[] memory partials, bytes32 m) =
            _taproot(5, 0);
        assertEq(partials.length, 20);
        uint256[4] memory members = [uint256(0), 1, 7, 19];
        for (uint256 i = 0; i < members.length; i++) {
            uint256 member = members[i];
            assertTrue(
                musig.verifyPartial(agg, nonces, member, _slice(keys, member * 33, 33), uint256(partials[member]), m)
            );
        }
    }

    /// @dev Committees that hold a key more than once, each member with a nonce of its own. The aggregate is
    ///      the signer library's, every member's partial signature passes at its place, and that of a member
    ///      that holds the same key does not.
    function test_verifyPartialSignature_goesByTheMemberWhereSeveralHoldOneKey() public view {
        uint256 count = _count("repeatedKeys");
        assertEq(count, 7);
        uint256 negated;
        uint256 twins;
        for (uint256 i = 0; i < count; i++) {
            string memory at = _at("repeatedKeys", i);
            (
                MuSig2Lib.KeyAgg memory agg,
                bytes memory keys,
                bytes memory nonces,
                bytes32[] memory partials,
                bytes32 m
            ) = _sessionOf(at, 0);
            assertTrue(_holdsAKeyTwice(keys));
            assertEq(agg.outputKeyX, json.readBytes32(string.concat(at, ".outputKey")), vm.toString(i));
            assertEq(agg.internalKeyX, json.readBytes32(string.concat(at, ".internalKey")), vm.toString(i));
            assertEq(agg.accNegated, json.readBool(string.concat(at, ".accNegated")), vm.toString(i));
            if (agg.accNegated) negated++;
            for (uint256 member = 0; member < partials.length; member++) {
                uint256 twin = _twinOf(keys, member);
                // Of the full committee the two that share a key and one other: each check is dear.
                if (partials.length == 20 && twin == member && member != 0) continue;
                bytes memory key = _keyAt(keys, member);
                string memory label = string.concat(vm.toString(i), "/", vm.toString(member));
                assertTrue(musig.verifyPartial(agg, nonces, member, key, uint256(partials[member]), m), label);
                assertFalse(musig.verifyPartial(agg, nonces, member, key, uint256(partials[member]) ^ 1, m), label);
                if (twin == member) continue;
                assertFalse(musig.verifyPartial(agg, nonces, member, key, uint256(partials[twin]), m), label);
                twins++;
            }
        }
        // Both parities of the aggregate are covered, and every member that shares its key was held against
        // another that does.
        assertGt(negated, 0);
        assertLt(negated, count);
        assertEq(twins, 18);
    }

    function test_verifyPartialSignature_rejectsWhatIsNotTheSignersOwn() public view {
        for (uint256 i = 1; i < 5; i++) {
            (
                MuSig2Lib.KeyAgg memory agg,
                bytes memory keys,
                bytes memory nonces,
                bytes32[] memory partials,
                bytes32 m
            ) = _taproot(i, 0);
            bytes memory key0 = _slice(keys, 0, 33);
            bytes memory key1 = _slice(keys, 33, 33);
            // Another member's partial signature.
            assertFalse(musig.verifyPartial(agg, nonces, 0, key0, uint256(partials[1]), m));
            // The right partial signature against another member's nonce or key.
            assertFalse(musig.verifyPartial(agg, nonces, 1, key0, uint256(partials[0]), m));
            assertFalse(musig.verifyPartial(agg, nonces, 0, key1, uint256(partials[0]), m));
            // Another message.
            assertFalse(musig.verifyPartial(agg, nonces, 0, key0, uint256(partials[0]), m ^ bytes32(uint256(1))));
            // A partial signature made for the session's other message.
            (,,, bytes32[] memory otherPartials,) = _taproot(i, 1);
            assertFalse(musig.verifyPartial(agg, nonces, 0, key0, uint256(otherPartials[0]), m));
        }
    }

    function testFuzz_verifyPartialSignature_rejectsAChangedBit(uint256 member, uint256 bit) public view {
        (MuSig2Lib.KeyAgg memory agg, bytes memory keys, bytes memory nonces, bytes32[] memory partials, bytes32 m) =
            _taproot(2, 0);
        member = bound(member, 0, partials.length - 1);
        uint256 s = uint256(partials[member]) ^ (uint256(1) << bound(bit, 0, 255));
        assertFalse(musig.verifyPartial(agg, nonces, member, _slice(keys, member * 33, 33), s, m));
    }

    function test_verifyPartialSignature_rejectsWhenAnotherNonceChanges() public view {
        (MuSig2Lib.KeyAgg memory agg, bytes memory keys, bytes memory nonces, bytes32[] memory partials, bytes32 m) =
            _taproot(2, 0);
        // Swap in member 4's nonce from the other message. It is a valid nonce, so the session
        // is well formed, but it is not the session member 0 signed in.
        (,, bytes memory otherNonces,,) = _taproot(2, 1);
        for (uint256 i = 0; i < 66; i++) {
            nonces[4 * 66 + i] = otherNonces[4 * 66 + i];
        }
        assertFalse(musig.verifyPartial(agg, nonces, 0, _slice(keys, 0, 33), uint256(partials[0]), m));
    }

    function test_verifyPartialSignature_revertsOnAnInvalidNonce() public {
        (MuSig2Lib.KeyAgg memory agg, bytes memory keys, bytes memory nonces, bytes32[] memory partials, bytes32 m) =
            _taproot(2, 0);
        bytes memory key0 = _slice(keys, 0, 33);
        // x = 5 is not on the curve. Put it in member 3's second point.
        for (uint256 i = 0; i < 32; i++) {
            nonces[3 * 66 + 34 + i] = i == 31 ? bytes1(0x05) : bytes1(0);
        }
        vm.expectRevert(abi.encodeWithSelector(MuSig2Lib.MuSig2Lib__InvalidNonce.selector, 3));
        musig.verifyPartial(agg, nonces, 0, key0, uint256(partials[0]), m);
    }

    function test_verifyPartialSignature_revertsOnAMalformedNonceList() public {
        (MuSig2Lib.KeyAgg memory agg, bytes memory keys, bytes memory nonces, bytes32[] memory partials, bytes32 m) =
            _taproot(2, 0);
        bytes memory key0 = _slice(keys, 0, 33);
        vm.expectRevert(MuSig2Lib.MuSig2Lib__BadNonceList.selector);
        musig.verifyPartial(agg, _slice(nonces, 0, nonces.length - 1), 0, key0, uint256(partials[0]), m);
        vm.expectRevert(MuSig2Lib.MuSig2Lib__BadNonceList.selector);
        musig.verifyPartial(agg, nonces, 5, key0, uint256(partials[0]), m);
        vm.expectRevert(MuSig2Lib.MuSig2Lib__BadNonceList.selector);
        musig.verifyPartial(agg, "", 0, key0, uint256(partials[0]), m);
    }

    // -------------------- Nonce validity --------------------

    function test_isValidNonce_acceptsRealNoncesOnly() public view {
        (,, bytes memory nonces,,) = _taproot(1, 0);
        bytes memory nonce = _slice(nonces, 0, 66);
        assertTrue(musig.isValidNonce(nonce));
        assertFalse(musig.isValidNonce(_slice(nonces, 0, 65)));
        assertFalse(musig.isValidNonce(_slice(nonces, 0, 67)));

        bytes1 kept = nonce[0];
        nonce[0] = 0x04;
        assertFalse(musig.isValidNonce(nonce));
        nonce[0] = kept;

        kept = nonce[33];
        nonce[33] = 0x00;
        assertFalse(musig.isValidNonce(nonce));
        nonce[33] = kept;

        // x = 5 is not on the curve.
        for (uint256 i = 1; i < 33; i++) {
            nonce[i] = i == 32 ? bytes1(0x05) : bytes1(0);
        }
        assertFalse(musig.isValidNonce(nonce));
    }

    // -------------------- Final signatures --------------------

    function test_finalSignatures_verifyUnderTheOutputKey() public view {
        assertEq(_verifyFinals("taproot"), 10);
    }

    function test_finalSignatures_verifyWhereMembersHoldOneKey() public view {
        assertEq(_verifyFinals("repeatedKeys"), 7);
    }

    /// @dev Checks every final signature of the sessions in `list` under its committee's key, and returns how many.
    function _verifyFinals(string memory list) internal view returns (uint256 checked) {
        for (uint256 i = 0; i < _count(list); i++) {
            bytes32 outputKey = json.readBytes32(string.concat(_at(list, i), ".outputKey"));
            for (uint256 session = 0;; session++) {
                string memory at = string.concat(_at(list, i), ".sessions[", vm.toString(session), "]");
                if (!vm.keyExistsJson(json, at)) break;
                bytes memory item = json.readBytes(string.concat(at, ".finalItem"));
                assertEq(item.length, 128);
                assertTrue(musig.verifyFinal(outputKey, item));
                assertFalse(musig.verifyFinal(outputKey ^ bytes32(uint256(1)), item));
                item[40] ^= 0x01;
                assertFalse(musig.verifyFinal(outputKey, item));
                checked++;
            }
        }
    }

    function _sessionPath(uint256 i, uint256 session) internal pure returns (string memory) {
        return string.concat(_at("taproot", i), ".sessions[", vm.toString(session), "]");
    }
}
