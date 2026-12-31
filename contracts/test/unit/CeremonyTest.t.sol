// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Ceremony} from "../../src/Ceremony.sol";
import {StubEmitter} from "../../src/StubEmitter.sol";
import {StubWithdrawalSet} from "../../src/StubWithdrawalSet.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {ISignatureChecks} from "../../src/interfaces/ISignatureChecks.sol";
import {ITransactionSet} from "../../src/interfaces/ITransactionSet.sol";
import {MuSig2Lib} from "../../src/libraries/MuSig2Lib.sol";
import {CeremonyFixture} from "../utils/CeremonyFixture.sol";
import {StubDraw} from "../utils/StubDraw.sol";

contract CeremonyTest is CeremonyFixture {
    function setUp() public {
        _deploy();
    }

    // -------------------- Helpers --------------------

    function _status() internal view returns (ICeremony.Status) {
        return _state().status;
    }

    function _claimAll(uint64 epoch) internal {
        ceremony.claimRewards(epoch, ALL_RANKS);
    }

    function _earned(uint64 epoch, uint256 rank) internal view returns (uint256) {
        return emitter.earned(minerOf[epoch][rank]);
    }

    /// @dev Opens epoch 1 and runs its on-chain round up to the signature phase, with every
    ///      ranked signer having posted the nonces of `round`.
    function _reachSignaturePhase(string memory round) internal returns (uint64 opened) {
        _openFirstEpoch();
        opened = uint64(vm.getBlockTimestamp());
        _passDeadline();
        _postNoncesOf(round, ALL_RANKS);
        _passDeadline();
    }

    /// @dev A copy of `items` with final-signature items `a` and `b` swapped, 128 bytes each.
    function _swapped(bytes memory items, uint256 a, uint256 b) internal pure returns (bytes memory out) {
        out = bytes.concat(items);
        for (uint256 i = 0; i < 128; i++) {
            (out[a * 128 + i], out[b * 128 + i]) = (out[b * 128 + i], out[a * 128 + i]);
        }
    }

    /// @dev A copy of `items` with item `to` replaced by a second copy of item `from`.
    function _repeated(bytes memory items, uint256 from, uint256 to) internal pure returns (bytes memory out) {
        out = bytes.concat(items);
        for (uint256 i = 0; i < 128; i++) {
            out[to * 128 + i] = out[from * 128 + i];
        }
    }

    /// @dev A nonce whose second point has x = 5, which is not on the curve.
    function _invalidNonces(string memory round, uint256 rank) internal view returns (bytes memory nonces) {
        nonces = _nonces(round, rank);
        for (uint256 i = 0; i < 32; i++) {
            nonces[34 + i] = i == 31 ? bytes1(0x05) : bytes1(0);
        }
    }

    // -------------------- Construction --------------------

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(ICeremony.Params memory params) external returns (Ceremony) {
        return new Ceremony(params);
    }

    function test_constructor_rejectsBadSettings() public {
        ICeremony.Params memory params = _params();
        // The selection contract names another address as its controller.
        vm.expectRevert(ICeremony.Ceremony__NotController.selector);
        this.build(params);

        params.seats = 1;
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
        params = _params();
        params.standbys = 252;
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
        params = _params();
        params.finishTime = 0;
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
        params = _params();
        params.batchCap = 0;
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
        params = _params();
        params.openGas = 0;
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
        // An opening reads the two epochs before the one it opens.
        params = _params();
        params.recordEpochs = 2;
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
        params.recordEpochs = 3;
        vm.expectRevert(ICeremony.Ceremony__NotController.selector);
        this.build(params);
        // The settings pass at the most seats, and the build then stops only at the controller check.
        params = _params();
        params.standbys = 0;
        // forge-lint: disable-next-line(unsafe-typecast)
        params.seats = uint16(ceremony.MAX_SEATS());
        vm.expectRevert(ICeremony.Ceremony__NotController.selector);
        this.build(params);
        params.seats++;
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
    }

    /// @dev A batch's final signatures arrive at `submitFinal` as 128 bytes each, and all of them in one
    ///      transaction, which may carry 120,000 bytes of them: 937 signatures. That is fewer than either
    ///      blob holds, of a signer's nonces at 66 bytes each or of the final signatures at 64 with a leaf
    ///      of 32 bytes for each request, so it is the bound a batch cap meets.
    function test_constructor_refusesABatchWhoseFinalSignaturesDoNotFitOneTransaction() public {
        uint256 most = 120_000;
        _expectLargestBatch(most / (transactions.signaturesPerRequest() * 128));
        vm.mockCall(address(transactions), abi.encodeCall(ITransactionSet.signaturesPerRequest, ()), abi.encode(18));
        _expectLargestBatch(most / (18 * 128));
        // With one signature a request the cap is the bound itself.
        vm.mockCall(address(transactions), abi.encodeCall(ITransactionSet.signaturesPerRequest, ()), abi.encode(1));
        _expectLargestBatch(937);
    }

    /// @dev A failed epoch's posts can be accused for a finish window's length, and until the second
    ///      epoch after it opens. Selection opens that one no sooner than its minimum epoch time and two
    ///      reveal windows after the failed epoch ended, so a finish window may be that long and no
    ///      longer.
    function test_constructor_refusesAFinishWindowPastTheSecondOpening() public {
        ICeremony.Params memory params = _params();
        uint64 longest = MIN_EPOCH_TIME + 2 * REVEAL_WINDOW;
        params.finishTime = longest;
        params.selection = _drawOfTheNext();
        assertEq(params.selection.MIN_EPOCH_TIME(), MIN_EPOCH_TIME);
        assertEq(params.selection.REVEAL_WINDOW(), REVEAL_WINDOW);
        assertEq(this.build(params).FINISH_TIME(), longest);
        params.finishTime = longest + 1;
        params.selection = _drawOfTheNext();
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
    }

    /// @dev A ready pool of the standbys' number asks every standby, and a larger setting is taken as
    ///      that number.
    function test_constructor_takesAReadyPoolOfTheStandbysAtMost() public {
        ICeremony.Params memory params = _params();
        uint16[4] memory pools = [STANDBYS - 1, STANDBYS, STANDBYS + 1, type(uint16).max];
        for (uint256 i = 0; i < pools.length; i++) {
            params.readyPool = pools[i];
            params.selection = _drawOfTheNext();
            assertEq(this.build(params).READY_POOL(), pools[i] < STANDBYS ? pools[i] : STANDBYS);
        }
    }

    /// @dev Expects the contract to take a batch cap of `largest` and no more.
    function _expectLargestBatch(uint256 largest) internal {
        ICeremony.Params memory params = _params();
        // forge-lint: disable-next-line(unsafe-typecast)
        params.batchCap = uint32(largest);
        params.selection = _drawOfTheNext();
        assertEq(this.build(params).BATCH_CAP(), largest);
        params.batchCap++;
        params.selection = _drawOfTheNext();
        vm.expectRevert(ICeremony.Ceremony__InvalidParams.selector);
        this.build(params);
    }

    /// @dev A stand-in selection contract whose controller is the contract this test deploys after it,
    ///      as a ceremony contract asks of its own.
    function _drawOfTheNext() internal returns (ISelection) {
        return ISelection(address(new StubDraw(vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1))));
    }

    function test_start_onlyOnce() public {
        ceremony.start();
        vm.expectRevert(ICeremony.Ceremony__AlreadyStarted.selector);
        ceremony.start();
    }

    function test_emitter_onlyPaysForTheCeremony() public {
        vm.expectRevert(abi.encodeWithSelector(StubEmitter.StubEmitter__NotActivity.selector, address(this)));
        emitter.reward(address(this), 1);
    }

    // -------------------- Opening an epoch --------------------

    function test_advance_opensTheCeremonyOfTheFirstEpoch() public {
        _openFirstEpoch();
        ICeremony.State memory state = _state();
        assertEq(ceremony.ceremonyEpoch(), 1);
        assertEq(draw.miningEpoch(), 2);
        assertEq(uint8(state.status), uint8(ICeremony.Status.Offchain));
        assertEq(state.openedAt, vm.getBlockTimestamp());
        assertEq(state.phaseEnd, vm.getBlockTimestamp() + OFFCHAIN_TIME);
        assertEq(state.round, 0);
        assertEq(state.members, SEAT_SET);
        assertEq(state.batchCount, 0);
        assertEq(ceremony.messageCount(1), 1);
        // The call that opens an epoch earns nothing.
        assertEq(emitter.earned(address(this)), 0);
    }

    function test_advance_takesABatchUpToTheCap() public {
        assertEq(_queue(0), 0);
        assertEq(_queue(1), 1);
        assertEq(_queue(2), 2);
        // Stage 1's transaction set puts every request in the open queue.
        (uint256 open, uint256 kept) = ceremony.queueLengths();
        assertEq(open, 3);
        assertEq(kept, 0);
        bytes32 second = keccak256(abi.encode(address(this), claim, keccak256(_request(1))));
        assertEq(ceremony.queuedRequestHash(1), second);

        _openFirstEpoch();
        ICeremony.State memory state = _state();
        assertEq(state.batchStart, 0);
        assertEq(state.batchCount, BATCH_CAP);
        assertEq(state.keptCount, 0);
        assertEq(state.openFirst, 0);
        assertEq(ceremony.nextRequest(), 2);
        assertEq(ceremony.nextOpen(), 2);
        assertEq(ceremony.requestHash(1, 1), second);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotInBatch.selector, 2));
        ceremony.requestHash(1, 2);
        // Three messages for each of the three operators, for each of the two requests.
        assertEq(ceremony.messageCount(1), 18);
    }

    function test_request_rejectsAMalformedRequest() public {
        vm.expectRevert();
        ceremony.request(claim, hex"00");
        // A claim value that is not an address is refused by the transaction set too.
        vm.expectRevert(abi.encodeWithSelector(StubWithdrawalSet.StubWithdrawalSet__BadClaim.selector, bytes32(0)));
        ceremony.request(bytes32(0), _request(0));
        (uint256 open, uint256 kept) = ceremony.queueLengths();
        assertEq(open + kept, 0);
    }

    function test_advance_revertsWhileTheCeremonyRuns() public {
        _openFirstEpoch();
        _seat(2);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__CeremonyRunning.selector, 1));
        ceremony.advance();

        // Still running in an on-chain round.
        _passDeadline();
        assertEq(uint8(_status()), uint8(ICeremony.Status.Nonce));
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__CeremonyRunning.selector, 1));
        ceremony.advance();
    }

    // -------------------- Off-chain signing --------------------

    function test_offchain_heartbeatCompletesAndPays() public {
        _openFirstEpoch();
        uint64 opened = uint64(vm.getBlockTimestamp());

        // The last moment of the off-chain attempt still counts. One transaction aggregates the
        // seats' key and verifies their signatures.
        vm.warp(opened + OFFCHAIN_TIME);
        vm.expectEmit(address(ceremony));
        emit ICeremony.FinalSignatures(1, _finalItems("heartbeat"));
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyCompleted(1, 0, SEAT_SET, _outputKey("heartbeat"), opened + OFFCHAIN_TIME + 1);
        _submitFinal("heartbeat");
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));
        ICeremony.SignedBatch memory signed = ceremony.signedBatch(1);
        // An epoch with no deposits keeps no key.
        assertEq(signed.outputKeyX, 0);
        assertEq(signed.count, 0);
        assertEq(signed.end, opened + OFFCHAIN_TIME + 1);
        // The epoch ends in the second after the off-chain deadline.
        (bool known, uint64 end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, opened + OFFCHAIN_TIME + 1);
        // Opening the epoch and posting the signatures earn nothing; only the places are paid.
        assertEq(emitter.earned(address(this)), 0);

        _claimAll(1);
        for (uint256 rank = 0; rank < PLACES; rank++) {
            assertEq(_earned(1, rank), rank < SEATS ? SEAT_REWARD : _standbyReward(rank));
        }
        (uint256 amount, bool claimed) = ceremony.rewardOf(1, 6);
        assertEq(amount, _standbyReward(6));
        assertTrue(claimed);
        uint256 total = emitter.totalSupply();
        _claimAll(1);
        assertEq(emitter.totalSupply(), total);

        // A completed epoch can be followed by the next.
        _openNextEpoch();
        assertEq(ceremony.ceremonyEpoch(), 2);
    }

    function test_offchain_batchLogsTheSignaturesOfEachRequest() public {
        _queue(0);
        _queue(1);
        _queue(2);
        _openFirstEpoch();
        // The signatures are logged as they were posted, which is where depositors read them.
        vm.expectEmit(address(ceremony));
        emit ICeremony.FinalSignatures(1, _finalItems("batch"));
        _submitFinal("batch");
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));

        // The contract kept no note of which signature is for which request. Each request's are
        // found by the messages the transaction set works out for it.
        uint256 size = transactions.signaturesPerRequest() * 128;
        assertEq(_finalItems("batch").length, 2 * size);
        assertEq(_itemsOf("batch", 0).length, size);
        assertEq(_itemsOf("batch", 1).length, size);
        assertNotEq(keccak256(_itemsOf("batch", 0)), keccak256(_itemsOf("batch", 1)));
        // The third request was past the cap and waits for the next epoch.
        assertEq(ceremony.nextRequest(), 2);
    }

    function test_submitFinal_rejectsWhatDoesNotVerify() public {
        _openFirstEpoch();
        bytes memory items = _finalItems("heartbeat");
        // With no key stored and no key data, there is nothing to check the signatures against.
        vm.expectRevert(ICeremony.Ceremony__BadCommittee.selector);
        _submitFinalWithoutKey(1, items);
        _aggregateKey("heartbeat");

        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotCurrentEpoch.selector, 2));
        _submitFinalWithoutKey(2, items);
        vm.expectRevert(ICeremony.Ceremony__BadLength.selector);
        _submitFinalWithoutKey(1, bytes.concat(items, items));
        // A valid signature, but of another epoch's heartbeat.
        vm.expectRevert(ICeremony.Ceremony__WrongMessage.selector);
        _submitFinalWithoutKey(1, _finalItems("secondHeartbeat"));

        bytes memory changed = _finalItems("heartbeat");
        changed[70] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 0));
        _submitFinalWithoutKey(1, changed);

        // Once the off-chain deadline has passed, the seats' signatures are no longer taken.
        _passDeadline();
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Nonce, 1));
        _submitFinalWithoutKey(1, items);
    }

    function test_submitFinal_aggregatesTheKeyWhenItIsNotStored() public {
        _openFirstEpoch();
        bytes memory items = _finalItems("heartbeat");
        uint16[] memory ranks = _sortedRanks("heartbeat");
        uint256[] memory hints = _hints("heartbeat");

        // The key data is checked exactly as `aggregateKey` checks it.
        hints[0] ^= 1;
        vm.expectRevert(abi.encodeWithSelector(MuSig2Lib.MuSig2Lib__BadHint.selector, 0));
        ceremony.submitFinal(1, items, _committee(1, ranks, hints));
        hints[0] ^= 1;
        (ranks[0], ranks[1]) = (ranks[1], ranks[0]);
        vm.expectRevert(ICeremony.Ceremony__BadCommittee.selector);
        ceremony.submitFinal(1, items, _committee(1, ranks, hints));
        (ranks[0], ranks[1]) = (ranks[1], ranks[0]);

        bytes memory changed = _finalItems("heartbeat");
        changed[70] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 0));
        ceremony.submitFinal(1, changed, _committee(1, ranks, hints));
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 1));
        ceremony.signedBatch(1);

        uint64 end = _state().phaseEnd + 1;
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyCompleted(1, 0, SEAT_SET, _outputKey("heartbeat"), end);
        ceremony.submitFinal(1, items, _committee(1, ranks, hints));
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));
        // The log says which key signed. Only an accusation needs a key in storage.
        (, uint256 members) = ceremony.committeeKey(1);
        assertEq(members, 0);
        // Opening the epoch and completing it earn nothing.
        assertEq(emitter.earned(address(this)), 0);
    }

    function test_submitFinal_ignoresKeyDataOnceTheKeyIsStored() public {
        _openFirstEpoch();
        _aggregateKey("heartbeat");
        // Key data of another committee, which would be refused if it were looked at.
        ceremony.submitFinal(
            1, _finalItems("heartbeat"), _committee(1, _sortedRanks("heartbeatWithout2"), new uint256[](3))
        );
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));
        (MuSig2Lib.KeyAgg memory key,) = ceremony.committeeKey(1);
        assertEq(key.outputKeyX, _outputKey("heartbeat"));
    }

    function test_submitFinal_namesTheFirstBadSignatureOfABatch() public {
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        _aggregateKey("batch");
        bytes memory items = _finalItems("batch");
        items[4 * 128 + 70] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__BadFinalSignature.selector, 4));
        _submitFinalWithoutKey(1, items);
    }

    function test_submitFinal_takesABatchInIncreasingOrderOfMessageOnly() public {
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        _aggregateKey("batch");
        bytes memory items = _finalItems("batch");
        uint256 count = items.length / 128;
        assertEq(count, ceremony.messageCount(1));

        // Every signature verifies, but two are in each other's place. Whichever two they are,
        // the item after the earlier one is no longer above it.
        for (uint256 a = 0; a < count; a++) {
            for (uint256 b = a + 1; b < count; b++) {
                bytes memory moved = _swapped(items, a, b);
                vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__UnorderedMessages.selector, a + 1));
                _submitFinalWithoutKey(1, moved);
            }
        }
        // One signature twice, in place of the one after it, which is then missing.
        for (uint256 i = 0; i + 1 < count; i++) {
            bytes memory twice = _repeated(items, i, i + 1);
            vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__UnorderedMessages.selector, i + 1));
            _submitFinalWithoutKey(1, twice);
        }

        _submitFinalWithoutKey(1, items);
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));
    }

    function test_firstInvalidFinal_refusesItemsOfTheWrongSize() public {
        bytes32 key = _outputKey("heartbeat");
        assertEq(checks.firstInvalidFinal(key, _finalItems("heartbeat")), 1);
        vm.expectRevert(ISignatureChecks.SignatureChecks__BadItems.selector);
        checks.firstInvalidFinal(key, new bytes(127));
    }

    function test_aggregateKey_rejectsTheWrongCommittee() public {
        _openFirstEpoch();
        uint16[] memory ranks = _sortedRanks("heartbeat");
        uint256[] memory hints = _hints("heartbeat");

        (ranks[0], ranks[1]) = (ranks[1], ranks[0]);
        vm.expectRevert(ICeremony.Ceremony__BadCommittee.selector);
        ceremony.aggregateKey(1, _committee(1, ranks, hints));
        ranks = _sortedRanks("heartbeat");

        uint16 kept = ranks[2];
        ranks[2] = 5;
        vm.expectRevert(ICeremony.Ceremony__BadCommittee.selector);
        ceremony.aggregateKey(1, _committee(1, ranks, hints));
        ranks[2] = ranks[1];
        vm.expectRevert(ICeremony.Ceremony__BadCommittee.selector);
        ceremony.aggregateKey(1, _committee(1, ranks, hints));
        ranks[2] = kept;

        vm.expectRevert(ICeremony.Ceremony__BadCommittee.selector);
        ceremony.aggregateKey(1, _committee(1, new uint16[](4), hints));

        hints[0] ^= 1;
        vm.expectRevert(abi.encodeWithSelector(MuSig2Lib.MuSig2Lib__BadHint.selector, 0));
        ceremony.aggregateKey(1, _committee(1, ranks, hints));
        hints[0] ^= 1;

        ceremony.aggregateKey(1, _committee(1, ranks, hints));
        vm.expectRevert(ICeremony.Ceremony__KeyAlreadyAggregated.selector);
        ceremony.aggregateKey(1, _committee(1, ranks, hints));
    }

    /// @dev A failed epoch's key is stored to judge a partial signature of its last round by. An epoch
    ///      that failed in a nonce phase has none, and its members are the signers that phase asked:
    ///      here all seven, of which the five seats would pass for a committee.
    function test_aggregateKey_refusesAFailedEpochWithNoPartialSignature() public {
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("heartbeat", 0x0f);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.members, ALL_RANKS);
        assertEq(state.signed, 0);

        ICeremony.CommitteeKeys memory committee = _committee(1, _sortedRanks("heartbeat"), _hints("heartbeat"));
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Failed, 1));
        ceremony.aggregateKey(1, committee);
        (, uint256 members) = ceremony.committeeKey(1);
        assertEq(members, 0);
    }

    /// @dev An epoch that failed after one member alone posted its partial signatures keeps that
    ///      round's committee as its members, and its key is stored for an accusation.
    function test_aggregateKey_takesAFailedEpochWithAPartialSignature() public {
        _reachSignaturePhase("heartbeat");
        _postPartials("heartbeat", 0);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.members, SEAT_SET);
        assertEq(state.signed, 1);

        _aggregateKey("heartbeat");
        (MuSig2Lib.KeyAgg memory key, uint256 members) = ceremony.committeeKey(1);
        assertEq(members, SEAT_SET);
        assertEq(key.outputKeyX, _outputKey("heartbeat"));
    }

    // -------------------- The on-chain round --------------------

    function test_onchain_roundCompletesInTheSignaturePhase() public {
        _openFirstEpoch();
        uint64 opened = uint64(vm.getBlockTimestamp());
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 1);
        assertEq(state.members, ALL_RANKS);
        assertEq(state.phaseEnd, opened + OFFCHAIN_TIME + NONCE_TIME);

        _postNoncesOf("heartbeat", ALL_RANKS);
        assertEq(_state().nonces, ALL_RANKS);
        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, SEAT_SET);
        assertEq(state.removed, 0);
        assertEq(state.phaseEnd, opened + OFFCHAIN_TIME + NONCE_TIME + SIGNATURE_TIME);

        _postPartialsOf("heartbeat", SEAT_SET);
        _aggregateKey("heartbeat");
        _submitFinal("heartbeat");
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Complete));
        assertEq(state.round, 1);

        _claimAll(1);
        assertEq(_earned(1, 0), SEAT_REWARD);
        assertEq(_earned(1, 5), _standbyReward(5));
    }

    /// @dev Final signatures end the finish window, and the epoch with it, where they land.
    function test_onchain_roundCompletesInTheFinishWindowAndEndsIt() public {
        uint64 opened = _reachSignaturePhase("heartbeat");
        _postPartialsOf("heartbeat", SEAT_SET);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Finish));
        assertEq(state.phaseEnd, opened + OFFCHAIN_TIME + NONCE_TIME + SIGNATURE_TIME + FINISH_TIME);

        vm.warp(vm.getBlockTimestamp() + 7);
        _aggregateKey("heartbeat");
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyCompleted(1, 1, SEAT_SET, _outputKey("heartbeat"), uint64(vm.getBlockTimestamp()) + 1);
        _submitFinal("heartbeat");
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Complete));
        assertEq(state.phaseEnd, vm.getBlockTimestamp());
        (bool known, uint64 end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, vm.getBlockTimestamp() + 1);
        assertLt(end, opened + OFFCHAIN_TIME + NONCE_TIME + SIGNATURE_TIME + FINISH_TIME);
    }

    function test_onchain_aMissedNonceIsReplacedInTheSamePhase() public {
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("heartbeat", ALL_RANKS ^ (1 << 3));
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.round, 1);
        assertEq(state.removed, 1 << 3);
        // Ranks 0, 1, 2, 4 and the first standby.
        assertEq(state.members, 0x37);

        _postPartialsOf("heartbeatMissing3", 0x37);
        _aggregateKey("heartbeatMissing3");
        _submitFinal("heartbeatMissing3");
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));

        _claimAll(1);
        assertEq(_earned(1, 3), 0);
        assertEq(_earned(1, 5), SEAT_REWARD);
        assertEq(_earned(1, 6), _standbyReward(6));
    }

    function test_onchain_aWithheldSignatureIsReplaced() public {
        uint64 opened = _reachSignaturePhase("heartbeat");
        _postPartialsOf("heartbeat", SEAT_SET ^ (1 << 2));
        _passDeadline();

        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 2);
        assertEq(state.removed, 1 << 2);
        // Only the members of the voided committee post again. The standbys keep their nonces.
        assertEq(state.members, 0x1b);
        assertEq(state.nonces, 0x60);
        assertEq(state.phaseEnd, opened + OFFCHAIN_TIME + 2 * NONCE_TIME + SIGNATURE_TIME);

        bytes32 nonces = _blob(_nonces("heartbeatWithout2", 5));
        vm.prank(minerOf[1][5]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 5));
        ceremony.postNonces(1, 2, 5, nonces);
        vm.prank(minerOf[1][2]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 2));
        ceremony.postNonces(1, 2, 2, nonces);

        _postNoncesOf("heartbeatWithout2", 0x1b);
        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, 0x3b);

        _postPartialsOf("heartbeatWithout2", 0x3b);
        _aggregateKey("heartbeatWithout2");
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyCompleted(1, 2, 0x3b, _outputKey("heartbeatWithout2"), state.phaseEnd + 1);
        _submitFinal("heartbeatWithout2");
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Complete));
        assertEq(state.round, 2);

        _claimAll(1);
        assertEq(_earned(1, 2), 0);
        assertEq(_earned(1, 5), SEAT_REWARD);
        assertEq(_earned(1, 6), _standbyReward(6));
    }

    /// @dev Runs two rounds that each lose a member, leaving the third round in its signature
    ///      phase with both standbys on the committee.
    function _loseTwoMembers() internal {
        _reachSignaturePhase("heartbeat");
        _postPartialsOf("heartbeat", SEAT_SET ^ (1 << 2));
        _passDeadline();
        _postNoncesOf("heartbeatWithout2", 0x1b);
        _passDeadline();
        _postPartialsOf("heartbeatWithout2", 0x3b ^ 1);
        _passDeadline();

        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 3);
        assertEq(state.removed, 0x05);
        // Rank 5 was on the last committee, so it posts again. Rank 6 never was.
        assertEq(state.members, 0x3a);
        assertEq(state.nonces, 0x40);
        _postNoncesOf("heartbeatWithout2And0", 0x3a);
        _passDeadline();
        assertEq(_state().members, 0x7a);
    }

    function test_onchain_twoReplacementsUseBothStandbys() public {
        _loseTwoMembers();
        _postPartialsOf("heartbeatWithout2And0", 0x7a);
        _aggregateKey("heartbeatWithout2And0");
        _submitFinal("heartbeatWithout2And0");
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Complete));
        assertEq(state.round, 3);
        // It completed in its signature phase, so the epoch ends in the second after the phase's
        // deadline.
        assertGt(state.phaseEnd, state.openedAt + MIN_EPOCH_TIME);
        assertGt(state.phaseEnd, vm.getBlockTimestamp());
        (bool known, uint64 end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, state.phaseEnd + 1);
    }

    function test_onchain_aThirdReplacementFailsTheEpoch() public {
        _loseTwoMembers();
        _postPartialsOf("heartbeatWithout2And0", 0x7a ^ 2);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.removed, 0x07);

        // The epoch ends in the second after the deadline it failed at.
        (bool known, uint64 end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, state.phaseEnd + 1);
        _claimAllReverts(1);

        _seat(2);
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyFailed(1, 3, state.phaseEnd + 1);
        ceremony.advance();
        assertEq(ceremony.ceremonyEpoch(), 2);
    }

    function _claimAllReverts(uint64 epoch) internal {
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, epoch));
        ceremony.claimRewards(epoch, 1);
    }

    function test_onchain_tooFewNoncesFailTheEpoch() public {
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("heartbeat", 0x0f);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.removed, 0x70);
    }

    function test_post_rejectsTheWrongCallerAndPhase() public {
        _openFirstEpoch();
        bytes32 partials = _blob(_partials("heartbeat", 0));
        bytes32 nonces = _blob(_nonces("heartbeat", 0));
        address miner = minerOf[1][0];

        vm.prank(miner);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Offchain, 0));
        ceremony.postNonces(1, 0, 0, nonces);

        _passDeadline();
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotSigner.selector, address(this)));
        ceremony.postNonces(1, 1, 0, nonces);
        vm.startPrank(miner);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Nonce, 1));
        ceremony.postNonces(1, 2, 0, nonces);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 7));
        ceremony.postNonces(1, 1, 7, nonces);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Nonce, 1));
        ceremony.postPartialSignatures(1, 1, 0, partials);
        ceremony.postNonces(1, 1, 0, nonces);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 0));
        ceremony.postNonces(1, 1, 0, nonces);
        vm.stopPrank();

        _postNoncesOf("heartbeat", ALL_RANKS ^ 1);
        _passDeadline();
        _carry(partials);
        // A standby is not on the committee.
        vm.prank(minerOf[1][5]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 5));
        ceremony.postPartialSignatures(1, 1, 5, partials);
        vm.startPrank(miner);
        ceremony.postPartialSignatures(1, 1, 0, partials);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 0));
        ceremony.postPartialSignatures(1, 1, 0, partials);
        vm.stopPrank();
    }

    function test_stateOf_followsTheClockWithoutATransaction() public {
        _openFirstEpoch();
        uint64 opened = uint64(vm.getBlockTimestamp());
        vm.warp(opened + OFFCHAIN_TIME + 1);
        assertEq(uint8(_status()), uint8(ICeremony.Status.Nonce));
        // With no nonce posted, the first nonce deadline fails the epoch.
        vm.warp(opened + OFFCHAIN_TIME + NONCE_TIME + 1);
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.phaseEnd, opened + OFFCHAIN_TIME + NONCE_TIME);
    }

    function test_sync_logsEachDeadlineWhenItIsStored() public {
        _openFirstEpoch();
        uint64 nonceEnd = _state().openedAt + OFFCHAIN_TIME + NONCE_TIME;
        address first = minerOf[1][0];
        bytes32 partials = _blob(_partials("heartbeatMissing3", 0));
        bytes32 nonces = _blob(_nonces("heartbeat", 0));
        _passDeadline();

        // The first post stores the end of the off-chain attempt.
        vm.expectEmit(address(ceremony));
        emit ICeremony.PhaseEntered(1, 1, ICeremony.Status.Nonce, nonceEnd, ALL_RANKS);
        vm.prank(first);
        ceremony.postNonces(1, 1, 0, nonces);
        _postNoncesOf("heartbeat", ALL_RANKS ^ 1 ^ (1 << 3));
        _passDeadline();

        // One post stores the nonce deadline: rank 3 is out, then the committee is fixed.
        _carry(partials);
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 3, ICeremony.Fault.MissedNonce);
        vm.expectEmit(address(ceremony));
        emit ICeremony.PhaseEntered(1, 1, ICeremony.Status.Signature, nonceEnd + SIGNATURE_TIME, 0x37);
        vm.prank(first);
        ceremony.postPartialSignatures(1, 1, 0, partials);
        _postPartialsOf("heartbeatMissing3", 0x37 ^ 1 ^ (1 << 5));
        _passDeadline();

        // The first standby, now on the committee, posts nothing. The signature deadline removes
        // it and voids the round, and the members left post nonces again in round 2.
        _carry(nonces);
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 5, ICeremony.Fault.MissedSignature);
        vm.expectEmit(address(ceremony));
        emit ICeremony.PhaseEntered(1, 2, ICeremony.Status.Nonce, nonceEnd + SIGNATURE_TIME + NONCE_TIME, 0x17);
        vm.prank(first);
        ceremony.postNonces(1, 2, 0, nonces);
    }

    function test_advance_logsTheDeadlinesOfAFailedEpoch() public {
        _openFirstEpoch();
        uint64 nonceEnd = _state().openedAt + OFFCHAIN_TIME + NONCE_TIME;
        vm.warp(nonceEnd + 1);
        _seat(2);

        // Nobody posted a nonce, so every signer is out and the epoch failed at the first nonce
        // deadline. The call that ends the epoch stores and logs all of it.
        vm.expectEmit(address(ceremony));
        emit ICeremony.PhaseEntered(1, 1, ICeremony.Status.Nonce, nonceEnd, ALL_RANKS);
        for (uint256 rank = 0; rank < PLACES; rank++) {
            vm.expectEmit(address(ceremony));
            emit ICeremony.SignerRemoved(1, 1, _rank(rank), ICeremony.Fault.MissedNonce);
        }
        vm.expectEmit(address(ceremony));
        emit ICeremony.PhaseEntered(1, 1, ICeremony.Status.Failed, nonceEnd, ALL_RANKS);
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyFailed(1, 1, nonceEnd + 1);
        ceremony.advance();
        assertEq(ceremony.ceremonyEpoch(), 2);
    }

    // -------------------- Accusations --------------------

    function test_accusePartialSignature_removesTheMemberAndTheRoundRepeats() public {
        _queue(0);
        _queue(1);
        _reachSignaturePhase("batch");
        // Rank 1 posts a wrong partial signature for message 13: of request 1, the second
        // operator's payout, at its connector input.
        bytes memory bad = _partials("batch", 1);
        bad[13 * 32 + 5] ^= 0x01;
        _postPartials(1, bad);
        _postPartialsOf("batch", SEAT_SET ^ (1 << 1));
        _passDeadline();
        assertEq(uint8(_status()), uint8(ICeremony.Status.Finish));

        ICeremony.PartialAccusation memory accusation = _accusation(SEAT_SET, _sameRound("batch"), 1, 13, bad, 1);
        vm.expectRevert(ICeremony.Ceremony__KeyNotAggregated.selector);
        ceremony.accusePartialSignature(1, accusation);
        _aggregateKey("batch");

        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 1, ICeremony.Fault.InvalidPartialSignature);
        ceremony.accusePartialSignature(1, accusation);
        // An upheld accusation earns nothing, so no miner gains by accusing its own places.
        assertEq(emitter.earned(address(this)), 0);
        // It ends the finish window: the next round's nonce phase runs from this moment.
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.phaseEnd, vm.getBlockTimestamp() + NONCE_TIME);
        assertFalse(state.roundVoid);
        assertEq(state.removed, 1 << 1);
        assertEq(state.round, 2);
        assertEq(state.members, 0x1d);

        // The voided committee can no longer complete, and the member cannot be accused twice.
        bytes memory items = _finalItems("batch");
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Nonce, 2));
        _submitFinalWithoutKey(1, items);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Nonce, 2));
        ceremony.accusePartialSignature(1, accusation);

        _postNoncesOf("batchWithout1", 0x1d);
        _passDeadline();
        assertEq(_state().members, 0x3d);
        _postPartialsOf("batchWithout1", 0x3d);
        _aggregateKey("batchWithout1");
        _submitFinal("batchWithout1");
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));

        // The new committee signed for both requests under its own key.
        assertEq(_itemsOf("batchWithout1", 0).length, transactions.signaturesPerRequest() * 128);
        assertEq(_itemsOf("batchWithout1", 1).length, transactions.signaturesPerRequest() * 128);
        _claimAll(1);
        assertEq(_earned(1, 1), 0);
    }

    function test_accusePartialSignature_inTheSignaturePhaseSparesTheOthers() public {
        _reachSignaturePhase("heartbeat");
        bytes memory bad = _partials("heartbeat", 4);
        bad[31] ^= 0x01;
        _postPartials(4, bad);
        _aggregateKey("heartbeat");
        ceremony.accusePartialSignature(1, _accusation(SEAT_SET, _sameRound("heartbeat"), 4, 0, bad, 0));

        // Nobody else posts into the voided round, and nobody else is removed for it.
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 2);
        assertEq(state.removed, 1 << 4);
        assertEq(state.members, 0x0f);
    }

    /// @dev The signature phase runs to its deadline after an accusation, so every bad post of the
    ///      round can be accused in it, and several cost one new round between them.
    function test_accusePartialSignature_severalInOneSignaturePhaseCostOneNewRound() public {
        uint64 opened = _reachSignaturePhase("heartbeat");
        _aggregateKey("heartbeat");
        for (uint256 rank = 3; rank < 5; rank++) {
            bytes memory bad = _partials("heartbeat", rank);
            bad[31] ^= 0x01;
            _postPartials(rank, bad);
            ceremony.accusePartialSignature(1, _accusation(SEAT_SET, _sameRound("heartbeat"), rank, 0, bad, 0));
            assertEq(uint8(_status()), uint8(ICeremony.Status.Signature));
            assertTrue(_state().roundVoid);
        }
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.phaseEnd, opened + OFFCHAIN_TIME + 2 * NONCE_TIME + SIGNATURE_TIME);
        assertEq(state.round, 2);
        assertEq(state.removed, (1 << 3) | (1 << 4));
        assertEq(state.members, 0x07);
    }

    function test_accusePartialSignature_revertsForAValidSignatureOrBadData() public {
        _queue(0);
        _queue(1);
        _reachSignaturePhase("batch");
        _postPartialsOf("batch", SEAT_SET ^ (1 << 4));
        _aggregateKey("batch");
        bytes memory posted = _partials("batch", 0);

        // Every honest partial signature passes the contract's check.
        uint256 per = transactions.signaturesPerRequest();
        for (uint256 index = 0; index < 2 * per; index++) {
            ICeremony.PartialAccusation memory honest =
                _accusation(SEAT_SET, _sameRound("batch"), 0, index, posted, index / per);
            vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
            ceremony.accusePartialSignature(1, honest);
        }

        ICeremony.PartialAccusation memory accusation = _accusation(SEAT_SET, _sameRound("batch"), 0, 0, posted, 0);
        // The message always comes from the queued request, never from the accuser.
        accusation.request = _request(1);
        vm.expectRevert(ICeremony.Ceremony__WrongRequest.selector);
        ceremony.accusePartialSignature(1, accusation);
        accusation.request = _request(0);

        accusation.s ^= bytes32(uint256(1));
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accusePartialSignature(1, accusation);
        accusation.s ^= bytes32(uint256(1));

        accusation.nonces[70] ^= 0x01;
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        ceremony.accusePartialSignature(1, accusation);
        accusation.nonces[70] ^= 0x01;

        // Rank 4 has not posted, and rank 5 is not on the committee.
        accusation.rank = 4;
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 4));
        ceremony.accusePartialSignature(1, accusation);
        accusation.rank = 5;
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 5));
        ceremony.accusePartialSignature(1, accusation);
        assertEq(_state().removed, 0);
    }

    function test_accusePartialSignature_findsEachMemberBehindAReplacedSeat() public {
        _openFirstEpoch();
        _passDeadline();
        _postNoncesOf("heartbeat", ALL_RANKS ^ (1 << 3));
        _passDeadline();
        // Rank 3 posted no nonce, so the committee is ranks 0, 1, 2, 4 and the first standby.
        uint256 committee = 0x37;
        assertEq(_state().members, committee);
        bytes memory bad = _partials("heartbeatMissing3", 4);
        bad[31] ^= 0x01;
        _postPartials(4, bad);
        _postPartialsOf("heartbeatMissing3", committee ^ (1 << 4));
        _aggregateKey("heartbeatMissing3");

        // Each honest member's partial signature passes the check at its place in the committee.
        for (uint256 rank = 0; rank < PLACES; rank++) {
            if (committee & (uint256(1) << rank) == 0 || rank == 4) continue;
            ICeremony.PartialAccusation memory honest =
                _accusation(committee, _sameRound("heartbeat"), rank, 0, _partials("heartbeatMissing3", rank), 0);
            vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
            ceremony.accusePartialSignature(1, honest);
        }

        // The accusation carries one nonce for each seat, no more and no fewer.
        ICeremony.PartialAccusation memory accusation = _accusation(committee, _sameRound("heartbeat"), 4, 0, bad, 0);
        bytes memory nonces = accusation.nonces;
        accusation.nonces = _slice(nonces, 0, nonces.length - 66);
        vm.expectRevert(ICeremony.Ceremony__BadLength.selector);
        ceremony.accusePartialSignature(1, accusation);
        accusation.nonces = nonces;

        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 4, ICeremony.Fault.InvalidPartialSignature);
        ceremony.accusePartialSignature(1, accusation);
        ICeremony.State memory state = _state();
        assertEq(state.removed, (1 << 3) | (1 << 4));
        assertTrue(state.roundVoid);
    }

    function test_accuse_onlyWhileAnOnchainRoundRuns() public {
        _openFirstEpoch();
        bytes memory nonce = _slice(_nonces("heartbeat", 0), 0, 66);
        ICeremony.PartialAccusation memory accusation =
            _accusation(SEAT_SET, _sameRound("heartbeat"), 0, 0, _partials("heartbeat", 0), 0);
        // Nothing of the off-chain attempt is posted on-chain, so there is nothing to accuse.
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Offchain, 0));
        _accuseNonce(1, 0, nonce);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Offchain, 0));
        ceremony.accusePartialSignature(1, accusation);

        // No partial signature is posted before the committee is known.
        _passDeadline();
        _postNoncesOf("heartbeat", ALL_RANKS);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Nonce, 1));
        ceremony.accusePartialSignature(1, accusation);

        _passDeadline();
        _postPartialsOf("heartbeat", SEAT_SET);
        (uint256 amount, bool claimed) = ceremony.rewardOf(1, 0);
        assertEq(amount, 0);
        assertFalse(claimed);
        _aggregateKey("heartbeat");
        _submitFinal("heartbeat");

        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Complete, 1));
        _accuseNonce(1, 0, nonce);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Complete, 1));
        ceremony.accusePartialSignature(1, accusation);
        (amount, claimed) = ceremony.rewardOf(1, 0);
        assertEq(amount, SEAT_REWARD);
        assertFalse(claimed);
    }

    function test_accuseNonce_removesAStandbyWithoutARepeat() public {
        _openFirstEpoch();
        _passDeadline();
        bytes memory bad = _invalidNonces("heartbeat", 6);
        _postNonces(6, bad);
        _postNoncesOf("heartbeat", ALL_RANKS ^ (1 << 6));

        bytes memory good = _nonces("heartbeat", 0);
        vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
        _accuseNonce(1, 0, good);
        vm.expectRevert(ICeremony.Ceremony__BadProof.selector);
        _accuseNonce(1, 0, bad);

        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 6, ICeremony.Fault.InvalidNonce);
        _accuseNonce(1, 6, bad);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 6));
        _accuseNonce(1, 6, bad);

        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, SEAT_SET);
        assertEq(state.removed, 1 << 6);
        assertFalse(state.roundVoid);
    }

    function test_accuseNonce_ofAMemberVoidsTheRound() public {
        _openFirstEpoch();
        _passDeadline();
        bytes memory bad = _invalidNonces("heartbeat", 0);
        _postNonces(0, bad);
        _postNoncesOf("heartbeat", ALL_RANKS ^ 1);
        _passDeadline();
        assertEq(_state().members, SEAT_SET);

        _accuseNonce(1, 0, bad);
        ICeremony.State memory state = _state();
        assertTrue(state.roundVoid);
        assertEq(state.removed, 1);

        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 2);
        assertEq(state.members, 0x1e);
        assertEq(state.nonces, 0x60);
    }

    // -------------------- Failure --------------------

    function test_finishWindow_runningOutFailsTheEpochAndTheBatchCarriesOver() public {
        _queue(0);
        _queue(1);
        uint64 opened = _reachSignaturePhase("batch");
        _postPartialsOf("batch", SEAT_SET);
        _passDeadline();
        assertEq(uint8(_status()), uint8(ICeremony.Status.Finish));
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        // Nobody is removed, because the contract cannot tell whose fault it was.
        assertEq(state.removed, 0);

        // The epoch ends in the second after the deadline it failed at.
        (bool known, uint64 end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, state.phaseEnd + 1);
        _claimAllReverts(1);

        // One call ends the failed epoch and opens the next.
        _seat(2);
        vm.expectEmit(address(ceremony));
        emit ICeremony.CeremonyFailed(1, 1, state.phaseEnd + 1);
        ceremony.advance();
        // Ending a failed epoch earns nothing either.
        assertEq(emitter.earned(address(this)), 0);
        assertEq(uint8(ceremony.stateOf(1).status), uint8(ICeremony.Status.Failed));

        state = _state();
        assertEq(ceremony.ceremonyEpoch(), 2);
        assertEq(state.batchStart, 0);
        assertEq(state.batchCount, 2);
        assertEq(ceremony.nextRequest(), 2);

        _aggregateKey("carriedBatch");
        _submitFinal("carriedBatch");
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));
        assertEq(_itemsOf("carriedBatch", 0).length, transactions.signaturesPerRequest() * 128);
        assertEq(_itemsOf("carriedBatch", 1).length, transactions.signaturesPerRequest() * 128);
    }

    /// @dev An accusation in the finish window that leaves too few signers for a committee fails the
    ///      epoch there and then.
    function test_finishWindow_anAccusationThatLeavesTooFewFailsTheEpochAtOnce() public {
        _loseTwoMembers();
        bytes memory bad = _partials("heartbeatWithout2And0", 1);
        bad[31] ^= 0x01;
        _postPartials(1, bad);
        _postPartialsOf("heartbeatWithout2And0", 0x7a ^ 2);
        _aggregateKey("heartbeatWithout2And0");
        _passDeadline();
        assertEq(uint8(_status()), uint8(ICeremony.Status.Finish));

        // Rank 6 was never on a committee before, so its nonce is still round 1's.
        string[] memory rounds = _sameRound("heartbeatWithout2And0");
        rounds[SEATS - 1] = "heartbeat";
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 3, 1, ICeremony.Fault.InvalidPartialSignature);
        vm.expectEmit(address(ceremony));
        emit ICeremony.PhaseEntered(1, 3, ICeremony.Status.Failed, uint64(vm.getBlockTimestamp()), 0x7a);
        ceremony.accusePartialSignature(1, _accusation(0x7a, rounds, 1, 0, bad, 0));
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.removed, 0x07);
        (bool known, uint64 end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, vm.getBlockTimestamp() + 1);
    }

    /// @dev Fails epoch 1 in its finish window, where rank 1's partial signature for message 13 is
    ///      bad and nobody accused it. Returns the accusation, which the fixture builds while the
    ///      epoch is still the current one.
    function _failWithABadPartial() internal returns (ICeremony.PartialAccusation memory accusation) {
        _queue(0);
        _queue(1);
        _reachSignaturePhase("batch");
        bytes memory bad = _partials("batch", 1);
        bad[13 * 32 + 5] ^= 0x01;
        _postPartials(1, bad);
        _postPartialsOf("batch", SEAT_SET ^ (1 << 1));
        _passDeadline();
        _passDeadline();
        assertEq(uint8(_status()), uint8(ICeremony.Status.Failed));
        return _accusation(SEAT_SET, _sameRound("batch"), 1, 13, bad, 1);
    }

    /// @dev A failed epoch's bad post is proven after its finish window ran out. The epoch stays
    ///      failed where it was, and the signer's credit goes with the next opening.
    function test_lateAccusation_goesWithTheNextOpening() public {
        ICeremony.PartialAccusation memory accusation = _failWithABadPartial();
        uint64 failedAt = _state().phaseEnd;
        vm.warp(failedAt + FINISH_TIME);
        vm.expectRevert(ICeremony.Ceremony__KeyNotAggregated.selector);
        ceremony.accusePartialSignature(1, accusation);
        _aggregateKey("batch");
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 1, ICeremony.Fault.InvalidPartialSignature);
        ceremony.accusePartialSignature(1, accusation);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 1));
        ceremony.accusePartialSignature(1, accusation);
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.round, 1);
        assertEq(state.phaseEnd, failedAt);
        assertEq(state.removed, 1 << 1);

        _openNextEpoch();
        assertEq(draw.lastFaults(), 1 << 1);
        assertEq(draw.lastLateFaults(), 0);
        // It goes with the opening after as well, which changes nothing.
        _submitFinal("carriedBatch");
        _openNextEpoch();
        assertEq(draw.lastFaults(), 0);
        assertEq(draw.lastLateFaults(), 1 << 1);
    }

    /// @dev The next epoch can open before the proof lands. The fault then goes with the opening
    ///      after it, the last that can take it.
    function test_lateAccusation_afterTheNextOpeningGoesWithTheOneAfter() public {
        ICeremony.PartialAccusation memory accusation = _failWithABadPartial();
        ICeremony.CommitteeKeys memory committee = _committee(1, _sortedRanks("batch"), _hints("batch"));
        _openNextEpoch();
        assertEq(draw.lastFaults(), 0);
        ICeremony.State memory running = _state();
        ceremony.aggregateKey(1, committee);
        uint256 snapshot = vm.snapshotState();
        ceremony.accusePartialSignature(1, accusation);
        assertEq(ceremony.stateOf(1).removed, 1 << 1);
        // The epoch that runs is untouched, and completes.
        assertEq(keccak256(abi.encode(_state())), keccak256(abi.encode(running)));
        _submitFinal("carriedBatch");
        _openNextEpoch();
        assertEq(draw.lastFaults(), 0);
        assertEq(draw.lastLateFaults(), 1 << 1);

        // Once that opening has gone by, no opening would take the fault, so it is refused, within
        // its time or not.
        vm.revertToState(snapshot);
        _submitFinal("carriedBatch");
        _openNextEpoch();
        assertLe(vm.getBlockTimestamp(), ceremony.stateOf(1).phaseEnd + FINISH_TIME);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Failed, 1));
        ceremony.accusePartialSignature(1, accusation);
    }

    function test_lateAccusation_endsFinishTimeAfterTheEpochFailed() public {
        ICeremony.PartialAccusation memory accusation = _failWithABadPartial();
        _aggregateKey("batch");
        vm.warp(_state().phaseEnd + FINISH_TIME + 1);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Failed, 1));
        ceremony.accusePartialSignature(1, accusation);
    }

    /// @dev The longest finish window the ceremony is built with, the selection contract's minimum epoch
    ///      time and two of its reveal windows, ends in the last second before the second opening after
    ///      the failed epoch can come. The stand-in for the selection contract opens an epoch whenever it
    ///      is asked, so each opening here comes at the earliest moment the selection contract allows:
    ///      the first once the reveals of the ranking mined during the failed epoch are over, and the
    ///      second once the next ranking has had its minimum time and its reveals. An accusation in the
    ///      last second of the window is taken, and its fault goes with that second opening.
    function test_lateAccusation_isTakenInTheLastSecondBeforeTheSecondOpening() public {
        finishTime = MIN_EPOCH_TIME + 2 * REVEAL_WINDOW;
        _deploy();
        assertEq(ceremony.FINISH_TIME(), finishTime);
        ICeremony.PartialAccusation memory accusation = _failWithABadPartial();
        _aggregateKey("batch");
        uint64 ended = _state().phaseEnd + 1;
        vm.warp(ended + REVEAL_WINDOW);
        _openNextEpoch();
        _submitFinal("carriedBatch");
        uint64 secondOpening = ended + REVEAL_WINDOW + MIN_EPOCH_TIME + REVEAL_WINDOW;
        assertEq(secondOpening - 1, ceremony.stateOf(1).phaseEnd + finishTime);

        vm.warp(secondOpening - 1);
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 1, ICeremony.Fault.InvalidPartialSignature);
        ceremony.accusePartialSignature(1, accusation);
        assertEq(ceremony.stateOf(1).removed, 1 << 1);
        vm.warp(secondOpening);
        _openNextEpoch();
        assertEq(draw.lastLateFaults(), 1 << 1);
    }

    /// @dev Only what the contract checks itself removes a signer, late as in time, and a completed
    ///      epoch's posts are beyond accusing.
    function test_lateAccusation_changesNothingForAnHonestPostOrACompletedEpoch() public {
        _queue(0);
        _queue(1);
        _reachSignaturePhase("batch");
        _postPartialsOf("batch", SEAT_SET);
        _passDeadline();
        uint256 snapshot = vm.snapshotState();
        _passDeadline();
        _aggregateKey("batch");
        ICeremony.PartialAccusation memory honest =
            _accusation(SEAT_SET, _sameRound("batch"), 1, 13, _partials("batch", 1), 1);
        vm.expectRevert(ICeremony.Ceremony__AccusationFailed.selector);
        ceremony.accusePartialSignature(1, honest);
        bytes memory items = _finalItems("batch");
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Failed, 1));
        _submitFinalWithoutKey(1, items);

        vm.revertToState(snapshot);
        _submitFinal("batch");
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Complete, 1));
        ceremony.accusePartialSignature(1, honest);
        ICeremony.CommitteeKeys memory committee = _committee(1, _sortedRanks("batch"), _hints("batch"));
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__WrongPhase.selector, ICeremony.Status.Complete, 1));
        ceremony.aggregateKey(1, committee);
    }

    /// @dev A bad nonce spoils a round as a bad partial signature does: the others can only post
    ///      blanks for its message. It is proven the same way, in the finish window and late.
    function test_lateAccusation_ofABadNonce() public {
        _openFirstEpoch();
        _passDeadline();
        bytes memory bad = _invalidNonces("heartbeat", 0);
        _postNonces(0, bad);
        _postNoncesOf("heartbeat", ALL_RANKS ^ 1);
        _passDeadline();
        for (uint256 rank = 0; rank < SEATS; rank++) {
            _postPartials(rank, new bytes(32));
        }
        _passDeadline();
        assertEq(uint8(_status()), uint8(ICeremony.Status.Finish));
        uint256 snapshot = vm.snapshotState();

        _accuseNonce(1, 0, bad);
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.phaseEnd, vm.getBlockTimestamp() + NONCE_TIME);
        assertEq(state.members, 0x1e);

        vm.revertToState(snapshot);
        _passDeadline();
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 0, ICeremony.Fault.InvalidNonce);
        _accuseNonce(1, 0, bad);
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.removed, 1);
    }

    /// @dev A standby whose nonce is bad is not on the committee, so its removal in the finish window
    ///      leaves the round to complete.
    function test_accuseNonce_ofAStandbyInTheFinishWindowLeavesTheRound() public {
        _openFirstEpoch();
        _passDeadline();
        bytes memory bad = _invalidNonces("heartbeat", 6);
        _postNonces(6, bad);
        _postNoncesOf("heartbeat", ALL_RANKS ^ (1 << 6));
        _passDeadline();
        _postPartialsOf("heartbeat", SEAT_SET);
        _passDeadline();
        _accuseNonce(1, 6, bad);
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Finish));
        assertEq(state.round, 1);
        assertEq(state.removed, 1 << 6);
        _submitFinal("heartbeat");
        assertEq(uint8(_status()), uint8(ICeremony.Status.Complete));
    }

    function test_epochEnd_followsTheClock() public {
        // Before the first ceremony nothing holds the epoch open.
        (bool known, uint64 end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, 0);

        _openFirstEpoch();
        uint64 opened = uint64(vm.getBlockTimestamp());
        vm.warp(opened + 10);
        (known, end) = ceremony.epochEnd();
        assertFalse(known);

        // Nobody posts a nonce, so the epoch fails at the first nonce deadline. The deadline
        // itself is still inside the phase.
        uint64 deadline = opened + OFFCHAIN_TIME + NONCE_TIME;
        vm.warp(deadline);
        (known, end) = ceremony.epochEnd();
        assertFalse(known);

        vm.warp(deadline + 1);
        (known, end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, deadline + 1);

        // The end does not move afterwards, and nothing was stored to fix it.
        vm.warp(opened + MIN_EPOCH_TIME + 100);
        (known, end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, deadline + 1);
    }
}

