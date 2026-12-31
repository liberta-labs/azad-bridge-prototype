// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ISelection} from "../../src/interfaces/ISelection.sol";

/// @dev Stands in for Selection beside the ceremony in the ceremony's own tests. A test sets the
///      entries behind each epoch's places, and the key each place signs with there; `advance`
///      hands the ceremony those places, `minerAt` and `minersOf` say whose they are, and `checkKey`
///      holds an entry and a key handed in against them, as Selection does against its words and the
///      lists' roots. A key's path is not looked at. Selection's own tests cover how the places are
///      mined and drawn.
contract StubDraw {
    error StubDraw__NotController();

    /// @notice Selection's minimum epoch time and its reveal window, in seconds, as the ceremony reads
    ///         them when it is built: the ceremony's tests move the clock by these.
    uint64 public constant MIN_EPOCH_TIME = 600;
    uint64 public constant REVEAL_WINDOW = 120;

    address public immutable CONTROLLER;
    /// @notice The epoch whose places the next `advance` hands over.
    uint64 public miningEpoch;
    /// @notice Whether the epochs it hands over take deposits.
    bool public deposits = true;
    /// @notice The faults of the last two epochs the controller handed over with its latest
    ///         `advance`.
    uint256 public lastFaults;
    uint256 public lastLateFaults;

    mapping(uint64 epoch => ISelection.Entry[]) internal _drawn;
    /// @dev Each place's key, as the hash of its prefix and x coordinate.
    mapping(uint64 epoch => mapping(uint256 rank => bytes32)) internal _keys;

    constructor(address controller) {
        CONTROLLER = controller;
    }

    /// @notice Sets the entries behind an epoch's places, best first, and the key each signs with.
    ///         A zero miner leaves its place empty, as one no credit holds.
    function setDrawn(uint64 epoch, ISelection.Entry[] memory entries, uint8[] memory prefixes, bytes32[] memory xs)
        external
    {
        delete _drawn[epoch];
        for (uint256 i = 0; i < entries.length; i++) {
            _drawn[epoch].push(entries[i]);
            _keys[epoch][i] = keccak256(abi.encode(prefixes[i], xs[i]));
        }
    }

    function setDeposits(bool taken) external {
        deposits = taken;
    }

    function start(uint16, uint16) external {
        if (msg.sender != CONTROLLER) revert StubDraw__NotController();
        miningEpoch = 1;
    }

    /// @notice Hands over the places of the epoch being mined: those whose entry names a miner.
    function advance(uint16, uint16, uint256 faults, uint256 lateFaults)
        external
        returns (uint256 available, bool takesDeposits)
    {
        if (msg.sender != CONTROLLER) revert StubDraw__NotController();
        lastFaults = faults;
        lastLateFaults = lateFaults;
        ISelection.Entry[] storage entries = _drawn[miningEpoch];
        for (uint256 rank = 0; rank < entries.length && rank < 256; rank++) {
            if (entries[rank].miner != address(0)) available |= uint256(1) << rank;
        }
        takesDeposits = deposits;
        miningEpoch++;
    }

    function minerAt(uint64 epoch, uint256 rank) public view returns (address miner) {
        if (rank < _drawn[epoch].length) miner = _drawn[epoch][rank].miner;
        if (miner == address(0)) revert ISelection.Selection__NoPlace(epoch, rank);
    }

    function minersOf(uint64 epoch, uint256 members) external view returns (address[] memory miners) {
        uint256 count;
        for (uint256 left = members; left != 0; left &= left - 1) {
            count++;
        }
        miners = new address[](count);
        count = 0;
        for (uint256 rank = 0; members >> rank != 0; rank++) {
            if ((members >> rank) & 1 == 1) miners[count++] = minerAt(epoch, rank);
        }
    }

    function checkKey(uint64 epoch, uint256 rank, ISelection.Entry calldata entry, ISelection.Key calldata key)
        external
        view
    {
        if (rank >= _drawn[epoch].length || keccak256(abi.encode(entry)) != keccak256(abi.encode(_drawn[epoch][rank])))
        {
            // forge-lint: disable-next-line(unsafe-typecast)
            revert ISelection.Selection__WrongEntry(uint64(rank));
        }
        if (keccak256(abi.encode(key.prefix, key.x)) != _keys[epoch][rank]) {
            // forge-lint: disable-next-line(unsafe-typecast)
            revert ISelection.Selection__WrongKey(uint64(rank));
        }
    }

    function entryAt(uint64 epoch, uint256 rank) external view returns (ISelection.Entry memory) {
        return _drawn[epoch][rank];
    }
}
