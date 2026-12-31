// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

/// @title ITransactionSet
/// @notice What one bridge version tells the ceremony contract about the Bitcoin transactions a
///         committee signs for a deposit request.
/// @dev The ceremony contract never reads a Bitcoin transaction itself. It asks this contract three
///      things: whether a request is well formed, how many of the waiting requests a new batch can
///      hold, and what message a given signature of a request must sign. The last is what lets the
///      ceremony judge a partial signature without trusting the accuser for the message.
///
///      A request reaches this contract in the parts the ceremony contract holds: its ID, which
///      its batch gives it, consecutive within the batch; its claim value, which decides who
///      receives the tokens minted for the deposit; and its data. What the claim value must be is
///      for the bridge version to say, and so is which of the ceremony's two queues a request
///      joins: the kept queue, which has a share of every batch kept for it, or the open queue.
///
///      Every message must depend on the request's ID, so that no two requests share one. The
///      ceremony contract takes an epoch's final signatures in increasing order of message, each
///      message once. Two requests with a message in common would leave their batch one
///      signature short of that count, and no epoch could ever complete it.
interface ITransactionSet {
    /// @notice The number of signatures a committee makes for each deposit request.
    function signaturesPerRequest() external view returns (uint256);

    /// @notice Reverts when a request is not well formed, and says which queue it joins.
    /// @param claim The request's claim value
    /// @param request The request's data
    /// @return kept True for the kept queue, false for the open queue
    function validate(bytes32 claim, bytes calldata request) external view returns (bool kept);

    /// @notice Called by the ceremony contract when an epoch opens with a new batch. Takes up to
    ///         `maxCount` of the waiting requests, as IDs from `first` on, and returns how many it
    ///         took. The ceremony then gives those IDs to its queues' requests, the kept queue's
    ///         first, by its share of the batch.
    /// @dev The ceremony contract gives this call a fixed amount of gas, and opens an empty batch
    ///      when it reverts or returns more than `maxCount`, so a fault here cannot stall the
    ///      ceremony. A batch whose epoch fails passes whole to the next epoch without this call,
    ///      and keeps what this call recorded for it.
    /// @param epoch The epoch that opens
    /// @param first The ID of the first request the batch holds
    /// @param maxCount The most requests the batch may hold: those waiting in both queues, up to
    ///        the batch cap
    /// @return count How many requests, starting at `first`, the batch holds
    function openBatch(uint64 epoch, uint256 first, uint256 maxCount) external returns (uint256 count);

    /// @notice The message that signature number `index` of a request signs.
    /// @param outputKeyX The x-only key of the committee's Bitcoin output
    /// @param id The request's ID
    /// @param claim The request's claim value
    /// @param request The request's data, as it was posted
    /// @param context What else the bridge version needs to work the message out, which it
    ///        checks itself and never takes on the caller's word. Empty when it needs nothing
    /// @param index Which of the request's signatures, from zero
    function message(
        bytes32 outputKeyX,
        uint256 id,
        bytes32 claim,
        bytes calldata request,
        bytes calldata context,
        uint256 index
    ) external view returns (bytes32);
}
