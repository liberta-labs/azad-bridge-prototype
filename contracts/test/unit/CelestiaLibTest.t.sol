// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {CelestiaLib} from "../../src/libraries/CelestiaLib.sol";

/// @dev Calls the library with calldata, as the circuit check does.
contract CelestiaHarness {
    function shareCount(uint256 length) external pure returns (uint256) {
        return CelestiaLib.shareCount(length);
    }

    function minSquareSize(uint256 shares) external pure returns (uint256) {
        return CelestiaLib.minSquareSize(shares);
    }

    function subtreeWidth(uint256 shares) external pure returns (uint256) {
        return CelestiaLib.subtreeWidth(shares);
    }

    function nextTreeSize(uint256 left, uint256 width) external pure returns (uint256) {
        return CelestiaLib.nextTreeSize(left, width);
    }

    function commitmentAt(bytes32 dataRoot, CelestiaLib.PlaceProof calldata proof, uint256 start, uint256 shares)
        external
        pure
        returns (bool inside, bytes32 commitment)
    {
        return CelestiaLib.commitmentAt(dataRoot, proof, start, shares);
    }

    function merkleRoot(bytes calldata items, uint256 itemSize) external pure returns (bytes32) {
        return CelestiaLib.merkleRoot(items, itemSize);
    }
}

