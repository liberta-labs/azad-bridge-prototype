// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {stdJson} from "forge-std/StdJson.sol";
import {Vm} from "forge-std/Vm.sol";
import {Selection} from "../../src/Selection.sol";
import {StubEmitter} from "../../src/StubEmitter.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";
import {PuzzleLib} from "../../src/libraries/PuzzleLib.sol";
import {noOperatorList} from "../utils/HandRegister.sol";
import {BlockHeaders} from "../utils/BlockHeaders.sol";
import {CeremonyFixture} from "../utils/CeremonyFixture.sol";
import {SelectionBook} from "../utils/SelectionBook.sol";

/// @dev The ceremony with seats drawn from credit (SPEC.md section 8, settled). The signing
///      fixture's keys of epoch 2 sign here for whichever epoch draws the credits that carry them:
///      a ranking is mined so that the draw after it puts the fixture's key r at place r when every
///      credit of that ranking, and no other, checks in. Other rankings carry keys of their own, which
///      sign nothing.
contract CeremonyCreditTest is CeremonyFixture, SelectionBook {
    using stdJson for string;

    uint16 internal constant DISTANCE = 5;
    /// @dev So many that a draw's picks land on every one of the few credits live here.
    uint16 internal constant PICKS = 120;
    uint64 internal constant CHECK_IN_WINDOW = 60;

    uint32 internal creditWindow;
    /// @dev The places of each ranking.
    uint16 internal ranked;
    /// @dev Whether the fixture's key goes into every position of a place's list, as a miner that
    ///      reuses one key would register it.
    bool internal reuseKeys;
    /// @dev The address every solution is mined for; zero for each miner's own.
    address internal minedFor;

    function setUp() public {
        creditWindow = 2;
        ranked = SEATS + STANDBYS;
        _deploy();
    }

    function _book() internal view override returns (ISelection) {
        return selection;
    }

    /// @dev Each place's key for its epoch, with its path, as its check-in showed it.
    function _keys(uint64 epoch, uint16[] memory ranks) internal view override returns (ISelection.Key[] memory keys) {
        uint256 places = selection.drawnCredits(epoch).length;
        keys = new ISelection.Key[](ranks.length);
        for (uint256 i = 0; i < ranks.length; i++) {
            if (ranks[i] < places) keys[i] = _drawnKeyAt(epoch, ranks[i]);
        }
    }

    /// @dev Selection itself, in place of the fixture's stand-in.
    function _deploySelection(address at) internal override returns (ISelection) {
        return new Selection(
            at,
            ISelection.Params({
                minEpochTime: MIN_EPOCH_TIME,
                fillGoal: 360,
                lateFillTick: TICK,
                revealWindow: REVEAL_WINDOW,
                powerWindow: 50,
                maxStepBps: 1000,
                initialDifficulty: 2,
                creditWindow: creditWindow,
                seedDistance: DISTANCE,
                signerPicks: PICKS,
                checkInWindow: CHECK_IN_WINDOW,
                ringEpochs: creditWindow + 3,
                rankedPlaces: ranked
            }),
            noOperatorList()
        );
    }

    /// @dev Redeploys with a window of one epoch, so deposits are taken from epoch 2.
    function _deployWindowOne() internal {
        creditWindow = 1;
        _deploy();
    }

    // -------------------- mining credit --------------------

    /// @dev The miner of place `place` of ranking `epoch`.
    function _miner(uint64 epoch, uint256 place) internal pure returns (address) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(0xC4ED00000 + uint256(epoch) * 0x100 + place));
    }

    /// @dev The address `miner` mines its solutions for.
    function _payoutOf(address miner) internal view returns (address) {
        return minedFor == address(0) ? miner : minedFor;
    }

    /// @dev Fills the ranking being mined with one solution from each of `ranked` miners, each
    ///      with a list of keys of its own. With `random` not zero, the key of place p's list for
    ///      the draw of `drawEpoch` is the fixture's key of epoch 2 that its credit's place in that
    ///      draw gives, when the draw is seeded from `random` and this ranking's credits alone check in.
    function _mineCredit(bytes32 random, uint64 drawEpoch) internal {
        uint64 epoch = selection.miningEpoch();
        vm.roll(vm.getBlockNumber() + 1);
        if (selection.epochInfo(epoch).seed == 0) selection.fixSeed();
        bytes32 seed = selection.epochInfo(epoch).seed;
        uint256 target = selection.target(epoch);
        uint256[] memory nonce = new uint256[](ranked);
        bytes32[] memory hash = new bytes32[](ranked);
        address[] memory who = new address[](ranked);
        for (uint256 i = 0; i < ranked; i++) {
            who[i] = _miner(epoch, i);
            // Each miner searches a range of its own, so two that mine for one address never find
            // the same solution.
            nonce[i] = i << 64;
            address payout = _payoutOf(who[i]);
            while (uint256(hash[i] = PuzzleLib.solutionHash(seed, epoch, payout, nonce[i])) >= target) nonce[i]++;
        }
        for (uint256 i = 0; i < ranked; i++) {
            for (uint256 j = i + 1; j < ranked; j++) {
                if (hash[j] < hash[i]) {
                    (hash[i], hash[j]) = (hash[j], hash[i]);
                    (who[i], who[j]) = (who[j], who[i]);
                    (nonce[i], nonce[j]) = (nonce[j], nonce[i]);
                }
            }
        }
        for (uint256 i = 0; i < ranked; i++) {
            bytes32 claimHash = PuzzleLib.claimHash(epoch, nonce[i], _payoutOf(who[i]), who[i]);
            _sendClaim(epoch, claimHash);
            _noteClaim(epoch, claimHash);
        }
        vm.roll(vm.getBlockNumber() + 1);
        uint64[] memory picked;
        if (random != 0) picked = _picksWith(DrawLib.seed(random, drawEpoch, address(selection)), drawEpoch);
        for (uint256 place = 0; place < ranked; place++) {
            bytes32 keyRoot = random == 0
                ? _keyList(who[place], creditWindow)
                : _fixtureList(who[place], drawEpoch - epoch - 1, _drawRank(picked, epoch, place));
            address payout = _payoutOf(who[place]);
            uint32 number = _numberOf(epoch, nonce[place], payout, who[place]);
            vm.prank(who[place]);
            _sendReveal(epoch, nonce[place], payout, keyRoot, number, false);
            _noteEntry(epoch, nonce[place], payout, who[place], keyRoot);
        }
    }

    /// @dev The place the credit of place `place` of ranking `epoch` takes in a draw whose picks landed on
    ///      `picked`, when every credit of the ranking checks in and no other does.
    function _drawRank(uint64[] memory picked, uint64 epoch, uint256 place) internal view returns (uint256 rank) {
        uint256 pick = _firstPick(picked, DrawLib.credit(epoch, place));
        require(pick != NOT_PICKED, "the draw lands on every credit of the ranking");
        for (uint256 other = 0; other < ranked; other++) {
            if (_firstPick(picked, DrawLib.credit(epoch, other)) < pick) rank++;
        }
    }

    /// @dev A list of `miner`'s with the fixture's key of `rank` at `position`, or at every position
    ///      where `reuseKeys` says so.
    function _fixtureList(address miner, uint256 position, uint256 rank) internal returns (bytes32) {
        (uint8 prefix, bytes32 x) = _fixtureKey(rank);
        if (reuseKeys) return _repeatedKeyList(miner, creditWindow, prefix, x);
        return _keyList(miner, creditWindow, position, prefix, x);
    }

    function _fixtureKey(uint256 rank) internal view returns (uint8 prefix, bytes32 x) {
        bytes memory key = json.readBytes(string.concat(".keys.epoch2[", vm.toString(rank), "]"));
        prefix = uint8(key[0]);
        assembly ("memory-safe") {
            x := mload(add(key, 0x21))
        }
    }

    // -------------------- the draw --------------------

    /// @dev Stores the current draw's seed from a header with the random value `random`.
    function _seedDraw(bytes32 random) internal {
        uint64 seedBlock = selection.drawInfo(selection.miningEpoch()).seedBlock;
        if (vm.getBlockNumber() <= seedBlock) vm.roll(seedBlock + 1);
        bytes memory header = BlockHeaders.header(seedBlock, random);
        vm.setBlockhash(seedBlock, keccak256(header));
        selection.fixDrawSeed(header);
    }

    /// @dev The owner of each credit of ranking `from` that `places` names, a bitmap over the ranking's
    ///      places, checks in with it in the current draw.
    function _checkInFrom(uint64 from, uint256 places) internal {
        uint64 epoch = selection.miningEpoch();
        for (uint256 place = 0; place < PLACES; place++) {
            if ((places >> place) & 1 == 0) continue;
            require(_checkInCredit(epoch, DrawLib.credit(from, place)), "the draw lands on the credit");
        }
    }

    /// @dev All the places of ranking 1 but the one whose credit comes last in the draw of epoch 2 seeded
    ///      from `random`, as a bitmap.
    function _allButTheLast(bytes32 random) internal view returns (uint256 places) {
        uint64[] memory picked = _picksWith(DrawLib.seed(random, 2, address(selection)), 2);
        for (uint256 place = 0; place < PLACES; place++) {
            if (_drawRank(picked, 1, place) != PLACES - 1) places |= uint256(1) << place;
        }
    }

    /// @dev Waits until the epoch being mined can be finalized, and opens it. Records the entry
    ///      behind each place of the epoch that opens, and who signs for it.
    function _openNext() internal {
        uint64 epoch = selection.miningEpoch();
        uint256 at = selection.revealsCloseAt(epoch);
        ISelection.Draw memory d = selection.drawInfo(epoch);
        if (d.seededAt != 0 && d.seededAt + CHECK_IN_WINDOW > at) at = d.seededAt + CHECK_IN_WINDOW;
        if (vm.getBlockTimestamp() < at) vm.warp(at);
        ceremony.advance();
        ISelection.Entry[] memory drawn = _drawn(epoch);
        for (uint256 rank = 0; rank < drawn.length; rank++) {
            minerOf[epoch].push(drawn[rank].miner);
            entryOf[epoch].push(drawn[rank]);
        }
    }

    /// @dev Starts the protocol and opens epoch 1, which has no draw. Ranking 1's credit carries
    ///      the fixture's keys in the order of draw 2 seeded from `random2`.
    function _openFirstWithCreditFor(bytes32 random2) internal {
        ceremony.start();
        _mineCredit(random2, 2);
        _openNext();
    }

    function _allRanks() internal pure returns (uint16[] memory ranks) {
        ranks = new uint16[](PLACES);
        for (uint256 i = 0; i < PLACES; i++) {
            ranks[i] = _rank(i);
        }
    }

    // -------------------- tests --------------------

    function test_credit_theFirstEpochHasNoDrawAndFailsAsItOpens() public {
        _queue(0);
        ceremony.start();
        _mineCredit(0, 0);
        _openNext();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.members, 0);
        assertEq(state.removed, ALL_RANKS);
        assertEq(state.called, ALL_RANKS);
        // It takes no batch, so the request waits.
        assertEq(state.batchCount, 0);
        assertEq(ceremony.nextRequest(), 0);
        (bool known, uint64 end) = ceremony.epochEnd();
        assertTrue(known);
        assertEq(end, vm.getBlockTimestamp() + 1);
        // Its failure needs no deadline: mining for epoch 2 closes after its minimum time.
        assertEq(selection.miningCutoff(), selection.epochInfo(2).miningOpenedAt + MIN_EPOCH_TIME);
    }

    function test_credit_aDrawnCommitteeSignsWithItsCreditsKeysAndIsPaid() public {
        _deployWindowOne();
        bytes32 random = keccak256("draw 2");
        _openFirstWithCreditFor(random);
        _seedDraw(random);
        _checkInFrom(1, ALL_RANKS);
        _queue(0);
        _queue(1);
        _mineCredit(0, 0);
        _openNext();
        // The places are draw 2's, and each holds the fixture's key of its rank.
        ICeremony.State memory state = _state();
        assertEq(state.batchCount, 2);
        assertEq(state.members, SEAT_SET);
        assertEq(state.removed, 0);
        for (uint256 rank = 0; rank < PLACES; rank++) {
            (uint8 prefix, bytes32 x) = _fixtureKey(rank);
            ISelection.Key memory key = _drawnKeyAt(2, rank);
            assertEq(key.x, x);
            assertEq(key.prefix, prefix);
        }
        _submitFinal("carriedBatch");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
        // Pay goes to the places drawn: each to the miner behind its credit.
        uint16[] memory ranks = _allRanks();
        ceremony.claimRewards(2, _setOf(ranks));
        for (uint256 rank = 0; rank < PLACES; rank++) {
            assertEq(emitter.earned(minerOf[2][rank]), rank < SEATS ? SEAT_REWARD : _standbyReward(rank));
        }
    }

    /// @dev A solution may be mined for any address, a pool's for one. The miner that claimed and
    ///      revealed it signs for its places and takes the whole of their reward. The address it was
    ///      mined for can sign for none of them and is paid nothing.
    function test_credit_aPlaceMinedForAnotherAddressIsItsMinersToSignForAndBePaidFor() public {
        address pool = address(0x9001);
        minedFor = pool;
        _deployWindowOne();
        bytes32 random = keccak256("draw 2");
        _openFirstWithCreditFor(random);
        _seedDraw(random);
        _checkInFrom(1, ALL_RANKS);
        _queue(0);
        _queue(1);
        _mineCredit(0, 0);
        _openNext();
        _passDeadline();

        uint16 round = _state().round;
        bytes32 nonces = _blob(_nonces("carriedBatch", 0));
        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotSigner.selector, pool));
        ceremony.postNonces(2, round, 0, nonces);

        // Each miner signs from the address that claimed its solution.
        _postNoncesOf("carriedBatch", ALL_RANKS);
        _passDeadline();
        _postPartialsOf("carriedBatch", SEAT_SET);
        _submitFinal("carriedBatch");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));

        uint16[] memory ranks = _allRanks();
        vm.expectEmit(address(emitter));
        emit StubEmitter.Rewarded(minerOf[2][0], SEAT_REWARD);
        vm.expectEmit(address(ceremony));
        emit ICeremony.RewardPaid(2, 0, minerOf[2][0], SEAT_REWARD);
        ceremony.claimRewards(2, _setOf(ranks));
        uint256 total;
        for (uint256 rank = 0; rank < PLACES; rank++) {
            uint256 reward = rank < SEATS ? SEAT_REWARD : _standbyReward(rank);
            assertEq(emitter.earned(minerOf[2][rank]), reward);
            total += reward;
        }
        assertEq(emitter.earned(pool), 0);
        assertEq(emitter.totalSupply(), total);
    }

    /// @dev Rankings of fewer places than the seats. At the chain's start the draw from one
    ///      ranking has fewer credits than the seats, so its epoch fails as it opens and takes no
    ///      batch; the draw after it has two rankings' credit, which fills every seat, and opens.
    function test_credit_rankingsSmallerThanTheSeatsFillThemOnceTwoAreLive() public {
        ranked = 3;
        _deploy();
        ceremony.start();
        _mineCredit(0, 0);
        _openNext();
        _seedDraw(keccak256("draw 2"));
        _checkInFrom(1, 0x07);
        _queue(0);
        _mineCredit(0, 0);
        _openNext();
        ICeremony.State memory state = _state();
        assertEq(_drawn(2).length, 3);
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.removed, ALL_RANKS & ~uint256(0x07));
        assertEq(state.batchCount, 0);

        _seedDraw(keccak256("draw 3"));
        _checkInFrom(1, 0x07);
        _checkInFrom(2, 0x07);
        _mineCredit(0, 0);
        _openNext();
        state = _state();
        assertEq(_drawn(3).length, 6);
        assertEq(uint8(state.status), uint8(ICeremony.Status.Offchain));
        assertEq(state.members, SEAT_SET);
        // The place the credit could not fill is never called and earns nothing. Epoch 3 is past
        // the window, so the request waiting since epoch 2 is in its batch.
        assertEq(state.removed, ALL_RANKS & ~uint256(0x3f));
        assertEq(state.batchCount, 1);
    }

    function test_credit_noDepositsInTheFirstWindow() public {
        bytes32 random = keccak256("draw 2");
        _openFirstWithCreditFor(random);
        _seedDraw(random);
        _checkInFrom(1, ALL_RANKS);
        _queue(0);
        _mineCredit(0, 0);
        _openNext();
        // Epoch 2 is within the window of 2 epochs: it signs the heartbeat, and the request waits.
        ICeremony.State memory state = _state();
        assertEq(state.batchCount, 0);
        assertEq(ceremony.nextRequest(), 0);
        _submitFinal("secondHeartbeat");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
    }

    function test_credit_aShortDrawFailsAsItOpensAndTakesNoBatch() public {
        _deployWindowOne();
        bytes32 random = keccak256("draw 2");
        _openFirstWithCreditFor(random);
        _seedDraw(random);
        // Four credits check in, one fewer than the seats.
        _checkInFrom(1, 0x0f);
        _queue(0);
        _mineCredit(0, 0);
        _openNext();
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Failed));
        assertEq(state.removed, ALL_RANKS & ~uint256(0x0f));
        assertEq(state.batchCount, 0);
        assertEq(ceremony.nextRequest(), 0);
    }

    /// @dev A draw with room for every seat but not every standby: the empty place is never
    ///      called and earns nothing, and the standby before it is paid as usual.
    function test_credit_anEmptyStandbyPlaceIsNeverCalledOrPaid() public {
        _deployWindowOne();
        bytes32 random = keccak256("draw 2");
        _openFirstWithCreditFor(random);
        _seedDraw(random);
        _checkInFrom(1, _allButTheLast(random));
        _mineCredit(0, 0);
        _openNext();
        ICeremony.State memory state = _state();
        uint256 last = uint256(1) << (PLACES - 1);
        assertEq(state.removed, last);
        assertEq(state.called, last);
        assertEq(state.members, SEAT_SET);
        _submitFinal("secondHeartbeat");
        (uint256 amount,) = ceremony.rewardOf(2, _rank(PLACES - 1));
        assertEq(amount, 0);
        (amount,) = ceremony.rewardOf(2, _rank(PLACES - 2));
        assertEq(amount, _standbyReward(_rank(PLACES - 2)));
    }

    /// @dev Without a ready pool the on-chain round asks the seats alone. The standby it never
    ///      calls is paid as in an epoch signed off-chain, and the place no credit holds earns
    ///      nothing.
    function test_credit_aStandbyNeverCalledIsPaidAfterAnOnchainRound() public {
        readyPool = 0;
        _deployWindowOne();
        bytes32 random = keccak256("draw 2");
        _openFirstWithCreditFor(random);
        _seedDraw(random);
        _checkInFrom(1, _allButTheLast(random));
        _mineCredit(0, 0);
        _openNext();

        _passDeadline();
        _postNoncesOf("secondHeartbeat", SEAT_SET);
        _passDeadline();
        _postPartialsOf("secondHeartbeat", SEAT_SET);
        _aggregateKey("secondHeartbeat");
        _submitFinal("secondHeartbeat");
        ICeremony.State memory state = _state();
        assertEq(uint8(state.status), uint8(ICeremony.Status.Complete));
        assertEq(state.round, 1);
        uint256 last = uint256(1) << (PLACES - 1);
        assertEq(state.called, SEAT_SET | last);
        assertEq(state.removed, last);
        (uint256 amount,) = ceremony.rewardOf(2, _rank(PLACES - 2));
        assertEq(amount, _standbyReward(_rank(PLACES - 2)));
        (amount,) = ceremony.rewardOf(2, _rank(PLACES - 1));
        assertEq(amount, 0);
    }

    /// @dev Rule 5 and SPEC.md section 8: a fault costs the epoch's reward and the credit that held
    ///      the place. The credit is cancelled when the next epoch opens, and its place in that
    ///      epoch's draw goes to the next pick.
    function test_credit_aFaultCancelsTheCreditThatWonThePlace() public {
        bytes32 random = keccak256("draw 2");
        _openFirstWithCreditFor(random);
        _seedDraw(random);
        _checkInFrom(1, ALL_RANKS);
        _mineCredit(0, 0);
        _openNext();
        uint64 faulted = selection.drawnCredits(2)[3];

        // Ranking 1's credits check in for draw 3 again, the faulted one with them.
        _seedDraw(keccak256("draw 3"));
        _checkInFrom(1, ALL_RANKS);
        uint64[] memory draw3 = selection.drawnCredits(3);
        assertEq(draw3.length, PLACES);
        assertLt(_placeIn(3, faulted), PLACES - 1);

        // Epoch 2's on-chain round: rank 3 posts no nonce and is removed, and the rest sign.
        _passDeadline();
        for (uint256 rank = 0; rank < PLACES; rank++) {
            if (rank != 3) _postNonces("secondHeartbeat", rank);
        }
        _passDeadline();
        assertEq(_state().removed, uint256(1) << 3);
        _postPartialsOf("secondHeartbeatMissing3", 0x37);
        _aggregateKey("secondHeartbeatMissing3");
        _submitFinal("secondHeartbeatMissing3");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));
        (uint256 amount,) = ceremony.rewardOf(2, 3);
        assertEq(amount, 0);

        _mineCredit(0, 0);
        _openNext();
        assertTrue(selection.creditCancelled(faulted));
        for (uint256 rank = 0; rank < PLACES; rank++) {
            if (rank != 3) assertFalse(selection.creditCancelled(selection.drawnCredits(2)[rank]));
        }
        _assertOpenedWithout(3, draw3, faulted);
    }

    /// @dev Epoch `epoch` opened with the places of `draw`, as they were before the opening, but for that
    ///      of `credit`: those after it moved up, and the last is empty.
    function _assertOpenedWithout(uint64 epoch, uint64[] memory draw, uint64 credit) internal view {
        uint64[] memory left = selection.drawnCredits(epoch);
        assertEq(left.length, PLACES - 1);
        uint256 next;
        for (uint256 rank = 0; rank < draw.length; rank++) {
            if (draw[rank] != credit) assertEq(left[next++], draw[rank]);
        }
        assertEq(next, PLACES - 1);
        ICeremony.State memory state = ceremony.stateOf(epoch);
        uint256 last = uint256(1) << (PLACES - 1);
        assertEq(state.removed, last);
        assertEq(state.called, last);
        assertEq(state.members, SEAT_SET);
    }

    /// @dev Deploys with a window of `window` draws and fails epoch 2 in its finish window, where
    ///      rank 1's partial signature is bad and nobody accused it. Epoch 3 then opens, its places
    ///      from ranking 2's credit, and the proof can still land: the finish window is longer than
    ///      the reveals take to close. Returns what the proof takes.
    function _failSecondEpochAndOpenTheNext(uint32 window)
        internal
        returns (ICeremony.PartialAccusation memory accusation, ICeremony.CommitteeKeys memory committee)
    {
        creditWindow = window;
        finishTime = 600;
        _deploy();
        bytes32 random = keccak256("draw 2");
        _openFirstWithCreditFor(random);
        _seedDraw(random);
        _checkInFrom(1, ALL_RANKS);
        _mineCredit(0, 0);
        _openNext();
        _seedDraw(keccak256("draw 3"));
        _checkInFrom(2, ALL_RANKS);

        _passDeadline();
        _postNoncesOf("secondHeartbeat", ALL_RANKS);
        _passDeadline();
        bytes memory bad = _partials("secondHeartbeat", 1);
        bad[31] ^= 0x01;
        _postPartials(1, bad);
        _postPartialsOf("secondHeartbeat", SEAT_SET ^ (1 << 1));
        _passDeadline();
        _passDeadline();
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Failed));
        uint64 failedAt = _state().phaseEnd;
        accusation = _accusation(SEAT_SET, _sameRound("secondHeartbeat"), 1, 0, bad, 0);
        committee = _committee(2, _sortedRanks("secondHeartbeat"), _hints("secondHeartbeat"));

        _mineCredit(0, 0);
        _openNext();
        assertEq(ceremony.ceremonyEpoch(), 3);
        assertLe(vm.getBlockTimestamp(), failedAt + finishTime);
    }

    /// @dev A credit drawn for the last time in the failed epoch is as old as any behind a
    ///      committee. Its ranking keeps its storage through the next epoch, whose own ranking for
    ///      the epoch after is mined meanwhile, so the committee's key can still be aggregated and
    ///      the fault proven.
    function test_credit_theOldestCreditsFaultCanBeProvenAfterTheNextOpening() public {
        (ICeremony.PartialAccusation memory accusation, ICeremony.CommitteeKeys memory committee) =
            _failSecondEpochAndOpenTheNext(1);
        assertEq(selection.RING_EPOCHS(), 4);
        _mineCredit(0, 0);
        ceremony.aggregateKey(2, committee);
        ceremony.accusePartialSignature(2, accusation);
        assertEq(ceremony.stateOf(2).removed, 1 << 1);
    }

    /// @dev A member's bad partial signature that nobody accused until the epoch had failed and the
    ///      next had opened still costs it its credit, at the opening after that one. The credit
    ///      held a place in that epoch's draw, and leaves it.
    function test_credit_aFaultProvenAfterTheNextOpeningIsCancelledAtTheOneAfter() public {
        // A window of three draws, so a credit drawn in epoch 2 is still live in epoch 4's.
        (ICeremony.PartialAccusation memory accusation, ICeremony.CommitteeKeys memory committee) =
            _failSecondEpochAndOpenTheNext(3);
        uint64 faulted = selection.drawnCredits(2)[1];
        assertFalse(selection.creditCancelled(faulted));
        _seedDraw(keccak256("draw 4"));
        _checkInFrom(1, ALL_RANKS);
        uint64[] memory draw4 = selection.drawnCredits(4);
        assertEq(draw4.length, PLACES);
        assertLt(_placeIn(4, faulted), PLACES - 1);

        ceremony.aggregateKey(2, committee);
        ceremony.accusePartialSignature(2, accusation);

        // Nobody signs epoch 3, so it fails at its first nonce deadline.
        _passDeadline();
        _passDeadline();
        _mineCredit(0, 0);
        (uint64 from, uint256 place) = DrawLib.parts(faulted);
        vm.expectEmit(address(selection));
        // forge-lint: disable-next-line(unsafe-typecast)
        emit ISelection.CreditCancelled(from, uint16(place));
        _openNext();
        assertTrue(selection.creditCancelled(faulted));
        for (uint256 rank = 0; rank < PLACES; rank++) {
            if (rank != 1) assertFalse(selection.creditCancelled(selection.drawnCredits(2)[rank]));
        }
        _assertOpenedWithout(4, draw4, faulted);
    }

    /// @dev Each place signs with its credit's key for the epoch, so two epochs' committees share a
    ///      key only where every member registered one key for both draws. The contract refuses the
    ///      second such committee its completion.
    function test_credit_aCommitteeKeyThatCompletedAnEpochCompletesNoOther() public {
        reuseKeys = true;
        // Ranking 2's credit carries the fixture's keys in the order of draw 3, at every position
        // of its lists. Nobody checks in for epoch 2's draw, so epoch 2 has no committee.
        bytes32 random3 = keccak256("draw 3");
        ceremony.start();
        _mineCredit(0, 0);
        _openNext();
        _seedDraw(keccak256("draw 2"));
        _mineCredit(random3, 3);
        _openNext();
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Failed));

        // Epoch 3, past the first window, signs requests 0 and 1.
        _seedDraw(random3);
        _checkInFrom(2, ALL_RANKS);
        _queue(0);
        _queue(1);
        _mineCredit(0, 0);
        _openNext();
        assertEq(_state().batchCount, 2);
        _submitFinal("carriedBatch");
        assertEq(uint8(_state().status), uint8(ICeremony.Status.Complete));

        // Only the five credits that sat in epoch 3 check in for draw 4, so they are its committee again.
        _seedDraw(keccak256("draw 4"));
        _checkInFrom(2, _seatCreditsOf(3));
        _queue(1);
        _queue(0);
        _mineCredit(0, 0);
        _openNext();
        ICeremony.State memory state = _state();
        assertEq(state.batchCount, 2);
        assertEq(state.members, SEAT_SET);

        // The same key, in the order the contract takes it.
        uint16[] memory sorted = _sortedRanks("carriedBatch");
        uint256 taken = 0;
        for (uint256 i = 0; i < sorted.length; i++) {
            sorted[i] = _rankOfKey(4, _fixtureKeyX(sorted[i]), taken);
            taken |= uint256(1) << sorted[i];
        }
        bytes memory items = _finalItems("carriedBatch");
        assertEq(checks.firstInvalidFinal(_outputKey("carriedBatch"), items), items.length / 128);
        ICeremony.CommitteeKeys memory committee = _committee(4, sorted, _hints("carriedBatch"));
        vm.expectRevert(ICeremony.Ceremony__KeySignedBefore.selector);
        ceremony.submitFinal(4, items, committee);
    }

    // -------------------- helpers --------------------

    /// @dev The places of ranking 2 whose credits held the seats of `epoch`, as a bitmap.
    function _seatCreditsOf(uint64 epoch) internal view returns (uint256 places) {
        uint64[] memory drawn = selection.drawnCredits(epoch);
        for (uint256 rank = 0; rank < SEATS; rank++) {
            (, uint256 place) = DrawLib.parts(drawn[rank]);
            places |= uint256(1) << place;
        }
    }

    function _fixtureKeyX(uint256 rank) internal view returns (bytes32 x) {
        (, x) = _fixtureKey(rank);
    }

    /// @dev The place `credit` holds in the draw of `epoch`.
    function _placeIn(uint64 epoch, uint64 credit) internal view returns (uint256) {
        uint64[] memory drawn = selection.drawnCredits(epoch);
        for (uint256 rank = 0; rank < drawn.length; rank++) {
            if (drawn[rank] == credit) return rank;
        }
        revert("the draw does not hold the credit");
    }

    /// @dev The best place of `epoch` whose key has the x coordinate `x`, outside the places in `taken`.
    function _rankOfKey(uint64 epoch, bytes32 x, uint256 taken) internal view returns (uint16) {
        uint256 places = selection.drawnCredits(epoch).length;
        for (uint256 rank = 0; rank < places; rank++) {
            if ((taken >> rank) & 1 == 0 && _drawnKeyAt(epoch, rank).x == x) return _rank(rank);
        }
        revert("no place of the epoch holds the key");
    }
}
