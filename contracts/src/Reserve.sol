// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IBurnableToken} from "./interfaces/IBurnableToken.sol";

/// @title Reserve
/// @notice Holds forfeited bonds, and burns them to make up for deposits proven stolen. A deposit
///         whose bitcoin leaves by any spend other than the payout the portal allows leaves more
///         tokens in circulation than bitcoin behind them. Burning the same amount from here brings
///         the supply back in line with the bitcoin held.
/// @dev There is no admin and no other way out: tokens leave only by being burned, and only the
///      portal, which checks the theft, reports one. What a theft is owed beyond the balance stays
///      owed, and anyone can burn later forfeitures against it.
contract Reserve {
    // -------------------- Errors --------------------
    error Reserve__BadSettings();
    error Reserve__NotPortal(address caller);
    error Reserve__TheftReported(bytes32 depositTxid);

    // -------------------- Events --------------------
    /// @notice The portal proved that the deposit `depositTxid` was stolen, which owes `amount`.
    event TheftReported(bytes32 indexed depositTxid, uint256 amount);
    /// @notice `amount` was burned against what thefts are owed, and `stillOwed` remains.
    event Burned(uint256 amount, uint256 stillOwed);

    // -------------------- Immutables --------------------
    /// @notice The token the bonds are held in, which the reserve burns.
    IBurnableToken public immutable TOKEN;
    /// @notice The only contract that reports thefts.
    address public immutable PORTAL;

    // -------------------- State --------------------
    /// @notice What proven thefts are owed and has not been burned yet.
    uint256 public owed;
    /// @notice Whether a deposit has been reported stolen.
    mapping(bytes32 depositTxid => bool) public stolen;

    // -------------------- Constructor --------------------
    /// @param token The token the bonds are held in
    /// @param portal The contract that reports thefts
    constructor(IBurnableToken token, address portal) {
        if (address(token) == address(0) || portal == address(0)) revert Reserve__BadSettings();
        TOKEN = token;
        PORTAL = portal;
    }

    // -------------------- Functions --------------------

    /// @notice Records that the deposit `depositTxid` was stolen, which owes `amount`, and burns what
    ///         the reserve holds against it. Only the portal may, once for each deposit.
    /// @param depositTxid The stolen deposit's transaction ID
    /// @param amount What the deposit held, in the token's units
    function reportTheft(bytes32 depositTxid, uint256 amount) external {
        if (msg.sender != PORTAL) revert Reserve__NotPortal(msg.sender);
        if (stolen[depositTxid]) revert Reserve__TheftReported(depositTxid);
        stolen[depositTxid] = true;
        owed += amount;
        emit TheftReported(depositTxid, amount);
        _burnOwed();
    }

    /// @notice Burns what the reserve holds against what thefts are still owed. Anyone may, so that
    ///         bonds forfeited after a theft go to make it up.
    function burnOwed() external {
        _burnOwed();
    }

    function _burnOwed() internal {
        uint256 held = TOKEN.balanceOf(address(this));
        uint256 amount = held < owed ? held : owed;
        if (amount == 0) return;
        owed -= amount;
        TOKEN.burn(amount);
        emit Burned(amount, owed);
    }
}
