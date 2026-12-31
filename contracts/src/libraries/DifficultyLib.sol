// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title DifficultyLib
/// @notice The arithmetic behind the self-adjusting mining difficulty.
/// @dev Difficulty is the expected number of hashes needed to find one solution. The target a hash
///      must be below is the largest 256-bit number divided by the difficulty.
///
///      A ranking of `places` solutions at a given difficulty takes difficulty * places hashes to
///      fill, on average: that is its work. The mining power over several epochs is their total
///      work divided by their total fill time. It is not the average of each epoch's own work
///      over its own time: in such an average a ranking that filled in seconds counts as much as
///      one that took an hour, so a short burst of hashing would lift it for many epochs, and it
///      also runs high by places / (places - 1) when nothing unusual happens.
library DifficultyLib {
    // -------------------- Constants --------------------
    uint256 internal constant BPS = 10_000;
    /// @dev Keeps every product in this library far from overflow: a difficulty times a place count
    ///      or a number of seconds still fits in 256 bits.
    uint256 internal constant MAX_DIFFICULTY = 1 << 200;

    /// @notice The value a solution's hash must be below at this difficulty.
    function target(uint256 difficulty) internal pure returns (uint256) {
        return type(uint256).max / difficulty;
    }

    /// @notice The mining power, in hashes per second, implied by one filled ranking.
    /// @param difficulty The difficulty the ranking was mined at
    /// @param places The number of solutions it took to fill the ranking
    /// @param fillTime Seconds from mining opening to the ranking being full. Zero is read as one.
    function power(uint256 difficulty, uint256 places, uint256 fillTime) internal pure returns (uint256) {
        if (fillTime == 0) fillTime = 1;
        return difficulty * places / fillTime;
    }

    /// @notice The difficulty at which `places` solutions take `fillGoal` seconds to find, for
    ///         mining power that did `work` hashes in `time` seconds.
    /// @dev The product is taken before the division, so a small work over a long time does not
    ///      round to zero before it is scaled.
    /// @param work Hashes done, as the sum of difficulty * places over the epochs counted
    /// @param time Seconds those epochs took to fill, summed. Zero is read as one.
    /// @param places The number of solutions the next ranking needs
    /// @param fillGoal The number of seconds the next ranking should take to fill
    function desired(uint256 work, uint256 time, uint256 places, uint256 fillGoal) internal pure returns (uint256) {
        if (time == 0) time = 1;
        return Math.mulDiv(work, fillGoal, time * places);
    }

    /// @notice The next difficulty: `target_`, moved no further from `current` than `maxStepBps`
    ///         allows, and never below one or above MAX_DIFFICULTY.
    /// @param current The difficulty of the epoch that just ended
    /// @param target_ The difficulty the recent mining power calls for, from `desired`
    /// @param maxStepBps The largest change allowed in one step, in basis points of `current`
    function next(uint256 current, uint256 target_, uint256 maxStepBps) internal pure returns (uint256) {
        uint256 step = current * maxStepBps / BPS;
        // A step of at least one keeps a very small difficulty from getting stuck.
        if (step == 0) step = 1;
        uint256 lowest = current > step ? current - step : 1;
        uint256 highest = current + step;
        if (highest > MAX_DIFFICULTY) highest = MAX_DIFFICULTY;
        if (target_ < lowest) return lowest;
        if (target_ > highest) return highest;
        return target_;
    }
}
