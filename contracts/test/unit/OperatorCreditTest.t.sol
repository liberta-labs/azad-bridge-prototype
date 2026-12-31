// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ISelection} from "../../src/interfaces/ISelection.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";
import {Selection} from "../../src/Selection.sol";
import {HandRegister} from "../utils/HandRegister.sol";
import {CreditFixture} from "./CreditTest.t.sol";

/// @dev Operator credit and the picks from it (SPEC.md section 8, settled). The test contract is the
///      controller. Operators mine places on the operator list, mined for their own address, beside
///      the signers' ranking, and each place of a finalized list is a credit the picks of the next
///      epochs can land on.
abstract contract OperatorCreditFixture is CreditFixture {
    HandRegister internal register;

    function _deployOperators(uint32 window, uint16 places) internal returns (Selection) {
        register = new HandRegister();
        // An operators' target easier than the signers', so an operator place need not win a seat.
        return new Selection(
            address(this),
            _params(window),
            ISelection.OperatorParams({register: register, places: places, initialDifficulty: 2})
        );
    }

    /// @dev Operator `i`, which is in the register from the first time it is asked for.
    function _operator(uint256 i) internal returns (address operator) {
        // forge-lint: disable-next-line(unsafe-typecast)
        operator = address(uint160(0x0BE50000 + i));
        if (register.operatorSlot(operator) == 0) register.add(operator, bytes32(i + 1));
    }

    /// @dev `operator`'s next nonce for the epoch being mined that is under the operators' target
    ///      alone, so it takes no seat.
    function _nextOperatorNonce(address operator, uint64 epoch) internal returns (uint256 nonce) {
        bytes32 seed = _seed(epoch);
        uint256 operatorTarget = selection.operatorTarget(epoch);
        uint256 target = selection.target(epoch);
        for (nonce = nextNonce[operator];; nonce++) {
            uint256 hash = uint256(keccak256(abi.encode(seed, epoch, operator, nonce)));
            if (hash < operatorTarget && hash >= target) break;
        }
        nextNonce[operator] = nonce + 1;
    }

    /// @dev `operator` mines a place on the operator list of the epoch being mined and reveals it in
    ///      one call, where the list takes it.
    function _minePlace(address operator) internal {
        uint64 epoch = selection.miningEpoch();
        uint256 nonce = _nextOperatorNonce(operator, epoch);
        ISelection.Solution[] memory one = new ISelection.Solution[](1);
        one[0] = ISelection.Solution({nonce: nonce, payout: operator, keyRoot: bytes32(0), claimNumber: 0});
        vm.prank(operator);
        try selection.reveal(epoch, one, true) {
            _noteEntry(epoch, nonce, operator, operator, bytes32(0));
        } catch {}
    }

    /// @dev Operators 0 to `count - 1` mine a place each in the epoch being mined, which the signers
    ///      then fill, and the epoch opens.
    function _mineListAndOpen(uint256 count) internal {
        for (uint256 i = 0; i < count; i++) {
            _minePlace(_operator(i));
        }
        _epoch(keccak256(abi.encode("operators", selection.miningEpoch())), 0);
    }

    /// @dev Where pick `at` of `epoch` lands, worked out apart from the contract: one of the `window`
    ///      epochs before it, and one of the list's `places`.
    function _landing(uint64 epoch, bytes32 seed, uint256 at, uint256 window, uint256 places)
        internal
        pure
        returns (uint64 from, uint256 place)
    {
        uint256 random = uint256(keccak256(abi.encode(seed, at)));
        // A remainder by the window, which is far below 2^64.
        // forge-lint: disable-next-line(unsafe-typecast)
        from = epoch - uint64(window) + uint64(random % window);
        place = (random >> 128) % places;
    }

    /// @dev Checks `count` picks of `epoch` from `seed` against the places of the lists they land on.
    function _checkPicks(uint64 epoch, bytes32 seed, uint256 count, uint256 window, uint256 places) internal view {
        ISelection.Entry[][] memory lists = new ISelection.Entry[][](window + 1);
        for (uint64 from = epoch - uint64(window); from < epoch; from++) {
            lists[epoch - from] = _operatorList(from);
        }
        uint256[] memory picks = selection.operatorPicks(epoch, seed, 0, count);
        assertEq(picks.length, count);
        for (uint256 at = 0; at < count; at++) {
            (uint64 from, uint256 place) = _landing(epoch, seed, at, window, places);
            ISelection.Entry[] memory listed = lists[epoch - from];
            assertEq(picks[at], place < listed.length ? register.operatorSlot(listed[place].miner) : 0);
        }
    }
}

