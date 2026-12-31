// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IEpochController} from "./interfaces/IEpochController.sol";
import {IOperatorRegister} from "./interfaces/IOperatorRegister.sol";
import {ISelection} from "./interfaces/ISelection.sol";
import {Selection} from "./Selection.sol";

/// @title StubEpochController
/// @notice STUB. Stands in for the ceremony contract, which decides when an epoch's signing has
///         completed or failed. Here anyone may declare the current ceremony finished, so it must
///         never be used where the outcome matters.
/// @dev It deploys the Selection contract it controls, with the seat and standby counts it will
///      pass for every epoch.
///
///      An epoch is ended in two calls: `completeCeremony` fixes when the epoch ends, which
///      Selection reads through `epochEnd`, and `advance` finalizes the next ranking once mining
///      for it has closed and the reveals after it have ended.
contract StubEpochController is IEpochController {
    // -------------------- Errors --------------------
    error StubEpochController__AlreadyStarted();
    error StubEpochController__AlreadyComplete();

    // -------------------- Immutables --------------------
    ISelection public immutable SELECTION;
    uint16 public immutable SEATS;
    uint16 public immutable STANDBYS;

    // -------------------- State --------------------
    bool public started;
    /// @dev Whether the current epoch's end is known, and when it is.
    bool internal _endKnown;
    uint64 internal _end;

    // -------------------- Constructor --------------------
    /// @param seats The number of committee seats requested for every epoch
    /// @param standbys The number of standby places requested for every epoch
    /// @param params Timing, difficulty and credit settings passed to Selection
    constructor(uint16 seats, uint16 standbys, ISelection.Params memory params) {
        SEATS = seats;
        STANDBYS = standbys;
        SELECTION = new Selection(address(this), params, ISelection.OperatorParams(IOperatorRegister(address(0)), 0, 0));
    }

    // -------------------- Functions --------------------

    /// @notice Opens mining for the first epoch. No ceremony runs before it, so nothing holds the
    ///         epoch open and its mining period is the minimum epoch time.
    function start() external {
        if (started) revert StubEpochController__AlreadyStarted();
        started = true;
        _endKnown = true;
        SELECTION.start(SEATS, STANDBYS);
    }

    /// @notice STUB: declares the current epoch's ceremony finished. The epoch ends in the second
    ///         after this call, so mining for the next ranking closes then, or at the end of the
    ///         minimum epoch time if that is later.
    function completeCeremony() external {
        if (_endKnown) revert StubEpochController__AlreadyComplete();
        _endKnown = true;
        _end = uint64(block.timestamp) + 1;
    }

    /// @notice Finalizes the ranking being mined and opens mining for the epoch after it, whose
    ///         ceremony is then the one under way. No signer is ever removed here, so no fault is
    ///         handed over.
    function advance() external {
        SELECTION.advance(SEATS, STANDBYS, 0, 0);
        _endKnown = false;
        _end = 0;
    }

    /// @inheritdoc IEpochController
    function epochEnd() external view returns (bool known, uint64 end) {
        return (_endKnown, _end);
    }
}
