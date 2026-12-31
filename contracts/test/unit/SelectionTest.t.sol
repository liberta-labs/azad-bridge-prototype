// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {IEpochController} from "../../src/interfaces/IEpochController.sol";
import {IOperatorRegister} from "../../src/interfaces/IOperatorRegister.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {BlockHeaderLib} from "../../src/libraries/BlockHeaderLib.sol";
import {Selection} from "../../src/Selection.sol";
import {HandRegister, noOperatorList} from "../utils/HandRegister.sol";
import {HistoryStandIn} from "../utils/HistoryStandIn.sol";
import {SelectionBook} from "../utils/SelectionBook.sol";

/// @dev Selection with a look into what it stores of its entries: the word under a number, the
///      number that holds a place of either list, where a prefix would go on either list, and the
///      prefix it makes of a hash.
contract PooledSelection is Selection {
    constructor(Params memory params, OperatorParams memory operators) Selection(msg.sender, params, operators) {}

    /// @dev The word stored under `number` for `epoch`, whether an entry holds it or not.
    function wordUnder(uint64 epoch, uint256 number) external view returns (bytes32) {
        return _words[_slotOf(epoch)][number];
    }

    /// @dev The number under which the entry at `place` of the ranking has its word, or the one at
    ///      `place` of the operator list when `operators` is true.
    function numberAt(uint64 epoch, bool operators, uint256 place) external view returns (uint256) {
        // The low 16 bits of an operator's place are its entry's number.
        // forge-lint: disable-next-line(unsafe-typecast)
        return operators ? uint16(_operatorPlaces(epoch)[place]) : _order[_slotOf(epoch)][place];
    }

    /// @dev Where a solution whose prefix is `wanted` belongs on the ranking, or on the operator list
    ///      when `operators` is true, and whether an entry there holds it already.
    function positionOf(uint64 epoch, bool operators, uint256 wanted) external view returns (uint256, bool) {
        uint256 slot = _slotOf(epoch);
        if (operators) return _operatorPosition(_words[slot], _operatorPlaces(epoch), wanted);
        return _position(_words[slot], _order[slot], _epochs[slot].ranked, wanted);
    }

    function prefixFor(bytes32 solutionHash, bool forSigners, uint8 shift) external pure returns (uint256) {
        return _prefixOf(solutionHash, forSigners, shift);
    }
}

