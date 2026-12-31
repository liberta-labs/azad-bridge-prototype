// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {Vm} from "forge-std/Vm.sol";
import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {ICircuitStock} from "../../src/interfaces/ICircuitStock.sol";
import {ChallengeFixture, FakeCeremony, HandList, HandStock} from "../utils/ChallengeFixture.sol";

/// @dev Makes random calls that move epoch bonds and circuits: operators post shares, retire them and
///      take them out, commits clear, batches open, requests lapse, and blocks and time pass. It keeps
///      a count of its own of the requests each operator backs, from the batches' logs.
contract BondHandler is CommonBase, StdUtils {
    /// @dev A request that got its operators and has not lapsed.
    struct Open {
        uint256 id;
        uint64 epoch;
        uint256 first;
        bytes assignment;
        bytes32[] proof;
    }

    ChallengeSet internal immutable SET;
    ChallengePortal internal immutable PORTAL;
    FakeCeremony internal immutable CEREMONY;
    HandList internal immutable LIST;
    HandStock internal immutable STOCK;
    address[] internal operators;
    Open[] internal opened;
    uint256 internal nextId = 1;
    uint64 internal nextNumber = 1;

    /// @notice How many requests each operator backs, by its position in the register.
    mapping(uint256 operator => uint256) public backs;
    mapping(bytes32 circuit => bool) internal handedOut;
    /// @notice The circuits a batch handed out that an earlier one, or the same one, had already.
    uint256 public twice;
    /// @notice The requests that got their operators, and those that lapsed.
    uint256 public openedCount;
    uint256 public lapsedCount;
    mapping(uint256 id => bool) public lapsed;

    constructor(
        ChallengeSet set,
        ChallengePortal portal,
        FakeCeremony ceremony,
        HandList list,
        HandStock stock,
        address[] memory operators_
    ) {
        SET = set;
        PORTAL = portal;
        CEREMONY = ceremony;
        LIST = list;
        STOCK = stock;
        operators = operators_;
    }

    function post(uint256 operatorSeed, uint256 shares) external {
        vm.prank(_operator(operatorSeed));
        PORTAL.postBond(_bound(shares, 1, 6));
    }

    function retire(uint256 operatorSeed, uint256 shares) external {
        vm.prank(_operator(operatorSeed));
        try PORTAL.retireShares(_bound(shares, 1, 4)) {} catch {}
    }

    function withdraw(uint256 operatorSeed) external {
        vm.prank(_operator(operatorSeed));
        try PORTAL.withdrawBond() {} catch {}
    }

    /// @dev A commit of `kept` circuits clears, drawn up to a lifetime ago.
    function clear(uint256 operatorSeed, uint256 kept, uint256 old) external {
        kept = _bound(kept, 1, 5);
        uint256 lifetime = SET.CIRCUIT_LIFETIME();
        uint256 now_ = vm.getBlockNumber();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 drawBlock = uint64(now_ - _bound(old, 0, now_ > lifetime ? lifetime : now_ - 1));
        STOCK.addCleared(
            SET,
            _operator(operatorSeed),
            nextNumber++,
            ICircuitStock.Stock({root: bytes32(0), kept: [(uint256(1) << kept) - 1, 0], copies: 15}),
            drawBlock
        );
    }

    /// @dev The epoch being mined opens with up to four requests, and completes at once. Mining goes on
    ///      to the next epoch either way.
    function open(uint256 count) external {
        uint64 epoch = LIST.miningEpoch();
        LIST.setMiningEpoch(epoch + 1);
        vm.prevrandao(keccak256(abi.encode("opening", epoch)));
        uint256 first = nextId;
        vm.recordLogs();
        count = CEREMONY.open(epoch, first, _bound(count, 1, 4));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (count == 0) return;
        nextId += count;
        openedCount += count;
        // forge-lint: disable-next-line(unsafe-typecast)
        CEREMONY.complete(epoch, uint40(first), uint32(count), uint64(vm.getBlockTimestamp()), bytes32(uint256(1)));
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] != ChallengeSet.BatchOpened.selector) continue;
            (,, bytes memory assignment) = abi.decode(logs[i].data, (uint256, bytes32, bytes));
            _note(epoch, first, count, assignment);
        }
    }

    /// @dev One request's mint window passes with no mint, and its shares come free.
    function lapse(uint256 seed) external {
        if (opened.length == 0) return;
        uint256 at = _bound(seed, 0, opened.length - 1);
        Open memory o = opened[at];
        opened[at] = opened[opened.length - 1];
        opened.pop();
        uint256 deadline = PORTAL.deadlineOf(o.id, o.epoch);
        if (vm.getBlockTimestamp() <= deadline) vm.warp(deadline + 1);
        PORTAL.releaseLapsed(o.id, o.epoch, o.first, o.assignment, o.proof);
        lapsedCount++;
        lapsed[o.id] = true;
        for (uint256 j = 0; j < o.assignment.length; j += SET.PLACE_BYTES()) {
            backs[_operatorAt(o.assignment, j)]--;
        }
    }

    /// @dev Up to a quarter of a circuit's lifetime passes, so stocks grow old in a few such calls.
    function age(uint256 blocks) external {
        vm.roll(vm.getBlockNumber() + _bound(blocks, 1, SET.CIRCUIT_LIFETIME() / 4));
    }

    function _note(uint64 epoch, uint256 first, uint256 count, bytes memory assignment) internal {
        uint256 size = assignment.length / count;
        bytes[] memory parts = new bytes[](count);
        for (uint256 i = 0; i < count; i++) {
            parts[i] = new bytes(size);
            for (uint256 b = 0; b < size; b++) {
                parts[i][b] = assignment[i * size + b];
            }
            for (uint256 j = 0; j < size; j += SET.PLACE_BYTES()) {
                backs[_operatorAt(parts[i], j)]++;
                bytes memory place = new bytes(SET.PLACE_BYTES());
                for (uint256 b = 0; b < place.length; b++) {
                    place[b] = parts[i][j + b];
                }
                bytes32 circuit = keccak256(place);
                if (handedOut[circuit]) twice++;
                handedOut[circuit] = true;
            }
        }
        for (uint256 i = 0; i < count; i++) {
            opened.push(
                Open({id: first + i, epoch: epoch, first: first, assignment: parts[i], proof: _proofOf(parts, i)})
            );
        }
    }

    /// @dev The siblings of leaf `index` of the tree `MerkleLib` makes over `parts`.
    function _proofOf(bytes[] memory parts, uint256 index) internal pure returns (bytes32[] memory proof) {
        bytes32[] memory level = new bytes32[](parts.length);
        for (uint256 i = 0; i < parts.length; i++) {
            level[i] = keccak256(parts[i]);
        }
        proof = new bytes32[](8);
        uint256 used;
        while (level.length > 1) {
            if (index ^ 1 < level.length) proof[used++] = level[index ^ 1];
            bytes32[] memory next = new bytes32[]((level.length + 1) / 2);
            for (uint256 i = 0; i < next.length; i++) {
                next[i] =
                    2 * i + 1 < level.length ? keccak256(abi.encode(level[2 * i], level[2 * i + 1])) : level[2 * i];
            }
            (level, index) = (next, index / 2);
        }
        assembly ("memory-safe") {
            mstore(proof, used)
        }
    }

    function _operatorAt(bytes memory assignment, uint256 at) internal pure returns (uint256 operator) {
        for (uint256 b = 0; b < 4; b++) {
            operator = (operator << 8) | uint8(assignment[at + b]);
        }
    }

    function _operator(uint256 seed) internal view returns (address) {
        return operators[_bound(seed, 0, operators.length - 1)];
    }
}