/// @dev A transaction set that answers `openBatch` the way a test sets it, and passes every other
///      call to the fixture's set.
contract OpeningTransactionSet is ITransactionSet {
    enum Mode {
        Capacity,
        Revert,
        BurnGas,
        TooMany,
        LongReply
    }

    ITransactionSet internal immutable INNER;
    Mode public mode;
    uint256 public capacity = type(uint256).max;
    uint256 public calls;
    uint64 public lastEpoch;
    uint256 public lastFirst;
    uint256 public lastMaxCount;

    constructor(ITransactionSet inner) {
        INNER = inner;
    }

    function setMode(Mode m, uint256 c) external {
        mode = m;
        capacity = c;
    }

    function signaturesPerRequest() external view returns (uint256) {
        return INNER.signaturesPerRequest();
    }

    /// @dev When set, every request joins the kept queue.
    bool public kept;

    function setKept(bool k) external {
        kept = k;
    }

    function validate(bytes32 claim, bytes calldata request) external view returns (bool) {
        return INNER.validate(claim, request) || kept;
    }

    function message(
        bytes32 outputKeyX,
        uint256 id,
        bytes32 claim,
        bytes calldata request,
        bytes calldata context,
        uint256 index
    ) external view returns (bytes32) {
        return INNER.message(outputKeyX, id, claim, request, context, index);
    }

    function openBatch(uint64 epoch, uint256 first, uint256 maxCount) external returns (uint256) {
        calls++;
        lastEpoch = epoch;
        lastFirst = first;
        lastMaxCount = maxCount;
        Mode m = mode;
        if (m == Mode.Revert) revert("closed");
        if (m == Mode.BurnGas) {
            assembly ("memory-safe") {
                for {} 1 {} {}
            }
        }
        if (m == Mode.TooMany) return maxCount + 1;
        if (m == Mode.LongReply) {
            assembly ("memory-safe") {
                return(0, 100000)
            }
        }
        return maxCount < capacity ? maxCount : capacity;
    }
}