/// @dev The test contract is the controller: it starts and advances epochs, and Selection asks it
///      when the epoch being signed ends. Mining is done in the test itself, at a difficulty low
///      enough that a solution takes a handful of hashes. A miner claims each solution and reveals
///      it a block later, and mines it for its own address unless a test says otherwise. Credit
///      counts for one draw, and nobody checks in for the draws here: each is left until its seed
///      block's header can no longer be proven, which voids it.
contract SelectionTest is Test, IEpochController, SelectionBook {
    Selection internal selection;

    /// @dev What `epochEnd` answers. Unknown until a test says when the epoch ends.
    bool internal endKnown;
    uint64 internal endAt;

    uint16 internal constant SEATS = 5;
    uint16 internal constant STANDBYS = 2;
    uint256 internal constant PLACES = 7;
    uint16 internal constant OPERATOR_PLACES = 3;
    /// @dev An operator list that takes two of the contract's words, of five places each.
    uint16 internal constant LONG_LIST = 7;
    /// @dev The most places Selection's lists take.
    uint16 internal constant MAX_PLACES = 512;
    uint64 internal constant MIN_EPOCH_TIME = 600;
    uint64 internal constant FILL_GOAL = 360;
    uint64 internal constant TICK = 36;
    uint64 internal constant REVEAL_WINDOW = 120;

    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA201);
    /// @dev A pool's address, which its members mine for.
    address internal constant POOL = address(0x9001);

    mapping(address => uint256) internal nextNonce;
    /// @dev The operators of a selection with an operator list.
    HandRegister internal register;

    function setUp() public {
        selection = _deploy(4);
    }

    function _book() internal view override returns (ISelection) {
        return selection;
    }

    // -------------------- the controller's answer --------------------

    function epochEnd() external view returns (bool known, uint64 end) {
        return (endKnown, endAt);
    }

    /// @dev Makes the epoch being signed end at `end`.
    function _endEpochAt(uint64 end) internal {
        endKnown = true;
        endAt = end;
    }

    // -------------------- helpers --------------------

    function _params(uint256 initialDifficulty, uint16 powerWindow) internal pure returns (ISelection.Params memory) {
        return ISelection.Params({
            minEpochTime: MIN_EPOCH_TIME,
            fillGoal: FILL_GOAL,
            lateFillTick: TICK,
            revealWindow: REVEAL_WINDOW,
            powerWindow: powerWindow,
            maxStepBps: 1000,
            initialDifficulty: initialDifficulty,
            creditWindow: 1,
            seedDistance: 2,
            signerPicks: 120,
            checkInWindow: 60,
            ringEpochs: 4,
            rankedPlaces: SEATS + STANDBYS
        });
    }

    function _deploy(uint256 initialDifficulty) internal returns (Selection) {
        return _deploy(initialDifficulty, 50);
    }

    function _deploy(uint256 initialDifficulty, uint16 powerWindow) internal returns (Selection) {
        return new Selection(address(this), _params(initialDifficulty, powerWindow), noOperatorList());
    }

    /// @dev A selection with an operator list of OPERATOR_PLACES places, where Alice, Bob and Carol
    ///      are registered operators.
    function _deployWithOperators(uint256 initialDifficulty, uint256 operatorDifficulty) internal returns (Selection) {
        register = new HandRegister();
        register.add(ALICE, bytes32(uint256(1)));
        register.add(BOB, bytes32(uint256(2)));
        register.add(CAROL, bytes32(uint256(3)));
        return new Selection(
            address(this),
            _params(initialDifficulty, 50),
            ISelection.OperatorParams({
                register: register, places: OPERATOR_PLACES, initialDifficulty: operatorDifficulty
            })
        );
    }

    /// @dev The seed a miner works with: the fixed one, or before that the one it computes itself
    ///      from the hash of the seed block.
    function _seed(uint64 epoch) internal view returns (bytes32) {
        ISelection.Epoch memory e = selection.epochInfo(epoch);
        if (e.seed != bytes32(0)) return e.seed;
        return _seedFrom(e.seedBlock, epoch);
    }

    function _seedFrom(uint64 seedBlock, uint64 epoch) internal view returns (bytes32) {
        return keccak256(abi.encode(blockhash(seedBlock), epoch, address(selection)));
    }

    /// @dev The puzzle hash of a nonce mined for `payout`.
    function _hash(address payout, uint64 epoch, uint256 nonce) internal view returns (bytes32) {
        return keccak256(abi.encode(_seed(epoch), epoch, payout, nonce));
    }

    /// @dev The claim hash with which `miner` claims a solution mined for `payout`.
    function _claimHash(uint64 epoch, uint256 nonce, address payout, address miner) internal pure returns (bytes32) {
        return keccak256(abi.encode(epoch, nonce, payout, miner));
    }

    /// @dev The first nonce at or after `from` that solves the puzzle for `payout`.
    function _mine(address payout, uint64 epoch, uint256 from) internal view returns (uint256 nonce) {
        bytes32 seed = _seed(epoch);
        uint256 target = selection.target(epoch);
        for (nonce = from;; nonce++) {
            if (uint256(keccak256(abi.encode(seed, epoch, payout, nonce))) < target) return nonce;
        }
    }

    /// @dev Claims, as `miner`, a solution mined for `payout`, and moves to the next block, where
    ///      the solution can be revealed.
    function _claim(address miner, uint64 epoch, uint256 nonce, address payout) internal {
        vm.prank(miner);
        _sendClaim(epoch, _claimHash(epoch, nonce, payout, miner));
        _noteClaim(epoch, _claimHash(epoch, nonce, payout, miner));
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev Reveals, as `miner`, a claimed solution mined for `payout`, with a fresh signing key.
    function _reveal(address miner, uint64 epoch, uint256 nonce, address payout) internal {
        bytes32 root = _newKeyRoot(miner);
        uint32 number = _numberOf(epoch, nonce, payout, miner);
        vm.prank(miner);
        _sendReveal(epoch, nonce, payout, root, number, false);
        _noteEntry(epoch, nonce, payout, miner, root);
    }

    /// @dev The same as `_reveal`, standing for an operator place.
    function _revealAsOperator(address miner, uint64 epoch, uint256 nonce, address payout) internal {
        bytes32 root = _newKeyRoot(miner);
        uint32 number = _numberOf(epoch, nonce, payout, miner);
        vm.prank(miner);
        _sendReveal(epoch, nonce, payout, root, number, true);
        _noteEntry(epoch, nonce, payout, miner, root);
    }

    /// @dev Claims a solution `miner` mined for its own address, and reveals it a block later.
    function _claimAndReveal(address miner, uint64 epoch, uint256 nonce) internal {
        _claim(miner, epoch, nonce, miner);
        _reveal(miner, epoch, nonce, miner);
    }

    /// @dev The same as `_claimAndReveal`, standing for an operator place.
    function _claimAndStand(address miner, uint64 epoch, uint256 nonce) internal {
        _claim(miner, epoch, nonce, miner);
        _revealAsOperator(miner, epoch, nonce, miner);
    }

    /// @dev Mines, claims and reveals `miner`'s next solution, into a ranking that is not full.
    function _revealNext(address miner, uint64 epoch) internal returns (bytes32 solutionHash) {
        uint256 nonce = _mine(miner, epoch, nextNonce[miner]);
        nextNonce[miner] = nonce + 1;
        solutionHash = _hash(miner, epoch, nonce);
        _claimAndReveal(miner, epoch, nonce);
    }

    /// @dev `miner`'s next nonce whose solution beats the worst one ranked in epoch 1.
    function _mineBetter(address miner) internal returns (uint256 nonce) {
        ISelection.Entry[] memory ranked = _ranking(1);
        bytes32 worst = ranked[ranked.length - 1].solutionHash;
        for (nonce = nextNonce[miner];; nonce++) {
            nonce = _mine(miner, 1, nonce);
            if (_hash(miner, 1, nonce) < worst) break;
        }
        nextNonce[miner] = nonce + 1;
    }

    /// @dev Claims and reveals `miner`'s next solution that beats the worst one ranked in epoch 1.
    function _revealBetter(address miner) internal {
        _claimAndReveal(miner, 1, _mineBetter(miner));
    }

    /// @dev The first nonce at or after `from` whose hash for `payout` is under the operators'
    ///      target, and under the signers' target too exactly when `underBoth` says so.
    function _mineOperator(address payout, uint64 epoch, uint256 from, bool underBoth)
        internal
        view
        returns (uint256 nonce)
    {
        bytes32 seed = _seed(epoch);
        uint256 target = selection.target(epoch);
        uint256 operatorTarget = selection.operatorTarget(epoch);
        for (nonce = from;; nonce++) {
            uint256 solutionHash = uint256(keccak256(abi.encode(seed, epoch, payout, nonce)));
            if (solutionHash < operatorTarget && (solutionHash < target) == underBoth) return nonce;
        }
    }

    /// @dev Mines `miner`'s next solution with `_mineOperator`, claims it, and reveals it standing
    ///      for an operator place.
    function _standNext(address miner, uint64 epoch, bool underBoth) internal returns (bytes32 solutionHash) {
        uint256 nonce = _mineOperator(miner, epoch, nextNonce[miner], underBoth);
        nextNonce[miner] = nonce + 1;
        solutionHash = _hash(miner, epoch, nonce);
        _claimAndStand(miner, epoch, nonce);
    }

    function _fill(uint64 epoch) internal {
        address[3] memory miners = [ALICE, BOB, CAROL];
        for (uint256 i = 0; !selection.isFull(epoch); i++) {
            _revealNext(miners[i % 3], epoch);
        }
    }

    /// @dev Opens mining for epoch 1 and moves to the next block, where its seed can be read.
    function _start() internal {
        selection.start(SEATS, STANDBYS);
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev Finalizes the ranking being mined and moves to the next block, where the seed of the
    ///      epoch after it can be read. Nobody checked in for the epoch's draw, so the chain first
    ///      moves past the reach of its seed block's header, which voids it. The epoch that opens has
    ///      no end yet.
    function _finalize() internal {
        ISelection.Draw memory d = selection.drawInfo(selection.miningEpoch());
        if (d.seedBlock != 0 && d.seededAt == 0 && vm.getBlockNumber() <= uint256(d.seedBlock) + 256) {
            vm.roll(uint256(d.seedBlock) + 257);
        }
        selection.advance(SEATS, STANDBYS, 0, 0);
        endKnown = false;
        endAt = 0;
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev Takes a started selection through one full epoch change.
    function _advance() internal {
        uint64 epoch = selection.miningEpoch();
        if (!endKnown) _endEpochAt(selection.epochInfo(epoch).miningOpenedAt + MIN_EPOCH_TIME);
        _fill(epoch);
        vm.warp(selection.revealsCloseAt(epoch));
        _finalize();
    }

    function _assertSortedAndBelowTarget(uint64 epoch) internal view {
        ISelection.Entry[] memory ranked = _ranking(epoch);
        uint256 target = selection.target(epoch);
        for (uint256 i = 0; i < ranked.length; i++) {
            assertLt(uint256(ranked[i].solutionHash), target);
            if (i > 0) assertLt(uint256(ranked[i - 1].solutionHash), uint256(ranked[i].solutionHash));
        }
    }

    // -------------------- constructor --------------------

    function test_constructor_needsRankedPlacesThatFitAList() public {
        assertEq(selection.RANKED_PLACES(), SEATS + STANDBYS);
        ISelection.OperatorParams memory none = noOperatorList();
        ISelection.Params memory params = _params(4, 50);
        params.rankedPlaces = 0;
        _refuses(params, none);
        params.rankedPlaces = MAX_PLACES + 1;
        _refuses(params, none);
        params.rankedPlaces = MAX_PLACES;
        assertEq(this.build(params, none).RANKED_PLACES(), MAX_PLACES);
    }

    /// @dev The ranking's places are a setting apart from the seats and standbys: it fills, and
    ///      takes only a better solution, at its own number of places.
    function test_ranking_fillsAtItsRankedPlacesApartFromTheSeatsAndStandbys() public {
        ISelection.Params memory params = _params(4, 50);
        params.rankedPlaces = 3;
        selection = new Selection(address(this), params, noOperatorList());
        _start();
        assertEq(selection.epochInfo(1).seats + selection.epochInfo(1).standbys, PLACES);
        _revealNext(ALICE, 1);
        _revealNext(BOB, 1);
        assertFalse(selection.isFull(1));
        _revealNext(CAROL, 1);
        assertTrue(selection.isFull(1));
        assertEq(selection.epochInfo(1).ranked, 3);
        assertEq(_ranking(1).length, 3);
        // A full ranking takes a better solution in place of its worst, and stays at its size.
        _revealBetter(ALICE);
        assertEq(_ranking(1).length, 3);
        _assertSortedAndBelowTarget(1);
    }

    function test_constructor_needsARevealWindow() public {
        assertEq(selection.REVEAL_WINDOW(), REVEAL_WINDOW);
        ISelection.Params memory params = _params(4, 50);
        params.revealWindow = 0;
        _refuses(params, noOperatorList());
    }

    // -------------------- start --------------------

    function test_start_opensMiningForEpochOne() public {
        vm.expectEmit();
        emit ISelection.MiningOpened(1, uint64(vm.getBlockNumber()), 4, SEATS, STANDBYS);
        selection.start(SEATS, STANDBYS);
        assertEq(selection.miningEpoch(), 1);
        ISelection.Epoch memory e = selection.epochInfo(1);
        assertEq(e.seats, SEATS);
        assertEq(e.standbys, STANDBYS);
        assertEq(e.difficulty, 4);
        assertEq(e.miningOpenedAt, vm.getBlockTimestamp());
        assertEq(e.cutoff, 0);
        assertFalse(e.finalized);
        // The seed block is the block mining opened in, and its hash cannot be read yet.
        assertEq(e.seedBlock, vm.getBlockNumber());
        assertEq(e.seed, bytes32(0));
    }

    function test_start_onlyOnceAndOnlyByTheController() public {
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotController.selector, ALICE));
        selection.start(SEATS, STANDBYS);

        _start();
        vm.expectRevert(ISelection.Selection__AlreadyStarted.selector);
        selection.start(SEATS, STANDBYS);
    }

    function test_start_rejectsTooFewSeatsOrTooManyPlaces() public {
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__InvalidPlaces.selector, uint16(1), uint16(2)));
        selection.start(1, 2);
        // Each place takes one of the draw's 120 picks.
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__InvalidPlaces.selector, uint16(90), uint16(31)));
        selection.start(90, 31);
        selection.start(90, 30);
        assertEq(selection.epochInfo(1).standbys, 30);
    }

    // -------------------- seed --------------------

    function test_seed_cannotBeReadInTheBlockMiningOpens() public {
        selection.start(SEATS, STANDBYS);
        uint64 seedBlock = uint64(vm.getBlockNumber());

        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedNotReady.selector, seedBlock));
        selection.fixSeed();
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedNotReady.selector, seedBlock));
        _sendClaim(1, bytes32(uint256(1)));
        _noteClaim(1, bytes32(uint256(1)));
    }

    function test_seed_isFixedByTheFirstClaim() public {
        _start();
        uint64 seedBlock = selection.epochInfo(1).seedBlock;
        assertTrue(blockhash(seedBlock) != bytes32(0));
        bytes32 expected = _seedFrom(seedBlock, 1);

        // A claim shows nothing that could be checked, so any claim fixes the seed.
        vm.expectEmit();
        emit ISelection.SeedFixed(1, expected);
        vm.prank(ALICE);
        _sendClaim(1, bytes32(uint256(1)));
        _noteClaim(1, bytes32(uint256(1)));
        assertEq(selection.epochInfo(1).seed, expected);
        assertEq(selection.epochInfo(1).seedBlock, seedBlock);

        // The seed block can no longer be moved, so every claimed solution keeps its seed.
        vm.roll(vm.getBlockNumber() + 1000);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedAlreadyFixed.selector, uint64(1)));
        selection.moveSeedBlock();
        vm.prank(BOB);
        _sendClaim(1, bytes32(uint256(2)));
        _noteClaim(1, bytes32(uint256(2)));
        assertEq(selection.epochInfo(1).seed, expected);
    }

    function test_fixSeed_isOpenToAnyoneAndWorksOnce() public {
        vm.expectRevert(ISelection.Selection__NotStarted.selector);
        selection.fixSeed();

        _start();
        bytes32 expected = _seed(1);
        vm.expectEmit();
        emit ISelection.SeedFixed(1, expected);
        vm.prank(ALICE);
        selection.fixSeed();
        assertEq(selection.epochInfo(1).seed, expected);

        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedAlreadyFixed.selector, uint64(1)));
        selection.fixSeed();
    }

    function test_seed_onceFixedOutlivesTheReachOfItsBlock() public {
        _start();
        selection.fixSeed();
        bytes32 seed = selection.epochInfo(1).seed;

        vm.roll(vm.getBlockNumber() + 1000);
        _revealNext(ALICE, 1);
        assertEq(selection.epochInfo(1).seed, seed);
        assertEq(_ranking(1).length, 1);
    }

    function test_moveSeedBlock_replacesASeedBlockWhoseHashIsOutOfReach() public {
        vm.expectRevert(ISelection.Selection__NotStarted.selector);
        selection.moveSeedBlock();

        selection.start(SEATS, STANDBYS);
        uint64 seedBlock = uint64(vm.getBlockNumber());
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockInReach.selector, seedBlock));
        selection.moveSeedBlock();

        // This chain has no history contract, so the hash can still be read 256 blocks after the seed
        // block, and not one block later.
        vm.roll(seedBlock + 256);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockInReach.selector, seedBlock));
        selection.moveSeedBlock();

        vm.roll(seedBlock + 257);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockOutOfReach.selector, seedBlock));
        selection.fixSeed();
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockOutOfReach.selector, seedBlock));
        _sendClaim(1, bytes32(uint256(1)));
        _noteClaim(1, bytes32(uint256(1)));

        uint64 moved = seedBlock + 257;
        vm.expectEmit();
        emit ISelection.SeedBlockMoved(1, moved);
        vm.prank(ALICE);
        selection.moveSeedBlock();
        ISelection.Epoch memory e = selection.epochInfo(1);
        assertEq(e.seedBlock, moved);
        assertEq(e.seed, bytes32(0));

        // The new seed block is treated like the first: its hash is read from the next block on.
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedNotReady.selector, moved));
        selection.fixSeed();
        vm.roll(moved + 1);
        _fill(1);
        assertEq(selection.epochInfo(1).seed, _seedFrom(moved, 1));
        assertTrue(_seedFrom(moved, 1) != _seedFrom(seedBlock, 1));
    }

    function test_moveSeedBlock_cannotReplaceAFixedSeed() public {
        _start();
        selection.fixSeed();
        vm.roll(vm.getBlockNumber() + 1000);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedAlreadyFixed.selector, uint64(1)));
        selection.moveSeedBlock();
    }

    /// @dev Puts the chain's block-hash history contract in place, serving `seedBlockHash` for
    ///      `seedBlock`.
    function _serveHistory(uint64 seedBlock, bytes32 seedBlockHash) internal {
        vm.etch(BlockHeaderLib.HISTORY, address(new HistoryStandIn()).code);
        HistoryStandIn(payable(BlockHeaderLib.HISTORY)).set(seedBlock, seedBlockHash);
    }

    /// @dev Past 256 blocks the contract asks the chain's history contract for the seed block's hash.
    ///      A seed nobody fixed in that time is still the one the miners worked on, whether a claim
    ///      fixes it or a call of its own does, and its block cannot be moved while it can be fixed.
    function test_seed_isReadFromTheHistoryContractPast256Blocks() public {
        selection.start(SEATS, STANDBYS);
        uint64 seedBlock = uint64(vm.getBlockNumber());
        bytes32 seedBlockHash = keccak256("the seed block's hash");
        _serveHistory(seedBlock, seedBlockHash);
        bytes32 expected = keccak256(abi.encode(seedBlockHash, uint64(1), address(selection)));

        vm.roll(seedBlock + 1000);
        assertEq(blockhash(seedBlock), bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockInReach.selector, seedBlock));
        selection.moveSeedBlock();

        uint256 snapshot = vm.snapshotState();
        vm.expectEmit();
        emit ISelection.SeedFixed(1, expected);
        vm.prank(ALICE);
        _sendClaim(1, bytes32(uint256(1)));
        assertEq(selection.epochInfo(1).seed, expected);
        vm.revertToState(snapshot);

        vm.expectEmit();
        emit ISelection.SeedFixed(1, expected);
        selection.fixSeed();
        assertEq(selection.epochInfo(1).seed, expected);
        assertEq(selection.epochInfo(1).seedBlock, seedBlock);
    }

    /// @dev The seed block can be moved only once neither way of reading its hash reaches it: one
    ///      block past the last that the history contract serves. Until then the seed can be fixed,
    ///      and a block that could be moved sooner would let whoever acted first choose between two
    ///      seeds.
    function test_moveSeedBlock_waitsForTheEndOfTheHistoryContractsReach() public {
        selection.start(SEATS, STANDBYS);
        uint64 seedBlock = uint64(vm.getBlockNumber());
        _serveHistory(seedBlock, keccak256("the seed block's hash"));

        vm.roll(seedBlock + 257);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockInReach.selector, seedBlock));
        selection.moveSeedBlock();
        vm.roll(seedBlock + BlockHeaderLib.HISTORY_BLOCKS);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockInReach.selector, seedBlock));
        selection.moveSeedBlock();

        vm.roll(seedBlock + BlockHeaderLib.HISTORY_BLOCKS + 1);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockOutOfReach.selector, seedBlock));
        selection.fixSeed();
        uint64 moved = uint64(vm.getBlockNumber());
        vm.expectEmit();
        emit ISelection.SeedBlockMoved(1, moved);
        selection.moveSeedBlock();
        assertEq(selection.epochInfo(1).seedBlock, moved);
        assertEq(selection.epochInfo(1).seed, bytes32(0));
    }

    function test_advance_makesItsOwnBlockTheNextSeedBlock() public {
        _start();
        _endEpochAt(uint64(vm.getBlockTimestamp()) + MIN_EPOCH_TIME);
        _fill(1);
        vm.warp(vm.getBlockTimestamp() + MIN_EPOCH_TIME + REVEAL_WINDOW);
        vm.roll(vm.getBlockNumber() + 5);
        uint64 finalizedIn = uint64(vm.getBlockNumber());
        selection.advance(SEATS, STANDBYS, 0, 0);

        ISelection.Epoch memory next = selection.epochInfo(2);
        assertEq(next.seedBlock, finalizedIn);
        assertEq(next.seed, bytes32(0));

        vm.roll(finalizedIn + 1);
        _revealNext(ALICE, 2);
        assertEq(selection.epochInfo(2).seed, _seedFrom(finalizedIn, 2));
        assertTrue(selection.epochInfo(2).seed != selection.epochInfo(1).seed);
    }

    // -------------------- claim --------------------

    function test_claim_recordsItsNumberAndItsBlock() public {
        _start();
        bytes32 claimHash = _claimHash(1, 5, ALICE, ALICE);
        assertEq(selection.claimCount(), 0);

        vm.expectEmit();
        emit ISelection.SolutionClaimed(1, claimHash, 1);
        vm.prank(ALICE);
        _sendClaim(1, claimHash);
        assertEq(selection.claimCount(), 1);
        // The word keeps the epoch, the block and the low 168 bits of the hash.
        uint256 word = uint256(selection.claimWord(1));
        assertEq(word >> 208, 1);
        assertEq((word >> 168) & ((uint256(1) << 40) - 1), vm.getBlockNumber());
        assertEq(word & ((uint256(1) << 168) - 1), uint256(claimHash) & ((uint256(1) << 168) - 1));

        // The next claim, by anyone, takes the next number.
        bytes32 next = _claimHash(1, 6, BOB, BOB);
        vm.expectEmit();
        emit ISelection.SolutionClaimed(1, next, 2);
        vm.prank(BOB);
        _sendClaim(1, next);
        assertEq(selection.claimCount(), 2);
    }

    function test_claim_aHashPostedAgainGetsANumberOfItsOwn() public {
        _start();
        bytes32 claimHash = _claimHash(1, 5, ALICE, ALICE);
        vm.prank(ALICE);
        _sendClaim(1, claimHash);

        // Posted again, by the miner or by anyone else, it is another claim with the next number.
        // Its miner may reveal under either, and the earlier one counts for more.
        vm.roll(vm.getBlockNumber() + 1);
        vm.expectEmit();
        emit ISelection.SolutionClaimed(1, claimHash, 2);
        vm.prank(BOB);
        _sendClaim(1, claimHash);
        assertEq(selection.claimCount(), 2);
        assertEq(
            uint256(selection.claimWord(1)) & ((uint256(1) << 168) - 1), uint256(claimHash) & ((uint256(1) << 168) - 1)
        );
        assertEq(
            uint256(selection.claimWord(2)) & ((uint256(1) << 168) - 1), uint256(claimHash) & ((uint256(1) << 168) - 1)
        );
    }

    function test_claim_numbersStartOverEachEpochAndAnEarlierEpochsDoNotCount() public {
        _start();
        _advance();
        assertEq(selection.claimCount(), 0);
        uint256 nonce = _mine(ALICE, 2, 0);
        bytes32 root = _newKeyRoot(ALICE);
        // Number 1 holds epoch 1's first claim until epoch 2 takes it.
        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(ISelection.Selection__NotClaimed.selector, _claimHash(2, nonce, ALICE, ALICE))
        );
        _sendReveal(2, nonce, ALICE, root, 1, false);
        _claim(ALICE, 2, nonce, ALICE);
        assertEq(_numberOf(2, nonce, ALICE, ALICE), 1);
        vm.prank(ALICE);
        _sendReveal(2, nonce, ALICE, root, 1, false);
        _noteEntry(2, nonce, ALICE, ALICE, root);
        assertEq(_ranking(2).length, 1);
    }

    function test_claim_rejectsAnEpochThatIsNotBeingMined() public {
        bytes32 claimHash = bytes32(uint256(1));
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, uint64(1)));
        _sendClaim(1, claimHash);
        _noteClaim(1, claimHash);

        _start();
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, uint64(0)));
        _sendClaim(0, claimHash);
        _noteClaim(0, claimHash);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, uint64(2)));
        _sendClaim(2, claimHash);
        _noteClaim(2, claimHash);
    }

    // -------------------- reveal --------------------

    function test_reveal_keepsTheRankingSortedAndFillsIt() public {
        _start();
        assertFalse(selection.isFull(1));
        vm.warp(vm.getBlockTimestamp() + 100);
        _fill(1);
        assertTrue(selection.isFull(1));
        assertEq(_ranking(1).length, PLACES);
        assertEq(selection.epochInfo(1).filledAt, vm.getBlockTimestamp());
        _assertSortedAndBelowTarget(1);
    }

    function test_reveal_recordsTheMinerAndTheRootOfItsKeysWhateverAddressItWasMinedFor() public {
        _start();
        // Alice mines for a pool's address.
        uint256 nonce = _mine(POOL, 1, 0);
        bytes32 solutionHash = _hash(POOL, 1, nonce);
        _claim(ALICE, 1, nonce, POOL);

        bytes32 root = _newKeyRoot(ALICE);
        vm.expectEmit();
        emit ISelection.SolutionRanked(1, ALICE, POOL, nonce, solutionHash, root, 1, 0);
        vm.prank(ALICE);
        _sendReveal(1, nonce, POOL, root, _numberOf(1, nonce, POOL, ALICE), false);
        _noteEntry(1, nonce, POOL, ALICE, root);

        ISelection.Entry[] memory ranked = _ranking(1);
        assertEq(ranked.length, 1);
        assertEq(ranked[0].solutionHash, solutionHash);
        assertEq(ranked[0].miner, ALICE);
        assertEq(ranked[0].claimNumber, 1);
        assertEq(ranked[0].keyRoot, root);
    }

    function test_reveal_aSolutionOnlyCountsForThePayoutItWasMinedFor() public {
        _start();
        // A nonce that solves the puzzle for Alice's address and not for Bob's.
        uint256 nonce = 0;
        uint256 target = selection.target(1);
        for (;; nonce++) {
            nonce = _mine(ALICE, 1, nonce);
            if (uint256(_hash(BOB, 1, nonce)) >= target) break;
        }

        // Bob claims it and reveals it to be paid himself, and it does not solve the puzzle.
        _claim(BOB, 1, nonce, BOB);
        bytes32 root = _newKeyRoot(BOB);
        bytes32 bobsHash = _hash(BOB, 1, nonce);
        vm.prank(BOB);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__AboveTarget.selector, bobsHash));
        _sendReveal(1, nonce, BOB, root, _numberOf(1, nonce, BOB, BOB), false);
        _noteEntry(1, nonce, BOB, BOB, root);

        _claimAndReveal(ALICE, 1, nonce);
        assertEq(_ranking(1)[0].miner, ALICE);
    }

    function test_reveal_rejectsAnEpochThatIsNotBeingMined() public {
        bytes32 root = _newKeyRoot(address(this));
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, uint64(1)));
        _sendReveal(1, 0, ALICE, root, _numberOf(1, 0, ALICE, address(this)), false);
        _noteEntry(1, 0, ALICE, address(this), root);

        _start();
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, uint64(0)));
        _sendReveal(0, 0, ALICE, root, _numberOf(0, 0, ALICE, address(this)), false);
        _noteEntry(0, 0, ALICE, address(this), root);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, uint64(2)));
        _sendReveal(2, 0, ALICE, root, _numberOf(2, 0, ALICE, address(this)), false);
        _noteEntry(2, 0, ALICE, address(this), root);
    }

    function test_reveal_needsAClaimByTheRevealingMiner() public {
        _start();
        uint256 nonce = _mine(ALICE, 1, 0);
        bytes32 root = _newKeyRoot(ALICE);
        bytes32 alicesClaim = _claimHash(1, nonce, ALICE, ALICE);

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotClaimed.selector, alicesClaim));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);

        // Bob posts Alice's claim, as anyone may. The claim names her, so Bob cannot reveal under
        // it, and it names her payout, so she cannot reveal under it for another.
        vm.prank(BOB);
        _sendClaim(1, alicesClaim);
        _noteClaim(1, alicesClaim);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(BOB);
        vm.expectRevert(
            abi.encodeWithSelector(ISelection.Selection__NotClaimed.selector, _claimHash(1, nonce, ALICE, BOB))
        );
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, BOB), false);
        _noteEntry(1, nonce, ALICE, BOB, root);
        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(ISelection.Selection__NotClaimed.selector, _claimHash(1, nonce, BOB, ALICE))
        );
        _sendReveal(1, nonce, BOB, root, _numberOf(1, nonce, BOB, ALICE), false);
        _noteEntry(1, nonce, BOB, ALICE, root);

        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);
        assertEq(_entryAt(1, 0).miner, ALICE);
    }

    function test_reveal_waitsForABlockAfterItsClaim() public {
        _start();
        uint256 nonce = _mine(ALICE, 1, 0);
        bytes32 claimHash = _claimHash(1, nonce, ALICE, ALICE);
        bytes32 root = _newKeyRoot(ALICE);
        vm.startPrank(ALICE);
        _sendClaim(1, claimHash);
        _noteClaim(1, claimHash);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__RevealTooEarly.selector, claimHash));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);

        vm.roll(vm.getBlockNumber() + 1);
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);
        vm.stopPrank();
        assertEq(_ranking(1).length, 1);
    }

    function test_reveal_rejectsASolutionHeldUnderTheSameOrAnEarlierClaim() public {
        _start();
        uint256 nonce = _mine(ALICE, 1, 0);
        bytes32 solutionHash = _hash(ALICE, 1, nonce);
        _claimAndReveal(ALICE, 1, nonce);

        // Alice cannot reveal it a second time, under any key.
        bytes32 root = _newKeyRoot(ALICE);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__DuplicateSolution.selector, solutionHash));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);

        // Bob claims a copy after her, and it never takes her rank.
        _claim(BOB, 1, nonce, ALICE);
        vm.prank(BOB);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__DuplicateSolution.selector, solutionHash));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, BOB), false);
        _noteEntry(1, nonce, ALICE, BOB, root);
        assertEq(_entryAt(1, 0).miner, ALICE);
    }

    /// @dev No key is recorded: a root another reveal registered goes in again, and so does one a
    ///      miner copied from a reveal waiting to be mined, though it shows that miner no key.
    function test_reveal_takesARootAnotherRevealRegistered() public {
        _start();
        uint256 first = _mine(ALICE, 1, 0);
        uint256 second = _mine(ALICE, 1, first + 1);
        uint256 bobs = _mine(BOB, 1, 0);
        _claim(ALICE, 1, first, ALICE);
        _claim(ALICE, 1, second, ALICE);
        _claim(BOB, 1, bobs, BOB);

        bytes32 root = _newKeyRoot(ALICE);
        vm.prank(ALICE);
        _sendReveal(1, first, ALICE, root, _numberOf(1, first, ALICE, ALICE), false);
        _noteEntry(1, first, ALICE, ALICE, root);
        vm.prank(ALICE);
        _sendReveal(1, second, ALICE, root, _numberOf(1, second, ALICE, ALICE), false);
        _noteEntry(1, second, ALICE, ALICE, root);
        // Bob attaches Alice's root to a solution of his own.
        vm.prank(BOB);
        _sendReveal(1, bobs, BOB, root, _numberOf(1, bobs, BOB, BOB), false);
        _noteEntry(1, bobs, BOB, BOB, root);

        ISelection.Entry[] memory ranked = _ranking(1);
        assertEq(ranked.length, 3);
        for (uint256 i = 0; i < ranked.length; i++) {
            assertEq(ranked[i].keyRoot, root);
        }
    }

    function test_reveal_rejectsARootOfZero() public {
        _start();
        uint256 nonce = _mine(ALICE, 1, 0);
        _claim(ALICE, 1, nonce, ALICE);
        vm.prank(ALICE);
        vm.expectRevert(ISelection.Selection__InvalidKey.selector);
        _sendReveal(1, nonce, ALICE, bytes32(0), _numberOf(1, nonce, ALICE, ALICE), false);
    }

    function test_reveal_aFullRankingOnlyTakesBetterSolutions() public {
        _start();
        _fill(1);
        ISelection.Entry[] memory before = _ranking(1);
        bytes32 worst = before[PLACES - 1].solutionHash;

        // Carol's next solution that is worse than the worst ranked one, and her next better one.
        uint256 worse = type(uint256).max;
        uint256 better = type(uint256).max;
        for (uint256 nonce = nextNonce[CAROL]; worse == type(uint256).max || better == type(uint256).max;) {
            nonce = _mine(CAROL, 1, nonce);
            if (_hash(CAROL, 1, nonce) > worst) {
                if (worse == type(uint256).max) worse = nonce;
            } else if (better == type(uint256).max) {
                better = nonce;
            }
            nonce++;
        }
        _claim(CAROL, 1, worse, CAROL);
        _claim(CAROL, 1, better, CAROL);

        bytes32 root = _newKeyRoot(CAROL);
        vm.prank(CAROL);
        vm.expectRevert(ISelection.Selection__NotRanked.selector);
        _sendReveal(1, worse, CAROL, root, _numberOf(1, worse, CAROL, CAROL), false);
        _noteEntry(1, worse, CAROL, CAROL, root);
        // A rejected solution leaves its root free for a better one.
        vm.prank(CAROL);
        _sendReveal(1, better, CAROL, root, _numberOf(1, better, CAROL, CAROL), false);
        _noteEntry(1, better, CAROL, CAROL, root);
        ISelection.Entry[] memory afterwards = _ranking(1);
        assertEq(afterwards.length, PLACES);
        _assertSortedAndBelowTarget(1);
        // The old worst solution is gone, and the one that was second worst is now last or
        // second to last, depending on where the new one landed.
        for (uint256 i = 0; i < PLACES; i++) {
            assertTrue(afterwards[i].solutionHash != worst);
        }
        assertLe(uint256(afterwards[PLACES - 1].solutionHash), uint256(worst));
    }

    // -------------------- several in one call --------------------

    /// @dev `miner`'s next `count` solutions of epoch 1 with a list of keys each, claimed in one
    ///      call. Moves to the next block, where they can be revealed.
    function _claimSeveral(address miner, uint256 count) internal returns (ISelection.Solution[] memory solutions) {
        solutions = new ISelection.Solution[](count);
        bytes32[] memory claimHashes = new bytes32[](count);
        uint32 number = selection.claimCount();
        for (uint256 i = 0; i < count; i++) {
            uint256 nonce = _mine(miner, 1, nextNonce[miner]);
            nextNonce[miner] = nonce + 1;
            claimHashes[i] = _claimHash(1, nonce, miner, miner);
            claimNumberOf[1][claimHashes[i]] = ++number;
            solutions[i] =
                ISelection.Solution({nonce: nonce, payout: miner, keyRoot: _newKeyRoot(miner), claimNumber: number});
        }
        vm.prank(miner);
        selection.claim(1, claimHashes);
        vm.roll(vm.getBlockNumber() + 1);
        for (uint256 i = 0; i < count; i++) {
            _noteEntry(1, solutions[i].nonce, miner, miner, solutions[i].keyRoot);
        }
    }

    function test_claim_takesSeveralInOneCallNumberedInTheirOrder() public {
        _start();
        bytes32[] memory claimHashes = new bytes32[](3);
        for (uint256 i = 0; i < 3; i++) {
            claimHashes[i] = keccak256(abi.encode("claim", i));
        }
        vm.expectEmit();
        emit ISelection.SeedFixed(1, _seed(1));
        for (uint64 i = 0; i < 3; i++) {
            vm.expectEmit();
            emit ISelection.SolutionClaimed(1, claimHashes[i], i + 1);
        }
        selection.claim(1, claimHashes);
        assertEq(selection.claimCount(), 3);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(
                uint256(selection.claimWord(i + 1)) & ((uint256(1) << 168) - 1),
                uint256(claimHashes[i]) & ((uint256(1) << 168) - 1)
            );
        }
        // The next call's claim takes the number after them.
        _sendClaim(1, keccak256("claim 4"));
        assertEq(selection.claimCount(), 4);
    }

    function test_reveal_takesSeveralOfItsMinersSolutions() public {
        _start();
        ISelection.Solution[] memory solutions = _claimSeveral(ALICE, 4);
        vm.prank(ALICE);
        selection.reveal(1, solutions, false);
        ISelection.Entry[] memory ranked = _ranking(1);
        assertEq(ranked.length, 4);
        for (uint256 i = 0; i < 4; i++) {
            assertEq(ranked[i].miner, ALICE);
        }
        _assertSortedAndBelowTarget(1);
    }

    /// @dev One call fills the ranking and goes on: each solution after the last place's takes the
    ///      place of a worse one or is passed over, and the ranking keeps the best of them all.
    function test_reveal_moreSolutionsThanPlacesKeepTheBest() public {
        _start();
        ISelection.Solution[] memory solutions = _claimSeveral(ALICE, PLACES + 4);
        vm.prank(ALICE);
        selection.reveal(1, solutions, false);
        assertTrue(selection.isFull(1));
        ISelection.Entry[] memory ranked = _ranking(1);
        assertEq(ranked.length, PLACES);
        _assertSortedAndBelowTarget(1);
        uint256 better;
        for (uint256 i = 0; i < solutions.length; i++) {
            if (_hash(ALICE, 1, solutions[i].nonce) <= ranked[PLACES - 1].solutionHash) better++;
        }
        assertEq(better, PLACES);
    }

    /// @dev A solution a better one pushed out while the call waited is passed over, and the others
    ///      go in. A call with nothing that takes a place reverts.
    function test_reveal_passesOverASolutionThatTakesNoPlace() public {
        _start();
        _fill(1);
        bytes32 worst = _ranking(1)[PLACES - 1].solutionHash;
        ISelection.Solution[] memory both = new ISelection.Solution[](2);
        ISelection.Solution[] memory next;
        while (both[0].claimNumber == 0 || both[1].claimNumber == 0) {
            next = _claimSeveral(CAROL, 1);
            both[_hash(CAROL, 1, next[0].nonce) > worst ? 0 : 1] = next[0];
        }
        vm.prank(CAROL);
        selection.reveal(1, both, false);
        ISelection.Entry[] memory ranked = _ranking(1);
        uint256 hers;
        for (uint256 i = 0; i < PLACES; i++) {
            assertTrue(ranked[i].solutionHash != _hash(CAROL, 1, both[0].nonce));
            if (ranked[i].solutionHash == _hash(CAROL, 1, both[1].nonce)) hers++;
        }
        assertEq(hers, 1);

        next[0] = both[0];
        vm.prank(CAROL);
        vm.expectRevert(ISelection.Selection__NotRanked.selector);
        selection.reveal(1, next, false);
        vm.expectRevert(ISelection.Selection__NotRanked.selector);
        selection.reveal(1, new ISelection.Solution[](0), false);
    }

    /// @dev One solution that is not the caller's, or is wrong some other way, reverts the call.
    function test_reveal_aSolutionThatIsNotTheCallersRevertsTheWholeCall() public {
        _start();
        ISelection.Solution[] memory solutions = _claimSeveral(ALICE, 2);
        ISelection.Solution[] memory bobs = _claimSeveral(BOB, 1);
        ISelection.Solution memory hers = solutions[1];
        solutions[1] = bobs[0];
        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(ISelection.Selection__NotClaimed.selector, _claimHash(1, bobs[0].nonce, BOB, ALICE))
        );
        selection.reveal(1, solutions, false);

        solutions[1] = hers;
        solutions[1].keyRoot = bytes32(0);
        vm.prank(ALICE);
        vm.expectRevert(ISelection.Selection__InvalidKey.selector);
        selection.reveal(1, solutions, false);
        assertEq(_ranking(1).length, 0);
    }

    // -------------------- copies --------------------

    function test_reveal_anEarlierClaimTakesTheRankFromACopy() public {
        _start();
        uint256 nonce = _mine(ALICE, 1, 0);
        bytes32 solutionHash = _hash(ALICE, 1, nonce);
        // Alice claims her solution. Bob learns it and claims it after her, under his own name
        // and for her address, the only one it solves the puzzle for. His reveal is in first.
        vm.prank(ALICE);
        _sendClaim(1, _claimHash(1, nonce, ALICE, ALICE));
        _noteClaim(1, _claimHash(1, nonce, ALICE, ALICE));
        _claim(BOB, 1, nonce, ALICE);
        bytes32 bobsRoot = _newKeyRoot(BOB);
        vm.prank(BOB);
        _sendReveal(1, nonce, ALICE, bobsRoot, _numberOf(1, nonce, ALICE, BOB), false);
        _noteEntry(1, nonce, ALICE, BOB, bobsRoot);
        assertEq(_entryAt(1, 0).miner, BOB);
        assertEq(_entryAt(1, 0).claimNumber, 2);

        // Alice's claim is the earlier one, so her reveal takes the rank from Bob's entry.
        bytes32 root = _newKeyRoot(ALICE);
        vm.expectEmit();
        emit ISelection.SolutionDisplaced(1, solutionHash, 2);
        vm.expectEmit();
        emit ISelection.SolutionRanked(1, ALICE, ALICE, nonce, solutionHash, root, 1, 0);
        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);

        ISelection.Entry[] memory ranked = _ranking(1);
        assertEq(ranked.length, 1);
        assertEq(ranked[0].miner, ALICE);
        assertEq(ranked[0].claimNumber, 1);
        assertEq(ranked[0].keyRoot, root);

        // Neither can reveal the solution again: Alice's claim is the earliest there is.
        root = _newKeyRoot(BOB);
        vm.prank(BOB);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__DuplicateSolution.selector, solutionHash));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, BOB), false);
        _noteEntry(1, nonce, ALICE, BOB, root);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__DuplicateSolution.selector, solutionHash));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);
    }

    function test_reveal_aCopyUnderTheFindersRootIsDisplacedByTheFindersReveal() public {
        _start();
        uint256 nonce = _mine(ALICE, 1, 0);
        vm.prank(ALICE);
        _sendClaim(1, _claimHash(1, nonce, ALICE, ALICE));
        _noteClaim(1, _claimHash(1, nonce, ALICE, ALICE));
        // Alice's reveal is held up. Bob reads it, claims the solution, and a block later reveals
        // it with her root before her reveal is in.
        bytes32 root = _newKeyRoot(BOB);
        _claim(BOB, 1, nonce, ALICE);
        vm.prank(BOB);
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, BOB), false);
        _noteEntry(1, nonce, ALICE, BOB, root);
        assertEq(_entryAt(1, 0).miner, BOB);

        // Her reveal goes in all the same, and her earlier claim takes the rank.
        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);
        assertEq(_ranking(1).length, 1);
        ISelection.Entry memory entry = _entryAt(1, 0);
        assertEq(entry.miner, ALICE);
        assertEq(entry.keyRoot, root);
    }

    // -------------------- the cutoff --------------------

    function test_cutoff_isTheEpochEndButNeverBeforeTheMinimum() public {
        assertEq(selection.miningCutoff(), 0);
        _start();
        uint64 opened = uint64(vm.getBlockTimestamp());
        // The controller does not know yet when the epoch ends.
        assertEq(selection.miningCutoff(), 0);

        // An end before the minimum epoch time counts as the minimum.
        _endEpochAt(opened + 10);
        assertEq(selection.miningCutoff(), opened + MIN_EPOCH_TIME);
        _endEpochAt(opened + MIN_EPOCH_TIME - 1);
        assertEq(selection.miningCutoff(), opened + MIN_EPOCH_TIME);

        _endEpochAt(opened + MIN_EPOCH_TIME + 50);
        assertEq(selection.miningCutoff(), opened + MIN_EPOCH_TIME + 50);
        // Nothing is stored for a ranking that is still being mined.
        assertEq(selection.epochInfo(1).cutoff, 0);
    }

    function test_cutoff_miningStaysOpenWhileTheEpochHasNoEnd() public {
        _start();
        uint64 opened = uint64(vm.getBlockTimestamp());
        _fill(1);

        // Long past the minimum, with a full ranking: still open, because the epoch has no end.
        vm.warp(opened + MIN_EPOCH_TIME + 500);
        assertEq(selection.miningClosesAt(1), 0);
        _revealBetter(ALICE);

        // The epoch ends by the controller's clock. No call to this contract says so.
        endKnown = true;
        endAt = opened + MIN_EPOCH_TIME + 501;
        assertEq(selection.miningClosesAt(1), opened + MIN_EPOCH_TIME + 501);
        _revealBetter(BOB);

        vm.warp(opened + MIN_EPOCH_TIME + 501);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__MiningClosed.selector, uint64(1)));
        _sendClaim(1, bytes32(uint256(1)));
        _noteClaim(1, bytes32(uint256(1)));
    }

    function test_cutoff_theControllerIsNotAskedWhileMiningCannotClose() public {
        _start();
        uint64 opened = uint64(vm.getBlockTimestamp());
        _endEpochAt(opened);
        vm.expectCall(address(this), abi.encodeCall(IEpochController.epochEnd, ()), 0);

        // A short ranking never closes, however late it is.
        _revealNext(ALICE, 1);
        vm.warp(opened + MIN_EPOCH_TIME + 100);
        _revealNext(BOB, 1);
        assertFalse(selection.isFull(1));
    }

    function test_cutoff_theControllerIsNotAskedBeforeTheMinimum() public {
        _start();
        uint64 opened = uint64(vm.getBlockTimestamp());
        _endEpochAt(opened);
        _fill(1);
        vm.expectCall(address(this), abi.encodeCall(IEpochController.epochEnd, ()), 0);
        vm.warp(opened + MIN_EPOCH_TIME - 1);
        _revealBetter(ALICE);

        // Nor is it asked about a reveal before the minimum and the window after it.
        uint256 nonce = _mineBetter(BOB);
        _claim(BOB, 1, nonce, BOB);
        vm.warp(opened + MIN_EPOCH_TIME + REVEAL_WINDOW - 1);
        _reveal(BOB, 1, nonce, BOB);
    }

    // -------------------- advance --------------------

    function test_advance_needsAKnownEndAFullRankingAndEndedReveals() public {
        vm.expectRevert(ISelection.Selection__NotStarted.selector);
        selection.advance(SEATS, STANDBYS, 0, 0);

        _start();
        uint64 cutoff = uint64(vm.getBlockTimestamp()) + MIN_EPOCH_TIME;

        vm.expectRevert(ISelection.Selection__EpochEndNotKnown.selector);
        selection.advance(SEATS, STANDBYS, 0, 0);

        _endEpochAt(cutoff);
        vm.expectRevert(ISelection.Selection__RankingNotFull.selector);
        selection.advance(SEATS, STANDBYS, 0, 0);

        _fill(1);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__MiningStillOpen.selector, cutoff));
        selection.advance(SEATS, STANDBYS, 0, 0);

        // Mining has closed, and reveals go on for the window after it.
        vm.warp(cutoff);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__RevealsStillOpen.selector, cutoff + REVEAL_WINDOW));
        selection.advance(SEATS, STANDBYS, 0, 0);

        vm.warp(cutoff + REVEAL_WINDOW);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotController.selector, ALICE));
        selection.advance(SEATS, STANDBYS, 0, 0);

        selection.advance(SEATS, STANDBYS, 0, 0);
        assertEq(selection.miningEpoch(), 2);
        assertTrue(selection.epochInfo(1).finalized);
        // The cutoff is stored with the finalized ranking.
        assertEq(selection.epochInfo(1).cutoff, cutoff);
        assertEq(selection.miningClosesAt(1), cutoff);
        assertEq(selection.revealsCloseAt(1), cutoff + REVEAL_WINDOW);
        assertFalse(selection.epochInfo(2).finalized);
        assertEq(selection.epochInfo(2).seedBlock, vm.getBlockNumber());
        assertEq(selection.epochInfo(2).miningOpenedAt, cutoff + REVEAL_WINDOW);
        assertEq(_ranking(2).length, 0);
    }

    function test_advance_freezesTheOldRankingAndTakesNewKeysOnly() public {
        _start();
        _advance();
        ISelection.Entry[] memory first = _ranking(1);
        assertEq(first.length, PLACES);

        // Epoch 1 no longer takes claims or reveals.
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, uint64(1)));
        _sendClaim(1, bytes32(uint256(1)));
        _noteClaim(1, bytes32(uint256(1)));
        bytes32 root = _newKeyRoot(ALICE);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, uint64(1)));
        _sendReveal(1, 0, ALICE, root, _numberOf(1, 0, ALICE, ALICE), false);
        _noteEntry(1, 0, ALICE, ALICE, root);

        _advance();
        assertEq(selection.miningEpoch(), 3);
        assertEq(_ranking(1).length, PLACES);
        assertEq(_ranking(2).length, PLACES);
    }

    // -------------------- when mining closes --------------------

    function test_miningCloses_atTheCutoffWhenTheRankingFilledInTime() public {
        _start();
        uint64 cutoff = uint64(vm.getBlockTimestamp()) + MIN_EPOCH_TIME;
        _endEpochAt(cutoff);
        assertEq(selection.miningClosesAt(1), 0);
        assertEq(selection.revealsCloseAt(1), 0);
        _fill(1);
        assertEq(selection.miningClosesAt(1), cutoff);
        assertEq(selection.revealsCloseAt(1), cutoff + REVEAL_WINDOW);

        // Still open one second before the cutoff, for a solution good enough to rank.
        vm.warp(cutoff - 1);
        _revealBetter(ALICE);

        vm.warp(cutoff);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__MiningClosed.selector, uint64(1)));
        _sendClaim(1, bytes32(uint256(1)));
        _noteClaim(1, bytes32(uint256(1)));
    }

    function test_miningCloses_atTheNextTickWhenTheRankingFillsLate() public {
        _start();
        uint64 cutoff = uint64(vm.getBlockTimestamp()) + MIN_EPOCH_TIME;
        _endEpochAt(cutoff);
        _revealNext(ALICE, 1);
        _revealNext(BOB, 1);

        // Past the cutoff with the ranking still short: mining stays open.
        vm.warp(cutoff + 100);
        assertEq(selection.miningClosesAt(1), 0);
        _fill(1);
        assertEq(selection.epochInfo(1).filledAt, cutoff + 100);
        // 100 seconds late with a 36 second tick: the third tick, 108 seconds after the cutoff.
        assertEq(selection.miningClosesAt(1), cutoff + 108);
        assertEq(selection.revealsCloseAt(1), cutoff + 108 + REVEAL_WINDOW);

        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__MiningStillOpen.selector, cutoff + 108));
        selection.advance(SEATS, STANDBYS, 0, 0);

        // Between filling and the tick, better solutions are still accepted.
        vm.warp(cutoff + 107);
        _revealBetter(CAROL);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__MiningStillOpen.selector, cutoff + 108));
        selection.advance(SEATS, STANDBYS, 0, 0);

        vm.warp(cutoff + 108);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__MiningClosed.selector, uint64(1)));
        _sendClaim(1, bytes32(uint256(1)));
        _noteClaim(1, bytes32(uint256(1)));
        vm.expectRevert(
            abi.encodeWithSelector(ISelection.Selection__RevealsStillOpen.selector, cutoff + 108 + REVEAL_WINDOW)
        );
        selection.advance(SEATS, STANDBYS, 0, 0);

        vm.warp(cutoff + 108 + REVEAL_WINDOW);
        selection.advance(SEATS, STANDBYS, 0, 0);
        assertEq(selection.miningEpoch(), 2);
    }

    function test_miningCloses_aFillExactlyAtTheCutoffCountsAsLate() public {
        _start();
        uint64 cutoff = uint64(vm.getBlockTimestamp()) + MIN_EPOCH_TIME;
        _endEpochAt(cutoff);
        vm.warp(cutoff);
        _fill(1);
        assertEq(selection.miningClosesAt(1), cutoff + TICK);
    }

    function test_reveals_goOnForTheWindowAfterMiningCloses() public {
        _start();
        uint64 cutoff = uint64(vm.getBlockTimestamp()) + MIN_EPOCH_TIME;
        _endEpochAt(cutoff);
        _fill(1);
        uint64 filledAt = selection.epochInfo(1).filledAt;
        bytes32 worst = _entryAt(1, PLACES - 1).solutionHash;

        // Carol claims two solutions that beat the worst ranked one, in the last second of mining.
        vm.warp(cutoff - 1);
        uint256 first = _mineBetter(CAROL);
        uint256 second = _mineBetter(CAROL);
        _claim(CAROL, 1, first, CAROL);
        _claim(CAROL, 1, second, CAROL);

        // Mining has closed, so no more claims are taken.
        vm.warp(cutoff);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__MiningClosed.selector, uint64(1)));
        _sendClaim(1, bytes32(uint256(1)));
        _noteClaim(1, bytes32(uint256(1)));

        // In the last second of the window the ranking cannot be finalized yet, and the first is
        // revealed. The ranking stays full, and the worst solution is pushed out.
        vm.warp(cutoff + REVEAL_WINDOW - 1);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__RevealsStillOpen.selector, cutoff + REVEAL_WINDOW));
        selection.advance(SEATS, STANDBYS, 0, 0);
        _reveal(CAROL, 1, first, CAROL);
        ISelection.Entry[] memory ranked = _ranking(1);
        assertEq(ranked.length, PLACES);
        for (uint256 i = 0; i < PLACES; i++) {
            assertTrue(ranked[i].solutionHash != worst);
        }
        assertEq(selection.epochInfo(1).filledAt, filledAt);

        // The second comes too late.
        vm.warp(cutoff + REVEAL_WINDOW);
        bytes32 root = _newKeyRoot(CAROL);
        vm.prank(CAROL);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__RevealsClosed.selector, uint64(1)));
        _sendReveal(1, second, CAROL, root, _numberOf(1, second, CAROL, CAROL), false);
        _noteEntry(1, second, CAROL, CAROL, root);
        selection.advance(SEATS, STANDBYS, 0, 0);
        assertEq(selection.miningEpoch(), 2);
    }

    // -------------------- difficulty --------------------

    function test_difficulty_risesByTheCapAfterAFastFill() public {
        selection = _deploy(1000);
        _start();
        uint64 opened = uint64(vm.getBlockTimestamp());
        _endEpochAt(opened + MIN_EPOCH_TIME);
        // Filled in a tenth of the goal: ten times the power the difficulty assumes.
        vm.warp(opened + FILL_GOAL / 10);
        _fill(1);
        vm.warp(opened + MIN_EPOCH_TIME + REVEAL_WINDOW);
        _finalize();

        assertEq(selection.averagePower(), 1000 * PLACES / (FILL_GOAL / 10));
        assertEq(selection.epochInfo(2).difficulty, 1100);
        assertEq(selection.target(2), type(uint256).max / 1100);
    }

    function test_difficulty_fallsByTheCapAfterASlowFill() public {
        selection = _deploy(1000);
        _start();
        uint64 opened = uint64(vm.getBlockTimestamp());
        _endEpochAt(opened + MIN_EPOCH_TIME);
        // Filled in ten times the goal, long after the cutoff.
        vm.warp(opened + FILL_GOAL * 10);
        _fill(1);
        vm.warp(selection.revealsCloseAt(1));
        _finalize();
        assertEq(selection.epochInfo(2).difficulty, 900);
    }

    function test_difficulty_holdsWhenTheRankingFillsOnTheGoal() public {
        selection = _deploy(1000);
        _start();
        uint64 opened = uint64(vm.getBlockTimestamp());
        _endEpochAt(opened + MIN_EPOCH_TIME);
        vm.warp(opened + FILL_GOAL);
        _fill(1);
        vm.warp(opened + MIN_EPOCH_TIME + REVEAL_WINDOW);
        _finalize();
        // The work, 1000 * 7, over the goal of 360 seconds gives exactly the same difficulty back:
        // the work is scaled before it is divided, so nothing is lost to rounding.
        assertEq(selection.epochInfo(2).difficulty, 1000);
    }

    /// @dev Fills the ranking being mined `fillTime` seconds after its mining opened, then
    ///      finalizes it when its reveals end. The epoch being signed ends at the minimum epoch
    ///      time.
    function _fillAfter(uint64 fillTime) internal {
        uint64 epoch = selection.miningEpoch();
        uint64 opened = selection.epochInfo(epoch).miningOpenedAt;
        _endEpochAt(opened + MIN_EPOCH_TIME);
        vm.warp(opened + fillTime);
        _fill(epoch);
        vm.warp(selection.revealsCloseAt(epoch));
        _finalize();
    }

    function test_difficulty_takesTheWorkOverTheTimeOfPastEpochs() public {
        selection = _deploy(1000);
        _start();
        _fillAfter(70);
        // Epoch 1: 1000 * 7 hashes in 70 seconds, 100 a second.
        assertEq(selection.averagePower(), 100);
        assertEq(selection.epochInfo(2).difficulty, 1100);

        _fillAfter(385);
        // Epoch 2: 1100 * 7 hashes in 385 seconds. Together, 14,700 hashes in 455 seconds: 32 a
        // second, where the average of the two epochs' own rates, 100 and 20, would be 60.
        assertEq(selection.averagePower(), 32);
        // 14,700 * 360 / (455 * 7) = 1661 is above the cap, so the difficulty rises 10% again.
        assertEq(selection.epochInfo(3).difficulty, 1210);
    }

    function test_difficulty_measuresOnlyTheLastWindowOfEpochs() public {
        selection = _deploy(1000, 2);
        _start();
        _fillAfter(70);
        _fillAfter(385);
        assertEq(selection.averagePower(), 32);

        // Epoch 3: 1210 * 7 hashes in 121 seconds. It takes the place of epoch 1, so the window
        // holds 7,700 + 8,470 hashes in 385 + 121 seconds.
        _fillAfter(121);
        assertEq(selection.averagePower(), 31);
        // Epoch 4: 1331 * 7 hashes in 121 seconds, in the place of epoch 2.
        assertEq(selection.epochInfo(4).difficulty, 1331);
        _fillAfter(121);
        assertEq(selection.averagePower(), 73);
    }

    function test_difficulty_aRankingFilledInSecondsMovesItLittle() public {
        // A low difficulty, so twenty epochs of mining fit in one test.
        selection = _deploy(100);
        _start();
        // Twenty rankings fill on the goal, so the difficulty holds at 100.
        for (uint256 i = 0; i < 20; i++) {
            _fillAfter(FILL_GOAL);
        }
        assertEq(selection.epochInfo(21).difficulty, 100);

        // A burst fills the next one in 12 seconds. It adds one epoch's work but only 12 of the
        // window's 7,212 seconds, so the difficulty rises under 5%, to 14,700 * 360 / (7,212 * 7).
        // The average of the epochs' own rates would have taken the burst for 30 times the power
        // and risen by the 10% cap.
        _fillAfter(12);
        assertEq(selection.epochInfo(22).difficulty, 104);
    }

    // -------------------- the operator list --------------------

    function test_constructor_rejectsOperatorSettingsThatDoNotFit() public {
        ISelection.Params memory params = _params(1000, 50);
        IOperatorRegister some = new HandRegister();
        IOperatorRegister none = IOperatorRegister(address(0));

        // No places, with a register or a difficulty all the same.
        _refuses(params, ISelection.OperatorParams({register: some, places: 0, initialDifficulty: 0}));
        _refuses(params, ISelection.OperatorParams({register: none, places: 0, initialDifficulty: 100}));

        // Places with no register, with no difficulty, with a difficulty above the signers', and more
        // places than a list can have.
        _refuses(params, ISelection.OperatorParams({register: none, places: 3, initialDifficulty: 100}));
        _refuses(params, ISelection.OperatorParams({register: some, places: 3, initialDifficulty: 0}));
        _refuses(params, ISelection.OperatorParams({register: some, places: 3, initialDifficulty: 1001}));
        _refuses(params, ISelection.OperatorParams({register: some, places: 513, initialDifficulty: 100}));

        // The operators' difficulty may equal the signers'.
        assertEq(
            this.build(params, ISelection.OperatorParams({register: some, places: 512, initialDifficulty: 1000}))
                .OPERATOR_PLACES(),
            512
        );
    }

    function _refuses(ISelection.Params memory params, ISelection.OperatorParams memory operators) internal {
        vm.expectRevert(ISelection.Selection__InvalidParams.selector);
        this.build(params, operators);
    }

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(ISelection.Params memory params, ISelection.OperatorParams memory operators)
        external
        returns (Selection)
    {
        return new Selection(address(this), params, operators);
    }

    function test_start_opensTheOperatorList() public {
        selection = _deployWithOperators(1000, 100);
        assertEq(address(selection.OPERATOR_REGISTER()), address(register));
        assertEq(selection.OPERATOR_PLACES(), OPERATOR_PLACES);

        vm.expectEmit();
        emit ISelection.OperatorMiningOpened(1, 100, OPERATOR_PLACES);
        selection.start(SEATS, STANDBYS);
        ISelection.OperatorEpoch memory o = selection.operatorEpochInfo(1);
        assertEq(o.difficulty, 100);
        assertEq(o.places, OPERATOR_PLACES);
        assertEq(o.filledAt, 0);
        assertEq(selection.operatorTarget(1), type(uint256).max / 100);
        assertEq(_operatorList(1).length, 0);
    }

    function test_revealAsOperator_needsAnOperatorList() public {
        _start();
        assertEq(selection.operatorEpochInfo(1).places, 0);
        uint256 nonce = _mine(ALICE, 1, 0);
        _claim(ALICE, 1, nonce, ALICE);
        bytes32 root = _newKeyRoot(ALICE);
        vm.prank(ALICE);
        vm.expectRevert(ISelection.Selection__NoOperatorList.selector);
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), true);
        _noteEntry(1, nonce, ALICE, ALICE, root);
    }

    function test_revealAsOperator_aSolutionBetweenTheTargetsTakesAPlaceAndNoSeat() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        uint256 nonce = _mineOperator(ALICE, 1, 0, false);
        bytes32 solutionHash = _hash(ALICE, 1, nonce);
        _claim(ALICE, 1, nonce, ALICE);
        bytes32 root = _newKeyRoot(ALICE);

        // Revealed the signers' way it is only a solution over their target.
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__AboveTarget.selector, solutionHash));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), false);
        _noteEntry(1, nonce, ALICE, ALICE, root);

        vm.expectEmit();
        emit ISelection.OperatorRanked(1, ALICE, ALICE, nonce, solutionHash, 1, 0);
        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), true);
        _noteEntry(1, nonce, ALICE, ALICE, root);

        assertEq(_ranking(1).length, 0);
        ISelection.Entry[] memory listed = _operatorList(1);
        assertEq(listed.length, 1);
        assertEq(listed[0].miner, ALICE);
        assertEq(listed[0].claimNumber, 1);
        assertEq(listed[0].solutionHash, solutionHash);
        // It signs nothing, so its entry keeps no root of keys.
        assertEq(listed[0].keyRoot, bytes32(0));
    }

    function test_revealAsOperator_aSolutionUnderBothTargetsTakesAPlaceAndASeat() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        uint256 nonce = _mineOperator(ALICE, 1, 0, true);
        bytes32 solutionHash = _hash(ALICE, 1, nonce);
        _claim(ALICE, 1, nonce, ALICE);
        bytes32 root = _newKeyRoot(ALICE);

        vm.expectEmit();
        emit ISelection.SolutionRanked(1, ALICE, ALICE, nonce, solutionHash, root, 1, 0);
        vm.expectEmit();
        emit ISelection.OperatorRanked(1, ALICE, ALICE, nonce, solutionHash, 1, 0);
        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), true);
        _noteEntry(1, nonce, ALICE, ALICE, root);

        assertEq(_entryAt(1, 0).solutionHash, solutionHash);
        ISelection.Entry memory listed = _operatorList(1)[0];
        assertEq(listed.solutionHash, solutionHash);
        assertEq(listed.keyRoot, root);

        // The ranking and the list each hold it once.
        root = _newKeyRoot(ALICE);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__DuplicateSolution.selector, solutionHash));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, ALICE), true);
        _noteEntry(1, nonce, ALICE, ALICE, root);
    }

    /// @dev Several solutions stand in one call: with no root, for operator places alone.
    function test_revealAsOperator_takesSeveralInOneCall() public {
        selection = _deployWithOperators(16, 4);
        _start();
        ISelection.Solution[] memory solutions = new ISelection.Solution[](OPERATOR_PLACES);
        for (uint256 i = 0; i < OPERATOR_PLACES; i++) {
            uint256 nonce = _mineOperator(ALICE, 1, nextNonce[ALICE], false);
            nextNonce[ALICE] = nonce + 1;
            solutions[i] = ISelection.Solution({nonce: nonce, payout: ALICE, keyRoot: bytes32(0), claimNumber: 0});
        }
        vm.prank(ALICE);
        selection.reveal(1, solutions, true);
        assertEq(selection.operatorEpochInfo(1).listed, OPERATOR_PLACES);
        assertGt(selection.operatorEpochInfo(1).filledAt, 0);
        assertEq(selection.epochInfo(1).ranked, 0);
    }

    /// @dev A solution that is not under the signers' target takes an operator place in one call,
    ///      with no claim, since no other address can use it. The epoch's first fixes its seed.
    function test_revealAsOperator_needsNoClaimOverTheSignersTarget() public {
        selection = _deployWithOperators(16, 4);
        _start();
        assertEq(selection.epochInfo(1).seed, bytes32(0));
        uint256 nonce = _mineOperator(ALICE, 1, 0, false);
        bytes32 solutionHash = _hash(ALICE, 1, nonce);
        vm.expectEmit();
        emit ISelection.SeedFixed(1, _seed(1));
        vm.expectEmit();
        emit ISelection.OperatorRanked(1, ALICE, ALICE, nonce, solutionHash, 0, 0);
        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, bytes32(0), 0, true);
        _noteEntry(1, nonce, ALICE, ALICE, bytes32(0));
        assertEq(selection.claimCount(), 0);
        assertEq(_operatorList(1).length, 1);
        assertEq(_operatorList(1)[0].miner, ALICE);
        assertEq(_operatorList(1)[0].claimNumber, 0);

        // It goes in once, and nobody else can send it.
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__DuplicateSolution.selector, solutionHash));
        _sendReveal(1, nonce, ALICE, bytes32(0), 0, true);
        vm.prank(BOB);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotOwnPayout.selector, ALICE));
        _sendReveal(1, nonce, ALICE, bytes32(0), 0, true);
    }

    function test_revealAsOperator_givesTheSamePlaceWithAndWithoutAClaim() public {
        selection = _deployWithOperators(16, 4);
        _start();
        uint256 nonce = _mineOperator(ALICE, 1, 0, false);
        uint256 snapshot = vm.snapshotState();
        _claim(ALICE, 1, nonce, ALICE);
        _revealAsOperator(ALICE, 1, nonce, ALICE);
        ISelection.Entry[] memory claimed = _operatorList(1);
        vm.revertToState(snapshot);

        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, bytes32(0), 0, true);
        _noteEntry(1, nonce, ALICE, ALICE, bytes32(0));
        ISelection.Entry[] memory unclaimed = _operatorList(1);
        assertEq(claimed.length, 1);
        assertEq(unclaimed.length, 1);
        assertEq(unclaimed[0].solutionHash, claimed[0].solutionHash);
        assertEq(unclaimed[0].miner, claimed[0].miner);
        assertEq(unclaimed[0].keyRoot, claimed[0].keyRoot);
    }

    /// @dev No other address can put an operator's solution over the signers' target on either list,
    ///      whether it claimed the solution before its miner showed it or after.
    function testFuzz_revealAsOperator_noOtherAddressCanEnterAnOperatorsSolution(
        address copier,
        uint64 from,
        bool claimsFirst
    ) public {
        vm.assume(copier != ALICE && copier != address(0));
        selection = _deployWithOperators(16, 4);
        _start();
        uint256 nonce = _mineOperator(ALICE, 1, from, false);
        if (claimsFirst) _claim(copier, 1, nonce, ALICE);
        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, bytes32(0), 0, true);
        _noteEntry(1, nonce, ALICE, ALICE, bytes32(0));
        if (!claimsFirst) _claim(copier, 1, nonce, ALICE);

        bytes32 root = _newKeyRoot(copier);
        bytes32 solutionHash = _hash(ALICE, 1, nonce);
        uint32 number = _numberOf(1, nonce, ALICE, copier);
        vm.startPrank(copier);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__AboveTarget.selector, solutionHash));
        _sendReveal(1, nonce, ALICE, root, number, false);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotOwnPayout.selector, ALICE));
        _sendReveal(1, nonce, ALICE, root, number, true);
        vm.stopPrank();
        assertEq(_ranking(1).length, 0);
        assertEq(_operatorList(1).length, 1);
        assertEq(_operatorList(1)[0].miner, ALICE);
    }

    /// @dev A copier could claim a solution under the signers' target as its own, so one needs a
    ///      claim, and so does any solution that does not stand for an operator place.
    function test_revealAsOperator_needsAClaimUnderTheSignersTarget() public {
        selection = _deployWithOperators(16, 4);
        _start();
        uint256 both = _mineOperator(ALICE, 1, 0, true);
        bytes32 root = _newKeyRoot(ALICE);
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(ALICE);
            vm.expectRevert(
                abi.encodeWithSelector(ISelection.Selection__NotClaimed.selector, _claimHash(1, both, ALICE, ALICE))
            );
            _sendReveal(1, both, ALICE, i == 0 ? root : bytes32(0), 0, true);
        }
        uint256 between = _mineOperator(ALICE, 1, 0, false);
        for (uint256 i = 0; i < 2; i++) {
            uint256 nonce = i == 0 ? both : between;
            vm.prank(ALICE);
            vm.expectRevert(
                abi.encodeWithSelector(ISelection.Selection__NotClaimed.selector, _claimHash(1, nonce, ALICE, ALICE))
            );
            _sendReveal(1, nonce, ALICE, root, 0, false);
        }
        _claimAndStand(ALICE, 1, both);
        assertEq(_ranking(1).length, 1);
        assertEq(_operatorList(1).length, 1);
    }

    /// @dev Mining is over for an operator when it is over for a signer: in the reveal window only a
    ///      solution claimed before the close goes in.
    function test_revealAsOperator_takesNoUnclaimedSolutionAfterMiningCloses() public {
        selection = _deployWithOperators(16, 4);
        _start();
        _fill(1);
        uint256 claimed = _mineOperator(ALICE, 1, nextNonce[ALICE], false);
        uint256 unclaimed = _mineOperator(ALICE, 1, claimed + 1, false);
        _claim(ALICE, 1, claimed, ALICE);
        _endEpochAt(uint64(vm.getBlockTimestamp()));
        uint64 closesAt = selection.miningClosesAt(1);
        vm.warp(closesAt - 1);
        uint256 snapshot = vm.snapshotState();
        vm.prank(ALICE);
        _sendReveal(1, unclaimed, ALICE, bytes32(0), 0, true);
        vm.revertToState(snapshot);

        vm.warp(closesAt);
        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(ISelection.Selection__NotClaimed.selector, _claimHash(1, unclaimed, ALICE, ALICE))
        );
        _sendReveal(1, unclaimed, ALICE, bytes32(0), 0, true);
        _revealAsOperator(ALICE, 1, claimed, ALICE);
        assertEq(selection.operatorEpochInfo(1).listed, 1);
    }

    function test_revealAsOperator_rejectsASolutionOverTheOperatorsTarget() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        uint256 operatorTarget = selection.operatorTarget(1);
        uint256 miss = 0;
        while (uint256(_hash(ALICE, 1, miss)) < operatorTarget) miss++;
        bytes32 missHash = _hash(ALICE, 1, miss);
        _claim(ALICE, 1, miss, ALICE);
        bytes32 root = _newKeyRoot(ALICE);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__AboveTarget.selector, missHash));
        _sendReveal(1, miss, ALICE, root, _numberOf(1, miss, ALICE, ALICE), true);
        _noteEntry(1, miss, ALICE, ALICE, root);
    }

    /// @dev Dave is in no register. He takes no operator place with any solution, and signs for a seat
    ///      as anyone may.
    function test_revealAsOperator_needsAMinerInTheRegister() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        address dave = address(0xDA7E);
        uint256 between = _mineOperator(dave, 1, 0, false);
        vm.prank(dave);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotRegistered.selector, dave));
        _sendReveal(1, between, dave, bytes32(0), 0, true);

        uint256 both = _mineOperator(dave, 1, 0, true);
        _claim(dave, 1, both, dave);
        bytes32 root = _newKeyRoot(dave);
        uint32 number = _numberOf(1, both, dave, dave);
        vm.prank(dave);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotRegistered.selector, dave));
        _sendReveal(1, both, dave, root, number, true);
        _reveal(dave, 1, both, dave);
        assertEq(_ranking(1).length, 1);
        assertEq(_operatorList(1).length, 0);
    }

    /// @dev Alice is in the register, which says she can back no request. She takes no operator place
    ///      with any solution, and is turned away as a miner in no register is. Once the register says
    ///      she can back one, the same solutions take their places.
    function test_revealAsOperator_needsAMinerThatCanBackARequest() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        register.setBacked(ALICE, false);
        assertEq(register.operatorSlot(ALICE), 1);
        uint256 between = _mineOperator(ALICE, 1, 0, false);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotRegistered.selector, ALICE));
        _sendReveal(1, between, ALICE, bytes32(0), 0, true);

        uint256 both = _mineOperator(ALICE, 1, 0, true);
        _claim(ALICE, 1, both, ALICE);
        bytes32 root = _newKeyRoot(ALICE);
        uint32 number = _numberOf(1, both, ALICE, ALICE);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotRegistered.selector, ALICE));
        _sendReveal(1, both, ALICE, root, number, true);
        assertEq(_ranking(1).length, 0);

        // The register is asked whether she can back a request, at each reveal.
        register.setBacked(ALICE, true);
        vm.expectCall(address(register), abi.encodeCall(IOperatorRegister.backedSlot, (ALICE)), 2);
        vm.prank(ALICE);
        _sendReveal(1, between, ALICE, bytes32(0), 0, true);
        _noteEntry(1, between, ALICE, ALICE, bytes32(0));
        vm.prank(ALICE);
        _sendReveal(1, both, ALICE, root, number, true);
        _noteEntry(1, both, ALICE, ALICE, root);
        assertEq(_operatorList(1).length, 2);
        assertEq(_ranking(1).length, 1);
    }

    /// @dev An operator cannot show a solution under the signers' target and leave its place in the
    ///      ranking, where a copier that claimed it next would take it. So the copier's entry goes
    ///      when the finder's reveal lands, whichever list the finder wants.
    function test_revealAsOperator_aSolutionUnderBothTargetsNeedsARootOfKeys() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        uint256 both = _mineOperator(ALICE, 1, 0, true);
        uint256 between = _mineOperator(ALICE, 1, 0, false);
        _claim(ALICE, 1, both, ALICE);
        _claim(ALICE, 1, between, ALICE);
        _claim(BOB, 1, both, ALICE);
        bytes32 root = _newKeyRoot(BOB);
        vm.prank(BOB);
        _sendReveal(1, both, ALICE, root, _numberOf(1, both, ALICE, BOB), false);
        _noteEntry(1, both, ALICE, BOB, root);
        assertEq(_ranking(1)[0].miner, BOB);

        vm.startPrank(ALICE);
        vm.expectRevert(ISelection.Selection__InvalidKey.selector);
        _sendReveal(1, both, ALICE, bytes32(0), _numberOf(1, both, ALICE, ALICE), true);
        // One over the signers' target takes no seat, so it needs none.
        _sendReveal(1, between, ALICE, bytes32(0), _numberOf(1, between, ALICE, ALICE), true);
        vm.stopPrank();
        _noteEntry(1, between, ALICE, ALICE, bytes32(0));
        assertEq(_operatorList(1).length, 1);

        _revealAsOperator(ALICE, 1, both, ALICE);
        assertEq(_operatorList(1).length, 2);
        assertEq(_ranking(1).length, 1);
        assertEq(_ranking(1)[0].miner, ALICE);
    }

    function test_revealAsOperator_aFullListOnlyTakesBetterSolutions() public {
        selection = _deployWithOperators(1000, 100);
        _start();

        // One miner can hold every place.
        _standNext(ALICE, 1, false);
        _standNext(ALICE, 1, false);
        assertEq(selection.operatorEpochInfo(1).filledAt, 0);
        uint256 third = _mineOperator(ALICE, 1, nextNonce[ALICE], false);
        _claim(ALICE, 1, third, ALICE);
        vm.warp(vm.getBlockTimestamp() + 50);
        uint64 filledAt = uint64(vm.getBlockTimestamp());
        vm.expectEmit();
        emit ISelection.OperatorListFilled(1, filledAt);
        _revealAsOperator(ALICE, 1, third, ALICE);
        assertEq(selection.operatorEpochInfo(1).filledAt, filledAt);
        ISelection.Entry[] memory before = _operatorList(1);
        assertEq(before.length, OPERATOR_PLACES);
        bytes32 worst = before[OPERATOR_PLACES - 1].solutionHash;

        // Bob's next solution between the targets that is worse than the worst listed one, and
        // his next better one.
        uint256 worse = type(uint256).max;
        uint256 better = type(uint256).max;
        for (uint256 nonce = 0; worse == type(uint256).max || better == type(uint256).max;) {
            nonce = _mineOperator(BOB, 1, nonce, false);
            if (_hash(BOB, 1, nonce) > worst) {
                if (worse == type(uint256).max) worse = nonce;
            } else if (better == type(uint256).max) {
                better = nonce;
            }
            nonce++;
        }
        _claim(BOB, 1, worse, BOB);
        _claim(BOB, 1, better, BOB);

        bytes32 root = _newKeyRoot(BOB);
        vm.prank(BOB);
        vm.expectRevert(ISelection.Selection__NotRanked.selector);
        _sendReveal(1, worse, BOB, root, _numberOf(1, worse, BOB, BOB), true);
        _noteEntry(1, worse, BOB, BOB, root);

        vm.warp(vm.getBlockTimestamp() + 50);
        _revealAsOperator(BOB, 1, better, BOB);
        ISelection.Entry[] memory afterwards = _operatorList(1);
        assertEq(afterwards.length, OPERATOR_PLACES);
        uint256 operatorTarget = selection.operatorTarget(1);
        bool bobListed;
        for (uint256 i = 0; i < OPERATOR_PLACES; i++) {
            assertTrue(afterwards[i].solutionHash != worst);
            assertLt(uint256(afterwards[i].solutionHash), operatorTarget);
            if (i > 0) assertLt(uint256(afterwards[i - 1].solutionHash), uint256(afterwards[i].solutionHash));
            if (afterwards[i].miner == BOB) bobListed = true;
        }
        assertTrue(bobListed);
        // The list filled once, and a later change of places does not move that time.
        assertEq(selection.operatorEpochInfo(1).filledAt, filledAt);
        // No seat was taken along the way.
        assertEq(_ranking(1).length, 0);
    }

    function test_reveal_anOperatorLosesItsPlaceToAnEarlierClaimRevealedPlainly() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        uint256 nonce = _mineOperator(BOB, 1, 0, true);
        bytes32 solutionHash = _hash(BOB, 1, nonce);
        // Alice claims a solution mined for Bob, under both targets. Bob claims it after her and
        // stands with it first, so it takes a seat and an operator place.
        vm.prank(ALICE);
        _sendClaim(1, _claimHash(1, nonce, BOB, ALICE));
        _noteClaim(1, _claimHash(1, nonce, BOB, ALICE));
        _claim(BOB, 1, nonce, BOB);
        _revealAsOperator(BOB, 1, nonce, BOB);
        assertEq(_entryAt(1, 0).miner, BOB);
        assertEq(_operatorList(1).length, 1);

        // Alice reveals it without standing. Her claim is the earlier one, so she takes the seat,
        // and Bob's entry loses its operator place too, which leaves the list a place short.
        bytes32 root = _newKeyRoot(ALICE);
        vm.expectEmit();
        emit ISelection.SolutionDisplaced(1, solutionHash, 2);
        vm.prank(ALICE);
        _sendReveal(1, nonce, BOB, root, _numberOf(1, nonce, BOB, ALICE), false);
        _noteEntry(1, nonce, BOB, ALICE, root);
        assertEq(_ranking(1).length, 1);
        assertEq(_entryAt(1, 0).miner, ALICE);
        assertEq(_operatorList(1).length, 0);
    }

    function test_revealAsOperator_refusesASolutionMinedForAnotherAddress() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        uint256 nonce = _mineOperator(ALICE, 1, 0, true);
        // Bob claims a solution mined for Alice. He may still reveal it for a seat, but he cannot
        // stand with it for an operator place.
        _claim(BOB, 1, nonce, ALICE);
        bytes32 root = _newKeyRoot(BOB);
        vm.prank(BOB);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotOwnPayout.selector, ALICE));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, BOB), true);
        _noteEntry(1, nonce, ALICE, BOB, root);
    }

    function test_revealAsOperator_aCopyCannotStandWithASolutionThatLeftTheRanking() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        // Alice reveals a solution for a seat. Ten better solutions then push it out of the
        // ranking, so no entry holds it any more to show that her claim came first.
        uint256 nonce = _mineOperator(ALICE, 1, 0, true);
        bytes32 solutionHash = _hash(ALICE, 1, nonce);
        _claimAndReveal(ALICE, 1, nonce);
        uint256 places = uint256(SEATS) + STANDBYS;
        for (uint256 filled = 0; filled < places;) {
            uint256 better = _mine(CAROL, 1, nextNonce[CAROL]);
            nextNonce[CAROL] = better + 1;
            if (uint256(_hash(CAROL, 1, better)) >= uint256(solutionHash)) continue;
            _claimAndReveal(CAROL, 1, better);
            filled++;
        }
        ISelection.Entry[] memory ranked = _ranking(1);
        for (uint256 i = 0; i < ranked.length; i++) {
            assertTrue(ranked[i].solutionHash != solutionHash);
        }

        // Bob copies the shown solution and tries to stand with it.
        _claim(BOB, 1, nonce, ALICE);
        bytes32 root = _newKeyRoot(BOB);
        vm.prank(BOB);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotOwnPayout.selector, ALICE));
        _sendReveal(1, nonce, ALICE, root, _numberOf(1, nonce, ALICE, BOB), true);
        _noteEntry(1, nonce, ALICE, BOB, root);
        assertEq(_operatorList(1).length, 0);
    }

    function test_revealAsOperator_anEarlierClaimTakesTheSeatOfACopyAndStandsForAPlace() public {
        selection = _deployWithOperators(1000, 100);
        _start();
        uint256 nonce = _mineOperator(ALICE, 1, 0, true);
        // Bob claims a copy after Alice and reveals it without standing: it takes a seat only.
        vm.prank(ALICE);
        _sendClaim(1, _claimHash(1, nonce, ALICE, ALICE));
        _noteClaim(1, _claimHash(1, nonce, ALICE, ALICE));
        _claim(BOB, 1, nonce, ALICE);
        _reveal(BOB, 1, nonce, ALICE);
        assertEq(_operatorList(1).length, 0);

        // Alice stands with her earlier claim: she takes Bob's seat, and a place on the list.
        _revealAsOperator(ALICE, 1, nonce, ALICE);
        assertEq(_ranking(1).length, 1);
        assertEq(_entryAt(1, 0).miner, ALICE);
        assertEq(_operatorList(1).length, 1);
        assertEq(_operatorList(1)[0].miner, ALICE);
    }

    function test_advance_doesNotWaitForTheOperatorList() public {
        selection = _deployWithOperators(1000, 600);
        _start();
        _standNext(ALICE, 1, false);

        // The ranking fills on the goal and is finalized with one operator place of three taken.
        _fillAfter(FILL_GOAL);
        assertEq(selection.miningEpoch(), 2);
        assertEq(selection.operatorEpochInfo(1).filledAt, 0);
        assertEq(_operatorList(1).length, 1);
        assertEq(selection.epochInfo(2).difficulty, 1000);

        // The short list counts with the place it filled over the whole time mining was open:
        // 600 hashes in 600 seconds. Three places in 360 seconds at that power call for a
        // difficulty of 120, so the operators' difficulty falls by the cap.
        assertEq(selection.averageOperatorPower(), 1);
        ISelection.OperatorEpoch memory next = selection.operatorEpochInfo(2);
        assertEq(next.difficulty, 540);
        assertEq(next.places, OPERATOR_PLACES);
        assertEq(_operatorList(2).length, 0);

        // An empty list counts as no work at all, and eases the difficulty again.
        _fillAfter(FILL_GOAL);
        assertEq(selection.averageOperatorPower(), 0);
        assertEq(selection.operatorEpochInfo(3).difficulty, 486);
    }

    function test_operatorDifficulty_risesByTheCapAfterAFastFill() public {
        selection = _deployWithOperators(1000, 500);
        _start();
        uint64 opened = selection.epochInfo(1).miningOpenedAt;
        // The list fills in a tenth of the goal, and the ranking on the goal.
        vm.warp(opened + FILL_GOAL / 10);
        for (uint256 i = 0; i < OPERATOR_PLACES; i++) {
            _standNext(ALICE, 1, false);
        }
        _fillAfter(FILL_GOAL);

        // 500 * 3 hashes in 36 seconds.
        assertEq(selection.averageOperatorPower(), 41);
        assertEq(selection.operatorEpochInfo(2).difficulty, 550);
        assertEq(selection.epochInfo(2).difficulty, 1000);
        // The two histories are apart: the operators' fill leaves the signers' power as it was.
        assertEq(selection.averagePower(), 1000 * PLACES / FILL_GOAL);
    }

    function test_operatorDifficulty_isHeldToTheSigners() public {
        // Both lists start at one difficulty, so every solution is under both targets.
        selection = _deployWithOperators(1000, 1000);
        _start();
        uint64 opened = selection.epochInfo(1).miningOpenedAt;
        vm.warp(opened + FILL_GOAL / 10);
        for (uint256 i = 0; i < OPERATOR_PLACES; i++) {
            _standNext(ALICE, 1, true);
        }
        assertEq(_ranking(1).length, OPERATOR_PLACES);

        // The ranking fills in ten times the goal, so the signers' difficulty falls by the cap.
        // The operator list filled fast and its own history calls for a rise, but its target may
        // not be the stricter of the two.
        _fillAfter(FILL_GOAL * 10);
        assertEq(selection.epochInfo(2).difficulty, 900);
        assertEq(selection.operatorEpochInfo(2).difficulty, 900);
        assertEq(selection.operatorTarget(2), selection.target(2));
    }

    // -------------------- the words of the two lists --------------------

    /// @dev A selection with an operator list whose stored entries the test can look into, where
    ///      Alice, Bob and Carol are registered operators.
    function _deployPooled(uint256 initialDifficulty, uint256 operatorDifficulty)
        internal
        returns (PooledSelection pooled)
    {
        return _deployPooled(initialDifficulty, operatorDifficulty, OPERATOR_PLACES);
    }

    /// @dev The same with an operator list of `places` places.
    function _deployPooled(uint256 initialDifficulty, uint256 operatorDifficulty, uint16 places)
        internal
        returns (PooledSelection pooled)
    {
        register = new HandRegister();
        register.add(ALICE, bytes32(uint256(1)));
        register.add(BOB, bytes32(uint256(2)));
        register.add(CAROL, bytes32(uint256(3)));
        pooled = new PooledSelection(
            _params(initialDifficulty, 50),
            ISelection.OperatorParams({register: register, places: places, initialDifficulty: operatorDifficulty})
        );
        selection = pooled;
    }

    /// @dev Alice reveals her solution `nonce` of epoch 1 under claim `number`, one of several claims
    ///      of it, with the root `root`, standing for an operator place when `standing` is true.
    function _revealUnder(uint256 nonce, uint32 number, bytes32 root, bool standing) internal {
        claimNumberOf[1][_claimHash(1, nonce, ALICE, ALICE)] = number;
        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, root, number, standing);
        _noteEntry(1, nonce, ALICE, ALICE, root);
    }

    /// @dev Alice stands with her next solution of epoch 1 that is under the operators' target alone,
    ///      in one call with no claim. Returns its hash.
    function _standUnclaimed() internal returns (bytes32 solutionHash) {
        uint256 nonce = _mineOperator(ALICE, 1, nextNonce[ALICE], false);
        nextNonce[ALICE] = nonce + 1;
        solutionHash = _hash(ALICE, 1, nonce);
        vm.prank(ALICE);
        _sendReveal(1, nonce, ALICE, bytes32(0), 0, true);
        _noteEntry(1, nonce, ALICE, ALICE, bytes32(0));
    }

    /// @dev Claims Alice's solution `nonce` of epoch 1 `count` times in one call, under the numbers
    ///      from one, and moves to the next block, where it can be revealed under any of them.
    function _claimManyTimes(uint256 nonce, uint256 count) internal {
        bytes32[] memory copies = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            copies[i] = _claimHash(1, nonce, ALICE, ALICE);
        }
        selection.claim(1, copies);
        assertEq(selection.claimCount(), count);
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev The entries of epoch 1's two lists have their words under the first numbers of their own
    ///      pools, one number to a place, and nothing was ever written past the last number the places
    ///      of each list can need.
    function _assertPools(PooledSelection pooled) internal view {
        uint256 ranked = pooled.epochInfo(1).ranked;
        uint256 seen;
        for (uint256 rank = 0; rank < ranked; rank++) {
            uint256 number = pooled.numberAt(1, false, rank);
            assertLt(number, ranked);
            seen |= uint256(1) << number;
        }
        assertEq(seen, (uint256(1) << ranked) - 1);
        uint256 listed = pooled.operatorEpochInfo(1).listed;
        seen = 0;
        for (uint256 place = 0; place < listed; place++) {
            uint256 number = pooled.numberAt(1, true, place);
            assertGe(number, MAX_PLACES);
            assertLt(number, MAX_PLACES + listed);
            seen |= uint256(1) << (number - MAX_PLACES);
        }
        assertEq(seen, (uint256(1) << listed) - 1);
        assertEq(pooled.wordUnder(1, PLACES), bytes32(0));
        assertEq(pooled.wordUnder(1, uint256(MAX_PLACES) + pooled.operatorEpochInfo(1).places), bytes32(0));
    }

    /// @dev One miner goes round with one solution under both targets, many claims of it, and cheap
    ///      solutions for an operator place alone. Each round it reveals the first without standing
    ///      under an earlier claim, which takes that solution off the operator list; stands with a
    ///      new one of the others, which takes the place left open; and stands with the first again
    ///      under a still earlier claim, which displaces its own entry in the ranking and pushes the
    ///      last entry out of the full list. Every round leaves the ranking and the list as a plain
    ///      count has them, with their words under the same few numbers.
    function test_reveal_roundsOfLeavingAndRetakingAPlaceUseNothingUp() public {
        PooledSelection pooled = _deployPooled(1000, 100);
        _start();
        uint256 rounds = 50;
        uint256 both = _mineOperator(ALICE, 1, 0, true);
        bytes32 solutionHash = _hash(ALICE, 1, both);
        _claimManyTimes(both, 2 * rounds + 1);
        bytes32 root = _newKeyRoot(ALICE);

        // The solution takes a seat and the first operator place, under its latest claim, and two
        // solutions for a place alone fill the list behind it.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 number = uint32(2 * rounds + 1);
        _revealUnder(both, number, root, true);
        bytes32[2] memory rest = [_standUnclaimed(), _standUnclaimed()];
        if (rest[0] > rest[1]) (rest[0], rest[1]) = (rest[1], rest[0]);
        _assertPools(pooled);

        for (uint256 round = 0; round < rounds; round++) {
            _revealUnder(both, --number, root, false);
            assertEq(_operatorList(1).length, 2);
            bytes32 fresh = _standUnclaimed();
            assertEq(_operatorList(1).length, 3);
            _revealUnder(both, --number, root, true);

            // The two lowest of the solutions for a place alone stay behind the first.
            if (fresh < rest[1]) rest[1] = fresh;
            if (rest[0] > rest[1]) (rest[0], rest[1]) = (rest[1], rest[0]);
            ISelection.Entry[] memory ranked = _ranking(1);
            assertEq(ranked.length, 1);
            assertEq(ranked[0].solutionHash, solutionHash);
            assertEq(ranked[0].claimNumber, number);
            ISelection.Entry[] memory listed = _operatorList(1);
            assertEq(listed.length, 3);
            assertEq(listed[0].solutionHash, solutionHash);
            assertEq(listed[0].claimNumber, number);
            assertEq(listed[0].keyRoot, root);
            assertEq(listed[1].solutionHash, rest[0]);
            assertEq(listed[2].solutionHash, rest[1]);
            _assertPools(pooled);
        }
        assertEq(number, 1);
        assertEq(selection.epochInfo(1).ranked, 1);
        assertEq(selection.operatorEpochInfo(1).listed, OPERATOR_PLACES);
    }

    /// @dev A miner claims one solution many times and reveals it under each claim in turn, the
    ///      latest first, so that every reveal after the first displaces its own entry. The ranking
    ///      holds the solution once throughout, with its word under the one number it took first.
    function test_reveal_aSolutionRevealedUnderEachOfManyClaimsKeepsItsOneWord() public {
        PooledSelection pooled = _deployPooled(1000, 100);
        _start();
        uint256 copies = 200;
        uint256 nonce = _mine(ALICE, 1, 0);
        bytes32 solutionHash = _hash(ALICE, 1, nonce);
        _claimManyTimes(nonce, copies);
        bytes32 root = _newKeyRoot(ALICE);
        // forge-lint: disable-next-line(unsafe-typecast)
        for (uint32 number = uint32(copies); number > 0; number--) {
            _revealUnder(nonce, number, root, false);
            ISelection.Entry[] memory ranked = _ranking(1);
            assertEq(ranked.length, 1);
            assertEq(ranked[0].solutionHash, solutionHash);
            assertEq(ranked[0].claimNumber, number);
            assertEq(pooled.numberAt(1, false, 0), 0);
        }
        _assertPools(pooled);
        // One place is held, and one word was written for it.
        assertEq(pooled.wordUnder(1, 1), bytes32(0));
        assertEq(pooled.wordUnder(1, MAX_PLACES), bytes32(0));
    }

    /// @dev An operator reveals many solutions for a place alone, with no claim, the worst first, so
    ///      that the list takes each one and, once it is full, drops its last entry for each. The list
    ///      holds the best three so far at every step, with their words under its three numbers.
    function test_revealAsOperator_solutionsRevealedWorstFirstKeepToTheListsWords() public {
        PooledSelection pooled = _deployPooled(1000, 100);
        _start();
        uint256 count = 120;
        uint256[] memory nonces = new uint256[](count);
        bytes32[] memory hashes = new bytes32[](count);
        uint256 from = 0;
        for (uint256 i = 0; i < count; i++) {
            nonces[i] = _mineOperator(ALICE, 1, from, false);
            hashes[i] = _hash(ALICE, 1, nonces[i]);
            from = nonces[i] + 1;
        }
        // The highest hash first.
        for (uint256 i = 0; i < count; i++) {
            for (uint256 j = i + 1; j < count; j++) {
                if (hashes[j] > hashes[i]) {
                    (hashes[i], hashes[j]) = (hashes[j], hashes[i]);
                    (nonces[i], nonces[j]) = (nonces[j], nonces[i]);
                }
            }
        }
        for (uint256 i = 0; i < count; i++) {
            vm.prank(ALICE);
            _sendReveal(1, nonces[i], ALICE, bytes32(0), 0, true);
            _noteEntry(1, nonces[i], ALICE, ALICE, bytes32(0));
            ISelection.Entry[] memory listed = _operatorList(1);
            uint256 held = i < OPERATOR_PLACES ? i + 1 : OPERATOR_PLACES;
            assertEq(listed.length, held);
            // The latest is the best so far, and behind it come the ones revealed just before it.
            for (uint256 place = 0; place < held; place++) {
                assertEq(listed[place].solutionHash, hashes[i - place]);
            }
            _assertPools(pooled);
        }
        // The ranking took none of them, and nothing was written under its numbers.
        assertEq(selection.epochInfo(1).ranked, 0);
        assertEq(pooled.wordUnder(1, 0), bytes32(0));
    }

    /// @dev Six of Alice's solutions of epoch 1 under both targets, the lowest hash first, and one of
    ///      Bob's whose hash is lower than all of theirs.
    function _sixOfAlicesAndABetterOneOfBobs() internal view returns (uint256[] memory alices, uint256 bobs) {
        alices = new uint256[](6);
        bytes32[] memory hashes = new bytes32[](6);
        for (uint256 i = 0; i < 6; i++) {
            alices[i] = _mineOperator(ALICE, 1, i == 0 ? 0 : alices[i - 1] + 1, true);
            hashes[i] = _hash(ALICE, 1, alices[i]);
        }
        for (uint256 i = 0; i < 6; i++) {
            for (uint256 j = i + 1; j < 6; j++) {
                if (hashes[j] < hashes[i]) {
                    (hashes[i], hashes[j]) = (hashes[j], hashes[i]);
                    (alices[i], alices[j]) = (alices[j], alices[i]);
                }
            }
        }
        bobs = _mineOperator(BOB, 1, 0, true);
        while (_hash(BOB, 1, bobs) >= hashes[0]) {
            bobs = _mineOperator(BOB, 1, bobs + 1, true);
        }
    }

    /// @dev The operator of place `place` of epoch 1's operator list of LONG_LIST places, as the picks
    ///      of epoch 2 read it from the list's words: its position in the register plus one, or zero
    ///      for a place the list leaves empty.
    function _operatorOfPlace(uint256 place) internal view returns (uint256) {
        bytes32 seed = keccak256("a pick on each place");
        uint256 at = 0;
        while ((uint256(keccak256(abi.encode(seed, at))) >> 128) % LONG_LIST != place) {
            at++;
        }
        return selection.operatorPicks(2, seed, at, 1)[0];
    }

    /// @dev Where a solution `solutionHash` under the signers' target belongs on epoch 1's operator list
    ///      is `place`, and the list holds it there exactly when `held` is true.
    function _assertListPosition(PooledSelection pooled, bytes32 solutionHash, uint256 place, bool held) internal view {
        uint256 prefix = pooled.prefixFor(solutionHash, true, pooled.epochInfo(1).signerShift);
        (uint256 position, bool found) = pooled.positionOf(1, true, prefix);
        assertEq(position, place);
        assertEq(found, held);
    }

    /// @dev A list of LONG_LIST places takes two words: five places in the first and two in the second.
    ///      Alice's worst of six solutions under both targets enters it first, under the later of two
    ///      claims, then her other five, and last Bob's, better than all of hers: it takes the best
    ///      place, in the first word, under the list's highest number. Alice then reveals her worst
    ///      again without standing, under her earlier claim, and it gives up the last place, in the
    ///      second word. Bob's entry moves to the number that came free, with its operator, and the
    ///      list's words, numbers and operators are its six entries'.
    function test_reveal_aPlaceDroppedFromTheSecondWordRenumbersAnEntryInTheFirst() public {
        PooledSelection pooled = _deployPooled(1000, 100, LONG_LIST);
        _start();
        (uint256[] memory alices, uint256 bobs) = _sixOfAlicesAndABetterOneOfBobs();
        _claimManyTimes(alices[5], 2);
        bytes32 root = _newKeyRoot(ALICE);
        _revealUnder(alices[5], 2, root, true);
        for (uint256 i = 0; i < 5; i++) {
            _claimAndStand(ALICE, 1, alices[i]);
        }
        _claimAndStand(BOB, 1, bobs);
        assertEq(_operatorList(1).length, LONG_LIST);
        assertEq(pooled.numberAt(1, true, 0), MAX_PLACES + LONG_LIST - 1);
        assertEq(pooled.numberAt(1, true, LONG_LIST - 1), MAX_PLACES);

        _revealUnder(alices[5], 1, root, false);
        // Her worst keeps its seat, under the earlier claim.
        assertEq(_ranking(1)[PLACES - 1].solutionHash, _hash(ALICE, 1, alices[5]));
        assertEq(_ranking(1)[PLACES - 1].claimNumber, 1);
        ISelection.Entry[] memory listed = _operatorList(1);
        assertEq(listed.length, LONG_LIST - 1);
        assertEq(listed[0].solutionHash, _hash(BOB, 1, bobs));
        assertEq(listed[0].miner, BOB);
        for (uint256 place = 1; place < listed.length; place++) {
            assertEq(listed[place].solutionHash, _hash(ALICE, 1, alices[place - 1]));
        }
        assertEq(pooled.numberAt(1, true, 0), MAX_PLACES);
        _assertPools(pooled);
        // The picks read Bob's operator at his place, Alice's at hers, and nobody's at the one left empty.
        for (uint256 place = 0; place < LONG_LIST; place++) {
            uint256 expected = place < listed.length ? register.operatorSlot(place == 0 ? BOB : ALICE) : 0;
            assertEq(_operatorOfPlace(place), expected);
        }
        // Each entry is found at its place, and Alice's worst at none.
        for (uint256 place = 0; place < listed.length; place++) {
            _assertListPosition(pooled, listed[place].solutionHash, place, true);
        }
        _assertListPosition(pooled, _hash(ALICE, 1, alices[5]), listed.length, false);
    }

    // -------------------- the prefix a word keeps --------------------

    /// @dev The logarithm to base two of `value`, rounded down.
    function _log2(uint256 value) internal pure returns (uint8 log) {
        while (value >> (log + 1) != 0) {
            log++;
        }
    }

    function test_start_keepsTheLogarithmOfEachDifficulty() public {
        // With no operator list both are the signers'.
        selection = _deploy(1000);
        _start();
        assertEq(selection.epochInfo(1).signerShift, 9);
        assertEq(selection.epochInfo(1).operatorShift, 9);

        selection = _deployWithOperators(1000, 100);
        _start();
        assertEq(selection.epochInfo(1).signerShift, 9);
        assertEq(selection.epochInfo(1).operatorShift, 6);

        // Each epoch's are those of its own two difficulties: the ranking filled slowly and nobody
        // stood for the operator list, so both fell by the cap.
        _fillAfter(FILL_GOAL * 10);
        ISelection.Epoch memory next = selection.epochInfo(2);
        assertEq(next.difficulty, 900);
        assertEq(next.signerShift, 9);
        assertEq(selection.operatorEpochInfo(2).difficulty, 90);
        assertEq(next.operatorShift, 6);
    }

    /// @dev The signers' difficulty is 2^12 and the operators' is one, so a prefix measured from the
    ///      operators' target would keep the first 40 bits of a ranked solution's hash, twelve of them
    ///      zero. A ranked entry's word keeps the 39 bits after those twelve, and a hash that shares
    ///      the solution's first 40 bits and differs in a later one of the 39 is another solution to
    ///      the ranking.
    function test_prefix_aSignersSolutionKeepsItsBitsHoweverEasyTheOperatorsTargetIs() public {
        PooledSelection pooled = _deployPooled(1 << 12, 1);
        _start();
        assertEq(selection.epochInfo(1).signerShift, 12);
        assertEq(selection.epochInfo(1).operatorShift, 0);
        uint256 solution = uint256(_revealNext(ALICE, 1));

        uint256 kept = uint256(selection.wordsOf(1, false)[0]) >> 216;
        assertEq(kept, solution >> 205);
        uint256 twin = solution ^ (uint256(1) << 210);
        assertEq(twin >> 216, solution >> 216);
        (uint256 rank, bool held) = pooled.positionOf(1, false, pooled.prefixFor(bytes32(twin), true, 12));
        assertFalse(held);
        assertLe(rank, 1);
        (rank, held) = pooled.positionOf(1, false, pooled.prefixFor(bytes32(solution), true, 12));
        assertTrue(held);
        assertEq(rank, 0);
    }

    /// @dev A solution under the signers' target and one under the operators' alone can share the 39
    ///      bits their words keep, each measured from its own target. The bit above them tells the two
    ///      apart, so the operator list takes them for two solutions, the signers' one first.
    function test_prefix_aSignersSolutionAndAnOperatorsWithTheSameBitsDoNotTie() public {
        PooledSelection pooled = _deployPooled(1 << 12, 1);
        _start();
        uint256 solution = uint256(_standUnclaimed());

        // The operators' difficulty makes no bit zero, so the word keeps the hash's first 39 bits,
        // under a bit that says the solution is not under the signers' target.
        uint256 bits = solution >> 217;
        uint256 kept = uint256(selection.wordsOf(1, true)[0]) >> 216;
        assertEq(kept, (uint256(1) << 39) | bits);

        // A hash under the signers' target with the same 39 bits after its twelve zero ones.
        uint256 twin = bits << 205;
        assertLt(twin, selection.target(1));
        uint256 twinPrefix = pooled.prefixFor(bytes32(twin), true, 12);
        assertEq(twinPrefix, bits);
        (uint256 place, bool held) = pooled.positionOf(1, true, twinPrefix);
        assertFalse(held);
        assertEq(place, 0);
        (place, held) = pooled.positionOf(1, true, kept);
        assertTrue(held);
        assertEq(place, 0);
    }

    /// @dev Whatever the two difficulties are, the lower of two hashes never has the higher prefix,
    ///      on either side of the signers' target or across it, so a list in the order of its
    ///      prefixes is in the order of its hashes.
    function testFuzz_prefix_neverPutsALowerHashBehindAHigherOne(
        uint256 difficulty,
        uint256 operatorDifficulty,
        uint256 low,
        uint256 high
    ) public {
        PooledSelection pooled = _deployPooled(1000, 100);
        difficulty = bound(difficulty, 1, 1 << 200);
        operatorDifficulty = bound(operatorDifficulty, 1, difficulty);
        uint256 target = type(uint256).max / difficulty;
        uint256 operatorTarget = type(uint256).max / operatorDifficulty;
        low = bound(low, 0, operatorTarget - 1);
        high = bound(high, low, operatorTarget - 1);

        uint8 shift = _log2(difficulty);
        uint8 operatorShift = _log2(operatorDifficulty);
        uint256 lowPrefix = pooled.prefixFor(bytes32(low), low < target, low < target ? shift : operatorShift);
        uint256 highPrefix = pooled.prefixFor(bytes32(high), high < target, high < target ? shift : operatorShift);
        assertLe(lowPrefix, highPrefix);
        // A prefix is 40 bits, the top one set for a hash that is not under the signers' target.
        assertEq(lowPrefix >> 39, low < target ? 0 : 1);
        assertEq(highPrefix >> 39, high < target ? 0 : 1);
    }
}
