// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {SignatureChecks} from "../../src/SignatureChecks.sol";

/// @dev Openings of items in a blob, made by the KZG library the TypeScript clients use. The
///      fixture's blob is made-up data whose element 1 has a top byte that is not zero.
contract SignatureChecksBlobTest is Test {
    using stdJson for string;

    SignatureChecks internal checks;
    string internal json;
    bytes32 internal blobHash;

    /// @dev The gas a call that fails on a wrong blob opening is sent with. The precompile is given
    ///      all the gas left, and a failed opening uses all it was given, so such a call is bounded
    ///      the way an accuser's own transaction is.
    uint256 internal constant WRONG_OPENING_GAS = 30_000_000;

    function setUp() public {
        checks = new SignatureChecks();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile("test/fixtures/blobs.json");
        blobHash = json.readBytes32(".checks.blobHash");
    }

    function _case(string memory name) internal view returns (uint256 offset, bytes memory item, bytes memory opening) {
        string memory at = string.concat(".checks.", name);
        offset = json.readUint(string.concat(at, ".offset"));
        item = json.readBytes(string.concat(at, ".item"));
        opening = json.readBytes(string.concat(at, ".opening"));
    }

    function test_isInBlob_opensItemsAnywhereInTheData() public view {
        // Bytes 0 to 65 are in elements 0 to 2, and element 1's top byte is not part of them.
        (uint256 offset, bytes memory item, bytes memory opening) = _case("start");
        assertEq(opening.length, 48 + 3 * 80);
        assertTrue(checks.isInBlob(blobHash, item, offset, opening));

        // Bytes 59 to 124 touch four elements, 1 to 4.
        (offset, item, opening) = _case("fourElements");
        assertEq(opening.length, 48 + 4 * 80);
        assertTrue(checks.isInBlob(blobHash, item, offset, opening));

        // The last 32 bytes of the data are in the last two elements.
        (offset, item, opening) = _case("end");
        assertEq(offset, checks.BLOB_DATA_BYTES() - 32);
        assertEq(opening.length, 48 + 2 * 80);
        assertTrue(checks.isInBlob(blobHash, item, offset, opening));
    }

    function test_isInBlob_rejectsAnythingElse() public view {
        (uint256 offset, bytes memory item, bytes memory opening) = _case("fourElements");

        // Other bytes at the same place, or the same bytes one byte along, in the same elements.
        bytes memory other = bytes.concat(item);
        other[40] ^= 0x01;
        assertFalse(checks.isInBlob{gas: WRONG_OPENING_GAS}(blobHash, other, offset, opening));
        assertFalse(checks.isInBlob{gas: WRONG_OPENING_GAS}(blobHash, item, offset + 1, opening));
        // One element along, the openings are of the wrong elements.
        assertFalse(checks.isInBlob{gas: WRONG_OPENING_GAS}(blobHash, item, offset + 31, opening));

        // A changed value, proof or commitment, or another blob's hash.
        uint256[4] memory flips = [uint256(48 + 10), uint256(48 + 32 + 5), uint256(5), uint256(48 + 3 * 80 + 40)];
        for (uint256 i = 0; i < flips.length; i++) {
            bytes memory changed = bytes.concat(opening);
            changed[flips[i]] ^= 0x01;
            assertFalse(checks.isInBlob{gas: WRONG_OPENING_GAS}(blobHash, item, offset, changed));
        }
        assertFalse(
            checks.isInBlob{gas: WRONG_OPENING_GAS}(json.readBytes32(".heartbeatNonce.blobHash"), item, offset, opening)
        );

        // An opening of the wrong length.
        assertFalse(checks.isInBlob(blobHash, item, offset, bytes.concat(opening, hex"00")));
        (,, bytes memory threeElements) = _case("start");
        assertFalse(checks.isInBlob(blobHash, item, offset, threeElements));
    }

    function test_isInBlob_rejectsItemsOutsideTheData() public view {
        (, bytes memory item, bytes memory opening) = _case("end");
        uint256 capacity = checks.BLOB_DATA_BYTES();
        assertFalse(checks.isInBlob(blobHash, item, capacity - 31, opening));
        assertFalse(checks.isInBlob(blobHash, item, type(uint256).max, opening));
        assertFalse(checks.isInBlob(blobHash, "", 0, opening));
        assertFalse(checks.isInBlob(blobHash, new bytes(capacity + 1), 0, opening));
    }

    function test_isInBlob_trustsOnlyThePrecompilesAnswer() public {
        (uint256 offset, bytes memory item, bytes memory opening) = _case("start");
        address precompile = address(0x0a);
        // A chain without the precompile: the call finds no code and returns nothing.
        vm.mockCall(precompile, bytes(""), bytes(""));
        assertFalse(checks.isInBlob(blobHash, item, offset, opening));
        // An answer that is not EIP-4844's.
        vm.mockCall(precompile, bytes(""), abi.encode(uint256(4096), uint256(1)));
        assertFalse(checks.isInBlob(blobHash, item, offset, opening));
        vm.clearMockedCalls();
        assertTrue(checks.isInBlob(blobHash, item, offset, opening));
    }
}
