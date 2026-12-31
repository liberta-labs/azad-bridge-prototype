// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {DataRootTuple} from "blobstream-contracts/DataRootTuple.sol";
import {BinaryMerkleProof} from "blobstream-contracts/lib/tree/binary/BinaryMerkleProof.sol";
import {BinaryMerkleTree} from "blobstream-contracts/lib/tree/binary/BinaryMerkleTree.sol";
import {StubBlobstream} from "../../src/StubBlobstream.sol";

/// @dev The range is the block fixture's: five blocks from 1000, with the fixture's block at 1002.
contract StubBlobstreamTest is Test {
    using stdJson for string;

    StubBlobstream internal lightClient;
    address internal relayer = makeAddr("relayer");

    uint64 internal firstBlock;
    uint64 internal endBlock;
    uint256 internal height;
    bytes32 internal dataRoot;
    bytes32 internal tupleRoot;
    uint256 internal tupleKey;
    uint256 internal tupleLeaves;
    bytes32[] internal sideNodes;

    function setUp() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile("test/fixtures/celestia-block.json");
        firstBlock = uint64(json.readUint(".firstBlock"));
        endBlock = uint64(json.readUint(".endBlock"));
        height = json.readUint(".height");
        dataRoot = json.readBytes32(".dataRoot");
        tupleRoot = json.readBytes32(".tupleRoot");
        tupleKey = json.readUint(".tupleKey");
        tupleLeaves = json.readUint(".tupleLeaves");
        bytes32[] memory nodes = json.readBytes32Array(".tupleSideNodes");
        for (uint256 i = 0; i < nodes.length; i++) {
            sideNodes.push(nodes[i]);
        }
        lightClient = new StubBlobstream(relayer);
    }

    function _post() internal {
        vm.prank(relayer);
        lightClient.postRange(firstBlock, endBlock, tupleRoot);
    }

    function _tuple() internal view returns (DataRootTuple memory) {
        return DataRootTuple({height: height, dataRoot: dataRoot});
    }

    function _proof() internal view returns (BinaryMerkleProof memory) {
        return BinaryMerkleProof({sideNodes: sideNodes, key: tupleKey, numLeaves: tupleLeaves});
    }

    // -------------------- Ranges --------------------

    function test_postRange_takesRangesFromTheRelayerOnly() public {
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StubBlobstream.StubBlobstream__NotRelayer.selector, stranger));
        lightClient.postRange(firstBlock, endBlock, tupleRoot);
    }

    function test_postRange_startsWhereTheRelayerSaysThenWhereTheLastRangeEnded() public {
        assertEq(lightClient.latestBlock(), 0);
        _post();
        assertEq(lightClient.firstBlock(), firstBlock);
        assertEq(lightClient.latestBlock(), endBlock);
        assertEq(lightClient.proofNonce(), 2);
        StubBlobstream.Range memory range = lightClient.rangeOf(1);
        assertEq(range.root, tupleRoot);
        assertEq(range.startBlock, firstBlock);
        assertEq(range.endBlock, endBlock);

        // A gap, and an overlap.
        vm.startPrank(relayer);
        vm.expectRevert(abi.encodeWithSelector(StubBlobstream.StubBlobstream__NotNext.selector, endBlock, endBlock + 1));
        lightClient.postRange(endBlock + 1, endBlock + 5, keccak256("next root"));
        vm.expectRevert(abi.encodeWithSelector(StubBlobstream.StubBlobstream__NotNext.selector, endBlock, endBlock - 1));
        lightClient.postRange(endBlock - 1, endBlock + 5, keccak256("next root"));

        lightClient.postRange(endBlock, endBlock + 5, keccak256("next root"));
        vm.stopPrank();
        assertEq(lightClient.firstBlock(), firstBlock);
        assertEq(lightClient.latestBlock(), endBlock + 5);
        assertEq(lightClient.rangeOf(2).startBlock, endBlock);
        assertEq(lightClient.rangeOf(2).root, keccak256("next root"));
    }

    function test_postRange_refusesAnEmptyRange() public {
        vm.startPrank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(StubBlobstream.StubBlobstream__EmptyRange.selector, firstBlock, firstBlock)
        );
        lightClient.postRange(firstBlock, firstBlock, tupleRoot);
        vm.expectRevert(
            abi.encodeWithSelector(StubBlobstream.StubBlobstream__EmptyRange.selector, firstBlock, firstBlock - 1)
        );
        lightClient.postRange(firstBlock, firstBlock - 1, tupleRoot);
        vm.stopPrank();
        assertEq(lightClient.proofNonce(), 1);
        assertEq(lightClient.firstBlock(), 0);
    }

    function test_postRange_logsTheRange() public {
        vm.expectEmit(address(lightClient));
        emit StubBlobstream.DataCommitmentStored(1, firstBlock, endBlock, tupleRoot);
        _post();
    }

    // -------------------- Attestations --------------------

    function test_verifyAttestation_holdsTheBlocksOfTheRange() public {
        _post();
        assertTrue(lightClient.verifyAttestation(1, _tuple(), _proof()));
    }

    function test_verifyAttestation_refusesAnotherDataRoot() public {
        _post();
        DataRootTuple memory tuple = _tuple();
        tuple.dataRoot = keccak256("another data root");
        assertFalse(lightClient.verifyAttestation(1, tuple, _proof()));
    }

    function test_verifyAttestation_refusesAnUnknownRangeAndAHeightOutsideIt() public {
        assertFalse(lightClient.verifyAttestation(1, _tuple(), _proof()));
        _post();
        assertFalse(lightClient.verifyAttestation(2, _tuple(), _proof()));
        DataRootTuple memory tuple = _tuple();
        tuple.height = endBlock;
        assertFalse(lightClient.verifyAttestation(1, tuple, _proof()));
        tuple.height = firstBlock - 1;
        assertFalse(lightClient.verifyAttestation(1, tuple, _proof()));
    }

    /// @dev The tuple's path makes the range's root in a tree of eight leaves as well as in the
    ///      tree of five the range has. Only the range's own size is taken.
    function test_verifyAttestation_refusesAPathInATreeOfAnotherSize() public {
        _post();
        BinaryMerkleProof memory proof = _proof();
        proof.numLeaves = 8;
        (bool held,) = BinaryMerkleTree.verify(tupleRoot, proof, abi.encode(_tuple()));
        assertTrue(held);
        assertFalse(lightClient.verifyAttestation(1, _tuple(), proof));
    }

    function test_verifyAttestation_refusesAPathAtAnotherPlaceInTheRange() public {
        _post();
        BinaryMerkleProof memory proof = _proof();
        proof.key = tupleKey + 1;
        assertFalse(lightClient.verifyAttestation(1, _tuple(), proof));
    }
}
