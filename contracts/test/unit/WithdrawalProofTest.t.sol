// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {WithdrawalDesk} from "../../src/WithdrawalDesk.sol";
import {ChallengeFixture} from "../utils/ChallengeFixture.sol";

/// @notice What the reduced proof program reads from the stage 2 contracts (SPEC.md section 12,
///         stage 2 build order step 7b): the portal's history of each withdrawal's final matches,
///         and the storage slots the program proves against a state root. The slots are pinned
///         here as `rust/circuit-check/withdrawal-check/src/settings.rs` names them, so a change
///         to a contract's layout fails here before it fails a proof.
contract WithdrawalProofTest is ChallengeFixture {
    uint64 internal constant UNIT = 5_000_000;
    uint64 internal constant FEE = 10_000;
    bytes internal constant SCRIPT = hex"0014000000000000000000000000000000000000c0de";

    // The slots, as the program's settings name them.
    uint256 internal constant DESK_WITHDRAWALS = 2;
    uint256 internal constant PORTAL_HOLDS = 2;
    uint256 internal constant PORTAL_DEPOSITS = 3;
    uint256 internal constant PORTAL_MATCH_HISTORY = 4;
    uint256 internal constant SET_BATCHES = 0;
    uint256 internal constant SET_COMMITS = 2;
    uint256 internal constant SET_OPERATORS = 4;
    uint256 internal constant HEADERS_TIP = 0;
    uint256 internal constant HEADERS_HASH_AT = 1;

    uint256 internal id;

    function setUp() public {
        _deployAll();
        _minted();
        vm.startPrank(_recipient());
        token.approve(address(desk), UNIT);
        id = desk.requestWithdrawal(SCRIPT, FEE);
        vm.stopPrank();
    }

    function _reserve(uint256 operator) internal {
        vm.prank(_account(operator));
        desk.reserve(id, _depositTxid());
    }

    /// @dev `operator`'s payment of the withdrawal, proven with its confirmations.
    function _pay(uint256 operator, bytes32 salt) internal {
        bytes memory payment = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, operator), salt);
        desk.provePayment(id, operator, payment, _confirm(_paymentTxid(payment), MIN_CONFIRMATIONS));
    }

    /// @dev Runs the reservation past its deadline and its grace, and past its hour.
    function _abandon() internal {
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        _mineEmpty(12 + 6 + 1 + 1);
    }

    /// @dev Proves operator 1's claim on the deposit failed: challenged, then cancelled.
    function _failOperator1sClaim() internal {
        ChallengePortal.Failure memory f;
        f.challenge = vm.parseJsonBytes(json, ".challenge");
        f.challengeAt = _confirm(_txid(f.challenge), 150);
        f.end = vm.parseJsonBytes(json, ".cancel");
        f.endAt = _confirm(_txid(f.end), FAILURE_CONFIRMATIONS);
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
    }

    function _link(bytes32 previous, bytes32 depositTxid) internal pure returns (bytes32) {
        return keccak256(abi.encode(previous, depositTxid));
    }

    /// @dev The slot of a mapping's value under `key`, for a mapping at `slot`.
    function _slot(bytes32 key, uint256 slot) internal pure returns (bytes32) {
        return keccak256(abi.encode(key, slot));
    }

    function _plus(bytes32 slot, uint256 n) internal pure returns (bytes32) {
        return bytes32(uint256(slot) + n);
    }

    /// @dev `size` bytes at `offset` bytes from a word's least significant end.
    function _field(bytes32 word, uint256 offset, uint256 size) internal pure returns (uint256) {
        return (uint256(word) >> (8 * offset)) & ((uint256(1) << (8 * size)) - 1);
    }

    /// @dev A `bytes` value of `at`'s storage, in either of the two forms the compiler keeps one.
    function _storedBytes(address at, bytes32 slot) internal view returns (bytes memory value) {
        uint256 head = uint256(vm.load(at, slot));
        if (head & 1 == 0) {
            uint256 short = (head & 0xff) / 2;
            value = new bytes(short);
            for (uint256 i = 0; i < short; i++) {
                value[i] = bytes32(head)[i];
            }
            return value;
        }
        uint256 length = (head - 1) / 2;
        bytes32 first = keccak256(abi.encode(slot));
        for (uint256 i = 0; i * 32 < length; i++) {
            value = bytes.concat(value, vm.load(at, _plus(first, i)));
        }
        assembly ("memory-safe") {
            mstore(value, length)
        }
    }

    // -------------------- The history of a withdrawal's matches --------------------

    function test_matchHistory_isEmptyUntilAMatchIsFinal() public {
        assertEq(portal.matchHistory(id), bytes32(0));
        _reserve(1);
        assertEq(portal.matchHistory(id), bytes32(0), "a reservation's hold is no match");
        _pay(1, "pay");
        assertEq(portal.matchHistory(id), _link(0, _depositTxid()));
    }

    function test_matchHistory_recordsADepositTheOperatorsOwnPayoutTookFirst() public {
        _reserve(1);
        bytes memory payout = vm.parseJsonBytes(json, ".quickPayouts[1]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        assertEq(portal.matchHistory(id), bytes32(0));
        _pay(1, "pay");
        assertEq(portal.matchHistory(id), _link(0, _depositTxid()));
    }

    function test_matchHistory_keepsAMatchWhoseClaimFailed() public {
        _reserve(1);
        _pay(1, "pay");
        _failOperator1sClaim();
        assertFalse(portal.matchStands(_depositTxid(), id));
        // It stays, so where the deposit is stolen too and the withdrawal is matched again, the proof
        // for the next match shows how this one ended.
        assertEq(portal.matchHistory(id), _link(0, _depositTxid()));
    }

    function test_matchHistory_leavesOutADepositReleasedBeforeThePayment() public {
        _reserve(1);
        _failOperator1sClaim();
        _pay(1, "pay");
        assertFalse(portal.matchStands(_depositTxid(), id));
        assertEq(portal.matchHistory(id), bytes32(0));
    }

    function test_matchHistory_leavesOutADepositStolenBeforeThePayment() public {
        _reserve(1);
        bytes memory payout = vm.parseJsonBytes(json, ".quickPayouts[2]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        _pay(1, "pay");
        assertEq(portal.matchHistory(id), bytes32(0));
    }

    // -------------------- The slots the program reads --------------------

    function test_slots_ofAPaidWithdrawalAndItsMatch() public {
        _reserve(1);
        _pay(1, "pay");
        bytes32 record = _slot(bytes32(id), DESK_WITHDRAWALS);
        bytes32 head = vm.load(address(desk), record);
        assertEq(_field(head, 28, 1), uint8(WithdrawalDesk.Status.Paid));
        assertEq(_field(head, 20, 8), FEE);
        assertEq(_field(vm.load(address(desk), _plus(record, 1)), 0, 4), 1);
        assertEq(vm.load(address(desk), _plus(record, 2)), _depositTxid());
        assertEq(_storedBytes(address(desk), _plus(record, 3)), SCRIPT);

        bytes32 hold = vm.load(address(portal), _slot(_depositTxid(), PORTAL_HOLDS));
        (,, uint8 place, uint64 heldFor) = portal.holdOf(_depositTxid());
        assertEq(_field(hold, 0, 1), 1, "held");
        assertEq(_field(hold, 1, 1), 1, "final");
        assertEq(_field(hold, 2, 1), place);
        assertEq(_field(hold, 3, 8), heldFor);
        assertEq(heldFor, id);
        assertEq(vm.load(address(portal), _slot(bytes32(id), PORTAL_MATCH_HISTORY)), portal.matchHistory(id));

        // The mark of a place that paid shares a word with the operators, and leaves them as they are.
        ChallengePortal.DepositRecord memory r = portal.depositOf(_depositTxid());
        assertEq(r.paid, 2);
        assertEq(_field(vm.load(address(portal), _slot(_depositTxid(), PORTAL_DEPOSITS)), 3, 28), uint224(r.operators));
    }

    function test_slots_ofADepositRecord() public view {
        bytes32 record = _slot(_depositTxid(), PORTAL_DEPOSITS);
        bytes32 head = vm.load(address(portal), record);
        ChallengePortal.DepositRecord memory r = portal.depositOf(_depositTxid());
        assertEq(_field(head, 0, 1), uint8(r.status));
        assertEq(_field(head, 3, 28), uint224(r.operators));
        assertEq(vm.load(address(portal), _plus(record, 1)), r.transactions);
        ChallengePortal.Transactions memory t = _transactions();
        assertEq(r.transactions, keccak256(abi.encode(t.claimTxids, t.proofTxids)));
    }

    function test_slots_ofABatchAndTheRegister() public view {
        // A batch is one word: its count in the low 4 bytes, and the first 28 of the root above them.
        bytes32 batch = vm.load(address(set), _slot(bytes32(_id()), SET_BATCHES));
        assertEq(_field(batch, 0, 4), set.batchCount(_id()));
        assertEq(bytes28(batch), bytes28(keccak256(_context().assignment)));
        assertEq(uint256(vm.load(address(set), bytes32(SET_OPERATORS))), set.operatorCount());
        bytes32 items = keccak256(abi.encode(SET_OPERATORS));
        for (uint256 i = 0; i < set.operatorCount(); i++) {
            ChallengeSet.Operator memory o = set.operatorAt(i);
            bytes32 entry = _plus(items, 4 * i);
            assertEq(_field(vm.load(address(set), entry), 0, 20), uint160(o.account));
            assertEq(_storedBytes(address(set), _plus(entry, 3)), o.script);
        }
    }

    function test_slots_ofAClearedCommit() public view {
        for (uint256 i = 0; i < set.operatorCount(); i++) {
            bytes32 commits = _slot(bytes32(i), SET_COMMITS);
            bytes32 commit = vm.load(address(set), _slot(bytes32(0), uint256(commits)));
            ChallengeSet.ClearedCommit memory c = set.commitAt(i, 0);
            assertEq(c.number, 1);
            assertEq(_field(commit, 0, 8), c.number);
            assertEq(_field(commit, 8, 2), c.kept);
        }
    }

    function test_slots_ofTheHeaderSource() public view {
        assertEq(_field(vm.load(address(headers), bytes32(HEADERS_TIP)), 0, 8), headers.tipHeight());
        assertEq(vm.load(address(headers), _slot(bytes32(uint256(height)), HEADERS_HASH_AT)), headers.hashAt(height));
    }
}
