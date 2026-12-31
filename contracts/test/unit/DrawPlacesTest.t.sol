// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";
import {Selection} from "../../src/Selection.sol";
import {noOperatorList} from "../utils/HandRegister.sol";

/// @dev Selection with what a draw stores open to a test, which can then give a draw any picks and any
///      number of places with no ranking behind it.
contract DrawStore is Selection {
    constructor(Params memory params) Selection(msg.sender, params, noOperatorList()) {}

    function setMiningEpoch(uint64 epoch) external {
        miningEpoch = epoch;
    }

    /// @dev What the opening before `epoch` writes for its draw.
    function openDraw(uint64 epoch, uint16 places) external {
        DrawRecord storage d = _draws[_slotOf(epoch)];
        // forge-lint: disable-next-line(unsafe-typecast)
        (d.epoch, d.seedBlock, d.seededAt, d.places, d.present) = (uint40(epoch), 1, 0, places, 0);
    }

    /// @dev What a check-in for pick `pick` of the draw of `epoch` leaves.
    function put(uint64 epoch, uint256 pick, uint64 credit, address miner) external {
        _checkIns[_checkInAt(epoch, pick)] = (uint256(credit) << MINER_BITS) | uint160(miner);
        DrawRecord storage d = _draws[_slotOf(epoch)];
        _storePresent(d, d.present | (uint256(1) << pick));
    }

    /// @dev What an opening that takes pick `pick` out of the draw of `epoch` leaves.
    function takeOut(uint64 epoch, uint256 pick) external {
        DrawRecord storage d = _draws[_slotOf(epoch)];
        _storePresent(d, d.present & ~(uint256(1) << pick));
    }
}

