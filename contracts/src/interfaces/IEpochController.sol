// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

/// @title IEpochController
/// @notice What Selection asks of its controller: when the epoch being signed ends.
interface IEpochController {
    /// @notice Whether the end of the epoch being signed is known, and when it is.
    /// @dev Selection reads this whenever it needs to know whether mining has closed, so an epoch
    ///      that ends by the clock needs no transaction to say so.
    ///
    ///      Selection relies on two things. Once the end is known it does not move until
    ///      Selection's `advance` has run. And the end is later than every moment at which it was
    ///      still unknown, so no claim taken in the meantime was made after it.
    /// @return known False while the epoch is still being signed and has no end yet
    /// @return end The timestamp the epoch ends at. An end earlier than Selection's minimum epoch
    ///         time allows counts as that minimum
    function epochEnd() external view returns (bool known, uint64 end);
}
