// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {CeremonyCreditTest} from "./CeremonyCreditTest.t.sol";
import {CeremonyTest} from "./CeremonyTest.t.sol";

/// @dev The signed rounds of a committee whose seats 1 and 3 hold one key, in both of the fixture's epochs.
///      Each of the two made nonces of its own and signed for itself.
string constant ONE_KEY_AT_TWO_PLACES = "test/fixtures/ceremony-repeated-key.json";

/// @dev Every test of the ceremony again for a committee that holds one key at two places (SPEC.md rule 9),
///      and the tests of those two places. In CeremonyTest's rounds seat 1 posts a bad partial signature
///      while seat 3 signs on, and seat 3 stays away while seat 1 does.
contract RepeatedKeyCeremonyTest is CeremonyTest {
    uint16 internal constant FIRST = 1;
    uint16 internal constant SECOND = 3;

    function _fixtureFile() internal pure override returns (string memory) {
        return ONE_KEY_AT_TWO_PLACES;
    }

    /// @dev One of the two places at fault, and the other one.
    function _pair(bool second) internal pure returns (uint16 guilty, uint16 other) {
        return second ? (SECOND, FIRST) : (FIRST, SECOND);
    }

    function _bitOf(uint16 rank) internal pure returns (uint256) {
        return uint256(1) << rank;
    }

    /// @dev The committee's ranks in its keys' order, with the two that hold one key the other way round.
    function _otherOrder(string memory round) internal view returns (uint16[] memory ranks) {
        ranks = _sortedRanks(round);
        for (uint256 i = 0; i < ranks.length; i++) {
            if (ranks[i] == FIRST) ranks[i] = SECOND;
            else if (ranks[i] == SECOND) ranks[i] = FIRST;
        }
    }

    function _openWithBatch() internal {
        _queue(0);
        _queue(1);
        _openFirstEpoch();
    }

    /// @dev What the tests here stand on: two seats hold one key, every other place a key of its own, and
    ///      no two places posted one nonce.
    function test_fixture_twoSeatsHoldOneKeyAndEachHasNoncesOfItsOwn() public {
        _seat(1);
        for (uint256 a = 0; a < PLACES; a++) {
            for (uint256 b = a + 1; b < PLACES; b++) {
                bool same = keyXOf[1][a] == keyXOf[1][b] && keyPrefixOf[1][a] == keyPrefixOf[1][b];
                assertEq(same, a == FIRST && b == SECOND);
                assertNotEq(keccak256(_nonces("heartbeat", a)), keccak256(_nonces("heartbeat", b)));
                assertNotEq(keccak256(_nonces("batch", a)), keccak256(_nonces("batch", b)));
            }
        }
        assertNotEq(keccak256(_partials("batch", FIRST)), keccak256(_partials("batch", SECOND)));
    }

    /// @dev The two ranks may come in either order: the list of keys is the same, and so is all that is
    ///      stored and logged. No order names one of them twice in the place of the other.
    function test_aggregateKey_takesTheMembersOfOneKeyInEitherOrder() public {
        _openWithBatch();
        uint256[] memory hints = _hints("batch");
        uint16[] memory twice = _sortedRanks("batch");
        for (uint256 i = 0; i < twice.length; i++) {
            if (twice[i] == SECOND) twice[i] = FIRST;
        }
        ICeremony.CommitteeKeys memory committee = _committee(1, twice, hints);
        vm.expectRevert(ICeremony.Ceremony__BadCommittee.selector);
        ceremony.aggregateKey(1, committee);

        uint256 snapshot = vm.snapshotState();
        uint16[][2] memory orders = [_sortedRanks("batch"), _otherOrder("batch")];
        assertNotEq(keccak256(abi.encode(orders[0])), keccak256(abi.encode(orders[1])));
        for (uint256 i = 0; i < 2; i++) {
            committee = _committee(1, orders[i], hints);
            vm.expectEmit(address(ceremony));
            emit ICeremony.CommitteeKeyAggregated(1, SEAT_SET, _outputKey("batch"), _internalKey("batch"));
            ceremony.aggregateKey(1, committee);
            vm.revertToState(snapshot);
        }
    }

    function _internalKey(string memory round) internal view returns (bytes32) {
        return checks.aggregateKey(_keyList(round), _hints(round)).internalKeyX;
    }

    function _keyList(string memory round) internal view returns (bytes memory list) {
        uint16[] memory ranks = _sortedRanks(round);
        for (uint256 i = 0; i < ranks.length; i++) {
            list = abi.encodePacked(list, keyPrefixOf[1][ranks[i]], keyXOf[1][ranks[i]]);
        }
    }

    /// @dev An epoch the seats sign off-chain, and one they sign in an on-chain round, complete with the two
    ///      ranks in either order, and both places are paid.
    function testFuzz_submitFinal_completesWithOneKeyAtTwoPlaces(bool otherOrder, bool onchain) public {
        _openWithBatch();
        if (onchain) {
            _passDeadline();
            _postNoncesOf("batch", ALL_RANKS);
            _passDeadline();
            _postPartialsOf("batch", SEAT_SET);
        }
        uint16[] memory ranks = otherOrder ? _otherOrder("batch") : _sortedRanks("batch");
        ceremony.submitFinal(1, _finalItems("batch"), _committee(1, ranks, _hints("batch")));
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Complete));
        assertEq(state.round, onchain ? 1 : 0);
        assertEq(state.members, SEAT_SET);
        assertEq(state.removed, 0);
        ceremony.claimRewards(1, _bitOf(FIRST) | _bitOf(SECOND));
        assertEq(emitter.earned(minerOf[1][FIRST]), SEAT_REWARD);
        assertEq(emitter.earned(minerOf[1][SECOND]), SEAT_REWARD);
    }

    /// @dev One of the two posts a bad partial signature. The accusation removes it and nobody else. The
    ///      other cannot be accused of it, whatever is handed in: what it posted itself is valid, and what
    ///      it did not post is not in its blob.
    function testFuzz_accusePartialSignature_removesTheGuiltyPlaceOfTwoWithOneKeyAlone(bool second, uint256 index)
        public
    {
        (uint16 guilty, uint16 other) = _pair(second);
        _openWithBatch();
        _passDeadline();
        _postNoncesOf("batch", ALL_RANKS);
        _passDeadline();
        uint256 per = transactions.signaturesPerRequest();
        index = bound(index, 0, 2 * per - 1);
        bytes memory bad = _partials("batch", guilty);
        bad[index * 32 + 5] ^= 0x01;
        _postPartials(guilty, bad);
        _postPartialsOf("batch", SEAT_SET ^ _bitOf(guilty));
        _aggregateKey("batch");

        ICeremony.PartialAccusation memory wrong = _accusationOf(other, index, _partials("batch", other));
        vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
        ceremony.accusePartialSignature(1, wrong);
        wrong = _accusationOf(other, index, bad);
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accusePartialSignature(1, wrong);
        // Nor does the guilty one's post pass for the other's: with the other's partial signature, with
        // its entry, or judged with the two nonces the other way round.
        wrong = _accusationOf(guilty, index, _partials("batch", other));
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accusePartialSignature(1, wrong);
        wrong = _accusationOf(guilty, index, bad);
        wrong.signer = entryOf[1][other];
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongEntry.selector, uint64(guilty)));
        ceremony.accusePartialSignature(1, wrong);
        wrong = _accusationOf(guilty, index, bad);
        wrong.nonces = _noncesSwapped(wrong.nonces);
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accusePartialSignature(1, wrong);

        ICeremony.PartialAccusation memory right = _accusationOf(guilty, index, bad);
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, guilty, ICeremony.Fault.InvalidPartialSignature);
        ceremony.accusePartialSignature(1, right);
        assertEq(_state().removed, _bitOf(guilty));
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 2);
        assertEq(state.members, SEAT_SET ^ _bitOf(guilty));
    }

    function _accusationOf(uint16 rank, uint256 index, bytes memory posted)
        internal
        view
        returns (ICeremony.PartialAccusation memory)
    {
        uint256 request = index / transactions.signaturesPerRequest();
        return _accusation(SEAT_SET, _sameRound("batch"), rank, index, posted, request);
    }

    /// @dev One message's nonces of the five seats, with those of the two places that hold one key swapped.
    function _noncesSwapped(bytes memory nonces) internal pure returns (bytes memory swapped) {
        swapped = bytes.concat(nonces);
        for (uint256 i = 0; i < 66; i++) {
            (swapped[FIRST * 66 + i], swapped[SECOND * 66 + i]) = (swapped[SECOND * 66 + i], swapped[FIRST * 66 + i]);
        }
    }

    /// @dev One of the two posts a nonce that is not two curve points: it is removed, and the other stays.
    function testFuzz_accuseNonce_removesTheGuiltyPlaceOfTwoWithOneKeyAlone(bool second) public {
        (uint16 guilty, uint16 other) = _pair(second);
        _openFirstEpoch();
        _passDeadline();
        bytes memory bad = _invalidNonces("heartbeat", guilty);
        _postNonces(guilty, bad);
        _postNoncesOf("heartbeat", ALL_RANKS ^ _bitOf(guilty));
        bytes memory fine = _nonces("heartbeat", other);
        vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
        _accuseNonce(1, other, fine);
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        _accuseNonce(1, other, bad);
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, guilty, ICeremony.Fault.InvalidNonce);
        _accuseNonce(1, guilty, bad);
        assertEq(_state().removed, _bitOf(guilty));
        _passDeadline();
        assertEq(_state().members, (SEAT_SET ^ _bitOf(guilty)) | _bitOf(5));
    }

    /// @dev One of the two posts nothing when its nonces, or its partial signatures, are due. It is removed
    ///      as any place is, and the other stays a member.
    function testFuzz_onchain_aSilentPlaceOfTwoWithOneKeyIsRemovedAlone(bool second, bool signature) public {
        (uint16 silent, uint16 other) = _pair(second);
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("heartbeat", signature ? ALL_RANKS : ALL_RANKS ^ _bitOf(silent));
        _passDeadline();
        if (signature) {
            _postPartialsOf("heartbeat", SEAT_SET ^ _bitOf(silent));
            _passDeadline();
        }
        ICeremony.State memory state = _state();
        assertEq(state.removed, _bitOf(silent));
        assertTrue(state.members & _bitOf(other) != 0);
        // Nobody can post for the silent place any more, its own miner no more than the other place's.
        bytes32 blob = _blob(_nonces("heartbeat", silent));
        uint16 round = state.round;
        uint8 status = uint8(state.status);
        assertEq(status, uint8(signature ? ICeremony.Status.Nonce : ICeremony.Status.Signature));
        vm.prank(minerOf[1][other]);
        if (signature) {
            vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, silent));
            ceremony.postNonces(1, round, silent, blob);
        } else {
            vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, silent));
            ceremony.postPartialSignatures(1, round, silent, blob);
        }
    }

    /// @dev The place that was not at fault signs the round after the other's fault, and is paid.
    function test_accusePartialSignature_theOtherPlaceWithTheKeySignsOnAndIsPaid() public {
        test_accusePartialSignature_removesTheMemberAndTheRoundRepeats();
        assertEq(_earned(1, FIRST), 0);
        assertEq(_earned(1, SECOND), SEAT_REWARD);
    }

    /// @dev The contract does not look at what a blob holds, so a party with both places can name one blob
    ///      for both. It is then at fault for both or for neither.
    function test_postNonces_twoPlacesWithOneKeyMayNameOneBlob() public {
        _openFirstEpoch();
        _passDeadline();
        bytes memory bad = _invalidNonces("heartbeat", FIRST);
        bytes32 blob = _blob(bad);
        _postNonces(FIRST, blob);
        _postNonces(SECOND, blob);
        _accuseNonce(1, FIRST, bad);
        assertEq(_state().removed, _bitOf(FIRST));
        _accuseNonce(1, SECOND, bad);
        assertEq(_state().removed, _bitOf(FIRST) | _bitOf(SECOND));
    }
}

/// @dev Every test of the ceremony on the real draw again, where the credits behind seats 1 and 3 of the
///      fixture's epoch show one key. Seat 3's fault there costs its credit and no other.
contract RepeatedKeyCreditTest is CeremonyCreditTest {
    function _fixtureFile() internal pure override returns (string memory) {
        return ONE_KEY_AT_TWO_PLACES;
    }

    function test_fixture_twoDrawnPlacesShowOneKey() public {
        test_credit_aDrawnCommitteeSignsWithItsCreditsKeysAndIsPaid();
        assertEq(_drawnKeyAt(2, 1).x, _drawnKeyAt(2, 3).x);
        assertNotEq(minerOf[2][1], minerOf[2][3]);
        assertFalse(selection.creditCancelled(selection.drawnCredits(2)[1]));
        assertFalse(selection.creditCancelled(selection.drawnCredits(2)[3]));
    }
}
