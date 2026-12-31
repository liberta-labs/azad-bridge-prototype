// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {DifficultyLib} from "../../src/libraries/DifficultyLib.sol";

/// @dev Exposes the library's internal functions to the test.
contract DifficultyHarness {
    function target(uint256 difficulty) external pure returns (uint256) {
        return DifficultyLib.target(difficulty);
    }

    function power(uint256 difficulty, uint256 places, uint256 fillTime) external pure returns (uint256) {
        return DifficultyLib.power(difficulty, places, fillTime);
    }

    function desired(uint256 work, uint256 time, uint256 places, uint256 fillGoal) external pure returns (uint256) {
        return DifficultyLib.desired(work, time, places, fillGoal);
    }

    function next(uint256 current, uint256 target_, uint256 maxStepBps) external pure returns (uint256) {
        return DifficultyLib.next(current, target_, maxStepBps);
    }
}

contract DifficultyLibTest is Test {
    DifficultyHarness internal difficulty;

    uint256 internal constant PLACES = 40;
    uint256 internal constant FILL_GOAL = 360;
    uint256 internal constant MAX_STEP_BPS = 1000;

    function setUp() public {
        difficulty = new DifficultyHarness();
    }

    function test_target_halvesWhenDifficultyDoubles() public view {
        assertEq(difficulty.target(1), type(uint256).max);
        assertEq(difficulty.target(2), type(uint256).max / 2);
        assertEq(difficulty.target(1_000_000), type(uint256).max / 1_000_000);
    }

    function test_power_isHashesPerSecond() public view {
        // 40 solutions at one million hashes each, found in 400 seconds.
        assertEq(difficulty.power(1_000_000, 40, 400), 100_000);
        // A zero fill time is read as one second.
        assertEq(difficulty.power(1_000_000, 40, 0), 40_000_000);
    }

    function test_desired_holdsSteadyWhenTheGoalIsMet() public view {
        // 40 places at this difficulty, filled in exactly the goal.
        uint256 current = 9_000_000;
        assertEq(difficulty.desired(current * PLACES, FILL_GOAL, PLACES, FILL_GOAL), current);
        // Ten such epochs are the same mining power as one.
        assertEq(difficulty.desired(10 * current * PLACES, 10 * FILL_GOAL, PLACES, FILL_GOAL), current);
    }

    function test_desired_weighsEachEpochByItsFillTime() public view {
        uint256 current = 9_000_000;
        uint256 work = current * PLACES;
        // Nine epochs on the goal and one that filled in 12 seconds. The fast one adds a tenth of
        // the work but only 12 seconds of the time: 3,252 seconds against 3,240.
        uint256 burst = difficulty.desired(10 * work, 9 * FILL_GOAL + 12, PLACES, FILL_GOAL);
        assertEq(burst, 10 * current * FILL_GOAL / (9 * FILL_GOAL + 12));
        // The average of the ten epochs' own powers would call for (9 + 30) / 10 = 3.9 times the
        // difficulty. Counted by time, the burst calls for 3,600 / 3,252, about 1.11 times.
        assertLt(burst, current * 12 / 10);
        assertGt(burst, current);
    }

    function test_desired_doesNotRoundSmallWorkToZero() public view {
        // Difficulty 1 and 7 places, filled in 60 seconds: 7 hashes over 60 seconds is below one
        // hash a second, yet the work calls for difficulty 6 at a 360-second goal.
        assertEq(difficulty.desired(7, 60, 7, FILL_GOAL), 6);
        // A zero time is read as one second.
        assertEq(difficulty.desired(7, 0, 7, FILL_GOAL), 360);
    }

    function test_desired_holdsTheLargestSums() public view {
        // Every epoch of a full window at the largest difficulty and the most places.
        uint256 work = (uint256(1) << 200) * 512 * type(uint16).max;
        assertEq(difficulty.desired(work, uint256(type(uint16).max) * FILL_GOAL, 512, FILL_GOAL), 1 << 200);
    }

    function test_next_followsASmallChangeExactly() public view {
        // 5% more than the current difficulty: inside the cap, so the difficulty rises 5%.
        assertEq(difficulty.next(9_000_000, 9_450_000, MAX_STEP_BPS), 9_450_000);
    }

    function test_next_capsARiseAtTenPercent() public view {
        assertEq(difficulty.next(9_000_000, 27_000_000, MAX_STEP_BPS), 9_900_000);
    }

    function test_next_capsAFallAtTenPercent() public view {
        assertEq(difficulty.next(9_000_000, 3_000_000, MAX_STEP_BPS), 8_100_000);
        // No power at all still only falls by the cap.
        assertEq(difficulty.next(9_000_000, 0, MAX_STEP_BPS), 8_100_000);
    }

    function test_next_smallDifficultyStillMovesAndNeverReachesZero() public view {
        // 10% of 3 rounds down to zero, so the step is one.
        assertEq(difficulty.next(3, type(uint128).max, MAX_STEP_BPS), 4);
        assertEq(difficulty.next(3, 0, MAX_STEP_BPS), 2);
        assertEq(difficulty.next(1, 0, MAX_STEP_BPS), 1);
    }

    function test_next_neverRisesAboveTheLargestDifficulty() public view {
        uint256 largest = 1 << 200;
        // A desired difficulty above the largest, from at and just below it.
        assertEq(difficulty.next(largest, largest * 9, MAX_STEP_BPS), largest);
        assertEq(difficulty.next(largest - 1, largest * 9, MAX_STEP_BPS), largest);
    }

    function testFuzz_next_staysInsideTheCap(uint256 current, uint256 target_) public view {
        current = bound(current, 1, 1 << 190);
        target_ = bound(target_, 0, 1 << 200);
        uint256 result = difficulty.next(current, target_, MAX_STEP_BPS);
        uint256 step = current * MAX_STEP_BPS / 10_000;
        if (step == 0) step = 1;
        assertGe(result, current > step ? current - step : 1);
        assertLe(result, current + step);
        assertGe(result, 1);
    }
}
