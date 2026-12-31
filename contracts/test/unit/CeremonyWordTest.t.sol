// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {stdJson} from "forge-std/StdJson.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {MuSig2Lib} from "../../src/libraries/MuSig2Lib.sol";
import {CeremonyFixture} from "../utils/CeremonyFixture.sol";

/// @dev The two ways an epoch ends on its committee's word: each member's miner signing the heartbeat
///      with its address when there are no deposits, and one signature by the whole committee over the
///      root of the batch's records and the blob of its signatures when there are. The committee signs
///      that one under its key before the Taproot tweak, and where committees give it, `submitFinal`
///      leaves a batch to it for a time.
contract CeremonyWordTest is CeremonyFixture {
    using stdJson for string;

    function setUp() public {
        _deploy();
    }

    /// @dev Builds the ceremony again as one whose committees give their word for a batch.
    function _deployWordFirst() internal {
        wordFirst = true;
        _deploy();
        assertTrue(ceremony.WORD_FIRST());
    }

    /// @dev The heartbeat signatures of the miners of `members`, in rank order.
    function _heartbeats(uint64 epoch, uint256 members) internal view returns (bytes32[2][] memory signatures) {
        signatures = new bytes32[2][](SEATS);
        bytes32 message = ceremony.heartbeatMessage(epoch);
        uint256 position = 0;
        for (uint256 rank = 0; rank < PLACES; rank++) {
            if ((members >> rank) & 1 == 0) continue;
            (bytes32 r, bytes32 vs) = vm.signCompact(minerKeyOf[epoch][rank], message);
            (signatures[position][0], signatures[position][1]) = (r, vs);
            position++;
        }
    }

    /// @dev What the committee of `round` gave its word for, and its signature of it under its internal
    ///      key.
    function _word(string memory round) internal view returns (bytes32 root, bytes32 blobHash, bytes32[3] memory s) {
        root = json.readBytes32(_path(round, "word.root"));
        blobHash = json.readBytes32(_path(round, "word.blobHash"));
        bytes32[] memory raw = json.readBytes32Array(_path(round, "word.signature"));
        (s[0], s[1], s[2]) = (raw[0], raw[1], raw[2]);
    }

    /// @dev The same committee's signature of the same message under its output key, the key the batch's
    ///      signatures are under, made with nonces of its own.
    function _wordUnderOutputKey(string memory round) internal view returns (bytes32[3] memory s) {
        bytes32[] memory raw = json.readBytes32Array(_path(round, "word.underOutputKey"));
        (s[0], s[1], s[2]) = (raw[0], raw[1], raw[2]);
    }

    /// @dev The round's final signatures with the committee's word in the place of the last of them, in
    ///      increasing order of message as `submitFinal` takes them, and where among them the word is.
    function _wordInPlaceOfASignature(string memory round) internal view returns (bytes memory items, uint256 at) {
        (,, bytes32[3] memory signature) = _word(round);
        bytes32 message = json.readBytes32(_path(round, "word.message"));
        bytes memory word = abi.encodePacked(message, signature[0], signature[1], signature[2]);
        bytes memory signed = _finalItems(round);
        uint256 kept = signed.length / 128 - 1;
        at = kept;
        for (uint256 i = 0; i < kept; i++) {
            if (at == kept && message < bytes32(_slice(signed, i * 128, 32))) {
                at = i;
                items = bytes.concat(items, word);
            }
            items = bytes.concat(items, _slice(signed, i * 128, 128));
        }
        if (at == kept) items = bytes.concat(items, word);
    }

    function _committeeOfRound(string memory round) internal view returns (ICeremony.CommitteeKeys memory) {
        return _committee(_epoch(), _sortedRanks(round), _hints(round));
    }

    /// @dev Completes the epoch under way on the word of the committee of `round`.
    function _completeBatch(string memory round) internal {
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word(round);
        ICeremony.CommitteeKeys memory committee = _committeeOfRound(round);
        _carry(blobHash);
        ceremony.completeBatch(_epoch(), root, blobHash, signature, committee);
    }

    /// @dev When the epoch whose ceremony has ended ends.
    function _epochEnd() internal view returns (uint64 end) {
        bool known;
        (known, end) = ceremony.epochEnd();
        assertTrue(known);
    }

    function _openWithBatch() internal {
        _queue(0);
        _queue(1);
        _openFirstEpoch();
    }

    // -------------------- An epoch with no deposits --------------------

    function test_completeIdle_completesOnEachSeatsMiner() public {
        _openFirstEpoch();
        uint64 phaseEnd = _state().phaseEnd;
        bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyCompleted(1, 0, SEAT_SET, bytes32(0), phaseEnd + 1);
        // Anyone may bring the signatures.
        vm.prank(address(0xC0FFEE));
        ceremony.completeIdle(1, signatures);

        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
        assertEq(_epochEnd(), phaseEnd + 1);
        ICeremony.SignedBatch memory batch = ceremony.signedBatch(1);
        assertEq(batch.count, 0);
        assertEq(batch.end, phaseEnd + 1);
        assertEq(batch.outputKeyX, 0);
        assertEq(batch.root, 0);
        assertEq(batch.blobHash, 0);
        (uint256 amount,) = ceremony.rewardOf(1, 0);
        assertEq(amount, SEAT_REWARD);

        vm.expectRevert(
            abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Complete, uint16(0))
        );
        ceremony.completeIdle(1, signatures);
    }

    /// @dev The heartbeat with an address's signature, in its own short form: the parity of R's y in the
    ///      top bit of s.
    function test_completeIdle_takesEitherParity() public {
        _openFirstEpoch();
        bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
        uint256 odd = 0;
        for (uint256 i = 0; i < SEATS; i++) {
            odd += uint256(signatures[i][1]) >> 255;
        }
        // Both parities are among the fixture's miners, so the call takes one of each.
        assertGt(odd, 0);
        assertLt(odd, SEATS);
        ceremony.completeIdle(1, signatures);
    }

    function test_completeIdle_needsEveryMembersOwnSignature() public {
        _openFirstEpoch();
        bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
        for (uint256 i = 0; i < SEATS; i++) {
            bytes32 vs = signatures[i][1];
            signatures[i][1] = vs ^ bytes32(uint256(1));
            vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, i));
            ceremony.completeIdle(1, signatures);
            signatures[i][1] = vs ^ bytes32(uint256(1) << 255);
            vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, i));
            ceremony.completeIdle(1, signatures);
            signatures[i][1] = vs;
        }

        // Nothing recovers from an r of zero.
        bytes32 r = signatures[3][0];
        signatures[3][0] = 0;
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 3));
        ceremony.completeIdle(1, signatures);
        signatures[3][0] = r;

        // One member's signature does not stand for another's.
        signatures[4] = signatures[3];
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 4));
        ceremony.completeIdle(1, signatures);
    }

    /// @dev The draw says whose signatures count: neither a standby's nor anybody else's stands for a
    ///      seat's.
    function test_completeIdle_takesNobodyElsesSignature() public {
        _openFirstEpoch();
        uint256[2] memory others = [minerKeyOf[1][5], 0xBAD];
        for (uint256 i = 0; i < others.length; i++) {
            bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
            (bytes32 r, bytes32 vs) = vm.signCompact(others[i], ceremony.heartbeatMessage(1));
            (signatures[2][0], signatures[2][1]) = (r, vs);
            vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 2));
            ceremony.completeIdle(1, signatures);
        }
    }

    function test_completeIdle_takesOneSignatureForEachSeat() public {
        _openFirstEpoch();
        bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
        for (uint256 count = SEATS - 1; count <= SEATS + 1; count += 2) {
            bytes32[2][] memory other = new bytes32[2][](count);
            for (uint256 i = 0; i < count && i < SEATS; i++) {
                other[i] = signatures[i];
            }
            vm.expectRevert(ICeremony.Ceremony__BadLength.selector);
            ceremony.completeIdle(1, other);
        }
    }

    /// @dev What the miners of one epoch signed completes no other.
    function test_completeIdle_takesNoOtherEpochsHeartbeat() public {
        _openFirstEpoch();
        bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
        ceremony.completeIdle(1, signatures);
        vm.warp(_epochEnd() + MIN_EPOCH_TIME + REVEAL_WINDOW);
        _openNextEpoch();
        for (uint256 i = 0; i < SEATS; i++) {
            (bytes32 r, bytes32 vs) = vm.signCompact(minerKeyOf[2][i], ceremony.heartbeatMessage(1));
            (signatures[i][0], signatures[i][1]) = (r, vs);
        }
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 0));
        ceremony.completeIdle(2, signatures);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotCurrentEpoch.selector, 1));
        ceremony.completeIdle(1, signatures);
    }

    /// @dev In an on-chain round the members are the committee that posted its nonces, with a standby in
    ///      the place of a seat that did not, and they complete the epoch from the signature phase on.
    function test_completeIdle_completesAnOnChainRoundWithItsMembers() public {
        _openFirstEpoch();
        bytes32[2][] memory seats = _heartbeats(1, SEAT_SET);
        _passDeadline();
        vm.expectRevert(
            abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Nonce, uint16(1))
        );
        ceremony.completeIdle(1, seats);
        _postNoncesOf("heartbeat", ALL_RANKS & ~uint256(1 << 3));
        _passDeadline();
        uint256 members = _state().members;
        assertEq(members, 0x37);

        // Rank 4 is the fourth member now, and rank 5 the fifth.
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 3));
        ceremony.completeIdle(1, seats);
        bytes32[2][] memory signatures = _heartbeats(1, members);
        ceremony.completeIdle(1, signatures);
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
        (uint256 amount,) = ceremony.rewardOf(1, 3);
        assertEq(amount, 0);
        (amount,) = ceremony.rewardOf(1, 5);
        assertEq(amount, SEAT_REWARD);
    }

    /// @dev In the finish window too, which the call ends.
    function test_completeIdle_endsTheFinishWindow() public {
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("heartbeat", ALL_RANKS);
        _passDeadline();
        _postPartialsOf("heartbeat", SEAT_SET);
        _passDeadline();
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Finish));
        bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
        ceremony.completeIdle(1, signatures);
        assertEq(_epochEnd(), vm.getBlockTimestamp() + 1);
    }

    /// @dev A round with a member proven at fault ends for a new one, whatever its miners signed.
    function test_completeIdle_isRefusedInAVoidRound() public {
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("heartbeat", ALL_RANKS);
        _passDeadline();
        bytes memory bad = _partials("heartbeat", 1);
        bad[31] ^= 0x01;
        _postPartials(1, bad);
        _aggregateKey("heartbeat");
        ICeremony.PartialAccusation memory accusation = _accusation(SEAT_SET, _sameRound("heartbeat"), 1, 0, bad, 0);
        ceremony.accusePartialSignature(1, accusation);
        bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
        vm.expectRevert(
            abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Signature, uint16(1))
        );
        ceremony.completeIdle(1, signatures);
    }

    function test_completeIdle_isForAnEpochWithNoDeposits() public {
        _openWithBatch();
        bytes32[2][] memory signatures = _heartbeats(1, SEAT_SET);
        vm.expectRevert(ICeremony.Ceremony__WrongMessage.selector);
        ceremony.completeIdle(1, signatures);
    }

    // -------------------- An epoch with deposits --------------------

    function test_completeBatch_completesOnTheCommitteesOneSignature() public {
        _openWithBatch();
        uint64 phaseEnd = _state().phaseEnd;
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word("batch");
        assertEq(ceremony.batchMessage(1, root, blobHash), json.readBytes32(_path("batch", "word.message")));
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batch");
        _carry(blobHash);
        vm.expectEmit(address(ceremony));
        emit ICeremony.BatchSigned(1, root, blobHash);
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyCompleted(1, 0, SEAT_SET, _outputKey("batch"), phaseEnd + 1);
        vm.prank(address(0xC0FFEE));
        ceremony.completeBatch(1, root, blobHash, signature, committee);

        ICeremony.SignedBatch memory batch = ceremony.signedBatch(1);
        assertEq(batch.first, 0);
        assertEq(batch.count, 2);
        assertEq(batch.end, phaseEnd + 1);
        assertEq(batch.outputKeyX, _outputKey("batch"));
        assertEq(batch.root, root);
        assertEq(batch.blobHash, blobHash);
        // Only `aggregateKey` stores the key for an accusation.
        (, uint256 members) = ceremony.committeeKey(1);
        assertEq(members, 0);
    }

    function test_completeBatch_takesAStoredKey() public {
        _openWithBatch();
        _aggregateKey("batch");
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word("batch");
        _carry(blobHash);
        ceremony.completeBatch(1, root, blobHash, signature, _noCommittee());
        assertEq(ceremony.signedBatch(1).outputKeyX, _outputKey("batch"));
    }

    /// @dev The committee signs its word under its internal key, the aggregate of its members' keys
    ///      before the Taproot tweak, and the signature does not hold under the output key. The epoch's
    ///      result and its log name the output key all the same, which is the one the deposits pay to.
    function test_completeBatch_takesTheWordUnderTheInternalKey() public {
        _openWithBatch();
        uint64 phaseEnd = _state().phaseEnd;
        _aggregateKey("batch");
        (MuSig2Lib.KeyAgg memory key,) = ceremony.committeeKey(1);
        assertEq(key.outputKeyX, _outputKey("batch"));
        assertNotEq(key.internalKeyX, key.outputKeyX);
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word("batch");
        bytes32 message = ceremony.batchMessage(1, root, blobHash);
        assertTrue(checks.isValidFinal(key.internalKeyX, message, signature[0], signature[1]));
        assertFalse(checks.isValidFinal(key.outputKeyX, message, signature[0], signature[1]));

        _carry(blobHash);
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyCompleted(1, 0, SEAT_SET, key.outputKeyX, phaseEnd + 1);
        ceremony.completeBatch(1, root, blobHash, signature, _noCommittee());
        assertEq(ceremony.signedBatch(1).outputKeyX, key.outputKeyX);
    }

    /// @dev A signature of the word's message by the whole committee under its output key completes
    ///      nothing, whether the contract works the key out or holds it. `submitFinal` takes any
    ///      signature under that key for a request's, so a word under it could end the epoch there in
    ///      the place of one.
    function test_completeBatch_takesNoWordUnderTheOutputKey() public {
        _openWithBatch();
        (bytes32 root, bytes32 blobHash,) = _word("batch");
        bytes32[3] memory signature = _wordUnderOutputKey("batch");
        bytes32 message = ceremony.batchMessage(1, root, blobHash);
        assertTrue(checks.isValidFinal(_outputKey("batch"), message, signature[0], signature[1]));

        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batch");
        bytes memory bad = abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 0);
        _carry(blobHash);
        vm.expectRevert(bad);
        ceremony.completeBatch(1, root, blobHash, signature, committee);
        _aggregateKey("batch");
        vm.expectRevert(bad);
        ceremony.completeBatch(1, root, blobHash, signature, _noCommittee());
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Offchain));
    }

    /// @dev `submitFinal` cannot tell which request an item is for. The committee's word, posted there
    ///      in the place of a request's signature, does not verify: it is under another key than the
    ///      batch's signatures.
    function test_submitFinal_takesNoWordForASignature() public {
        _openWithBatch();
        (bytes memory items, uint256 at) = _wordInPlaceOfASignature("batch");
        assertEq(items.length, _finalItems("batch").length);
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batch");
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, at));
        ceremony.submitFinal(1, items, committee);
    }

    function test_completeBatch_takesOnlyWhatTheCommitteeSigned() public {
        _openWithBatch();
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word("batch");
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batch");
        bytes memory bad = abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 0);
        _carry(blobHash);
        vm.expectRevert(bad);
        ceremony.completeBatch(1, root ^ bytes32(uint256(1)), blobHash, signature, committee);
        vm.expectRevert(ICeremony.Ceremony__WrongMessage.selector);
        ceremony.completeBatch(1, 0, blobHash, signature, committee);
        for (uint256 i = 0; i < 3; i++) {
            signature[i] ^= bytes32(uint256(1));
            vm.expectRevert(bad);
            ceremony.completeBatch(1, root, blobHash, signature, committee);
            signature[i] ^= bytes32(uint256(1));
        }
        // Another blob than the one it signed for.
        bytes32 other = blobHash ^ bytes32(uint256(1));
        _carry(other);
        vm.expectRevert(bad);
        ceremony.completeBatch(1, root, other, signature, committee);

        _carry(blobHash);
        ceremony.completeBatch(1, root, blobHash, signature, committee);
    }

    /// @dev The signed blob must come with the call, so what it holds was published.
    function test_completeBatch_carriesTheBlob() public {
        _openWithBatch();
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word("batch");
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batch");
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.completeBatch(1, root, blobHash, signature, committee);
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.completeBatch(1, root, 0, signature, committee);
        _blob("another blob");
        vm.expectRevert(ICeremony.Ceremony__WrongBlob.selector);
        ceremony.completeBatch(1, root, blobHash, signature, committee);
    }

    /// @dev The committee of an on-chain round gives its word as the seats do, and the word of a
    ///      committee that is no longer the round's completes nothing.
    function test_completeBatch_completesAnOnChainRound() public {
        _openWithBatch();
        _passDeadline();
        _postNoncesOf("batch", ALL_RANKS);
        _passDeadline();
        bytes memory partials = _partials("batch", 1);
        partials[5] ^= 0x01;
        _postPartials(1, partials);
        _postPartialsOf("batch", SEAT_SET & ~uint256(1 << 1));
        _aggregateKey("batch");
        ICeremony.PartialAccusation memory accusation = _accusation(SEAT_SET, _sameRound("batch"), 1, 0, partials, 0);
        ceremony.accusePartialSignature(1, accusation);
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word("batch");
        _carry(blobHash);
        vm.expectRevert(
            abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Signature, uint16(1))
        );
        ceremony.completeBatch(1, root, blobHash, signature, _noCommittee());

        // Round 2: rank 5 in the place of rank 1, with the nonce it already posted.
        _passDeadline();
        assertEq(_state().round, 2);
        _postNoncesOf("batchWithout1", _state().members & ~_state().nonces);
        _passDeadline();
        assertEq(_state().members, 0x3d);
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batchWithout1");
        _carry(blobHash);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 0));
        ceremony.completeBatch(1, root, blobHash, signature, committee);
        _completeBatch("batchWithout1");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
        assertEq(ceremony.signedBatch(1).outputKeyX, _outputKey("batchWithout1"));
    }

    /// @dev The word names its epoch, so what a failed epoch's committee signed for a batch does not
    ///      complete the epoch the batch goes to.
    function test_completeBatch_takesNoOtherEpochsWord() public {
        _openWithBatch();
        _passDeadline();
        // Nobody posts, so the epoch fails and its batch goes to the next.
        while (_state().status != ICeremony.Status.Failed) _passDeadline();
        vm.warp(_epochEnd() + MIN_EPOCH_TIME + REVEAL_WINDOW);
        _openNextEpoch();
        assertEq(_state().batchCount, 2);
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word("batch");
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("carriedBatch");
        _carry(blobHash);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 0));
        ceremony.completeBatch(2, root, blobHash, signature, committee);
        assertNotEq(ceremony.batchMessage(1, root, blobHash), ceremony.batchMessage(2, root, blobHash));
        _completeBatch("carriedBatch");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
    }

    function test_completeBatch_isForAnEpochWithDeposits() public {
        _openFirstEpoch();
        (bytes32 root, bytes32 blobHash, bytes32[3] memory signature) = _word("batch");
        _carry(blobHash);
        vm.expectRevert(ICeremony.Ceremony__WrongMessage.selector);
        ceremony.completeBatch(1, root, blobHash, signature, _noCommittee());
    }

    /// @dev With every signature checked here instead, the result has no root and no blob.
    function test_submitFinal_leavesNoRoot() public {
        _openWithBatch();
        _submitFinal("batch");
        ICeremony.SignedBatch memory batch = ceremony.signedBatch(1);
        assertEq(batch.count, 2);
        assertEq(batch.outputKeyX, _outputKey("batch"));
        assertEq(batch.root, 0);
        assertEq(batch.blobHash, 0);
    }

    // -------------------- The word comes first --------------------

    /// @dev In the off-chain attempt a batch's signatures in full are taken in the last quarter alone.
    function test_submitFinal_waitsForTheWordUntilTheOffchainAttemptsLastQuarter() public {
        _deployWordFirst();
        _openWithBatch();
        uint64 opensAt = _state().phaseEnd - OFFCHAIN_TIME / 4;
        bytes memory items = _finalItems("batch");
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batch");
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        ceremony.submitFinal(1, items, committee);
        vm.warp(opensAt - 1);
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        ceremony.submitFinal(1, items, committee);

        vm.warp(opensAt);
        ceremony.submitFinal(1, items, committee);
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
    }

    /// @dev In an on-chain round the signature phase is the word's to its last second, and so is the
    ///      first quarter of the finish window. The signatures in full then end the window where they
    ///      land.
    function test_submitFinal_waitsForTheWordInAnOnchainRound() public {
        _deployWordFirst();
        _openWithBatch();
        _passDeadline();
        _postNoncesOf("batch", ALL_RANKS);
        _passDeadline();
        _postPartialsOf("batch", SEAT_SET);
        _aggregateKey("batch");
        bytes memory items = _finalItems("batch");
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        _submitFinalWithoutKey(1, items);
        vm.warp(state.phaseEnd);
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        _submitFinalWithoutKey(1, items);

        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Finish));
        uint64 opensAt = state.phaseEnd - (FINISH_TIME * 3) / 4;
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        _submitFinalWithoutKey(1, items);
        vm.warp(opensAt - 1);
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        _submitFinalWithoutKey(1, items);

        vm.warp(opensAt);
        _submitFinalWithoutKey(1, items);
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Complete));
        assertEq(state.phaseEnd, opensAt);
    }

    /// @dev The word is taken all the while the signatures in full wait for it: from the first moment
    ///      of the off-chain attempt, and in the signature phase.
    function test_completeBatch_isTakenWhileTheSignaturesWait() public {
        _deployWordFirst();
        _openWithBatch();
        (bytes32 root,,) = _word("batch");
        bytes memory items = _finalItems("batch");
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batch");
        uint256 snapshot = vm.snapshotState();
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        ceremony.submitFinal(1, items, committee);
        _completeBatch("batch");
        assertEq(ceremony.signedBatch(1).root, root);

        vm.revertToState(snapshot);
        _passDeadline();
        _postNoncesOf("batch", ALL_RANKS);
        _passDeadline();
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Signature));
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        ceremony.submitFinal(1, items, committee);
        _completeBatch("batch");
        assertEq(ceremony.signedBatch(1).root, root);
    }

    /// @dev In the finish window too: the word is taken in the last second of its first quarter, while
    ///      the signatures in full still wait, and it ends the window where it lands.
    function test_completeBatch_isTakenInTheFirstQuarterOfTheFinishWindow() public {
        _deployWordFirst();
        _openWithBatch();
        _passDeadline();
        _postNoncesOf("batch", ALL_RANKS);
        _passDeadline();
        _postPartialsOf("batch", SEAT_SET);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Finish));
        vm.warp(state.phaseEnd - (FINISH_TIME * 3) / 4 - 1);
        bytes memory items = _finalItems("batch");
        ICeremony.CommitteeKeys memory committee = _committeeOfRound("batch");
        vm.expectRevert(ICeremony.Ceremony__WaitsForWord.selector);
        ceremony.submitFinal(1, items, committee);

        (bytes32 root,,) = _word("batch");
        _completeBatch("batch");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
        assertEq(ceremony.signedBatch(1).root, root);
        assertEq(_epochEnd(), vm.getBlockTimestamp() + 1);
    }

    /// @dev An epoch with no deposits has no word of its committee's key to wait for. Its heartbeat's
    ///      signature is taken from the first moment of the off-chain attempt, and in the signature
    ///      phase.
    function test_submitFinal_waitsForNoWordOfAHeartbeat() public {
        _deployWordFirst();
        _openFirstEpoch();
        uint256 snapshot = vm.snapshotState();
        _submitFinal("heartbeat");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));

        vm.revertToState(snapshot);
        _passDeadline();
        _postNoncesOf("heartbeat", ALL_RANKS);
        _passDeadline();
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Signature));
        _submitFinal("heartbeat");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
    }

    /// @dev Where committees give no word for a batch, its signatures in full wait for none: they are
    ///      taken from the first moment of the off-chain attempt, and in the signature phase.
    function test_submitFinal_waitsForNoWordWhereCommitteesGiveNone() public {
        assertFalse(ceremony.WORD_FIRST());
        _openWithBatch();
        uint256 snapshot = vm.snapshotState();
        _submitFinal("batch");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));

        vm.revertToState(snapshot);
        _passDeadline();
        _postNoncesOf("batch", ALL_RANKS);
        _passDeadline();
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Signature));
        _submitFinal("batch");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
    }

    function test_signedBatch_isOfACompletedEpoch() public {
        _openWithBatch();
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 1));
        ceremony.signedBatch(1);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 2));
        ceremony.signedBatch(2);
    }
}