/// @dev The batch size the transaction set gives when an epoch opens.
contract CeremonyOpenBatchTest is CeremonyFixture {
    OpeningTransactionSet internal opening;

    function setUp() public {
        _deploy();
    }

    function _wrapTransactions(StubWithdrawalSet set) internal override returns (ITransactionSet) {
        opening = new OpeningTransactionSet(set);
        return opening;
    }

    /// @dev Lets epoch 1 fail with nobody posting, and opens epoch 2.
    function _failAndOpenNext() internal {
        uint64 opened = _state().openedAt;
        _passDeadline();
        _passDeadline();
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Failed));
        _seat(2);
        vm.warp(opened + MIN_EPOCH_TIME + REVEAL_WINDOW);
        ceremony.advance();
    }

    function _assertEmptyBatchFor(OpeningTransactionSet.Mode mode) internal {
        opening.setMode(mode, type(uint256).max);
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        assertEq(_state().batchCount, 0);
        // The requests stay waiting for the next batch.
        assertEq(ceremony.nextRequest(), 0);
        assertEq(ceremony.messageCount(1), 1);
    }

    function test_advance_holdsWhatTheTransactionSetTakes() public {
        opening.setMode(OpeningTransactionSet.Mode.Capacity, 1);
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        ICeremony.State memory state = _state();
        assertEq(state.batchStart, 0);
        assertEq(state.batchCount, 1);
        assertEq(ceremony.nextRequest(), 1);
        assertEq(opening.calls(), 1);
        assertEq(opening.lastEpoch(), 1);
        assertEq(opening.lastFirst(), 0);
        assertEq(opening.lastMaxCount(), 2);
    }

    function test_advance_offersNoMoreThanTheBatchCap() public {
        _queue(0);
        _queue(1);
        _queue(0);
        _openFirstEpoch();
        assertEq(opening.lastMaxCount(), BATCH_CAP);
        assertEq(_state().batchCount, BATCH_CAP);
    }

    function test_advance_asksNothingWhenNoRequestWaits() public {
        _openFirstEpoch();
        assertEq(opening.calls(), 0);
        assertEq(_state().batchCount, 0);
    }

    function test_advance_opensAnEmptyBatchWhenTheCallReverts() public {
        _assertEmptyBatchFor(OpeningTransactionSet.Mode.Revert);
    }

    function test_advance_opensAnEmptyBatchWhenTheCallRunsOutOfGas() public {
        _assertEmptyBatchFor(OpeningTransactionSet.Mode.BurnGas);
    }

    function test_advance_opensAnEmptyBatchForACountAboveTheOffer() public {
        _assertEmptyBatchFor(OpeningTransactionSet.Mode.TooMany);
    }

    function test_advance_opensAnEmptyBatchForAReplyThatIsNotOneWord() public {
        _assertEmptyBatchFor(OpeningTransactionSet.Mode.LongReply);
    }

    /// @dev Whatever gas the caller sends, the transaction set is never starved into an empty
    ///      batch: the call either reverts or opens the batch the set gives.
    function test_advance_neverStarvesTheTransactionSet() public {
        _queue(0);
        _queue(1);
        ceremony.start();
        _seat(1);
        vm.warp(vm.getBlockTimestamp() + MIN_EPOCH_TIME + REVEAL_WINDOW);
        bool sawNotEnoughGas = false;
        for (uint256 gas = 150_000; gas <= 1_500_000; gas += 25_000) {
            uint256 snapshot = vm.snapshotState();
            (bool ok, bytes memory reply) = address(ceremony).call{gas: gas}(abi.encodeCall(ICeremony.advance, ()));
            if (ok) {
                assertEq(_state().batchCount, 2);
                // A reply of exactly four bytes is a bare error selector.
                // forge-lint: disable-next-line(unsafe-typecast)
            } else if (reply.length == 4 && bytes4(reply) == ICeremony.Ceremony__NotEnoughGas.selector) {
                sawNotEnoughGas = true;
            }
            vm.revertToState(snapshot);
        }
        assertTrue(sawNotEnoughGas);
    }

    function test_advance_carriesAFailedBatchWithoutAskingAgain() public {
        opening.setMode(OpeningTransactionSet.Mode.Capacity, 1);
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        _failAndOpenNext();
        ICeremony.State memory state = _state();
        assertEq(ceremony.ceremonyEpoch(), 2);
        assertEq(state.batchStart, 0);
        assertEq(state.batchCount, 1);
        assertEq(ceremony.nextRequest(), 1);
        assertEq(opening.calls(), 1);
    }

    /// @dev Queues `open` requests in the open queue and `kept` in the kept queue, alternating
    ///      fixture requests 0 and 1.
    function _queueBoth(uint256 open, uint256 kept) internal {
        opening.setKept(true);
        for (uint256 i = 0; i < kept; i++) {
            assertEq(_queue(i % 2), ceremony.KEPT_QUEUE() | i);
        }
        opening.setKept(false);
        for (uint256 i = 0; i < open; i++) {
            assertEq(_queue(i % 2), i);
        }
    }

    function test_queues_keepTheirShareOfABatch() public {
        _queueBoth(3, 3);
        (uint256 open, uint256 kept) = ceremony.queueLengths();
        assertEq(open, 3);
        assertEq(kept, 3);
        _openFirstEpoch();
        // A batch of 2: the kept queue's half, rounded up, is 1, and the open queue takes the rest.
        ICeremony.State memory state = _state();
        assertEq(state.batchStart, 0);
        assertEq(state.batchCount, 2);
        assertEq(state.keptFirst, 0);
        assertEq(state.keptCount, 1);
        assertEq(state.openFirst, 0);
        assertEq(ceremony.nextKept(), 1);
        assertEq(ceremony.nextOpen(), 1);
        assertEq(ceremony.nextRequest(), 2);
        // ID 0 is the kept queue's first request, and ID 1 the open queue's.
        assertEq(ceremony.requestHash(1, 0), ceremony.queuedRequestHash(ceremony.KEPT_QUEUE()));
        assertEq(ceremony.requestHash(1, 1), ceremony.queuedRequestHash(0));
    }

    function test_queues_takeThePlacesTheOtherLeaves() public {
        // Only kept requests wait, so they take the whole batch. They are fixture requests 0 and
        // 1 with IDs 0 and 1, so the fixture's batch signatures complete it.
        _queueBoth(0, 3);
        _openFirstEpoch();
        ICeremony.State memory state = _state();
        assertEq(state.batchCount, 2);
        assertEq(state.keptCount, 2);
        assertEq(ceremony.requestHash(1, 1), ceremony.queuedRequestHash(ceremony.KEPT_QUEUE() | 1));
        _submitFinal("batch");

        // One kept request is left and two open ones wait: one place each.
        _queueBoth(2, 0);
        _openNextEpoch();
        state = _state();
        assertEq(state.batchStart, 2);
        assertEq(state.batchCount, 2);
        assertEq(state.keptFirst, 2);
        assertEq(state.keptCount, 1);
        assertEq(state.openFirst, 0);
        assertEq(ceremony.requestHash(2, 3), ceremony.queuedRequestHash(0));
    }

    function test_queues_anOpenQueueAloneTakesTheBatch() public {
        _queueBoth(1, 0);
        _openFirstEpoch();
        ICeremony.State memory state = _state();
        assertEq(state.batchCount, 1);
        assertEq(state.keptCount, 0);
        assertEq(state.openFirst, 0);
        assertEq(ceremony.requestHash(1, 0), ceremony.queuedRequestHash(0));
    }

    function test_queues_aCarriedBatchKeepsItsQueues() public {
        _queueBoth(2, 2);
        _openFirstEpoch();
        _failAndOpenNext();
        ICeremony.State memory state = _state();
        assertEq(state.batchStart, 0);
        assertEq(state.batchCount, 2);
        assertEq(state.keptCount, 1);
        assertEq(state.keptFirst, 0);
        assertEq(state.openFirst, 0);
        assertEq(ceremony.nextKept(), 1);
        assertEq(ceremony.nextOpen(), 1);
        assertEq(ceremony.requestHash(2, 0), ceremony.queuedRequestHash(ceremony.KEPT_QUEUE()));
    }

    function test_advance_asksAgainAfterAFailedHeartbeat() public {
        opening.setMode(OpeningTransactionSet.Mode.Capacity, 1);
        _openFirstEpoch();
        _queue(0);
        _queue(1);
        _failAndOpenNext();
        assertEq(opening.calls(), 1);
        assertEq(opening.lastEpoch(), 2);
        assertEq(_state().batchCount, 1);
    }
}