contract OperatorCreditTest is OperatorCreditFixture {
    uint16 internal constant OPERATOR_PLACES = 3;

    function setUp() public {
        selection = _deployOperators(WINDOW, OPERATOR_PLACES);
    }

    function test_operatorCredit_isEachPlaceOfAFinalizedOperatorList() public {
        _start();
        _mineListAndOpen(3);
        ISelection.Entry[] memory listed = _operatorList(1);
        assertEq(listed.length, OPERATOR_PLACES);
        for (uint256 place = 0; place < listed.length; place++) {
            // An operator place signs for no seat, so it carries no keys.
            assertEq(listed[place].keyRoot, bytes32(0));
        }
        // The list's record lasts through the window and the ceremony of its last draw.
        for (uint256 i = 0; i < WINDOW; i++) {
            _epoch(keccak256(abi.encode(i)), 0);
        }
        ISelection.Entry[] memory later = _operatorList(1);
        for (uint256 place = 0; place < listed.length; place++) {
            assertEq(later[place].solutionHash, listed[place].solutionHash);
        }
    }

    /// @dev A pick of an epoch is a place of one of the lists of the window before it. The list of
    ///      the epoch itself, which is final by the time the epoch opens, is not one of them, nor is
    ///      one past the window.
    function testFuzz_operatorPicks_landOnThePlacesOfTheWindowsLists(bytes32 seed) public {
        _start();
        for (uint256 e = 1; e <= WINDOW + 1; e++) {
            // The operators change with the epoch, so a pick shows which list it came from.
            for (uint256 i = 0; i < 3; i++) {
                _minePlace(_operator(10 * e + i));
            }
            _epoch(keccak256(abi.encode("window", e)), 0);
        }
        // Epoch WINDOW + 1 has just opened, and its picks are from the lists of epochs 1 to WINDOW.
        _checkPicks(WINDOW + 1, seed, 40, WINDOW, OPERATOR_PLACES);
        uint256 last = register.operatorSlot(_operator(10 * (WINDOW + 1)));
        uint256[] memory picks = selection.operatorPicks(WINDOW + 1, seed, 0, 40);
        for (uint256 at = 0; at < 40; at++) {
            assertLt(picks[at], last);
        }
        // Epoch WINDOW + 2's leave the first list out.
        _mineListAndOpen(0);
        uint256 firsts = 3;
        picks = selection.operatorPicks(WINDOW + 2, seed, 0, 40);
        for (uint256 at = 0; at < 40; at++) {
            assertGt(picks[at], firsts);
        }
    }

    function testFuzz_operatorPicks_areTheSameAskedForAFewAtATime(bytes32 seed, uint8 split) public {
        _start();
        for (uint256 e = 1; e <= WINDOW; e++) {
            _mineListAndOpen(3);
        }
        split = uint8(_bound(split, 0, 40));
        uint256[] memory all = selection.operatorPicks(WINDOW + 1, seed, 5, 40);
        uint256[] memory first = selection.operatorPicks(WINDOW + 1, seed, 5, split);
        uint256[] memory rest = selection.operatorPicks(WINDOW + 1, seed, 5 + uint256(split), 40 - uint256(split));
        for (uint256 at = 0; at < 40; at++) {
            assertEq(at < split ? first[at] : rest[at - split], all[at]);
        }
    }

    /// @dev Every live credit has the same chance, so an operator's share of the picks is its share of
    ///      the places mined in the window.
    function test_operatorPicks_giveEachLiveCreditTheSameChance() public {
        _start();
        // Operator 0 holds two places of three in each list, and operator 1 the third.
        for (uint256 e = 1; e <= WINDOW; e++) {
            _minePlace(_operator(0));
            _minePlace(_operator(1));
            _minePlace(_operator(0));
            _epoch(keccak256(abi.encode("shares", e)), 0);
        }
        uint256[] memory picks = selection.operatorPicks(WINDOW + 1, keccak256("chance"), 0, 3000);
        uint256 first;
        for (uint256 at = 0; at < picks.length; at++) {
            if (picks[at] == 1) first++;
            else assertEq(picks[at], 2);
        }
        // Two thirds of 3,000, give or take four times what chance moves it by.
        assertApproxEqAbs(first, 2000, 104);
    }

    /// @dev A list that did not fill leaves places empty, and a pick that falls on one is of nobody.
    function test_operatorPicks_areOfNobodyWhereAListDidNotFill() public {
        _start();
        _mineListAndOpen(1);
        _mineListAndOpen(0);
        _mineListAndOpen(2);
        _checkPicks(WINDOW + 1, keccak256("short lists"), 60, WINDOW, OPERATOR_PLACES);
    }

    /// @dev The storage of an epoch's list goes to the epoch RING_EPOCHS after it. Where that one's
    ///      list is shorter, the places past its end hold nobody, and not the earlier epoch's
    ///      operators.
    function test_operatorPicks_neverShowAnOperatorAnEarlierEpochLeft() public {
        _start();
        uint256 ring = selection.RING_EPOCHS();
        for (uint256 e = 1; e <= ring; e++) {
            _mineListAndOpen(3);
        }
        // The next lists take the storage of the first ones: one place, none and two.
        _mineListAndOpen(1);
        _mineListAndOpen(0);
        _mineListAndOpen(2);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 epoch = uint64(ring + 4);
        _checkPicks(epoch, keccak256("storage used again"), 60, WINDOW, OPERATOR_PLACES);
        uint256[] memory picks = selection.operatorPicks(epoch, keccak256("storage used again"), 0, 60);
        uint256 nobody;
        for (uint256 at = 0; at < picks.length; at++) {
            if (picks[at] == 0) nobody++;
        }
        // Six places of nine hold nobody.
        assertGt(nobody, 25);
    }

    /// @dev One seed for both lists of an epoch: a solution on both of them is a credit of each, and
    ///      the signer's takes part in the draw while the operator's does not.
    function test_operatorCredit_isApartFromTheSignersCreditOfTheSameSolution() public {
        _start();
        address operator = _operator(0);
        bytes32 seed1 = _seed(1);
        uint256 target = selection.target(1);
        uint256 nonce = 0;
        while (uint256(keccak256(abi.encode(seed1, uint64(1), operator, nonce))) >= target) nonce++;
        bytes32 claimHash = keccak256(abi.encode(uint64(1), nonce, operator, operator));
        vm.prank(operator);
        _sendClaim(1, claimHash);
        _noteClaim(1, claimHash);
        vm.roll(vm.getBlockNumber() + 1);
        bytes32 root = _newKeyRoot(operator);
        uint32 number = _numberOf(1, nonce, operator, operator);
        vm.prank(operator);
        _sendReveal(1, nonce, operator, root, number, true);
        _noteEntry(1, nonce, operator, operator, root);
        _open(0);
        uint256 rank = type(uint256).max;
        ISelection.Entry[] memory ranked = _ranking(1);
        for (uint256 i = 0; i < ranked.length; i++) {
            if (ranked[i].miner == operator) rank = i;
        }
        assertLt(rank, PLACES);
        assertEq(_operatorList(1)[0].miner, operator);

        _seedDraw(keccak256("one seed"));
        uint64 credit = DrawLib.credit(1, rank);
        assertTrue(_checkInCredit(2, credit));
        _checkInAll();
        uint64[] memory seats = selection.drawnCredits(2);
        assertEq(seats.length, PLACES);
        assertLt(_positionOf(seats, credit), PLACES);
    }
}