/// @dev Which places the picks of a draw hold: the picks checked in for take them in their own order, and
///      no order is stored. Every draw here is held against a plain list of the picks that the test
///      keeps itself.
contract DrawPlacesTest is Test {
    uint32 internal constant RING = 6;
    uint64 internal constant EPOCH = 7;
    /// @dev The most picks a draw can make.
    uint256 internal constant MOST = 120;

    DrawStore internal draw;

    function setUp() public {
        draw = new DrawStore(
            ISelection.Params({
                minEpochTime: 600,
                fillGoal: 360,
                lateFillTick: 36,
                revealWindow: 120,
                powerWindow: 50,
                maxStepBps: 1000,
                initialDifficulty: 4,
                creditWindow: RING - 3,
                seedDistance: 5,
                signerPicks: uint16(MOST),
                checkInWindow: 60,
                ringEpochs: RING,
                rankedPlaces: 5
            })
        );
        draw.setMiningEpoch(EPOCH);
    }

    /// @dev The credit and the owner behind a pick of an epoch's draw, no two alike.
    function _creditFor(uint64 epoch, uint256 pick) internal pure returns (uint64) {
        return DrawLib.credit(epoch - 1, pick);
    }

    function _ownerFor(uint64 epoch, uint256 pick) internal pure returns (address) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(uint256(keccak256(abi.encode("owner", epoch, pick)))));
    }

    /// @dev Opens a draw and checks in for the picks in `present`, the last one first.
    function _fill(uint64 epoch, uint256 places, uint256 present) internal {
        // forge-lint: disable-next-line(unsafe-typecast)
        draw.openDraw(epoch, uint16(places));
        for (uint256 pick = MOST; pick > 0; pick--) {
            if ((present >> (pick - 1)) & 1 == 0) continue;
            draw.put(epoch, pick - 1, _creditFor(epoch, pick - 1), _ownerFor(epoch, pick - 1));
        }
    }

    /// @dev Every view of the draw gives its places to the first of the picks in `present`, in their order,
    ///      each with its owner, and none past them.
    function _check(uint64 epoch, uint256 places, uint256 present, uint256 members) internal {
        uint256[] memory holding = new uint256[](MOST);
        uint256 count = 0;
        for (uint256 pick = 0; pick < MOST && count < places; pick++) {
            if ((present >> pick) & 1 == 1) holding[count++] = pick;
        }
        assertEq(draw.drawInfo(epoch).present, present);
        uint64[] memory drawn = draw.drawnCredits(epoch);
        assertEq(drawn.length, count);
        for (uint256 rank = 0; rank < count; rank++) {
            assertEq(drawn[rank], _creditFor(epoch, holding[rank]));
            assertEq(draw.minerAt(epoch, rank), _ownerFor(epoch, holding[rank]));
        }
        members &= (uint256(1) << count) - 1;
        address[] memory miners = draw.minersOf(epoch, members);
        uint256 at = 0;
        for (uint256 rank = 0; rank < count; rank++) {
            if ((members >> rank) & 1 == 1) assertEq(miners[at++], _ownerFor(epoch, holding[rank]));
        }
        assertEq(miners.length, at);
        _expectNoPlace(epoch, count, members);
    }

    /// @dev Place `rank` is held by nobody: not asked for alone, nor together with the places in `members`.
    function _expectNoPlace(uint64 epoch, uint256 rank, uint256 members) internal {
        bytes memory reason = abi.encodeWithSelector(ISelection.Selection__NoPlace.selector, epoch, rank);
        vm.expectRevert(reason);
        draw.minerAt(epoch, rank);
        if (rank > 255) return;
        vm.expectRevert(reason);
        draw.minersOf(epoch, members | (uint256(1) << rank));
    }

    /// @dev Whatever picks are checked in for and whatever is taken out again, and however many places a
    ///      draw has, the places go to the first picks left.
    function testFuzz_places_goToTheFirstPicksPresent(uint256 present, uint256 out, uint256 size, uint256 members)
        public
    {
        present &= (uint256(1) << MOST) - 1;
        uint256 places = bound(size, 2, MOST);
        _fill(EPOCH, places, present);
        _check(EPOCH, places, present, members);
        out &= present;
        for (uint256 pick = 0; pick < MOST; pick++) {
            if ((out >> pick) & 1 == 1) draw.takeOut(EPOCH, pick);
        }
        _check(EPOCH, places, present & ~out, members);
    }

    /// @dev An epoch takes the slot of the one RING_EPOCHS before it. Until its own picks are checked in
    ///      for it has none, and then it has those alone, however many the earlier draw held.
    function testFuzz_draw_showsNothingOfTheEpochThatHadItsSlot(uint256 first, uint256 second) public {
        first &= (uint256(1) << MOST) - 1;
        second &= (uint256(1) << MOST) - 1;
        _fill(EPOCH, 30, first);
        _check(EPOCH, 30, first, first);

        uint64 later = EPOCH + RING;
        draw.setMiningEpoch(later);
        // The opening writes the draw, and before that the slot's old one is no draw of the epoch's.
        assertEq(draw.drawInfo(later).places, 0);
        assertEq(draw.drawnCredits(later).length, 0);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NoDraw.selector, later));
        draw.minerAt(later, 0);
        _fill(later, 30, 0);
        _check(later, 30, 0, 0);
        _fill(later, 30, second);
        _check(later, 30, second, second);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__Expired.selector, EPOCH));
        draw.drawnCredits(EPOCH);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__Expired.selector, EPOCH));
        draw.drawInfo(EPOCH);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__Expired.selector, EPOCH));
        draw.minerAt(EPOCH, 0);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__Expired.selector, EPOCH));
        draw.minersOf(EPOCH, 1);
    }

    /// @dev Draws of the most picks, all of them checked in for and in neighbouring slots, the last and
    ///      the first among them, keep to themselves.
    function test_draws_ofTheMostPicksTouchNoOtherDraw() public {
        uint64[3] memory epochs = [EPOCH, EPOCH + 4, EPOCH + 5];
        uint256 all = (uint256(1) << MOST) - 1;
        draw.setMiningEpoch(EPOCH + 5);
        for (uint256 e = 0; e < 3; e++) {
            _fill(epochs[e], MOST, all);
        }
        for (uint256 e = 0; e < 3; e++) {
            _check(epochs[e], MOST, all, all);
            draw.takeOut(epochs[e], 100);
            draw.takeOut(epochs[e], MOST - 1);
            draw.takeOut(epochs[e], 0);
        }
        uint256 left = all & ~((uint256(1) << 100) | (uint256(1) << (MOST - 1)) | 1);
        for (uint256 e = 0; e < 3; e++) {
            _check(epochs[e], MOST, left, left);
        }
        _expectNoPlace(EPOCH, MOST, 1);
        _expectNoPlace(EPOCH, 255, 1);
        _expectNoPlace(EPOCH, 300, 0);
    }
}
