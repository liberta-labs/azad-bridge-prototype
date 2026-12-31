// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test, Vm} from "forge-std/Test.sol";
import {Selection} from "../../src/Selection.sol";
import {IEpochController} from "../../src/interfaces/IEpochController.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";
import {KeyListLib} from "../../src/libraries/KeyListLib.sol";
import {PuzzleLib} from "../../src/libraries/PuzzleLib.sol";
import {BlockHeaders} from "../utils/BlockHeaders.sol";
import {HandRegister} from "../utils/HandRegister.sol";
import {SelectionBook} from "../utils/SelectionBook.sol";

/// @dev Selection with the storage of a draw marked as used by an earlier one, as every draw's is once
///      the epochs have gone round their storage. A check-in then writes over a word in place of
///      filling one.
contract UsedSelection is Selection {
    constructor(Params memory params, OperatorParams memory operators) Selection(msg.sender, params, operators) {}

    function useStorageOf(uint64 epoch) external {
        _draws[_slotOf(epoch)].seed = keccak256("an earlier draw's seed");
        for (uint256 pick = 0; pick < SIGNER_PICKS; pick++) {
            _checkIns[_checkInAt(epoch, pick)] = uint256(keccak256(abi.encode("an earlier check-in", pick)));
        }
    }
}

/// @dev What mining and the draw of the committee cost at the design's sizes: rankings of 10 places,
///      operator lists of 5, and 20 seats and 10 standbys drawn with 40 picks. Posts sent alone stand
///      beside the same posts sent in one call, an operator's solution that needs no claim beside one
///      that does, and the check-ins of a short credit window beside those of the design's week, whose
///      keys have a longer path in their list. Every test is isolated, so each call that changes the
///      contract is a transaction of its own and its figure is the whole transaction's: its base cost,
///      its posted data and its execution, with every storage slot it reaches cold. The check of a key
///      changes nothing, so its figure is its execution alone. `forge test -vv` prints them.
contract EpochGasTest is Test, IEpochController, SelectionBook {
    uint16 internal constant SEATS = 20;
    uint16 internal constant STANDBYS = 10;
    uint256 internal constant PLACES = 30;
    uint16 internal constant RANKED = 10;
    uint16 internal constant PICKS = 40;
    uint64 internal constant CHECK_IN_WINDOW = 600;
    uint64 internal constant FILL_GOAL = 360;
    uint256 internal constant DIFFICULTY = 64;
    /// @dev The rankings the measured draw picks from, enough for its picks to land on more credits than
    ///      it has places, and the epoch of that draw.
    uint64 internal constant RANKINGS = 15;
    uint64 internal constant DRAW = RANKINGS + 1;
    /// @dev The credit windows compared: the full-size run's 20 epochs, and a week of ten-minute ones.
    uint32 internal constant SHORT_WINDOW = 20;
    uint32 internal constant WEEK = 1008;
    /// @dev The solutions a ranking of 10 sees after the first that fill it, each of which enters
    ///      where the ranking then stands: five, about what a live epoch sends.
    uint256 internal constant EXTRA = 5;
    address internal constant MINER = address(0x3117E2);
    uint16 internal constant OPERATOR_PLACES = 5;
    /// @dev The share of the operators' target the signers' is in these tests: one part in this many.
    uint256 internal constant OPERATOR_EASE = 8;
    address internal constant OPERATOR = address(0x0BE6);

    Selection internal selection;
    bool internal endKnown;
    uint64 internal endAt;
    uint256 internal nextNonce;
    /// @dev The key behind each root the tests register, with its path.
    mapping(bytes32 root => ISelection.Key) internal keyOf;

    function epochEnd() external view returns (bool, uint64) {
        return (endKnown, endAt);
    }

    function _book() internal view override returns (ISelection) {
        return selection;
    }

    // -------------------- mining alone and in one call --------------------

    /// @dev Fifteen solutions for ten places, by fifteen calls of each kind and by one of each. The
    ///      epochs before have filled every slot of the rankings' storage, as a chain long under way
    ///      has.
    /// forge-config: default.isolate = true
    function test_gas_miningAloneAndInOneCall() public {
        _deploy(1);
        while (selection.miningEpoch() <= selection.RING_EPOCHS() + 1) {
            _mine(selection.miningEpoch(), false);
            _open();
        }
        uint64 epoch = selection.miningEpoch();
        uint256 snapshot = vm.snapshotState();
        (uint256 claims, uint256 reveals) = _mine(epoch, false);
        emit log_named_uint("gas: 15 solutions claimed, a call each", claims);
        emit log_named_uint("gas: 15 solutions revealed, a call each", reveals);
        vm.revertToState(snapshot);
        (claims, reveals) = _mine(epoch, true);
        emit log_named_uint("gas: 15 solutions claimed in one call", claims);
        emit log_named_uint("gas: 15 solutions revealed in one call", reveals);
        assertTrue(selection.isFull(epoch));
    }

    // -------------------- an operator's solution --------------------

    /// @dev An operator's solution that takes the first place of a full operator list, sent three ways
    ///      from the same state: in one call, when it is over the signers' target; in a claim and a
    ///      reveal, when it is under both targets and takes a rank beside its operator place; and the
    ///      same when the ranking is full of better ones. The epochs before have filled every slot of
    ///      the rankings' storage.
    /// forge-config: default.isolate = true
    function test_gas_anOperatorsSolutionInOneCallAndInTwo() public {
        _deploy(1);
        while (selection.miningEpoch() <= selection.RING_EPOCHS() + 1) {
            uint64 before = selection.miningEpoch();
            _mine(before, true);
            _fillOperatorList(before);
            _sendInTwoCalls(before, _nonceIn(before, 0, _worstRanked(before)));
            _open();
        }
        uint64 epoch = selection.miningEpoch();
        _mine(epoch, true);
        _fillOperatorList(epoch);
        uint256 target = selection.target(epoch);
        uint256 worstRanked = _worstRanked(epoch);
        uint256 alone = _nonceIn(epoch, target, selection.operatorTarget(epoch) / 2);
        uint256 inBoth = _nonceIn(epoch, 0, worstRanked);
        uint256 inTheListOnly = _nonceIn(epoch, worstRanked, target);

        uint256 snapshot = vm.snapshotState();
        vm.prank(OPERATOR);
        _sendReveal(epoch, alone, OPERATOR, bytes32(0), 0, true);
        emit log_named_uint("gas: an operator's solution in its one call", vm.lastCallGas().gasTotalUsed);
        vm.revertToState(snapshot);

        (uint256 claimed, uint256 revealed) = _sendInTwoCalls(epoch, inBoth);
        emit log_named_uint("gas: one that takes a rank too, its claim", claimed);
        emit log_named_uint("gas: one that takes a rank too, its reveal", revealed);
        vm.revertToState(snapshot);

        (claimed, revealed) = _sendInTwoCalls(epoch, inTheListOnly);
        emit log_named_uint("gas: one under both targets that takes no rank, its claim", claimed);
        emit log_named_uint("gas: one under both targets that takes no rank, its reveal", revealed);
    }

    /// @dev Claims and reveals a solution of OPERATOR's under both targets, standing for an operator
    ///      place, and returns what each call cost.
    function _sendInTwoCalls(uint64 epoch, uint256 nonce) internal returns (uint256 claimed, uint256 revealed) {
        bytes32 claimHash = PuzzleLib.claimHash(epoch, nonce, OPERATOR, OPERATOR);
        vm.prank(OPERATOR);
        _sendClaim(epoch, claimHash);
        claimed = vm.lastCallGas().gasTotalUsed;
        uint32 number = selection.claimCount();
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(OPERATOR);
        _sendReveal(epoch, nonce, OPERATOR, keccak256(abi.encode("list", nonce)), number, true);
        revealed = vm.lastCallGas().gasTotalUsed;
    }

    /// @dev Fills the operator list with solutions of OPERATOR's from the upper half of the hashes
    ///      under its target, so one from the lower half takes the first place.
    function _fillOperatorList(uint64 epoch) internal {
        uint256 limit = selection.operatorTarget(epoch);
        for (uint256 i = 0; i < OPERATOR_PLACES; i++) {
            uint256 nonce = _nonceIn(epoch, limit / 2, limit);
            vm.prank(OPERATOR);
            _sendReveal(epoch, nonce, OPERATOR, bytes32(0), 0, true);
        }
        assertEq(selection.operatorEpochInfo(epoch).listed, OPERATOR_PLACES);
    }

    /// @dev The next nonce of OPERATOR's whose puzzle hash is at least `from` and under `below`.
    function _nonceIn(uint64 epoch, uint256 from, uint256 below) internal returns (uint256) {
        bytes32 seed = selection.epochInfo(epoch).seed;
        uint256 hash;
        do {
            hash = uint256(PuzzleLib.solutionHash(seed, epoch, OPERATOR, nextNonce++));
        } while (hash < from || hash >= below);
        return nextNonce - 1;
    }

    /// @dev The least a hash has to be to rank behind the last place of a full ranking, from the bits
    ///      of it the place's word keeps: the top bit of its 40 is zero for a ranked solution, and
    ///      the 39 below are the hash's bits after the ones the signers' difficulty makes zero.
    function _worstRanked(uint64 epoch) internal view returns (uint256) {
        bytes32[] memory words = selection.wordsOf(epoch, false);
        uint256 prefix = uint256(words[words.length - 1]) >> 216;
        return ((prefix + 1) << 217) >> selection.epochInfo(epoch).signerShift;
    }

    // -------------------- the draw --------------------

    /// forge-config: default.isolate = true
    function test_gas_thirtyCheckInsWithAWindowOfTwentyEpochs() public {
        _measureDraw(SHORT_WINDOW, "20 epochs: ");
    }

    /// forge-config: default.isolate = true
    function test_gas_thirtyCheckInsWithAWindowOfAWeek() public {
        _measureDraw(WEEK, "a week: ");
    }

    /// @dev Checks in for the thirty picks that fill a draw of the committee, in an order that has nothing
    ///      to do with their places, a call each and then in one call. Beside them, the check of one key
    ///      as the ceremony makes it.
    function _measureDraw(uint32 window, string memory label) internal {
        _deploy(window);
        (uint8 prefix, bytes32 x) = _freshKey();
        for (uint64 epoch = 1; epoch <= RANKINGS; epoch++) {
            _fillWithCredit(epoch, prefix, x);
            _open();
        }
        UsedSelection(address(selection)).useStorageOf(DRAW);
        uint64 seedBlock = selection.drawInfo(DRAW).seedBlock;
        vm.roll(seedBlock + 1);
        bytes memory header = BlockHeaders.header(seedBlock, keccak256("the measured draw"));
        vm.setBlockhash(seedBlock, keccak256(header));
        selection.fixDrawSeed(header);
        emit log_named_uint(string.concat(label, "gas: the draw's seed stored"), vm.lastCallGas().gasTotalUsed);

        ISelection.CheckIn[] memory thirty = _firstThirty();
        uint256 snapshot = vm.snapshotState();
        uint256 total;
        uint256 least = type(uint256).max;
        uint256 most;
        for (uint256 i = 0; i < PLACES; i++) {
            ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
            one[0] = thirty[(i * 7 + 3) % PLACES];
            uint256 used = _checkIn(one);
            total += used;
            if (used < least) least = used;
            if (used > most) most = used;
        }
        assertEq(selection.drawnCredits(DRAW).length, PLACES);
        emit log_named_uint(string.concat(label, "gas: thirty check-ins, a call each"), total);
        emit log_named_uint(string.concat(label, "gas: one of them on average"), total / PLACES);
        emit log_named_uint(string.concat(label, "gas: the cheapest of them"), least);
        emit log_named_uint(string.concat(label, "gas: the dearest of them"), most);

        ISelection.Entry memory first = _drawnAt(DRAW, 0);
        selection.checkKey(DRAW, 0, first, keyOf[first.keyRoot]);
        emit log_named_uint(
            string.concat(label, "gas: one key checked, its execution alone"), vm.lastCallGas().gasTotalUsed
        );

        vm.revertToState(snapshot);
        emit log_named_uint(string.concat(label, "gas: thirty check-ins in one call"), _checkIn(thirty));
        assertEq(selection.drawnCredits(DRAW).length, PLACES);
    }

    /// @dev MINER's check-ins for the first thirty picks of the measured draw that a credit counts at.
    function _firstThirty() internal view returns (ISelection.CheckIn[] memory thirty) {
        uint64[] memory picked = _picks(DRAW);
        thirty = new ISelection.CheckIn[](PLACES);
        uint256 count;
        for (uint256 pick = 0; count < PLACES; pick++) {
            if (_firstPick(picked, picked[pick]) != pick) continue;
            ISelection.Entry memory entry = _entryOfCredit(picked[pick], false);
            ISelection.Key memory key = keyOf[entry.keyRoot];
            // forge-lint: disable-next-line(unsafe-typecast)
            thirty[count++] = ISelection.CheckIn({pick: uint8(pick), entry: entry, key: key, y: _yOf(key)});
        }
    }

    function _checkIn(ISelection.CheckIn[] memory checkIns) internal returns (uint256) {
        vm.prank(MINER);
        selection.checkIn(DRAW, checkIns);
        return vm.lastCallGas().gasTotalUsed;
    }

    // -------------------- helpers --------------------

    function _deploy(uint32 window) internal {
        HandRegister register = new HandRegister();
        register.add(OPERATOR, bytes32(uint256(1)));
        selection = new UsedSelection(
            ISelection.Params({
                minEpochTime: 600,
                fillGoal: FILL_GOAL,
                lateFillTick: 36,
                revealWindow: 120,
                powerWindow: 50,
                maxStepBps: 1000,
                initialDifficulty: DIFFICULTY,
                creditWindow: window,
                seedDistance: 5,
                signerPicks: PICKS,
                checkInWindow: CHECK_IN_WINDOW,
                ringEpochs: window + 3,
                rankedPlaces: RANKED
            }),
            ISelection.OperatorParams({
                register: register, places: OPERATOR_PLACES, initialDifficulty: DIFFICULTY / OPERATOR_EASE
            })
        );
        selection.start(SEATS, STANDBYS);
        vm.roll(vm.getBlockNumber() + 1);
        selection.fixSeed();
    }

    /// @dev MINER's next solutions of the epoch: the ten that fill the ranking, then EXTRA that each
    ///      beat its last place where it then stands. Each comes with the root of a list of its own.
    function _find(uint64 epoch) internal returns (ISelection.Solution[] memory found) {
        found = new ISelection.Solution[](RANKED + EXTRA);
        bytes32 seed = selection.epochInfo(epoch).seed;
        uint256[] memory ranked = new uint256[](RANKED);
        for (uint256 i = 0; i < RANKED; i++) {
            ranked[i] = selection.target(epoch);
        }
        for (uint256 i = 0; i < found.length; i++) {
            uint256 hash;
            do {
                hash = uint256(PuzzleLib.solutionHash(seed, epoch, MINER, nextNonce++));
            } while (hash >= ranked[RANKED - 1]);
            uint256 at = RANKED - 1;
            for (; at > 0 && ranked[at - 1] > hash; at--) {
                ranked[at] = ranked[at - 1];
            }
            ranked[at] = hash;
            found[i] = ISelection.Solution({
                nonce: nextNonce - 1,
                payout: MINER,
                keyRoot: keccak256(abi.encode("list", epoch, i)),
                // forge-lint: disable-next-line(unsafe-typecast)
                claimNumber: uint32(i + 1)
            });
        }
    }

    /// @dev Claims and reveals an epoch's solutions, each in calls of its own or all in one of each
    ///      kind, and returns what the two kinds cost.
    function _mine(uint64 epoch, bool together) internal returns (uint256 claims, uint256 reveals) {
        ISelection.Solution[] memory found = _find(epoch);
        uint256 calls = together ? 1 : found.length;
        uint256 each = found.length / calls;
        vm.startPrank(MINER);
        for (uint256 c = 0; c < calls; c++) {
            bytes32[] memory hashes = new bytes32[](each);
            for (uint256 i = 0; i < each; i++) {
                hashes[i] = PuzzleLib.claimHash(epoch, found[c * each + i].nonce, MINER, MINER);
            }
            selection.claim(epoch, hashes);
            claims += vm.lastCallGas().gasTotalUsed;
        }
        vm.roll(vm.getBlockNumber() + 1);
        for (uint256 c = 0; c < calls; c++) {
            ISelection.Solution[] memory shown = new ISelection.Solution[](each);
            for (uint256 i = 0; i < each; i++) {
                shown[i] = found[c * each + i];
            }
            selection.reveal(epoch, shown, false);
            reveals += vm.lastCallGas().gasTotalUsed;
        }
        vm.stopPrank();
        // An isolated call pays a transaction's base cost. Without it these figures mean nothing.
        assertGt(claims, 21_000 * calls);
    }

    /// @dev Fills an epoch's ranking with solutions of MINER's whose lists hold the key (`prefix`,
    ///      `x`) for the measured draw, each with a path of its own.
    function _fillWithCredit(uint64 epoch, uint8 prefix, bytes32 x) internal {
        bytes32 seed = selection.epochInfo(epoch).seed;
        uint256 target = selection.target(epoch);
        uint256 depth = KeyListLib.depthOf(selection.CREDIT_WINDOW());
        for (uint256 i = 0; i < RANKED; i++) {
            while (uint256(PuzzleLib.solutionHash(seed, epoch, MINER, nextNonce)) >= target) nextNonce++;
            bytes32 claimHash = PuzzleLib.claimHash(epoch, nextNonce, MINER, MINER);
            vm.prank(MINER);
            _sendClaim(epoch, claimHash);
            _noteClaim(epoch, claimHash);
            vm.roll(vm.getBlockNumber() + 1);
            bytes32 root = _listWith(DRAW - epoch - 1, prefix, x, depth, keccak256(abi.encode(epoch, i)));
            uint32 number = _numberOf(epoch, nextNonce, MINER, MINER);
            vm.prank(MINER);
            _sendReveal(epoch, nextNonce, MINER, root, number, false);
            _noteEntry(epoch, nextNonce, MINER, MINER, root);
            nextNonce++;
        }
    }

    /// @dev The root of a list of MINER's of `depth` levels that holds the key at `position`, with
    ///      hashes of `salt` in the place of its other branches, which a path never looks into.
    function _listWith(uint256 position, uint8 prefix, bytes32 x, uint256 depth, bytes32 salt)
        internal
        returns (bytes32 root)
    {
        bytes32[] memory proof = new bytes32[](depth);
        root = KeyListLib.leaf(MINER, position, prefix, x);
        for (uint256 d = 0; d < depth; d++) {
            proof[d] = keccak256(abi.encode(salt, d));
            root = (position >> d) & 1 == 0
                ? keccak256(abi.encode(root, proof[d]))
                : keccak256(abi.encode(proof[d], root));
        }
        keyOf[root] = ISelection.Key({prefix: prefix, x: x, proof: proof});
    }

    /// @dev Finalizes the ranking being mined, for whose draw nobody checks in, and opens the next.
    function _open() internal {
        uint64 epoch = selection.miningEpoch();
        endKnown = true;
        endAt = selection.epochInfo(epoch).miningOpenedAt + 600;
        uint64 at = selection.revealsCloseAt(epoch);
        if (vm.getBlockTimestamp() < at) vm.warp(at);
        // A draw nobody seeds is void once its seed block is out of reach.
        uint64 seedBlock = selection.drawInfo(epoch).seedBlock;
        if (seedBlock != 0) vm.roll(uint256(seedBlock) + 257);
        selection.advance(SEATS, STANDBYS, 0, 0);
        endKnown = false;
        vm.roll(vm.getBlockNumber() + 1);
        selection.fixSeed();
    }
}
