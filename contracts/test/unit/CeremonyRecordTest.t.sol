// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {CeremonyFixture} from "../utils/CeremonyFixture.sol";

/// @dev The contract keeps an epoch's records until the epoch RECORD_EPOCHS after it opens, which takes
///      their storage: here, epoch 5 takes epoch 1's. The posts of its rounds and the key stored for it
///      go sooner, to the epoch three after it.
contract CeremonyRecordTest is CeremonyFixture {
    /// @dev How many epochs the contract keeps the posts of a round.
    uint256 internal constant POST_EPOCHS = 3;

    function setUp() public {
        _deploy();
    }

    /// @dev Epoch 1 signs the fixture's batch in an on-chain round, with every kind of record: posts of
    ///      nonces and of partial signatures, a stored key, a removed standby, a result and paid rewards.
    function _signTheFirstEpochOnChain() internal {
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("batch", SEAT_SET);
        _passDeadline();
        _postPartialsOf("batch", SEAT_SET);
        _aggregateKey("batch");
        _submitFinal("batch");
        ceremony.claimRewards(1, ALL_RANKS);
    }

    /// @dev Opens the next epoch, whose batch is empty, and completes it on its seats' heartbeats.
    function _runIdleEpoch() internal {
        _openNextEpoch();
        _completeIdle();
    }

    function _completeIdle() internal {
        uint64 epoch = _epoch();
        bytes32[2][] memory signatures = new bytes32[2][](SEATS);
        for (uint256 rank = 0; rank < SEATS; rank++) {
            (bytes32 r, bytes32 vs) = vm.signCompact(minerKeyOf[epoch][rank], ceremony.heartbeatMessage(epoch));
            (signatures[rank][0], signatures[rank][1]) = (r, vs);
        }
        ceremony.completeIdle(epoch, signatures);
    }

    function test_records_lastUntilTheEpochThatTakesTheirStorageOpens() public {
        _signTheFirstEpochOnChain();
        ICeremony.SignedBatch memory signed = ceremony.signedBatch(1);
        bytes32 hash = ceremony.requestHash(1, 1);
        assertEq(signed.count, 2);
        assertEq(signed.outputKeyX, _outputKey("batch"));
        for (uint256 i = 0; i < RECORD_EPOCHS - 1; i++) {
            _runIdleEpoch();
        }
        // Epoch 4 has ended and epoch 1's records are all there.
        assertEq(_epoch(), RECORD_EPOCHS);
        assertEq(abi.encode(ceremony.signedBatch(1)), abi.encode(signed));
        assertEq(ceremony.requestHash(1, 1), hash);
        assertEq(uint8(ceremony.stateOf(1).status), uint8(ICeremony.Status.Complete));
        (, bool claimed) = ceremony.rewardOf(1, 0);
        assertTrue(claimed);

        _openNextEpoch();
        bytes memory gone = abi.encodeWithSelector(ICeremony.Ceremony__NoRecord.selector, uint64(1));
        vm.expectRevert(gone);
        ceremony.signedBatch(1);
        vm.expectRevert(gone);
        ceremony.stateOf(1);
        vm.expectRevert(gone);
        ceremony.requestHash(1, 1);
        vm.expectRevert(gone);
        ceremony.messageCount(1);
        vm.expectRevert(gone);
        ceremony.committeeKey(1);
        vm.expectRevert(gone);
        ceremony.nonceBlob(1, 0);
        vm.expectRevert(gone);
        ceremony.signatureBlob(1, 0);
        vm.expectRevert(gone);
        ceremony.rewardOf(1, 0);
        vm.expectRevert(gone);
        ceremony.claimRewards(1, ALL_RANKS);
        // The epoch after it keeps its own until the next one opens.
        assertEq(uint8(ceremony.stateOf(2).status), uint8(ICeremony.Status.Complete));
    }

    function test_records_ofALaterEpochHoldNothingOfTheOneBeforeInTheirStorage() public {
        _signTheFirstEpochOnChain();
        assertTrue(ceremony.nonceBlob(1, 5) == bytes32(0));
        assertTrue(ceremony.signatureBlob(1, 0) != bytes32(0));
        (, uint256 members) = ceremony.committeeKey(1);
        assertEq(members, SEAT_SET);
        uint64 opened = ceremony.stateOf(1).openedAt;
        for (uint256 i = 0; i < RECORD_EPOCHS - 1; i++) {
            _runIdleEpoch();
        }
        _openNextEpoch();
        uint64 epoch = 1 + uint64(RECORD_EPOCHS);
        assertEq(_epoch(), epoch);

        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Offchain));
        assertGt(state.openedAt, opened);
        assertEq(state.phaseEnd, state.openedAt + OFFCHAIN_TIME);
        assertEq(state.batchStart, 2);
        assertEq(state.batchCount, 0);
        assertEq(state.round, 0);
        assertEq(state.removed | state.nonces | state.signed | state.called, 0);
        assertEq(state.members, SEAT_SET);
        for (uint256 rank = 0; rank < PLACES; rank++) {
            assertEq(ceremony.nonceBlob(epoch, rank), bytes32(0));
            assertEq(ceremony.signatureBlob(epoch, rank), bytes32(0));
        }
        (, members) = ceremony.committeeKey(epoch);
        assertEq(members, 0);

        _completeIdle();
        ICeremony.SignedBatch memory signed = ceremony.signedBatch(epoch);
        assertEq(signed.count, 0);
        assertEq(signed.outputKeyX | signed.root | signed.blobHash, 0);
        // Epoch 1 paid these ranks. They are paid again for this one, once.
        for (uint256 twice = 0; twice < 2; twice++) {
            for (uint256 rank = 0; rank < PLACES; rank++) {
                (uint256 amount, bool claimed) = ceremony.rewardOf(epoch, _rank(rank));
                assertEq(amount, rank < SEATS ? SEAT_REWARD : _standbyReward(rank));
                assertEq(claimed, twice == 1);
            }
            ceremony.claimRewards(epoch, ALL_RANKS);
            for (uint256 rank = 0; rank < PLACES; rank++) {
                assertEq(emitter.earned(minerOf[epoch][rank]), rank < SEATS ? SEAT_REWARD : _standbyReward(rank));
            }
        }
    }

    /// @dev Only an accusation reads a round's posts, and none is taken of an epoch once the second
    ///      after it has opened. So they are kept for three epochs, while the epoch's other records last.
    function test_posts_lastThreeEpochs() public {
        _signTheFirstEpochOnChain();
        bytes32 nonces = ceremony.nonceBlob(1, 0);
        bytes32 partials = ceremony.signatureBlob(1, 0);
        assertTrue(nonces != bytes32(0) && partials != bytes32(0));
        for (uint256 i = 0; i < POST_EPOCHS - 1; i++) {
            _runIdleEpoch();
            assertEq(ceremony.nonceBlob(1, 0), nonces);
            assertEq(ceremony.signatureBlob(1, 0), partials);
        }

        _openNextEpoch();
        assertEq(_epoch(), 1 + POST_EPOCHS);
        assertEq(ceremony.nonceBlob(1, 0), bytes32(0));
        assertEq(ceremony.signatureBlob(1, 0), bytes32(0));
        // The key is epoch 1's until another epoch stores one in its place.
        (, uint256 members) = ceremony.committeeKey(1);
        assertEq(members, SEAT_SET);
        // Its other records are all there.
        ICeremony.State memory first = ceremony.stateOf(1);
        assertEq(uint8(first.status), uint8(ICeremony.Status.Complete));
        assertEq(first.nonces & 1, 1);
        assertEq(ceremony.signedBatch(1).count, 2);
    }

    /// @dev The round of the epoch three after it writes where epoch 1's posts were. Nothing of epoch 1's
    ///      reads as its own before it has posted, and an accusation is judged by its own post.
    function test_posts_ofTheRoundThreeEpochsOnTakeTheirPlace() public {
        _signTheFirstEpochOnChain();
        bytes32 before = ceremony.nonceBlob(1, 0);
        for (uint256 i = 0; i < POST_EPOCHS - 1; i++) {
            _runIdleEpoch();
        }
        _openNextEpoch();
        uint64 epoch = _epoch();
        assertEq(epoch, 1 + POST_EPOCHS);
        _passDeadline();
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Nonce));
        for (uint256 rank = 0; rank < PLACES; rank++) {
            assertEq(ceremony.nonceBlob(epoch, rank), bytes32(0));
            assertEq(ceremony.signatureBlob(epoch, rank), bytes32(0));
        }
        // Epoch 1 stored a key for the same seats, which judges nothing here.
        (, uint256 members) = ceremony.committeeKey(epoch);
        assertEq(members, 0);

        // A nonce whose second point has x = 5, which is not on the curve.
        bytes memory bad = _nonces("heartbeat", 0);
        for (uint256 i = 0; i < 32; i++) {
            bad[34 + i] = i == 31 ? bytes1(0x05) : bytes1(0);
        }
        _postNonces(0, bad);
        bytes32 posted = ceremony.nonceBlob(epoch, 0);
        assertTrue(posted != bytes32(0) && posted != before);
        // Rank 1 posted in epoch 1 and not yet in this one.
        assertEq(ceremony.nonceBlob(epoch, 1), bytes32(0));
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(epoch, 1, 0, ICeremony.Fault.InvalidNonce);
        _accuseNonce(epoch, 0, bad);
    }
}
