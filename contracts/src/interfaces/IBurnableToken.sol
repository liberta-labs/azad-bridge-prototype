// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title IBurnableToken
/// @notice A token whose holders can burn their own balance.
interface IBurnableToken is IERC20 {
    /// @notice Burns `amount` of the caller's own tokens.
    /// @param amount How much to burn
    function burn(uint256 amount) external;
}
