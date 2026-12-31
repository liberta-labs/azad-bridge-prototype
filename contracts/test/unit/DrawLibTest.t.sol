// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";

/// @dev The draw's arithmetic against values the TypeScript tools compute (src/draw.ts), so the two
///      agree on every seed and on where every pick lands.
contract DrawLibTest is Test {
    bytes32 internal constant RANDOM = 0x5d7bedd5fd71025fa1a3fc143b7a7aa4c53b8be30a6aba0132dc78ef34e6173d;
    address internal constant SELECTION = 0x5FbDB2315678afecb367f032d93F642f64180aa3;
    bytes32 internal constant SEED = 0x5ad85c3dddc18d8c205a8d144a03e2dfe3f713b261fcbab55494e2a64fa84b63;
    uint64 internal constant CREDIT = 327683;

    function test_seed_matchesTheTools() public pure {
        assertEq(DrawLib.seed(RANDOM, 7, SELECTION), SEED);
    }

    /// @dev The first eight picks of epoch 1,012's draw at the design's sizes, a window of 1,008 rankings
    ///      of ten places, as epoch and place.
    function test_landing_matchesTheTools() public pure {
        uint256[2][8] memory expected = [
            [uint256(931), 1],
            [uint256(582), 1],
            [uint256(279), 8],
            [uint256(702), 1],
            [uint256(964), 3],
            [uint256(973), 9],
            [uint256(892), 3],
            [uint256(669), 0]
        ];
        for (uint256 pick = 0; pick < 8; pick++) {
            (uint256 from, uint256 place) = DrawLib.landing(SEED, pick, 4, 1008, 10);
            assertEq(from, expected[pick][0]);
            assertEq(place, expected[pick][1]);
        }
        assertEq(DrawLib.credit(5, 3), CREDIT);
    }

    function testFuzz_pick_isTheHashOfTheSeedAndThePick(bytes32 seed, uint256 at) public pure {
        assertEq(DrawLib.pick(seed, at), uint256(keccak256(abi.encode(seed, at))));
    }

    /// @dev A pick lands on one of the window's epochs and one of the list's places, whatever it is drawn
    ///      from.
    function testFuzz_landing_staysInTheWindow(bytes32 seed, uint256 at, uint48 oldest, uint32 window, uint16 places)
        public
        pure
    {
        vm.assume(window != 0 && places != 0);
        (uint256 from, uint256 place) = DrawLib.landing(seed, at, oldest, window, places);
        assertGe(from, oldest);
        assertLt(from, uint256(oldest) + window);
        assertLt(place, places);
        uint256 random = uint256(keccak256(abi.encode(seed, at)));
        assertEq(from, uint256(oldest) + random % window);
        assertEq(place, (random >> 128) % places);
    }

    /// @dev The first pick on a place is found where `landing` puts it, and none where no pick before the
    ///      end lands there. Few places, so that many picks share one.
    function testFuzz_firstOn_isTheFirstPickThatLandsThere(bytes32 seed, uint256 end, uint48 oldest, uint256 size)
        public
        pure
    {
        end = bound(end, 0, 60);
        uint256 window = bound(size, 1, 6);
        uint256 places = 1 + (size >> 128) % 6;
        for (uint256 i = 0; i < window * places; i++) {
            (uint256 from, uint256 place) = (oldest + i / places, i % places);
            uint256 expected = 0;
            for (; expected < end; expected++) {
                (uint256 f, uint256 p) = DrawLib.landing(seed, expected, oldest, window, places);
                if (f == from && p == place) break;
            }
            assertEq(DrawLib.firstOn(seed, end, oldest, window, places, from, place), expected);
        }
    }

    /// @dev A place of an epoch outside the window has no pick, on either side of it.
    function testFuzz_firstOn_findsNoPickOutsideTheWindow(bytes32 seed, uint48 epoch, uint256 off) public pure {
        uint256 oldest = uint256(epoch) + 100;
        off = bound(off, 1, 100);
        assertEq(DrawLib.firstOn(seed, 120, oldest, 3, 1, oldest - off, 0), 120);
        assertEq(DrawLib.firstOn(seed, 120, oldest, 3, 1, oldest + 2 + off, 0), 120);
    }

    /// @dev Every place of every list has the same chance. Over 6,000 picks of 30 places each is expected
    ///      200 times, and the sum of the squared differences, over what is expected, stays below 66,
    ///      which a fair draw passes about once in ten thousand times.
    function test_landing_givesEachPlaceOfTheWindowTheSameChance() public pure {
        uint256[] memory times = new uint256[](30);
        for (uint256 pick = 0; pick < 6000; pick++) {
            (uint256 from, uint256 place) = DrawLib.landing(keccak256("the same chance"), pick, 11, 3, 10);
            times[(from - 11) * 10 + place]++;
        }
        uint256 squares = 0;
        for (uint256 i = 0; i < 30; i++) {
            uint256 off = times[i] > 200 ? times[i] - 200 : 200 - times[i];
            squares += off * off;
        }
        assertLt(squares / 200, 66);
    }

    function testFuzz_credit_namesItsEpochAndPlace(uint48 epoch, uint16 place) public pure {
        (uint64 readEpoch, uint256 readPlace) = DrawLib.parts(DrawLib.credit(epoch, place));
        assertEq(readEpoch, epoch);
        assertEq(readPlace, place);
    }

    function testFuzz_seed_differsByEpochAndContract(bytes32 random, uint64 epoch, address selection) public pure {
        vm.assume(epoch != type(uint64).max && selection != address(0));
        assertTrue(DrawLib.seed(random, epoch, selection) != DrawLib.seed(random, epoch + 1, selection));
        assertTrue(DrawLib.seed(random, epoch, selection) != DrawLib.seed(random, epoch, address(0)));
    }
}