/// @dev Operator lists of more places than one word of storage holds.
contract LongOperatorListTest is OperatorCreditFixture {
    uint16 internal constant LONG = 12;
    uint32 internal constant SHORT_WINDOW = 1;

    function setUp() public {
        selection = _deployOperators(SHORT_WINDOW, LONG);
    }

    /// @dev Whatever the order solutions come in, the list keeps the lowest hashes in order, and each
    ///      place keeps the operator that mined it, in every word of the list and as places move from
    ///      one word to the next.
    function testFuzz_operatorList_keepsEachPlacesOperatorThroughEveryWord(uint256 order) public {
        _start();
        bytes32[] memory lowest = new bytes32[](20);
        bytes32 seed = _seed(1);
        for (uint256 i = 0; i < 20; i++) {
            address operator = _operator(uint256(keccak256(abi.encode(order, i))) % 7);
            uint256 from = nextNonce[operator];
            _minePlace(operator);
            for (uint256 nonce = from; nonce < nextNonce[operator]; nonce++) {
                lowest[i] = keccak256(abi.encode(seed, uint64(1), operator, nonce));
            }
        }
        for (uint256 i = 0; i < 20; i++) {
            for (uint256 j = i + 1; j < 20; j++) {
                if (lowest[j] < lowest[i]) (lowest[i], lowest[j]) = (lowest[j], lowest[i]);
            }
        }
        ISelection.Entry[] memory listed = _operatorList(1);
        assertEq(listed.length, LONG);
        for (uint256 place = 0; place < LONG; place++) {
            assertEq(listed[place].solutionHash, lowest[place]);
        }
        _epoch(bytes32(0), 0);
        _checkPicks(2, keccak256(abi.encode(order)), 100, SHORT_WINDOW, LONG);
    }

    /// @dev A solution on the list that an earlier claim takes back without standing leaves its place,
    ///      and the places after it move up, through the words.
    function test_operatorList_closesUpWhereAPlaceIsTakenAway() public {
        _start();
        address operator = _operator(0);
        // A solution of the operator's under both targets, claimed by someone else first.
        bytes32 seed = _seed(1);
        uint256 target = selection.target(1);
        uint256 nonce = 0;
        while (uint256(keccak256(abi.encode(seed, uint64(1), operator, nonce))) >= target) nonce++;
        nextNonce[operator] = nonce + 1;
        bytes32 early = keccak256(abi.encode(uint64(1), nonce, operator, ALICE));
        vm.prank(ALICE);
        _sendClaim(1, early);
        _noteClaim(1, early);
        bytes32 late = keccak256(abi.encode(uint64(1), nonce, operator, operator));
        vm.prank(operator);
        _sendClaim(1, late);
        _noteClaim(1, late);
        vm.roll(vm.getBlockNumber() + 1);
        bytes32 root = _newKeyRoot(operator);
        uint32 number = _numberOf(1, nonce, operator, operator);
        vm.prank(operator);
        _sendReveal(1, nonce, operator, root, number, true);
        _noteEntry(1, nonce, operator, operator, root);
        // Ten more places, over the first word's end.
        for (uint256 i = 1; i <= 10; i++) {
            _minePlace(_operator(i));
        }
        ISelection.Entry[] memory before = _operatorList(1);
        assertEq(before.length, 11);

        bytes32 aliceRoot = _newKeyRoot(ALICE);
        uint32 aliceNumber = _numberOf(1, nonce, operator, ALICE);
        vm.prank(ALICE);
        _sendReveal(1, nonce, operator, aliceRoot, aliceNumber, false);
        _noteEntry(1, nonce, operator, ALICE, aliceRoot);
        ISelection.Entry[] memory afterwards = _operatorList(1);
        assertEq(afterwards.length, 10);
        uint256 at;
        for (uint256 place = 0; place < 11; place++) {
            if (before[place].miner == operator) continue;
            assertEq(afterwards[at++].solutionHash, before[place].solutionHash);
        }
        _epoch(bytes32(0), 0);
        _checkPicks(2, keccak256("closed up"), 100, SHORT_WINDOW, LONG);
    }
}
