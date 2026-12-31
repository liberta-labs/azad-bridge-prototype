// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

/// @title IEmitter
/// @notice The one call the ceremony contract makes to pay a reward. The contract behind it
///         holds the reward token and decides how much may be paid.
interface IEmitter {
    /// @notice Pays `amount` of the reward token to `to`.
    function reward(address to, uint256 amount) external;
}