/// @dev The ready pool with fewer places than the fixture's 2 standbys, so that some standbys are
///      asked only when the committee is short, and with a setting above them. Ranks 0 to 4 are the
///      seats.
contract CeremonyReadyPoolTest is CeremonyFixture {
    function _deployWithPool(uint16 size) internal {
        readyPool = size;
        _deploy();
        _openFirstEpoch();
    }

    function _claimAll(uint64 epoch) internal {
        ceremony.claimRewards(epoch, ALL_RANKS);
    }

    function _earned(uint64 epoch, uint256 rank) internal view returns (uint256) {
        return emitter.earned(minerOf[epoch][rank]);
    }

    function _complete(string memory round, uint256 committee) internal {
        _postPartialsOf(round, committee);
        _aggregateKey(round);
        _submitFinal(round);
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
        _claimAll(1);
    }

    // -------------------- The pool --------------------

    function test_readyPool_firstPhaseAsksOnlyTheSeatsAndThePool() public {
        _deployWithPool(1);
        assertEq(ceremony.READY_POOL(), 1);
        assertEq(_state().called, 0);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.members, 0x3f);
        assertEq(state.called, 0x3f);

        bytes32 nonces = _blob(_nonces("heartbeat", 6));
        vm.prank(minerOf[1][6]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 6));
        ceremony.postNonces(1, 1, 6, nonces);

        // The pool's standby stays silent. It was asked, so it is out and earns nothing.
        _postNoncesOf("heartbeat", SEAT_SET);
        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, SEAT_SET);
        assertEq(state.removed, 1 << 5);
        assertEq(state.called, 0x3f);

        _complete("heartbeat", SEAT_SET);
        assertEq(_earned(1, 5), 0);
        // The standby outside the pool was never called, so it is paid.
        assertEq(_earned(1, 6), _standbyReward(6));
    }

    function test_readyPool_anAbsenceIsFilledFromThePoolInTheSamePhase() public {
        _deployWithPool(1);
        _passDeadline();
        _postNoncesOf("heartbeat", 0x3f ^ (1 << 3));
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.round, 1);
        assertEq(state.removed, 1 << 3);
        assertEq(state.members, 0x37);
        assertEq(state.called, 0x3f);

        _complete("heartbeatMissing3", 0x37);
        assertEq(_earned(1, 3), 0);
        assertEq(_earned(1, 5), SEAT_REWARD);
        // Never called during the on-chain round: paid as a standby.
        assertEq(_earned(1, 6), _standbyReward(6));
    }

    function test_readyPool_anAbsencePastThePoolCallsAnotherStandby() public {
        _deployWithPool(0);
        uint64 opened = uint64(vm.getBlockTimestamp());
        _passDeadline();
        assertEq(_state().members, SEAT_SET);
        _postNoncesOf("heartbeat", SEAT_SET ^ (1 << 3));
        _passDeadline();

        // One seat is missing and the pool is empty, so one standby is called, in the same round.
        // Its post stores the deadline, which logs the missed nonce and the new phase.
        bytes32 called = _blob(_nonces("heartbeat", 5));
        vm.expectEmit(address(ceremony));
        emit ICeremony.SignerRemoved(1, 1, 3, ICeremony.Fault.MissedNonce);
        vm.expectEmit(address(ceremony));
        emit ICeremony.PhaseEntered(1, 1, ICeremony.Status.Nonce, opened + OFFCHAIN_TIME + 2 * NONCE_TIME, 1 << 5);
        vm.prank(minerOf[1][5]);
        ceremony.postNonces(1, 1, 5, called);
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 1);
        assertEq(state.members, 1 << 5);
        assertEq(state.called, 0x3f);
        assertEq(state.nonces, 0x37);

        bytes32 nonces = _blob(_nonces("heartbeat", 6));
        vm.prank(minerOf[1][6]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 6));
        ceremony.postNonces(1, 1, 6, nonces);

        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, 0x37);
        assertEq(state.phaseEnd, opened + OFFCHAIN_TIME + 2 * NONCE_TIME + SIGNATURE_TIME);

        _complete("heartbeatMissing3", 0x37);
        assertEq(_earned(1, 3), 0);
        assertEq(_earned(1, 5), SEAT_REWARD);
        // The standby after it was never called: paid as a standby.
        assertEq(_earned(1, 6), _standbyReward(6));
    }

    function test_readyPool_aShortPhaseCallsTheMissingAndThePoolUpToTheLastStandby() public {
        _deployWithPool(1);
        _passDeadline();
        // Two seats are missing and the pool fills one. One more is missing, so the next phase
        // calls one standby and the pool's one more, but only one standby is left.
        _postNoncesOf("heartbeat", 0x27);
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.members, 1 << 6);
        assertEq(state.called, 0x7f);
        assertEq(state.removed, 0x18);

        // The last standby stays silent, and nobody is left to call.
        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.removed, 0x58);
    }

    function test_readyPool_theEpochFailsWhenTheStandbysRunOut() public {
        _deployWithPool(0);
        _passDeadline();
        _postNoncesOf("heartbeat", 0x03);
        _passDeadline();
        // Three seats are missing and only two standbys exist: both are called.
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.members, 0x60);
        assertEq(state.called, 0x7f);

        _postNoncesOf("heartbeat", 0x60);
        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.removed, 0x1c);
    }

    function test_readyPool_aSignatureFaultCallsAStandbyToRefillThePool() public {
        _deployWithPool(1);
        _passDeadline();
        _postNoncesOf("heartbeat", 0x3f);
        _passDeadline();
        _postPartialsOf("heartbeat", SEAT_SET ^ (1 << 2));
        _passDeadline();

        // The pool's standby takes the seat, and the last standby is called to stand ready.
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 2);
        assertEq(state.removed, 1 << 2);
        assertEq(state.members, 0x1b | (1 << 6));
        assertEq(state.nonces, 1 << 5);
        assertEq(state.called, 0x7f);

        _postNoncesOf("heartbeatWithout2", 0x1b);
        _postNonces("heartbeat", 6);
        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, 0x3b);

        _complete("heartbeatWithout2", 0x3b);
        assertEq(_earned(1, 2), 0);
        assertEq(_earned(1, 5), SEAT_REWARD);
        // Called, and posted: paid.
        assertEq(_earned(1, 6), _standbyReward(6));
    }

    function test_readyPool_aSignatureFaultWithAnEmptyPoolCallsAnotherStandby() public {
        _deployWithPool(0);
        _passDeadline();
        _postNoncesOf("heartbeat", SEAT_SET);
        _passDeadline();
        _postPartialsOf("heartbeat", SEAT_SET ^ (1 << 2));
        _passDeadline();

        // Nobody stands ready, so the repeated phase calls one standby beside the seats left.
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 2);
        assertEq(state.members, 0x3b);
        assertEq(state.nonces, 0);
        assertEq(state.called, 0x3f);

        _postNoncesOf("heartbeatWithout2", 0x1b);
        _postNonces("heartbeat", 5);
        _passDeadline();
        assertEq(_state().members, 0x3b);

        _complete("heartbeatWithout2", 0x3b);
        assertEq(_earned(1, 2), 0);
        assertEq(_earned(1, 5), SEAT_REWARD);
        // The standby after it was never called: paid as a standby.
        assertEq(_earned(1, 6), _standbyReward(6));
    }

    // -------------------- Standbys outside the pool --------------------

    function test_standbys_eachShortPhaseCallsTheBestRankNeverCalled() public {
        _deployWithPool(0);
        _passDeadline();
        // A standby posts nothing until it is called. One seat misses its nonces.
        bytes32 nonces = _blob(_nonces("heartbeat", 6));
        vm.prank(minerOf[1][6]);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotExpected.selector, 6));
        ceremony.postNonces(1, 1, 6, nonces);
        _postNoncesOf("heartbeat", SEAT_SET ^ (1 << 3));
        _passDeadline();

        // One seat is missing, so the better rank of the two standbys is called.
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.members, 1 << 5);
        assertEq(state.called, 0x3f);

        // It stays silent and is out, so the next phase of the same round calls the next rank.
        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 1);
        assertEq(state.members, 1 << 6);
        assertEq(state.called, 0x7f);
        assertEq(state.removed, (1 << 3) | (1 << 5));

        _postNonces("heartbeat", 6);
        _passDeadline();
        state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.members, 0x57);
    }

    function test_standbys_theRepeatedRoundCallsOnFromTheRanksAlreadyCalled() public {
        _deployWithPool(0);
        _passDeadline();
        // Seat 3 misses its nonces, and rank 5 is called and takes its place.
        _postNoncesOf("heartbeat", SEAT_SET ^ (1 << 3));
        _passDeadline();
        _postNonces("heartbeat", 5);
        _passDeadline();
        assertEq(_state().members, 0x37);

        // A member withholds its partial signatures, so the repeated round calls the one standby
        // not called yet.
        _postPartialsOf("heartbeatMissing3", 0x37 ^ (1 << 2));
        _passDeadline();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Nonce));
        assertEq(state.round, 2);
        assertEq(state.removed, (1 << 2) | (1 << 3));
        assertEq(state.members, 0x33 | (1 << 6));
        assertEq(state.called, 0x7f);
    }

    function test_standbys_neverCalledArePaidAfterAnOnchainRound() public {
        _deployWithPool(0);
        _passDeadline();
        _postNoncesOf("heartbeat", SEAT_SET);
        _passDeadline();
        // The seats sign on-chain without the standbys, which are never called.
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Signature));
        assertEq(state.called, SEAT_SET);

        // Each standby is paid as in an epoch signed off-chain.
        _complete("heartbeat", SEAT_SET);
        assertEq(_state().round, 1);
        assertEq(_earned(1, 5), _standbyReward(5));
        assertEq(_earned(1, 6), _standbyReward(6));
        (uint256 amount, bool claimed) = ceremony.rewardOf(1, 6);
        assertEq(amount, _standbyReward(6));
        assertTrue(claimed);
    }

    /// @dev Three grades of reward: a seat, a standby in a place of the ready pool, and a standby
    ///      after the pool.
    function test_rewards_payTheSeatsThePoolsPlacesAndTheLaterStandbysEachTheirGrade() public {
        _deployWithPool(1);
        assertEq(ceremony.POOL_REWARD(), POOL_REWARD);
        _aggregateKey("heartbeat");
        _submitFinal("heartbeat");
        _claimAll(1);
        for (uint256 rank = 0; rank < SEATS; rank++) {
            assertEq(_earned(1, rank), SEAT_REWARD);
        }
        assertEq(_earned(1, 5), POOL_REWARD);
        assertEq(_earned(1, 6), STANDBY_REWARD);
    }

    /// @dev A pool set above the standbys is every standby and no more. Each standby is then in a place
    ///      of the pool and earns its grade, also for a setting that with the seats comes to as many
    ///      places as a word has bits.
    function test_rewards_aPoolSetAboveTheStandbysPaysEachStandbyThePoolsGrade() public {
        _deployWithPool(256 - SEATS);
        assertEq(ceremony.READY_POOL(), STANDBYS);
        _aggregateKey("heartbeat");
        _submitFinal("heartbeat");
        _claimAll(1);
        assertEq(_earned(1, 5), POOL_REWARD);
        assertEq(_earned(1, 6), POOL_REWARD);
    }

    function test_standbys_arePaidInAnEpochSignedOffchain() public {
        _deployWithPool(0);
        _aggregateKey("heartbeat");
        _submitFinal("heartbeat");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
        _claimAll(1);
        assertEq(_earned(1, 5), _standbyReward(5));
        assertEq(_earned(1, 6), _standbyReward(6));
    }
}