/// @dev The epoch bonds and the circuits behind requests, after any sequence of the calls that move
///      them, on the real transaction set and portal.
contract EpochBondInvariantTest is ChallengeFixture {
    BondHandler internal handler;

    function setUp() public {
        _deployAll();
        vm.roll(3 * uint256(LIFETIME));
        list.setMiningEpoch(1);
        address[] memory operators = new address[](operatorCount);
        for (uint256 i = 0; i < operatorCount; i++) {
            operators[i] = _account(i);
            _fund(operators[i], 1e6 * SHARE);
            vm.prank(operators[i]);
            token.approve(address(portal), type(uint256).max);
        }
        handler = new BondHandler(set, portal, ceremony, list, stock, operators);
        targetContract(address(handler));
        // Every operator starts with a commit and a few shares that count from the next opening but one.
        for (uint256 i = 0; i < operatorCount; i++) {
            handler.post(i, 6);
            handler.clear(i, 5, 0);
        }
        list.setMiningEpoch(2);
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_lockedSharesAreOneForEachRequestAnOperatorBacks() public view {
        for (uint256 i = 0; i < operatorCount; i++) {
            assertEq(portal.lockedOf(i), handler.backs(i) * SHARE);
        }
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_thePortalHoldsEveryBondAndNothingElse() public view {
        uint256 bonds;
        for (uint256 i = 0; i < operatorCount; i++) {
            bonds += portal.bondOf(i);
        }
        assertEq(token.balanceOf(address(portal)), bonds);
    }

    /// @dev Many requests' states share a word, and each is its own request's.
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_eachRequestsStateIsItsOwn() public view {
        for (uint256 id = 0; id < handler.openedCount() + 2; id++) {
            ChallengePortal.RequestState expected =
                handler.lapsed(id) ? ChallengePortal.RequestState.Lapsed : ChallengePortal.RequestState.Open;
            assertEq(uint8(portal.requestState(id)), uint8(expected));
        }
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_aCircuitIsHandedOutOnce() public view {
        assertEq(handler.twice(), 0);
    }

    /// @dev What an opening takes off a word it reads can never go below zero: the shares that do not
    ///      count yet are among those the operator has, and the commits it has come to among those that
    ///      cleared.
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_anOperatorsWordHoldsTogether() public view {
        uint64 mining = list.miningEpoch();
        for (uint256 i = 0; i < operatorCount; i++) {
            (,,, uint24 reached, uint24 cleared, uint24 shares, uint24 later, uint32 laterFrom,,) = set.backingOf(i);
            assertLe(reached, cleared);
            if (mining < laterFrom) assertLe(later, shares);
        }
    }
}
