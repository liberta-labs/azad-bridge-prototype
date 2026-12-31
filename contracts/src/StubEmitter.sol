// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IEmitter} from "./interfaces/IEmitter.sol";

/// @title StubEmitter
/// @notice STUB. Stands in for the reward token's emitter, and is itself the test reward token,
///         tAZAD: a plain ERC-20 with 18 decimals, minted for every reward the ceremony contract
///         pays. There is no emission schedule, no cap per period, no vote and no fee burning, so
///         what it mints has no value.
/// @dev The ceremony contract names every amount, so tAZAD's supply follows the deployment's
///      stub seat and standby rewards, not the schedule of SPEC.md section 8 (settled).
contract StubEmitter is ERC20, IEmitter {
    // -------------------- Errors --------------------
    error StubEmitter__NotActivity(address caller);

    // -------------------- Events --------------------
    event Rewarded(address indexed to, uint256 amount);

    // -------------------- Immutables --------------------
    /// @notice The only address allowed to direct rewards: the ceremony contract.
    address public immutable ACTIVITY;

    // -------------------- State --------------------
    /// @notice What each address has been paid in rewards. A transfer of tAZAD does not change it,
    ///         so it shows what an address earned whatever it has done with the tokens since.
    mapping(address account => uint256) public earned;

    // -------------------- Constructor --------------------
    /// @param activity The contract allowed to direct rewards
    constructor(address activity) ERC20("tAZAD", "tAZAD") {
        ACTIVITY = activity;
    }

    // -------------------- Functions --------------------

    /// @notice Mints `amount` of tAZAD to `to` and records it as earned.
    function reward(address to, uint256 amount) external {
        if (msg.sender != ACTIVITY) revert StubEmitter__NotActivity(msg.sender);
        earned[to] += amount;
        _mint(to, amount);
        emit Rewarded(to, amount);
    }
}
