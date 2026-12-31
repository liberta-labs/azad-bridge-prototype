// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {stdJson} from "forge-std/StdJson.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {CeremonyFixture} from "../utils/CeremonyFixture.sol";

/// @dev Signers' posts in blobs whose versioned hashes and KZG openings are real, from
///      test/fixtures/blobs.json. The blobs carry the ceremony fixture's own posts.
contract CeremonyBlobTest is CeremonyFixture {
    using stdJson for string;

    string internal blobs;
    /// @dev Message 13 of the batch round is request 1's fifth.
    uint256 internal constant INDEX = 13;

    /// @dev The gas a call that fails on a wrong blob opening is sent with. The precompile is given
    ///      all the gas left, and a failed opening uses all it was given, so such a call is bounded
    ///      the way an accuser's own transaction is.
    uint256 internal constant WRONG_OPENING_GAS = 30_000_000;

    function setUp() public {
        _deploy();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        blobs = vm.readFile("test/fixtures/blobs.json");
    }

    function _blobHash(string memory post) internal view returns (bytes32) {
        return blobs.readBytes32(string.concat(post, ".blobHash"));
    }

    function _opening(string memory post, uint256 item) internal view returns (bytes memory) {
        return blobs.readBytes(string.concat(post, ".opening", vm.toString(item)));
    }

    /// @dev The fixture post of `rank` in a list of posts, such as ".batchNonces".
    function _of(string memory list, uint256 rank) internal pure returns (string memory) {
        return string.concat(list, "[", vm.toString(rank), "]");
    }

    function _status() internal view returns (ICeremony.Status) {
        return _state().status;
    }

    /// @dev The fixture's nonces of `rank` for `round`, with the second point of the first nonce
    ///      given x = 5, which no curve point has.
    function _invalidNonces(string memory round, uint256 rank) internal view returns (bytes memory nonces) {
        nonces = _nonces(round, rank);
        for (uint256 i = 0; i < 32; i++) {
            nonces[34 + i] = i == 31 ? bytes1(0x05) : bytes1(0);
        }
    }

    // -------------------- Posts --------------------

    function test_postNonces_keepsTheBlobsVersionedHash() public {
        _openFirstEpoch();
        bytes32 blobHash = _blobHash(".heartbeatNonce");
        _carry(blobHash);
        vm.prank(minerOf[1][0]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Offchain, 0));
        ceremony.postNonces(1, 0, 0, blobHash);
        _passDeadline();

        // The transaction must carry the blob the call names, and be sent by the rank's miner.
        vm.blobhashes(new bytes32[](0));
        vm.prank(minerOf[1][0]);
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.postNonces(1, 1, 0, blobHash);
        _carry(_blobHash(".trailing"));
        vm.prank(minerOf[1][0]);
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.postNonces(1, 1, 0, blobHash);
        _carry(blobHash);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotSigner.selector, address(this)));
        ceremony.postNonces(1, 1, 0, blobHash);

        // Only a KZG commitment's versioned hash can be opened, so no other version is taken.
        bytes32 otherVersion = bytes32((uint256(blobHash) & ((uint256(1) << 248) - 1)) | (uint256(2) << 248));
        _carry(otherVersion);
        vm.prank(minerOf[1][0]);
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.postNonces(1, 1, 0, otherVersion);

        // Only the transaction's first blob counts.
        bytes32[] memory two = new bytes32[](2);
        two[0] = _blobHash(".trailing");
        two[1] = blobHash;
        vm.blobhashes(two);
        vm.prank(minerOf[1][0]);
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.postNonces(1, 1, 0, blobHash);
        (two[0], two[1]) = (blobHash, _blobHash(".trailing"));
        vm.blobhashes(two);
        vm.expectEmit(address(ceremony));
        emit ICeremony.NoncesPosted(1, 1, 0, blobHash);
        vm.prank(minerOf[1][0]);
        ceremony.postNonces(1, 1, 0, blobHash);
        assertEq(ceremony.nonceBlob(1, 0), blobHash);
        assertEq(_state().nonces, 1);

        // One post per phase.
        vm.prank(minerOf[1][0]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 0));
        ceremony.postNonces(1, 1, 0, blobHash);

        // It counts as the signer's post: the committee forms with it.
        _postNoncesOf("heartbeat", ALL_RANKS ^ 1);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, SEAT_SET);
        assertEq(state.removed, 0);
    }

    function test_postPartialSignatures_keepsTheBlobsVersionedHash() public {
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("heartbeat", ALL_RANKS);
        bytes32 blobHash = _blobHash(_of(".batchPartials", 0));
        _carry(blobHash);
        vm.prank(minerOf[1][0]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Nonce, 1));
        ceremony.postPartialSignatures(1, 1, 0, blobHash);
        _passDeadline();

        // A standby is not on the committee.
        vm.prank(minerOf[1][5]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 5));
        ceremony.postPartialSignatures(1, 1, 5, blobHash);
        // The transaction must carry the blob the call names.
        vm.blobhashes(new bytes32[](0));
        vm.prank(minerOf[1][0]);
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.postPartialSignatures(1, 1, 0, blobHash);
        _carry(_blobHash(".badPartials"));
        vm.prank(minerOf[1][0]);
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.postPartialSignatures(1, 1, 0, blobHash);

        _carry(blobHash);
        vm.expectEmit(address(ceremony));
        emit ICeremony.PartialSignaturesPosted(1, 1, 0, blobHash);
        vm.prank(minerOf[1][0]);
        ceremony.postPartialSignatures(1, 1, 0, blobHash);
        assertEq(ceremony.signatureBlob(1, 0), blobHash);
        assertEq(_state().signed, 1);
        vm.prank(minerOf[1][0]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 0));
        ceremony.postPartialSignatures(1, 1, 0, blobHash);

        // With every member's post in, the finish window opens and the final signatures complete it.
        _postPartialsOf("heartbeat", SEAT_SET ^ 1);
        _passDeadline();
        assertEq(uint8(_status()), uint8(ICeremony.Status.Finish));
        _aggregateKey("heartbeat");
        _submitFinal("heartbeat");
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));
    }

    // -------------------- Nonce accusations --------------------

    /// @dev An accusation of the nonce `rank` posted for message `index`, with the opening that shows it
    ///      there.
    function _opened(uint256 rank, uint256 index, bytes memory nonce, bytes memory opening)
        internal
        pure
        returns (ICeremony.NonceAccusation memory accusation)
    {
        accusation = _nonceAccusation(rank, index, nonce);
        accusation.opening = opening;
    }

    function test_accuseNonce_removesTheSignerOfAnInvalidNonce() public {
        _openFirstEpoch();
        _passDeadline();
        _postNonces(0, _blobHash(".heartbeatNonce"));
        _postNonces(6, _blobHash(".badHeartbeatNonce"));
        _postNoncesOf("heartbeat", ALL_RANKS ^ 1 ^ (1 << 6));
        bytes memory good = _nonces("heartbeat", 0);
        bytes memory bad = _invalidNonces("heartbeat", 6);
        bytes memory goodOpening = _opening(".heartbeatNonce", 0);
        bytes memory badOpening = _opening(".badHeartbeatNonce", 0);

        vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
        ceremony.accuseNonce(1, _opened(0, 0, good, goodOpening));
        // The opening must be of the accused signer's blob, at the message's place, for exactly
        // the nonce's bytes.
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accuseNonce{gas: WRONG_OPENING_GAS}(1, _opened(6, 0, bad, goodOpening));
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accuseNonce{gas: WRONG_OPENING_GAS}(1, _opened(6, 1, bad, badOpening));
        bytes memory longer = bytes.concat(bad, hex"00");
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accuseNonce{gas: WRONG_OPENING_GAS}(1, _opened(6, 0, longer, badOpening));
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accuseNonce{gas: WRONG_OPENING_GAS}(1, _nonceAccusation(6, 0, bad));

        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 6, ICeremony.Fault.InvalidNonce);
        ceremony.accuseNonce(1, _opened(6, 0, bad, badOpening));
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 6));
        ceremony.accuseNonce(1, _opened(6, 0, bad, badOpening));

        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, SEAT_SET);
        assertEq(state.removed, 1 << 6);
        assertFalse(state.roundVoid);
    }

    function test_accuseNonce_provesNothingPastThePost() public {
        _openFirstEpoch();
        _passDeadline();
        // Rank 0's blob holds its one heartbeat nonce, then an invalid nonce that is not part of
        // the post. The opening of that second nonce holds; the accusation still fails.
        bytes32 blobHash = _blobHash(".trailing");
        _postNonces(0, blobHash);
        bytes memory past = _invalidNonces("heartbeat", 6);
        bytes memory pastOpening = _opening(".trailing", 1);
        assertTrue(checks.isInBlob(blobHash, past, 66, pastOpening));
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accuseNonce{gas: WRONG_OPENING_GAS}(1, _opened(0, 1, past, pastOpening));

        bytes memory nonce = _nonces("heartbeat", 0);
        bytes memory opening = _opening(".trailing", 0);
        vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
        ceremony.accuseNonce(1, _opened(0, 0, nonce, opening));
        assertEq(_state().removed, 0);
    }

    // -------------------- Partial-signature accusations --------------------

    /// @dev The fixture's accusation of `rank`'s partial signature for message INDEX of the batch
    ///      round, with every item opened from its blob.
    function _openedAccusation(uint256 rank, bytes memory posted, bytes memory signatureOpening)
        internal
        view
        returns (ICeremony.PartialAccusation memory accusation)
    {
        accusation = _accusation(SEAT_SET, _sameRound("batch"), rank, INDEX, posted, 1);
        for (uint256 member = 0; member < SEATS; member++) {
            accusation.nonceOpenings[member] = _opening(_of(".batchNonces", member), INDEX);
        }
        accusation.signatureOpening = signatureOpening;
    }

    /// @dev Reaches the batch round's signature phase with the seats' nonces in the fixture's blobs.
    function _reachSignaturePhase() internal {
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        _passDeadline();
        for (uint256 rank = 0; rank < SEATS; rank++) {
            _postNonces(rank, _blobHash(_of(".batchNonces", rank)));
        }
        _postNoncesOf("batch", ALL_RANKS ^ SEAT_SET);
        _passDeadline();
        assertEq(_state().members, SEAT_SET);
    }

    function _badPartials() internal view returns (bytes memory bad) {
        bad = _partials("batch", 1);
        bad[INDEX * 32 + 5] ^= 0x01;
    }

    function test_accusePartialSignature_opensPostsInBlobs() public {
        _reachSignaturePhase();
        bytes memory bad = _badPartials();
        _postPartials(1, _blobHash(".badPartials"));
        for (uint256 rank = 0; rank < SEATS; rank++) {
            if (rank != 1) _postPartials(rank, _blobHash(_of(".batchPartials", rank)));
        }
        _aggregateKey("batch");

        // Every honest partial signature passes the contract's check.
        for (uint256 rank = 0; rank < SEATS; rank++) {
            if (rank == 1) continue;
            ICeremony.PartialAccusation memory honest =
                _openedAccusation(rank, _partials("batch", rank), _opening(_of(".batchPartials", rank), INDEX));
            vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
            ceremony.accusePartialSignature(1, honest);
        }

        ICeremony.PartialAccusation memory accusation = _openedAccusation(1, bad, _opening(".badPartials", INDEX));
        // One opening per seat, no more and no fewer.
        bytes[] memory openings = accusation.nonceOpenings;
        accusation.nonceOpenings = new bytes[](SEATS - 1);
        vm.expectRevert(ICeremony.Ceremony__BadLength.selector);
        ceremony.accusePartialSignature(1, accusation);
        accusation.nonceOpenings = openings;
        // Each opening must be of its own member's blob.
        (openings[0], openings[2]) = (openings[2], openings[0]);
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accusePartialSignature{gas: WRONG_OPENING_GAS}(1, accusation);
        (openings[0], openings[2]) = (openings[2], openings[0]);
        // Each nonce needs its opening.
        bytes memory third = openings[3];
        accusation.nonceOpenings[3] = "";
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accusePartialSignature{gas: WRONG_OPENING_GAS}(1, accusation);
        accusation.nonceOpenings[3] = third;
        // The accused partial signature is opened from the accused member's own blob.
        accusation.signatureOpening = _opening(_of(".batchPartials", 1), INDEX);
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accusePartialSignature{gas: WRONG_OPENING_GAS}(1, accusation);
        accusation.signatureOpening = _opening(".badPartials", INDEX);

        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 1, ICeremony.Fault.InvalidPartialSignature);
        ceremony.accusePartialSignature(1, accusation);
        ICeremony.State memory state = _state();
        assertTrue(state.roundVoid);
        assertEq(state.removed, 1 << 1);
    }
}