/// @dev Checks the library against what Celestia's own Go libraries give. The vectors file holds
///      blobs' share counts, square sizes, subtree widths and sizes, subtree roots and
///      commitments, and where a blob may start after a given share. The block fixture holds a
///      block with the operator's first table blob: its place, the paths from there to the data
///      root, and the root of a range of five blocks around it.
contract CelestiaLibTest is Test {
    using stdJson for string;

    string internal constant VECTORS_FILE = "../test/vectors/celestia/commitments.json";
    string internal constant BLOCK_FILE = "test/fixtures/celestia-block.json";
    uint256 internal constant CASES = 14;
    uint256 internal constant START_CASES = 10;
    /// @dev The vectors file's case that is the first table blob.
    uint256 internal constant TABLE_BLOB_CASE = 11;

    CelestiaHarness internal lib;
    string internal vectors;
    string internal blockJson;
    bytes32 internal dataRoot;
    bytes32 internal blobCommitment;
    uint256 internal blobShares;
    uint256 internal placeStart;
    uint256 internal outsideStart;

    function setUp() public {
        lib = new CelestiaHarness();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vectors = vm.readFile(VECTORS_FILE);
        // forge-lint: disable-next-line(unsafe-cheatcode)
        blockJson = vm.readFile(BLOCK_FILE);
        string memory json = blockJson;
        dataRoot = json.readBytes32(".dataRoot");
        blobCommitment = json.readBytes32(".commitment");
        blobShares = json.readUint(".shares");
        placeStart = json.readUint(".place.start");
        outsideStart = json.readUint(".outside.start");
    }

    // -------------------- Helpers --------------------

    function _key(string memory list, uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(".", list, "[", vm.toString(i), "].", field);
    }

    function _join(bytes[] memory items) internal pure returns (bytes memory out) {
        uint256 total = 0;
        for (uint256 i = 0; i < items.length; i++) {
            total += items[i].length;
        }
        out = new bytes(total);
        uint256 at = 0;
        for (uint256 i = 0; i < items.length; i++) {
            bytes memory item = items[i];
            assembly ("memory-safe") {
                mcopy(add(add(out, 0x20), at), add(item, 0x20), mload(item))
            }
            at += item.length;
        }
    }

    function _withOneMore(bytes32[] memory nodes) internal pure returns (bytes32[] memory longer) {
        longer = new bytes32[](nodes.length + 1);
        for (uint256 i = 0; i < nodes.length; i++) {
            longer[i] = nodes[i];
        }
        longer[nodes.length] = keccak256("one more side node");
    }

    function _insideProof() internal view returns (CelestiaLib.PlaceProof memory) {
        string memory json = blockJson;
        return CelestiaLib.PlaceProof({
            squareSize: json.readUint(".squareSize"),
            rowRoots: _join(json.readBytesArray(".place.rowRoots")),
            rowSideNodes: json.readBytes32Array(".place.rowSideNodes"),
            subtreeRoots: _join(json.readBytesArray(".place.subtreeRoots")),
            subtreeSideNodes: _join(json.readBytesArray(".place.subtreeSideNodes"))
        });
    }

    function _outsideProof() internal view returns (CelestiaLib.PlaceProof memory) {
        string memory json = blockJson;
        return CelestiaLib.PlaceProof({
            squareSize: json.readUint(".squareSize"),
            rowRoots: _join(json.readBytesArray(".outside.rowRoots")),
            rowSideNodes: json.readBytes32Array(".outside.rowSideNodes"),
            subtreeRoots: "",
            subtreeSideNodes: ""
        });
    }

    // -------------------- The vectors --------------------

    function test_vectors_holdTheCasesTheTestsRead() public view {
        string memory v = vectors;
        assertTrue(vm.keyExistsJson(v, _key("cases", CASES - 1, "shares")));
        assertFalse(vm.keyExistsJson(v, _key("cases", CASES, "shares")));
        assertTrue(vm.keyExistsJson(v, _key("nextShareIndex", START_CASES - 1, "index")));
        assertFalse(vm.keyExistsJson(v, _key("nextShareIndex", START_CASES, "index")));
        // The circuit code's tables, cut into three blobs, and celestia-app's threshold.
        assertEq(v.readUint(".tablesBytes"), 18_045_159);
        assertEq(v.readUint(".blobs"), 3);
        assertEq(v.readUint(".subtreeRootThreshold"), 64);
        assertEq(v.readString(_key("cases", TABLE_BLOB_CASE, "name")), "table blob 0");
    }

    // -------------------- Shares and subtrees --------------------

    function test_shareCount_isCelestias() public view {
        string memory v = vectors;
        for (uint256 i = 0; i < CASES; i++) {
            assertEq(
                lib.shareCount(v.readUint(_key("cases", i, "length"))),
                v.readUint(_key("cases", i, "shares")),
                v.readString(_key("cases", i, "name"))
            );
        }
    }

    function test_minSquareSize_isCelestias() public view {
        string memory v = vectors;
        for (uint256 i = 0; i < CASES; i++) {
            assertEq(
                lib.minSquareSize(v.readUint(_key("cases", i, "shares"))),
                v.readUint(_key("cases", i, "minSquareSize")),
                v.readString(_key("cases", i, "name"))
            );
        }
    }

    function test_subtreeWidth_isCelestias() public view {
        string memory v = vectors;
        for (uint256 i = 0; i < CASES; i++) {
            assertEq(
                lib.subtreeWidth(v.readUint(_key("cases", i, "shares"))),
                v.readUint(_key("cases", i, "subtreeWidth")),
                v.readString(_key("cases", i, "name"))
            );
        }
    }

    function test_nextTreeSize_cutsABlobIntoCelestiasSubtrees() public view {
        string memory v = vectors;
        for (uint256 i = 0; i < CASES; i++) {
            uint256 shares = v.readUint(_key("cases", i, "shares"));
            uint256[] memory sizes = v.readUintArray(_key("cases", i, "treeSizes"));
            uint256 width = lib.subtreeWidth(shares);
            uint256 left = shares;
            for (uint256 t = 0; t < sizes.length; t++) {
                assertEq(lib.nextTreeSize(left, width), sizes[t], v.readString(_key("cases", i, "name")));
                left -= sizes[t];
            }
            assertEq(left, 0);
        }
    }

    /// @dev Celestia starts a blob at the first share at or after its cursor that is a multiple of
    ///      the blob's subtree width.
    function test_subtreeWidth_startsABlobWhereCelestiaDoes() public view {
        string memory v = vectors;
        for (uint256 i = 0; i < START_CASES; i++) {
            uint256 cursor = v.readUint(_key("nextShareIndex", i, "cursor"));
            uint256 width = lib.subtreeWidth(v.readUint(_key("nextShareIndex", i, "shares")));
            uint256 index = (cursor + width - 1) / width * width;
            assertEq(index, v.readUint(_key("nextShareIndex", i, "index")));
        }
    }

    // -------------------- Merkle roots --------------------

    /// @dev The cases small enough for the vectors to list their subtree roots, among them three
    ///      roots, where the last one is carried up a level.
    function test_merkleRoot_givesCelestiasCommitmentOverSubtreeRoots() public view {
        string memory v = vectors;
        uint256 checked = 0;
        for (uint256 i = 0; i < CASES; i++) {
            if (!vm.keyExistsJson(v, _key("cases", i, "subtreeRoots"))) continue;
            bytes memory roots = _join(v.readBytesArray(_key("cases", i, "subtreeRoots")));
            assertEq(
                lib.merkleRoot(roots, CelestiaLib.NODE_SIZE),
                v.readBytes32(_key("cases", i, "commitment")),
                v.readString(_key("cases", i, "name"))
            );
            checked++;
        }
        assertEq(checked, 7);
    }

    function test_merkleRoot_givesTheTableBlobsCommitmentFromTheBlocksSubtrees() public view {
        bytes memory roots = _join(blockJson.readBytesArray(".place.subtreeRoots"));
        bytes32 commitment = lib.merkleRoot(roots, CelestiaLib.NODE_SIZE);
        assertEq(commitment, blobCommitment);
        assertEq(commitment, vectors.readBytes32(_key("cases", TABLE_BLOB_CASE, "commitment")));
    }

    /// @dev The range's root is the tree over its five blocks' tuples, in order of height. The
    ///      fixture's other blocks have the SHA-256 of their height as their data root.
    function test_merkleRoot_givesTheRangesRootOverItsTuples() public view {
        string memory json = blockJson;
        uint256 first = json.readUint(".firstBlock");
        uint256 end = json.readUint(".endBlock");
        uint256 height = json.readUint(".height");
        bytes memory tuples;
        for (uint256 h = first; h < end; h++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes32 root = h == height ? dataRoot : sha256(abi.encodePacked(uint64(h)));
            tuples = bytes.concat(tuples, abi.encode(h, root));
        }
        assertEq(lib.merkleRoot(tuples, 64), json.readBytes32(".tupleRoot"));
    }

    // -------------------- A commitment at a place --------------------

    function test_commitmentAt_findsTheBlobAtItsPlace() public view {
        (bool inside, bytes32 commitment) = lib.commitmentAt(dataRoot, _insideProof(), placeStart, blobShares);
        assertTrue(inside);
        assertEq(commitment, blobCommitment);
    }

    function test_commitmentAt_findsAPlaceOutsideTheSquare() public view {
        // The blob would run past the last share of the 128 by 128 square.
        assertGt(outsideStart + blobShares, 128 * 128);
        (bool inside, bytes32 commitment) = lib.commitmentAt(dataRoot, _outsideProof(), outsideStart, blobShares);
        assertFalse(inside);
        assertEq(commitment, bytes32(0));
    }

    function test_commitmentAt_refusesASquareSizeThatIsNotAPowerOfTwo() public {
        CelestiaLib.PlaceProof memory proof = _insideProof();
        uint256[2] memory sizes = [uint256(0), 96];
        for (uint256 i = 0; i < sizes.length; i++) {
            proof.squareSize = sizes[i];
            vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadSquareSize.selector, sizes[i]));
            lib.commitmentAt(dataRoot, proof, placeStart, blobShares);
        }
    }

    /// @dev In a square of 256 the place starts in row 0, whose path would need ten side nodes.
    ///      The first ten of the proof's do not make the data root.
    function test_commitmentAt_refusesALargerSquareThanTheBlocks() public {
        CelestiaLib.PlaceProof memory proof = _insideProof();
        proof.squareSize = 256;
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadRow.selector, uint256(0)));
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);
    }

    function test_commitmentAt_refusesAChangedRowOrSubtree() public {
        CelestiaLib.PlaceProof memory proof = _insideProof();
        // A byte of the digest of the 51st row root, which is row 51's.
        proof.rowRoots[50 * 90 + 89] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadRow.selector, uint256(51)));
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);

        proof = _insideProof();
        // A side node of row 51's path.
        proof.rowSideNodes[50 * 9 + 3] = keccak256("another side node");
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadRow.selector, uint256(51)));
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);

        proof = _insideProof();
        // The last subtree, which is 64 shares wide.
        proof.subtreeRoots[97 * 90 + 89] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadSubtree.selector, uint256(97)));
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);

        proof = _insideProof();
        // The last side node of all, which is the last subtree's.
        proof.subtreeSideNodes[proof.subtreeSideNodes.length - 1] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadSubtree.selector, uint256(97)));
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);
    }

    function test_commitmentAt_refusesAProofThatHoldsMoreOrLess() public {
        bytes memory node = new bytes(90);
        bytes4 bad = CelestiaLib.CelestiaLib__BadProofLength.selector;

        CelestiaLib.PlaceProof memory proof = _insideProof();
        proof.rowRoots = bytes.concat(proof.rowRoots, node);
        vm.expectRevert(bad);
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);

        proof = _insideProof();
        proof.rowSideNodes = _withOneMore(proof.rowSideNodes);
        vm.expectRevert(bad);
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);

        proof = _insideProof();
        proof.subtreeRoots = bytes.concat(proof.subtreeRoots, node);
        vm.expectRevert(bad);
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);

        proof = _insideProof();
        bytes memory sides = proof.subtreeSideNodes;
        assembly ("memory-safe") {
            mstore(sides, sub(mload(sides), 90))
        }
        vm.expectRevert(bad);
        lib.commitmentAt(dataRoot, proof, placeStart, blobShares);

        proof = _outsideProof();
        proof.subtreeRoots = node;
        vm.expectRevert(bad);
        lib.commitmentAt(dataRoot, proof, outsideStart, blobShares);

        proof = _outsideProof();
        proof.rowSideNodes = _withOneMore(proof.rowSideNodes);
        vm.expectRevert(bad);
        lib.commitmentAt(dataRoot, proof, outsideStart, blobShares);
    }
}
