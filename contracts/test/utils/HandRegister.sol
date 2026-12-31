// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IOperatorRegister} from "../../src/interfaces/IOperatorRegister.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";

/// @dev A register of operators the test fills by hand, for the contracts that ask one in their own
///      tests. It keeps every commit it is handed, in order. An operator it holds can back a request
///      until the test says it cannot.
contract HandRegister is IOperatorRegister {
    struct Added {
        address operator;
        uint64 number;
        uint256 kept;
        uint64 drawBlock;
    }

    mapping(address account => uint256) public operatorSlot;
    mapping(address operator => bytes32) public keyOf;
    /// @dev The registered accounts the test has left with nothing to back a request.
    mapping(address account => bool) public unbacked;
    Added[] internal _added;
    uint256 internal _count;

    /// @dev Registers `account` with `key`, at the end of the register, and returns its position plus
    ///      one.
    function add(address account, bytes32 key) public returns (uint256 slot) {
        slot = ++_count;
        operatorSlot[account] = slot;
        keyOf[account] = key;
    }

    function setKey(address account, bytes32 key) external {
        keyOf[account] = key;
    }

    /// @dev Says whether `account` can back a request.
    function setBacked(address account, bool backed) external {
        unbacked[account] = !backed;
    }

    function backedSlot(address account) external view returns (uint256) {
        return unbacked[account] ? 0 : operatorSlot[account];
    }

    function addCommit(address operator, uint64 number, uint256 kept, uint64 drawBlock) external {
        _added.push(Added({operator: operator, number: number, kept: kept, drawBlock: drawBlock}));
    }

    function added() external view returns (Added[] memory) {
        return _added;
    }
}

/// @dev The settings of a selection contract with no operator list.
function noOperatorList() pure returns (ISelection.OperatorParams memory none) {}
