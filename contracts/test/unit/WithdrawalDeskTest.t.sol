// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {stdJson} from "forge-std/StdJson.sol";
import {AztecGate} from "../../src/AztecGate.sol";
import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {WithdrawalDesk} from "../../src/WithdrawalDesk.sol";
import {AztecMessages} from "../../src/interfaces/IAztecMessages.sol";
import {ChallengeFixture} from "../utils/ChallengeFixture.sol";
import {MockAztecOutbox, ZbtcContents} from "../utils/MockAztecMessages.sol";

contract WithdrawalDeskTest is ChallengeFixture {
    uint64 internal constant UNIT = 5_000_000;
    uint64 internal constant FEE = 10_000;
    bytes internal constant SCRIPT = hex"0014000000000000000000000000000000000000c0de";
    /// @dev The storage slot of the portal's deposit records.
    uint256 internal constant PORTAL_DEPOSITS = 3;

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
    function _pay(uint256 operator, uint64 amount, bytes32 salt) internal {
        bytes memory payment = _payment(SCRIPT, amount, desk.withdrawalTag(id, operator), salt);
        desk.provePayment(id, operator, payment, _confirm(_paymentTxid(payment), MIN_CONFIRMATIONS));
    }

    /// @dev Runs the reservation past its deadline and its grace, and past its hour.
    function _abandon() internal {
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        _mineEmpty(12 + 6 + 1 + 1);
    }

    /// @dev `operator`'s payment of the withdrawal, alone in a new block on the tip.
    function _mined(uint256 operator, bytes32 salt)
        internal
        returns (bytes memory payment, ChallengePortal.Inclusion memory at)
    {
        payment = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, operator), salt);
        at = _confirm(_paymentTxid(payment), 1);
    }

    /// @dev Operator 0 reserves the withdrawal, and its payment is mined in the last block of the
    ///      grace, with the reservation's hour over.
    function _payInTheLastBlock()
        internal
        returns (bytes memory payment, ChallengePortal.Inclusion memory at, uint64 end)
    {
        _reserve(0);
        end = desk.withdrawal(id).endHeight;
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        _mineEmpty(end - height - 1);
        (payment, at) = _mined(0, "last");
        assertEq(height, end);
    }

    function _tooFew(uint256 have, uint256 needed) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__TooFewConfirmations.selector, have, needed);
    }

    function _notReservedBy(uint256 operator) internal view returns (bytes memory) {
        return abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotReservedBy.selector, id, operator);
    }

    /// @dev Proves operator 1's claim on the deposit failed: challenged, then cancelled.
    function _failOperator1sClaim() internal {
        _failOperator1sClaim(_depositTxid());
    }

    /// @dev The same for its claim on `deposit`, the deposit or one of `_otherDeposit`, whose claims are
    ///      the same transactions.
    function _failOperator1sClaim(bytes32 deposit) internal {
        ChallengePortal.Failure memory f;
        f.challenge = vm.parseJsonBytes(json, ".challenge");
        f.challengeAt = _confirm(_txid(f.challenge), 150);
        f.end = vm.parseJsonBytes(json, ".cancel");
        f.endAt = _confirm(_txid(f.end), FAILURE_CONFIRMATIONS);
        portal.proveFailedClaim(deposit, 1, _transactions(), f);
    }

    /// @dev Operator 1 paid the withdrawal and claimed the deposit. The claim is challenged, `spend` takes
    ///      the deposit, and a timeout ends the claim. Of these only the claim is shown to the portal.
    function _spentUnderAChallenge(bytes memory spend)
        internal
        returns (ChallengePortal.Failure memory f, ChallengePortal.Inclusion memory spendAt)
    {
        _reserve(1);
        _pay(1, UNIT - FEE, "pay");
        ChallengePortal.Transactions memory t = _transactions();
        portal.showClaim(_depositTxid(), 1, t, _confirm(t.claimTxids[1], MIN_CONFIRMATIONS));
        f.challenge = vm.parseJsonBytes(json, ".challenge");
        f.challengeAt = _confirm(_txid(f.challenge), 1);
        spendAt = _confirm(_txid(spend), MIN_CONFIRMATIONS);
        f.end = vm.parseJsonBytes(json, ".timeout");
        f.endAt = _confirm(_txid(f.end), FAILURE_CONFIRMATIONS);
    }

    /// @dev The user asks for another withdrawal, which becomes the one the helpers serve.
    function _requestAgain() internal {
        _fund(_recipient(), UNIT);
        vm.startPrank(_recipient());
        token.approve(address(desk), UNIT);
        id = desk.requestWithdrawal(SCRIPT, FEE);
        vm.stopPrank();
    }

    function _otherDeposit() internal returns (bytes32) {
        return _otherDeposit("another deposit");
    }

    /// @dev Another minted deposit of the same operators: the deposit's record, copied in the portal's
    ///      storage under an ID of its own, made from `name`.
    function _otherDeposit(string memory name) internal returns (bytes32 other) {
        other = keccak256(bytes(name));
        bytes32 from = keccak256(abi.encode(_depositTxid(), PORTAL_DEPOSITS));
        bytes32 to = keccak256(abi.encode(other, PORTAL_DEPOSITS));
        for (uint256 i = 0; i < 3; i++) {
            bytes32 word = vm.load(address(portal), bytes32(uint256(from) + i));
            vm.store(address(portal), bytes32(uint256(to) + i), word);
        }
        assertEq(uint8(portal.depositOf(other).status), uint8(ChallengePortal.DepositStatus.Minted));
    }

    /// @dev Proves that the committee's keys spent the deposit.
    function _stealWithTheKeys() internal {
        bytes memory spend = _spendByTheKeys();
        portal.proveSpend(_depositTxid(), _transactions(), spend, _confirm(_txid(spend), MIN_CONFIRMATIONS));
        assertTrue(portal.RESERVE().stolen(_depositTxid()));
    }

    function _claimFailed() internal view returns (bytes memory) {
        return abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__ClaimFailed.selector, id);
    }

    // -------------------- Requests --------------------

    function test_requestWithdrawal_locksOneUnit() public view {
        assertEq(token.balanceOf(address(desk)), UNIT);
        assertEq(token.balanceOf(_recipient()), 0);
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Open));
        assertEq(w.owner, _recipient());
        assertEq(w.script, SCRIPT);
    }

    function test_requestWithdrawalAndReserve_locksTheUnitAndReservesForTheCallingOperator() public {
        bytes32 deposit = _depositTxid();
        uint256 bond = desk.RESERVATION_BOND();
        _fund(_account(0), UNIT);
        uint256 held = token.balanceOf(address(desk));
        uint256 had = token.balanceOf(_account(0));

        vm.prank(_account(0));
        uint256 own = desk.requestWithdrawalAndReserve(SCRIPT, FEE, deposit);

        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(own);
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Open));
        assertEq(w.owner, _account(0));
        assertTrue(w.reserved);
        assertEq(w.operator, 0);
        assertEq(w.deposit, deposit);
        assertEq(token.balanceOf(address(desk)), held + UNIT + bond);
        assertEq(token.balanceOf(_account(0)), had - UNIT - bond);
        // No other operator takes it.
        vm.prank(_account(1));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__Reserved.selector, own));
        desk.reserve(own, deposit);
    }

    function test_requestWithdrawalAndReserve_locksNothingWhenTheReservationFails() public {
        // Another reservation holds the deposit the caller names.
        _reserve(1);
        bytes32 deposit = _depositTxid();
        _fund(_account(0), UNIT);
        uint256 held = token.balanceOf(address(desk));
        uint256 had = token.balanceOf(_account(0));
        uint256 count = desk.withdrawalCount();

        vm.prank(_account(0));
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__CannotHold.selector, deposit));
        desk.requestWithdrawalAndReserve(SCRIPT, FEE, deposit);

        assertEq(desk.withdrawalCount(), count);
        assertEq(token.balanceOf(address(desk)), held);
        assertEq(token.balanceOf(_account(0)), had);
    }

    function test_requestWithdrawalAndReserve_onlyForAnOperator() public {
        bytes32 deposit = _depositTxid();
        address user = makeAddr("user");
        _fund(user, UNIT);
        vm.startPrank(user);
        token.approve(address(desk), UNIT);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotOperator.selector, user));
        desk.requestWithdrawalAndReserve(SCRIPT, FEE, deposit);
        vm.stopPrank();
        assertEq(token.balanceOf(user), UNIT);
    }

    function test_requestPrivateWithdrawal_needsAGate() public {
        AztecMessages.OutboxProof memory p;
        vm.expectRevert(WithdrawalDesk.WithdrawalDesk__NoPrivateToken.selector);
        desk.requestPrivateWithdrawal(SCRIPT, FEE, bytes32(0), bytes32(0), p, 0);
    }

    function test_cancelWithdrawal_onlyWhileNoReservationHolds() public {
        _reserve(0);
        vm.prank(_recipient());
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__Reserved.selector, id));
        desk.cancelWithdrawal(id);
        _abandon();
        vm.prank(_recipient());
        desk.cancelWithdrawal(id);
        // The tokens and half the abandoned reservation's bond went to the owner, and the other
        // half to the reserve.
        assertEq(token.balanceOf(_recipient()), UNIT + RESERVATION_BOND / 2);
        assertEq(token.balanceOf(address(portal.RESERVE())), RESERVATION_BOND - RESERVATION_BOND / 2);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Cancelled));
    }

    // -------------------- Reservations and payments --------------------

    function test_provePayment_onTimeReturnsTheBondAndMatchesTheDeposit() public {
        uint256 before = token.balanceOf(_account(0));
        _reserve(0);
        assertEq(token.balanceOf(_account(0)), before - RESERVATION_BOND);
        (bool held,,,) = portal.holdOf(_depositTxid());
        assertTrue(held);

        _pay(0, UNIT - FEE, "pay");
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(w.deposit, _depositTxid());
        assertEq(token.balanceOf(_account(0)), before);
        // The locked unit is burned.
        assertEq(token.balanceOf(address(desk)), 0);
        assertTrue(portal.matchStands(_depositTxid(), id));
    }

    function test_provePayment_inTheGraceGivesTheBondToTheUser() public {
        _reserve(0);
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        // Proven with the tip past the deadline and within the grace.
        _mineEmpty(7);
        _pay(0, UNIT - FEE, "pay");
        assertEq(token.balanceOf(_recipient()), RESERVATION_BOND);
        assertTrue(portal.matchStands(_depositTxid(), id));
    }

    function test_reserve_afterAnAbandonedReservationBlocksItsOperator() public {
        _reserve(0);
        _abandon();
        assertTrue(desk.isAbandoned(id));
        vm.expectEmit(address(desk));
        emit WithdrawalDesk.ReservationAbandoned(id, 0);
        _reserve(1);
        assertTrue(desk.blocked(id, 0));
        assertFalse(desk.blocked(id, 1));
        assertEq(token.balanceOf(_recipient()), RESERVATION_BOND / 2);

        _abandon();
        vm.prank(_account(0));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__Blocked.selector, id, 0));
        desk.reserve(id, _depositTxid());
    }

    function test_reserve_refusesAStaleTip() public {
        vm.warp(vm.getBlockTimestamp() + 1 hours + 1);
        vm.prank(_account(0));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__TipStale.selector, 1 hours + 1));
        desk.reserve(id, _depositTxid());
    }

    /// @dev Operator 0 pays in time and nobody proves it until its reservation has run out.
    function test_provePayment_neverCountsOnceTheReservationRanOut() public {
        _reserve(0);
        bytes memory payment = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, 0), "unproven");
        ChallengePortal.Inclusion memory at = _confirm(_paymentTxid(payment), MIN_CONFIRMATIONS);
        _abandon();
        bytes memory refused = abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotReservedBy.selector, id, 0);
        vm.expectRevert(refused);
        desk.provePayment(id, 0, payment, at);

        // Nor does it count while another operator's reservation holds the request, or after that
        // operator is paid for.
        _reserve(1);
        vm.expectRevert(refused);
        desk.provePayment(id, 0, payment, at);
        _pay(1, UNIT - FEE, "pay");
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(w.operator, 1);
        assertEq(w.deposit, _depositTxid());
        vm.prank(_account(0));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotPaidByCaller.selector, id));
        desk.matchDeposit(id, _depositTxid());
    }

    function test_provePayment_theUserCanCancelOnceTheReservationRanOut() public {
        _reserve(0);
        bytes memory payment = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, 0), "unproven");
        ChallengePortal.Inclusion memory at = _confirm(_paymentTxid(payment), MIN_CONFIRMATIONS);
        _abandon();
        vm.prank(_recipient());
        desk.cancelWithdrawal(id);
        assertEq(token.balanceOf(_recipient()), UNIT + RESERVATION_BOND / 2);
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotOpen.selector, id));
        desk.provePayment(id, 0, payment, at);
    }

    /// @dev The user may be registered as an operator itself. It pays its own script, before or
    ///      after operator 0 reserves, to take operator 0's payment from it.
    function test_provePayment_onlyTheReservingOperatorsPaymentCounts() public {
        bytes memory refused = abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotReservedBy.selector, id, 1);
        bytes memory early = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, 1), "early");
        ChallengePortal.Inclusion memory earlyAt = _confirm(_paymentTxid(early), MIN_CONFIRMATIONS);
        // While nobody holds a reservation either.
        vm.expectRevert(refused);
        desk.provePayment(id, 1, early, earlyAt);

        _reserve(0);
        vm.expectRevert(refused);
        desk.provePayment(id, 1, early, earlyAt);
        bytes memory later = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, 1), "later");
        ChallengePortal.Inclusion memory laterAt = _confirm(_paymentTxid(later), MIN_CONFIRMATIONS);
        vm.expectRevert(refused);
        desk.provePayment(id, 1, later, laterAt);

        _pay(0, UNIT - FEE, "pay");
        assertEq(desk.withdrawal(id).operator, 0);
        assertTrue(portal.matchStands(_depositTxid(), id));
    }

    function test_showPayment_givesAPaymentMinedInTheLastBlockTimeToBeProven() public {
        (bytes memory payment, ChallengePortal.Inclusion memory at, uint64 end) = _payInTheLastBlock();
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(end, w.deadlineHeight + 6);
        assertFalse(w.paymentShown);
        vm.expectRevert(_tooFew(1, MIN_CONFIRMATIONS));
        desk.provePayment(id, 0, payment, at);

        bytes32 txid = _paymentTxid(payment);
        vm.expectEmit(address(desk));
        emit WithdrawalDesk.PaymentShown(id, 0, txid, end + 6);
        desk.showPayment(id, 0, payment, at);
        w = desk.withdrawal(id);
        assertEq(w.endHeight, end + 6);
        assertTrue(w.paymentShown);
        // The deadline stays, since it decides who gets the bond.
        assertEq(w.deadlineHeight, end - 6);

        // It has its confirmations one block before the reservation's last, and counts in both.
        _mineEmpty(4);
        vm.expectRevert(_tooFew(5, MIN_CONFIRMATIONS));
        desk.provePayment(id, 0, payment, at);
        _mineEmpty(1);
        uint256 snapshot = vm.snapshotState();
        desk.provePayment(id, 0, payment, at);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        vm.revertToState(snapshot);
        _mineEmpty(1);
        assertEq(height, end + 6);
        assertFalse(desk.isAbandoned(id));
        desk.provePayment(id, 0, payment, at);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        // The bond goes to the user, as in the grace.
        assertEq(token.balanceOf(_recipient()), RESERVATION_BOND);
        assertTrue(portal.matchStands(_depositTxid(), id));
    }

    function test_showPayment_onlyOnceForAReservation() public {
        (bytes memory payment, ChallengePortal.Inclusion memory at, uint64 end) = _payInTheLastBlock();
        desk.showPayment(id, 0, payment, at);
        bytes memory shown = abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__PaymentAlreadyShown.selector, id);
        vm.expectRevert(shown);
        desk.showPayment(id, 0, payment, at);
        // Nor does another payment of the operator's give it more.
        (payment, at) = _mined(0, "second");
        vm.expectRevert(shown);
        desk.showPayment(id, 0, payment, at);
        assertEq(desk.withdrawal(id).endHeight, end + 6);
    }

    /// @dev A reservation whose payment was shown and never proven runs out like any other, and the
    ///      next reservation starts afresh.
    function test_showPayment_theReservationStillRunsOut() public {
        (bytes memory payment, ChallengePortal.Inclusion memory at, uint64 end) = _payInTheLastBlock();
        desk.showPayment(id, 0, payment, at);
        _mineEmpty(6);
        vm.prank(_recipient());
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__Reserved.selector, id));
        desk.cancelWithdrawal(id);

        _mineEmpty(1);
        assertEq(height, end + 7);
        assertTrue(desk.isAbandoned(id));
        vm.expectRevert(_notReservedBy(0));
        desk.provePayment(id, 0, payment, at);
        _reserve(1);
        assertTrue(desk.blocked(id, 0));
        assertEq(token.balanceOf(_recipient()), RESERVATION_BOND / 2);
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertFalse(w.paymentShown);
        assertEq(w.endHeight, w.deadlineHeight + 6);
        assertGt(w.deadlineHeight, height);

        // The second operator's payment can be shown as well.
        (payment, at) = _mined(1, "next");
        desk.showPayment(id, 1, payment, at);
        assertEq(desk.withdrawal(id).endHeight, w.endHeight + 6);
    }

    function test_showPayment_needsTheReservingOperatorsPaymentInABlock() public {
        (bytes memory payment, ChallengePortal.Inclusion memory at) = _mined(0, "early");
        vm.expectRevert(_notReservedBy(0));
        desk.showPayment(id, 0, payment, at);
        _reserve(0);

        // Not the reserving operator's.
        (bytes memory other, ChallengePortal.Inclusion memory otherAt) = _mined(1, "other");
        vm.expectRevert(_notReservedBy(1));
        desk.showPayment(id, 1, other, otherAt);
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__PaymentMissing.selector, id));
        desk.showPayment(id, 0, other, otherAt);

        // In no block, or not in the block it names.
        ChallengePortal.Inclusion memory nowhere = at;
        bytes32 blockHash = at.blockHash;
        nowhere.blockHash = bytes32(uint256(1));
        vm.expectRevert(_tooFew(0, 1));
        desk.showPayment(id, 0, payment, nowhere);
        nowhere.blockHash = otherAt.blockHash;
        vm.expectRevert(WithdrawalDesk.WithdrawalDesk__NotInBlock.selector);
        desk.showPayment(id, 0, payment, nowhere);

        at.blockHash = blockHash;
        desk.showPayment(id, 0, payment, at);
        assertTrue(desk.withdrawal(id).paymentShown);
        _abandon();
        _mineEmpty(6);
        vm.expectRevert(_notReservedBy(0));
        desk.showPayment(id, 0, payment, at);
    }

    /// @dev Blocks come so fast that the grace's last height passes within the reservation's hour,
    ///      which still keeps the reservation. The payment is mined far above that height.
    function test_showPayment_countsFromTheTipWhenBlocksCameFast() public {
        _reserve(0);
        uint64 end = desk.withdrawal(id).endHeight;
        _mineEmpty(40);
        assertFalse(desk.isAbandoned(id));
        (bytes memory payment, ChallengePortal.Inclusion memory at) = _mined(0, "fast");
        uint256 shownAt = height;
        assertGt(shownAt, end);
        desk.showPayment(id, 0, payment, at);
        assertEq(desk.withdrawal(id).endHeight, shownAt + 6);

        // The hour ends before the payment has its confirmations, and the blocks keep it.
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        _mineEmpty(6);
        desk.provePayment(id, 0, payment, at);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(token.balanceOf(_recipient()), RESERVATION_BOND);
    }

    /// @dev One payment output can carry the tags of two withdrawals of one user to one script. It
    ///      counts for one of them only: shown for one, it can be neither shown nor proven for the
    ///      other, which gets no blocks for it.
    function test_showPayment_countsAPaymentForOneWithdrawalOnly() public {
        _fund(_recipient(), UNIT);
        vm.startPrank(_recipient());
        token.approve(address(desk), UNIT);
        uint256 second = desk.requestWithdrawal(SCRIPT, FEE);
        vm.stopPrank();
        bytes32 otherDeposit = _secondDeposit();
        vm.startPrank(_account(0));
        desk.reserve(id, _depositTxid());
        desk.reserve(second, otherDeposit);
        vm.stopPrank();
        uint64 end = desk.withdrawal(second).endHeight;

        bytes memory both = _twoTagPayment(desk.withdrawalTag(id, 0), desk.withdrawalTag(second, 0));
        bytes32 txid = _paymentTxid(both);
        ChallengePortal.Inclusion memory at = _confirm(txid, 1);
        desk.showPayment(id, 0, both, at);
        assertEq(desk.paymentOf(txid), id + 1);
        bytes memory used = abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__PaymentUsed.selector, txid);
        vm.expectRevert(used);
        desk.showPayment(second, 0, both, at);
        assertEq(desk.withdrawal(second).endHeight, end);
        _mineEmpty(5);
        vm.expectRevert(used);
        desk.provePayment(second, 0, both, at);
        desk.provePayment(id, 0, both, at);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(uint8(desk.withdrawal(second).status), uint8(WithdrawalDesk.Status.Open));
    }

    /// @dev A second minted deposit of the same three operators: the fixture deposit's record
    ///      copied under another ID. The portal keeps its deposits' records in slot 3.
    function _secondDeposit() internal returns (bytes32 second) {
        second = keccak256("second deposit");
        bytes32 from = keccak256(abi.encode(_depositTxid(), uint256(3)));
        bytes32 to = keccak256(abi.encode(second, uint256(3)));
        for (uint256 i = 0; i < 3; i++) {
            vm.store(address(portal), bytes32(uint256(to) + i), vm.load(address(portal), bytes32(uint256(from) + i)));
        }
        assertEq(uint8(portal.depositOf(second).status), uint8(ChallengePortal.DepositStatus.Minted));
    }

    /// @dev One payment: one output of the unit less the fee to `SCRIPT`, and the tags of two withdrawals.
    function _twoTagPayment(bytes32 tag1, bytes32 tag2) internal pure returns (bytes memory) {
        return abi.encodePacked(
            bytes5(0x0200000001),
            keccak256("coin"),
            bytes10(0x0000000000ffffffff03),
            _le64(UNIT - FEE),
            uint8(SCRIPT.length),
            SCRIPT,
            bytes11(0x0000000000000000226a20),
            tag1,
            bytes11(0x0000000000000000226a20),
            tag2,
            bytes4(0)
        );
    }

    // -------------------- Settling a reservation that ran out --------------------

    function test_settleAbandoned_letsAnyoneSettleAPublicRequestsReservation() public {
        _reserve(0);
        address anyone = makeAddr("anyone");
        bytes memory notAbandoned = abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotAbandoned.selector, id);
        vm.prank(anyone);
        vm.expectRevert(notAbandoned);
        desk.settleAbandoned(id);

        _abandon();
        vm.expectEmit(address(desk));
        emit WithdrawalDesk.ReservationAbandoned(id, 0);
        vm.prank(anyone);
        desk.settleAbandoned(id);
        // Half the bond to the owner and half to the reserve, the operator blocked, the deposit free.
        assertEq(token.balanceOf(_recipient()), RESERVATION_BOND / 2);
        assertEq(token.balanceOf(address(portal.RESERVE())), RESERVATION_BOND - RESERVATION_BOND / 2);
        assertTrue(desk.blocked(id, 0));
        (bool held,,,) = portal.holdOf(_depositTxid());
        assertFalse(held);
        assertFalse(desk.withdrawal(id).reserved);
        vm.expectRevert(notAbandoned);
        desk.settleAbandoned(id);
        // Another operator may hold the deposit now.
        _reserve(1);
        assertEq(desk.withdrawal(id).operator, 1);
    }

    function test_settleAbandoned_onlyForAnOpenRequest() public {
        _reserve(0);
        _pay(0, UNIT - FEE, "paid");
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotOpen.selector, id));
        desk.settleAbandoned(id);
    }

    /// @dev Wherever its payment is mined, a reservation that is shown it can be proven to have paid.
    function testFuzz_showPayment_aShownPaymentAlwaysGetsItsConfirmations(uint8 minedAfter, uint8 shownAfter, bool late)
        public
    {
        _reserve(0);
        uint64 end = desk.withdrawal(id).endHeight;
        if (late) vm.warp(vm.getBlockTimestamp() + 2 hours);
        // The clock holds the reservation only within its hour, and the blocks only up to its end.
        uint256 room = late ? end - height : 60;
        uint256 empty = bound(minedAfter, 0, room - 1);
        _mineEmpty(empty);
        (bytes memory payment, ChallengePortal.Inclusion memory at) = _mined(0, "somewhere");
        uint256 minedAt = height;
        _mineEmpty(bound(shownAfter, 0, room - 1 - empty));
        desk.showPayment(id, 0, payment, at);
        if (!late) vm.warp(vm.getBlockTimestamp() + 2 hours);

        uint256 deep = minedAt + MIN_CONFIRMATIONS - 1;
        if (height < deep) _mineEmpty(deep - height);
        // A block to spare, besides the one the payment got its confirmations in.
        assertLt(height, desk.withdrawal(id).endHeight);
        desk.provePayment(id, 0, payment, at);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
    }

    function test_withdrawalTag_differsForEveryPositionInTheRegister() public view {
        // Positions 65,536 apart, and the register's last position, each have a tag of their own.
        assertTrue(desk.withdrawalTag(id, 0) != desk.withdrawalTag(id, 1 << 16));
        assertTrue(desk.withdrawalTag(id, 5) != desk.withdrawalTag(id, 5 + (1 << 16)));
        assertTrue(desk.withdrawalTag(id, (1 << 32) - 1) != desk.withdrawalTag(id, (1 << 16) - 1));
    }

    function test_provePayment_needsTheTagTheAmountAndANewPayment() public {
        _reserve(0);
        bytes memory missing = abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__PaymentMissing.selector, id);
        // Operator 2's tag, proven as operator 0's.
        bytes memory payment = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, 2), "tag");
        ChallengePortal.Inclusion memory at = _confirm(_paymentTxid(payment), MIN_CONFIRMATIONS);
        vm.expectRevert(missing);
        desk.provePayment(id, 0, payment, at);

        payment = _payment(SCRIPT, UNIT - FEE - 1, desk.withdrawalTag(id, 0), "short");
        at = _confirm(_paymentTxid(payment), MIN_CONFIRMATIONS);
        vm.expectRevert(missing);
        desk.provePayment(id, 0, payment, at);

        payment = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, 0), "good");
        at = _confirm(_paymentTxid(payment), MIN_CONFIRMATIONS);
        desk.provePayment(id, 0, payment, at);
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotOpen.selector, id));
        desk.provePayment(id, 0, payment, at);
    }

    function test_matchDeposit_notWhenAnotherOperatorTookTheMatchedDeposit() public {
        _reserve(1);
        _pay(1, UNIT - FEE, "pay");
        // Operator 2's payout takes the deposit that operator 1's paid withdrawal is matched to.
        bytes memory payout = vm.parseJsonBytes(json, ".quickPayouts[2]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        // Operator 1 could have challenged that claim, so it is not repaid from another deposit.
        assertTrue(portal.matchStands(_depositTxid(), id));
        vm.prank(_account(1));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__MatchStands.selector, id));
        desk.matchDeposit(id, _depositTxid());
    }

    function test_matchDeposit_afterATheftBeforeThePaymentWasProven() public {
        bytes32 other = _otherDeposit();
        _reserve(1);
        // Operator 2's payout takes the deposit while operator 1's reservation holds it.
        bytes memory payout = vm.parseJsonBytes(json, ".quickPayouts[2]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        assertTrue(portal.RESERVE().stolen(_depositTxid()));

        // The payment still counts, but the stolen deposit repays nothing, so no match is made.
        _pay(1, UNIT - FEE, "pay");
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        assertFalse(portal.matchStands(_depositTxid(), id));
        // The operator may name another deposit, though never the stolen one.
        vm.startPrank(_account(1));
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__CannotHold.selector, _depositTxid()));
        desk.matchDeposit(id, _depositTxid());
        vm.expectEmit(address(desk));
        emit WithdrawalDesk.WithdrawalMatched(id, other);
        desk.matchDeposit(id, other);
        assertTrue(portal.matchStands(other, id));
        assertEq(desk.withdrawal(id).deposit, other);
        // That match stands, so the payment gets no third deposit.
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__MatchStands.selector, id));
        desk.matchDeposit(id, other);
        vm.stopPrank();
    }

    function test_matchDeposit_afterTheCommitteesKeysTookTheDeposit() public {
        bytes32 other = _otherDeposit();
        bytes32 third = _otherDeposit("a third deposit");
        _reserve(1);
        _pay(1, UNIT - FEE, "pay");
        _stealWithTheKeys();
        assertFalse(portal.matchStands(_depositTxid(), id));
        // Only for the operator that paid.
        vm.prank(_account(0));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotPaidByCaller.selector, id));
        desk.matchDeposit(id, other);
        vm.prank(_account(1));
        desk.matchDeposit(id, other);
        assertTrue(portal.matchStands(other, id));
        // Its payment counts for the claim it makes there as well.
        assertEq(portal.depositOf(other).paid, 2);

        // That claim is the payment's last. When it fails, nothing repays the payment, and the operator
        // keeps its share as before.
        _failOperator1sClaim(other);
        vm.prank(_account(1));
        vm.expectRevert(_claimFailed());
        desk.matchDeposit(id, third);
        assertEq(portal.bondOf(1), 10 * portal.SHARE());
    }

    /// @dev The operator takes its reservation's deposit before it proves its payment, which the
    ///      portal records as a theft, and then proves the payment in time.
    function test_matchDeposit_notWhenTheOperatorsOwnPayoutTookTheDeposit() public {
        _reserve(1);
        bytes memory payout = vm.parseJsonBytes(json, ".quickPayouts[1]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        assertEq(uint8(portal.depositOf(_depositTxid()).status), uint8(ChallengePortal.DepositStatus.Stolen));
        assertEq(portal.bondOf(1), 9 * portal.SHARE());

        _pay(1, UNIT - FEE, "pay");
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        // The deposit it took is the one its payment is matched to, so it gets no second one.
        assertTrue(portal.matchStands(_depositTxid(), id));
        vm.prank(_account(1));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__MatchStands.selector, id));
        desk.matchDeposit(id, _depositTxid());
        // Its share stays lost.
        assertEq(portal.bondOf(1), 9 * portal.SHARE());
    }

    /// @dev A payment gets one claim. The deposit is free for the other operators once it failed.
    function test_matchDeposit_notWhenTheOperatorsClaimFailed() public {
        bytes32 other = _otherDeposit();
        _reserve(1);
        _pay(1, UNIT - FEE, "pay");
        vm.prank(_account(1));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__MatchStands.selector, id));
        desk.matchDeposit(id, other);

        _failOperator1sClaim();
        assertFalse(portal.matchStands(_depositTxid(), id));
        vm.prank(_account(1));
        vm.expectRevert(_claimFailed());
        desk.matchDeposit(id, other);

        // Operator 0 serves another withdrawal from the deposit, whose payout repays it.
        uint256 lost = id;
        _requestAgain();
        _reserve(0);
        _pay(0, UNIT - FEE, "another");
        bytes memory payout = vm.parseJsonBytes(json, ".quickPayouts[0]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        assertEq(uint8(portal.depositOf(_depositTxid()).status), uint8(ChallengePortal.DepositStatus.Spent));

        // The first payment stays lost.
        id = lost;
        vm.prank(_account(1));
        vm.expectRevert(_claimFailed());
        desk.matchDeposit(id, other);
    }

    /// @dev An operator whose deposit the committee's keys took has no reason to answer a challenge of its
    ///      claim on it, so its payment moves whether the failure or the theft is shown first.
    function test_matchDeposit_aTheftByTheKeysCountsBeforeAndAfterTheClaimsFailure() public {
        bytes32 other = _otherDeposit();
        ChallengePortal.Transactions memory t = _transactions();
        bytes memory spend = _spendByTheKeys();
        (ChallengePortal.Failure memory f, ChallengePortal.Inclusion memory spendAt) = _spentUnderAChallenge(spend);
        uint256 before = vm.snapshotState();

        portal.proveFailedClaim(_depositTxid(), 1, t, f);
        vm.prank(_account(1));
        vm.expectRevert(_claimFailed());
        desk.matchDeposit(id, other);
        portal.proveSpend(_depositTxid(), t, spend, spendAt);
        vm.prank(_account(1));
        desk.matchDeposit(id, other);
        assertTrue(portal.matchStands(other, id));

        vm.revertToState(before);
        portal.proveSpend(_depositTxid(), t, spend, spendAt);
        portal.proveFailedClaim(_depositTxid(), 1, t, f);
        vm.prank(_account(1));
        desk.matchDeposit(id, other);
        assertTrue(portal.matchStands(other, id));
        // Either way it keeps its share: it had paid before its claim was shown.
        assertEq(portal.bondOf(1), 10 * portal.SHARE());
    }

    /// @dev Operator 2's payout took the deposit while operator 1's claim was under challenge. Shown while
    ///      operator 1's match stood, it leaves the match standing, and the payment never moves. Shown
    ///      after the failed claim ended the match, it is a theft of a deposit no payment has.
    function test_matchDeposit_anotherOperatorsPayoutCountsOnlyAfterTheClaimsFailure() public {
        bytes32 other = _otherDeposit();
        ChallengePortal.Transactions memory t = _transactions();
        bytes memory payout = vm.parseJsonBytes(json, ".quickPayouts[2]");
        (ChallengePortal.Failure memory f, ChallengePortal.Inclusion memory payoutAt) = _spentUnderAChallenge(payout);
        uint256 before = vm.snapshotState();

        portal.proveSpend(_depositTxid(), t, payout, payoutAt);
        portal.proveFailedClaim(_depositTxid(), 1, t, f);
        assertTrue(portal.matchStands(_depositTxid(), id));
        assertFalse(portal.RESERVE().stolen(_depositTxid()));
        assertEq(portal.bondOf(1), 10 * portal.SHARE());
        assertEq(portal.lockedOf(1), 0);
        vm.prank(_account(1));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__MatchStands.selector, id));
        desk.matchDeposit(id, other);

        vm.revertToState(before);
        portal.proveFailedClaim(_depositTxid(), 1, t, f);
        portal.proveSpend(_depositTxid(), t, payout, payoutAt);
        // The reserve makes up for that one, so the bridge stays backed when the payment moves.
        assertTrue(portal.RESERVE().stolen(_depositTxid()));
        vm.prank(_account(1));
        desk.matchDeposit(id, other);
        assertTrue(portal.matchStands(other, id));
        assertEq(portal.bondOf(1), 10 * portal.SHARE());
    }

    /// @dev Operator 1's claim failed, and operator 0 served another withdrawal from the deposit it freed.
    ///      When the committee's keys take the deposit both payments move, each to a deposit of its own.
    function test_matchDeposit_bothPaymentsOfADepositTheKeysTook() public {
        bytes32 other = _otherDeposit();
        bytes32 third = _otherDeposit("a third deposit");
        _reserve(1);
        _pay(1, UNIT - FEE, "pay");
        _failOperator1sClaim();
        uint256 first = id;
        _requestAgain();
        _reserve(0);
        _pay(0, UNIT - FEE, "another");
        _stealWithTheKeys();

        vm.prank(_account(0));
        desk.matchDeposit(id, other);
        vm.startPrank(_account(1));
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__CannotHold.selector, other));
        desk.matchDeposit(first, other);
        desk.matchDeposit(first, third);
        vm.stopPrank();
        assertTrue(portal.matchStands(other, id));
        assertTrue(portal.matchStands(third, first));
    }

    function test_reserve_afterTheReservingOperatorsClaimFailedAndItsReservationRanOut() public {
        _reserve(1);
        // The failed claim frees the deposit while operator 1's reservation still names it.
        _failOperator1sClaim();
        _abandon();

        vm.expectEmit(address(desk));
        emit WithdrawalDesk.ReservationAbandoned(id, 1);
        _reserve(0);
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(w.operator, 0);
        assertTrue(desk.blocked(id, 1));
        assertEq(token.balanceOf(_recipient()), RESERVATION_BOND / 2);
        (bool held,,, uint64 heldFor) = portal.holdOf(_depositTxid());
        assertTrue(held);
        assertEq(heldFor, id);
    }

    function test_provePayment_onTimeAfterTheReservingOperatorsClaimFailed() public {
        bytes32 other = _otherDeposit();
        uint256 before = token.balanceOf(_account(1));
        _reserve(1);
        _failOperator1sClaim();

        // Still within the reservation's hour, so the payment is on time.
        _pay(1, UNIT - FEE, "pay");
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(token.balanceOf(_account(1)), before);
        assertEq(token.balanceOf(address(desk)), 0);
        // The one claim the payment gets failed before the match was made, so nothing repays it.
        assertFalse(portal.matchStands(_depositTxid(), id));
        vm.prank(_account(1));
        vm.expectRevert(_claimFailed());
        desk.matchDeposit(id, other);

        // Unless the deposit is stolen as well.
        _stealWithTheKeys();
        vm.prank(_account(1));
        desk.matchDeposit(id, other);
        assertTrue(portal.matchStands(other, id));
    }
}

/// @dev A bridge with a gate to zBTC on mock Aztec contracts, and burns proven in Aztec's mock outbox.
abstract contract PrivateWithdrawalFixture is ChallengeFixture {
    uint64 internal constant UNIT = 5_000_000;
    uint64 internal constant FEE = 10_000;
    bytes internal constant SCRIPT = hex"0014000000000000000000000000000000000000c0de";
    bytes32 internal constant CANCEL_KEY = bytes32(uint256(0xc4));
    bytes32 internal constant SECRET_HASH = bytes32(uint256(0x5ec2e7));

    ZbtcContents internal contents;
    uint256 internal leaf;
    /// @dev The SHA-256 of the cancel key. It is kept, since working it out calls a precompile,
    ///      which `vm.expectRevert` would take for the call it expects.
    bytes32 internal refundHash;

    function _setUpAztec() internal {
        withAztec = true;
        _deployAll();
        contents = new ZbtcContents();
        refundHash = sha256(abi.encodePacked(CANCEL_KEY));
    }

    /// @dev Proves a burn of `script` and `fee` under the test's hashes, at a leaf of its own.
    function _burn(bytes memory script, uint64 fee) internal returns (AztecMessages.OutboxProof memory p) {
        AztecMessages.L2ToL1Msg memory m = AztecMessages.L2ToL1Msg({
            sender: AztecMessages.L2Actor(ZBTC, ROLLUP_VERSION),
            recipient: AztecMessages.L1Actor(address(gate), block.chainid),
            content: contents.burnContent(script, fee, refundHash, SECRET_HASH)
        });
        p.epoch = 1;
        p.numCheckpointsInEpoch = 1;
        p.leafIndex = leaf++;
        p.path = new bytes32[](4);
        outbox.prove(p.epoch, p.leafIndex, p.path.length, outbox.messageHash(m));
    }

    /// @dev Whether the outbox has given up the message `p` proves.
    function _taken(AztecMessages.OutboxProof memory p) internal view returns (bool) {
        return outbox.hasMessageBeenConsumedAtEpoch(p.epoch, 2 ** p.path.length + p.leafIndex);
    }

    function _moreThanSent(uint256 total) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(AztecGate.AztecGate__MoreThanSent.selector, total, UNIT);
    }

    function _pay(uint256 id, uint256 operator) internal {
        bytes memory payment = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, operator), "pay");
        desk.provePayment(id, operator, payment, _confirm(_paymentTxid(payment), MIN_CONFIRMATIONS));
    }

    function _abandon() internal {
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        _mineEmpty(12 + 6 + 1 + 1);
    }
}

/// @dev Private withdrawals: burns of zBTC on mock Aztec contracts, taken through the gate. The
///      fixture's one deposit is public, and the gate's total stands as if eight private deposits had
///      minted, so the tests can bring burns.
contract WithdrawalDeskPrivateTest is PrivateWithdrawalFixture {
    uint256 internal constant SENT_UNITS = 8;

    function setUp() public {
        _setUpAztec();
        _minted();
        for (uint256 i = 0; i < SENT_UNITS; i++) {
            vm.prank(address(portal));
            gate.sendMint(bytes32(i + 1));
        }
        assertEq(gate.onAztec(), SENT_UNITS * UNIT);
    }

    function _request(uint64 fee) internal returns (uint256) {
        return
            desk.requestPrivateWithdrawal(SCRIPT, fee, refundHash, SECRET_HASH, _burn(SCRIPT, fee), desk.placeFor(fee));
    }

    function _requestPublic(uint64 fee) internal returns (uint256 id) {
        vm.startPrank(_recipient());
        token.approve(address(desk), UNIT);
        id = desk.requestWithdrawal(SCRIPT, fee);
        vm.stopPrank();
    }

    function _reserve(uint256 id, uint256 operator) internal {
        vm.prank(_account(operator));
        desk.reserve(id, _depositTxid());
    }

    // -------------------- Requests --------------------

    function test_requestPrivateWithdrawal_takesABurnOnceAndLocksNothing() public {
        AztecMessages.OutboxProof memory p = _burn(SCRIPT, FEE);
        uint256 id = desk.requestPrivateWithdrawal(SCRIPT, FEE, refundHash, SECRET_HASH, p, 0);

        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(w.owner, address(0));
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Open));
        assertEq(w.refundHash, refundHash);
        assertEq(w.secretHash, SECRET_HASH);
        assertEq(desk.firstWaiting(), id + 1);
        assertEq(token.balanceOf(address(desk)), 0);
        // The gate took the unit off what it has sent to Aztec.
        assertEq(gate.onAztec(), (SENT_UNITS - 1) * UNIT);

        vm.expectRevert(MockAztecOutbox.MockAztecOutbox__AlreadyConsumed.selector);
        desk.requestPrivateWithdrawal(SCRIPT, FEE, refundHash, SECRET_HASH, p, 0);
    }

    function test_requestPrivateWithdrawal_keepsTheWaitingListByFee() public {
        uint256 a = _request(FEE);
        uint256 b = _request(2 * FEE);
        uint256 c = _request(FEE);
        uint256[] memory ids = desk.waitingList(10);
        assertEq(ids.length, 3);
        // Highest fee first, and in the order they came at one fee.
        assertEq(ids[0], b);
        assertEq(ids[1], a);
        assertEq(ids[2], c);

        // A place that puts a fee above a lower one, or below a higher one, is refused.
        AztecMessages.OutboxProof memory p = _burn(SCRIPT, 3 * FEE);
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__BadPlace.selector, a + 1));
        desk.requestPrivateWithdrawal(SCRIPT, 3 * FEE, refundHash, SECRET_HASH, p, a + 1);
        p = _burn(SCRIPT, FEE);
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__BadPlace.selector, 0));
        desk.requestPrivateWithdrawal(SCRIPT, FEE, refundHash, SECRET_HASH, p, 0);
    }

    function test_requestPrivateWithdrawal_checksTheScriptAndFee() public {
        AztecMessages.OutboxProof memory p = _burn(hex"6a00", FEE);
        vm.expectRevert(WithdrawalDesk.WithdrawalDesk__BadScript.selector);
        desk.requestPrivateWithdrawal(hex"6a00", FEE, refundHash, SECRET_HASH, p, 0);
    }

    // -------------------- Bringing and reserving in one call --------------------

    /// @dev Brings a new burn of `fee` from `caller` and reserves it with the test's deposit. The
    ///      arguments are worked out first, so the prank falls on the desk's call and on no call of theirs.
    function _bringAndReserve(address caller, uint64 fee) internal returns (uint256 id, bool reserved) {
        AztecMessages.OutboxProof memory p = _burn(SCRIPT, fee);
        uint256 place = desk.placeFor(fee);
        bytes32 deposit = _depositTxid();
        vm.prank(caller);
        return desk.requestPrivateWithdrawalAndReserve(SCRIPT, fee, refundHash, SECRET_HASH, p, place, deposit);
    }

    function test_requestPrivateWithdrawalAndReserve_reservesForTheOperatorThatBringsIt() public {
        uint256 bonds = token.balanceOf(address(desk));
        (uint256 id, bool reserved) = _bringAndReserve(_account(0), FEE);

        assertTrue(reserved);
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Open));
        assertEq(w.owner, address(0));
        assertEq(w.refundHash, refundHash);
        assertTrue(w.reserved);
        assertEq(w.operator, 0);
        assertEq(w.deposit, _depositTxid());
        // Reserved, so out of the waiting list, with the bringer's bond posted.
        assertEq(desk.firstWaiting(), 0);
        assertEq(token.balanceOf(address(desk)), bonds + desk.RESERVATION_BOND());
    }

    function test_requestPrivateWithdrawalAndReserve_recordsTheBurnWhenTheReservationFails() public {
        // Another reservation holds the deposit the bringer names.
        _reserve(_request(FEE), 1);
        uint256 bonds = token.balanceOf(address(desk));
        AztecMessages.OutboxProof memory p = _burn(SCRIPT, FEE);
        uint256 place = desk.placeFor(FEE);
        bytes32 deposit = _depositTxid();
        uint256 next = desk.withdrawalCount();

        vm.expectEmit(true, true, false, true, address(desk));
        emit WithdrawalDesk.ReservationRefused(
            next, _account(0), abi.encodeWithSelector(ChallengePortal.ChallengePortal__CannotHold.selector, deposit)
        );
        vm.prank(_account(0));
        (uint256 id, bool reserved) =
            desk.requestPrivateWithdrawalAndReserve(SCRIPT, FEE, refundHash, SECRET_HASH, p, place, deposit);

        assertEq(id, next);
        assertFalse(reserved);
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Open));
        assertFalse(w.reserved);
        assertEq(w.refundHash, refundHash);
        assertEq(desk.firstWaiting(), id + 1);
        assertEq(token.balanceOf(address(desk)), bonds);
        // The burn was taken, so nobody brings it again.
        vm.expectRevert(MockAztecOutbox.MockAztecOutbox__AlreadyConsumed.selector);
        desk.requestPrivateWithdrawal(SCRIPT, FEE, refundHash, SECRET_HASH, p, 0);
    }

    function test_requestPrivateWithdrawalAndReserve_onlyBringsForACallerThatIsNoOperator() public {
        (uint256 id, bool reserved) = _bringAndReserve(makeAddr("user"), FEE);
        assertFalse(reserved);
        assertFalse(desk.withdrawal(id).reserved);
        // Any operator reserves it afterwards, by the usual call.
        _reserve(id, 1);
        assertEq(desk.withdrawal(id).operator, 1);
    }

    function test_reserveFor_onlyTheDeskItself() public {
        uint256 id = _request(FEE);
        vm.prank(_account(0));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotDesk.selector, _account(0)));
        desk.reserveFor(id, _depositTxid(), _account(0));
    }

    // -------------------- Private first --------------------

    function test_reserve_aPublicRequestWaitsForPrivateOnesAtItsFeeOrHigher() public {
        uint256 pub = _requestPublic(FEE);
        uint256 priv = _request(FEE);
        vm.prank(_account(0));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__PrivateWaits.selector, priv));
        desk.reserve(pub, _depositTxid());

        // Reserving the private request takes it out of the list.
        _reserve(priv, 0);
        assertEq(desk.firstWaiting(), 0);
    }

    function test_requestWithdrawalAndReserve_waitsForPrivateOnesAtItsFeeOrHigher() public {
        uint256 priv = _request(FEE);
        bytes32 deposit = _depositTxid();
        _fund(_account(0), 2 * UNIT);
        vm.prank(_account(0));
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__PrivateWaits.selector, priv));
        desk.requestWithdrawalAndReserve(SCRIPT, FEE, deposit);

        // At a higher fee it goes before the private request, as any public request does.
        vm.prank(_account(0));
        uint256 own = desk.requestWithdrawalAndReserve(SCRIPT, FEE + 1, deposit);
        assertTrue(desk.withdrawal(own).reserved);
        assertEq(desk.firstWaiting(), priv + 1);
    }

    function test_reserve_aPublicRequestGoesBeforeLowerFeePrivateOnes() public {
        uint256 priv = _request(FEE - 1);
        uint256 pub = _requestPublic(FEE);
        _reserve(pub, 0);
        assertTrue(desk.withdrawal(pub).reserved);
        assertEq(desk.firstWaiting(), priv + 1);
    }

    // -------------------- Cancels and refunds --------------------

    function test_cancelPrivateWithdrawal_refundsTheUnitAndTheCollectedBonds() public {
        uint256 id = _request(FEE);
        _reserve(id, 0);
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__Reserved.selector, id));
        desk.cancelPrivateWithdrawal(id, CANCEL_KEY);

        _abandon();
        uint256 supply = token.totalSupply();
        uint256 total = gate.onAztec();
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__WrongCancelKey.selector, id));
        desk.cancelPrivateWithdrawal(id, bytes32(uint256(CANCEL_KEY) + 1));

        vm.expectEmit(address(desk));
        emit WithdrawalDesk.RefundSent(id, UNIT + RESERVATION_BOND / 2);
        desk.cancelPrivateWithdrawal(id, CANCEL_KEY);
        // The user's half of the abandoned bond leaves aBTC and comes back as zBTC, with the unit
        // the burn took, and the gate's total grows by both.
        assertEq(token.totalSupply(), supply - RESERVATION_BOND / 2);
        assertEq(gate.onAztec(), total + UNIT + RESERVATION_BOND / 2);
        // The bond is a part of the unit, so it fits 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(inbox.lastContent(), contents.refundContent(uint64(UNIT + RESERVATION_BOND / 2)));
        assertEq(inbox.lastSecretHash(), SECRET_HASH);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Cancelled));
        assertEq(desk.firstWaiting(), 0);
    }

    function test_cancelPrivateWithdrawal_takesItOutOfTheList() public {
        uint256 a = _request(2 * FEE);
        uint256 b = _request(FEE);
        desk.cancelPrivateWithdrawal(a, CANCEL_KEY);
        uint256[] memory ids = desk.waitingList(10);
        assertEq(ids.length, 1);
        assertEq(ids[0], b);
        assertEq(inbox.lastContent(), contents.refundContent(UNIT));
    }

    function test_cancelPrivateWithdrawal_notForAPublicRequest() public {
        uint256 pub = _requestPublic(FEE);
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotPrivate.selector, pub));
        desk.cancelPrivateWithdrawal(pub, CANCEL_KEY);
    }

    function test_cancelBurn_takesABurnNoRequestWouldTake() public {
        AztecMessages.OutboxProof memory p = _burn(hex"6a00", FEE);
        uint256 id = desk.cancelBurn(hex"6a00", FEE, refundHash, SECRET_HASH, p, CANCEL_KEY);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Cancelled));
        assertEq(inbox.lastContent(), contents.refundContent(UNIT));
        assertEq(desk.firstWaiting(), 0);
        // The burn took the unit off the gate's total and the refund put it back.
        assertEq(gate.onAztec(), SENT_UNITS * UNIT);
    }

    /// @dev A private request's reservation that ran out is settled by `reopen`, which puts the request
    ///      back in the waiting list in the same call.
    function test_settleAbandoned_leavesPrivateRequestsToReopen() public {
        uint256 id = _request(FEE);
        _reserve(id, 0);
        _abandon();
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotPublic.selector, id));
        desk.settleAbandoned(id);
        desk.reopen(id, 0);
        assertEq(desk.firstWaiting(), id + 1);
    }

    function test_reopen_putsAnAbandonedRequestBackInTheList() public {
        uint256 id = _request(FEE);
        _reserve(id, 0);
        vm.expectRevert(abi.encodeWithSelector(WithdrawalDesk.WithdrawalDesk__NotAbandoned.selector, id));
        desk.reopen(id, 0);

        _abandon();
        desk.reopen(id, 0);
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertFalse(w.reserved);
        assertEq(w.collected, RESERVATION_BOND / 2);
        assertTrue(desk.blocked(id, 0));
        assertEq(desk.firstWaiting(), id + 1);
    }

    // -------------------- Payments --------------------

    function test_provePayment_privateBurnsNoUnitAndRefundsCollectedBonds() public {
        uint256 id = _request(FEE);
        _reserve(id, 0);
        _abandon();
        uint256 before = token.balanceOf(_account(1));
        _reserve(id, 1);
        uint256 supply = token.totalSupply();
        uint256 total = gate.onAztec();

        _pay(id, 1);
        WithdrawalDesk.Withdrawal memory w = desk.withdrawal(id);
        assertEq(uint8(w.status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(w.collected, 0);
        assertTrue(portal.matchStands(_depositTxid(), id));
        // Operator 1 has its bond back, and half of operator 0's went to Aztec. No unit is burned
        // here.
        assertEq(token.balanceOf(_account(1)), before);
        assertEq(token.balanceOf(address(desk)), 0);
        assertEq(token.totalSupply(), supply);
        // The bond is a part of the unit, so it fits 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(inbox.lastContent(), contents.refundContent(uint64(RESERVATION_BOND / 2)));
        assertEq(inbox.lastSecretHash(), SECRET_HASH);
        // Only the refunded half of the bond, which was burned as aBTC, joins the gate's total.
        assertEq(gate.onAztec(), total + RESERVATION_BOND / 2);
    }

    /// @dev A private user's bond from a payment proven after the deadline goes to it on Aztec.
    function test_provePayment_privateAfterTheDeadlineRefundsTheBond() public {
        uint256 id = _request(FEE);
        _reserve(id, 0);
        uint64 end = desk.withdrawal(id).endHeight;
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        _mineEmpty(end - height - 1);
        bytes memory payment = _payment(SCRIPT, UNIT - FEE, desk.withdrawalTag(id, 0), "last");
        ChallengePortal.Inclusion memory at = _confirm(_paymentTxid(payment), 1);
        desk.showPayment(id, 0, payment, at);
        _mineEmpty(5);
        uint256 supply = token.totalSupply();
        uint256 total = gate.onAztec();
        desk.provePayment(id, 0, payment, at);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(desk.withdrawal(id).collected, 0);
        // The bond left the public token and went to Aztec whole.
        assertEq(token.totalSupply(), supply - RESERVATION_BOND);
        assertEq(gate.onAztec(), total + RESERVATION_BOND);
        assertEq(token.balanceOf(address(desk)), 0);
        // The bond is a part of the unit, so it fits 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(inbox.lastContent(), contents.refundContent(uint64(RESERVATION_BOND)));
        assertEq(inbox.lastSecretHash(), SECRET_HASH);
    }

    function test_provePayment_onTimeSendsNothingBack() public {
        uint256 id = _request(FEE);
        _reserve(id, 0);
        uint256 sent = inbox.sent();
        _pay(id, 0);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(inbox.sent(), sent);
        assertEq(gate.onAztec(), (SENT_UNITS - 1) * UNIT);
    }
}

/// @dev The gate's total on a bridge whose one deposit is the fixture's private request, which the
///      portal mints for real: until it mints, nothing has been sent to Aztec.
contract WithdrawalDeskGateTotalTest is PrivateWithdrawalFixture {
    using stdJson for string;

    bytes32 internal privateDeposit;

    function setUp() public {
        _setUpAztec();
        _stockAndBonds(10);
        ChallengePortal.Deposit memory d = _deposit();
        d.claim = json.readBytes32(".private.claim");
        d.request = json.readBytes(".private.request");
        _openAndSign(d, json.readBytes(".private.finalSignatures"));
        privateDeposit = json.readBytes32(".private.depositTxid");
    }

    function _mintPrivate() internal {
        _mint(_confirm(privateDeposit, MIN_CONFIRMATIONS));
    }

    function _bring(AztecMessages.OutboxProof memory p) internal returns (uint256) {
        return desk.requestPrivateWithdrawal(SCRIPT, FEE, refundHash, SECRET_HASH, p, desk.placeFor(FEE));
    }

    /// @dev Brings `p` and expects the gate to refuse it, with `total` sent and not taken back.
    function _refused(AztecMessages.OutboxProof memory p, uint256 total) internal {
        uint256 place = desk.placeFor(FEE);
        vm.expectRevert(_moreThanSent(total));
        desk.requestPrivateWithdrawal(SCRIPT, FEE, refundHash, SECRET_HASH, p, place);
    }

    function test_mint_aPrivateDepositPutsItsUnitOnAztec() public {
        assertEq(gate.onAztec(), 0);
        _mintPrivate();
        assertEq(gate.onAztec(), UNIT);
    }

    function test_mint_aPublicDepositSendsNothingToAztec() public {
        // The batch's one request is the public one instead, and the epoch ended on its committee's
        // word for that request's record.
        signatures = _bare(json.readBytes(".finalSignatures"));
        record = _recordOf(_deposit(), signatures);
        ceremony.giveWord(EPOCH, keccak256(abi.encode(_id(), record)), bytes32(0));
        uint256 supply = token.totalSupply();
        _mint(_confirm(_depositTxid(), MIN_CONFIRMATIONS));
        assertEq(token.totalSupply(), supply + UNIT);
        assertEq(gate.onAztec(), 0);
    }

    /// @dev The limit: a burn beyond what was sent waits in the outbox, and the private deposit's
    ///      mint lets it through.
    function test_requestPrivateWithdrawal_refusesABurnBeforeAnyMintAndTakesItAfter() public {
        AztecMessages.OutboxProof memory p = _burn(SCRIPT, FEE);
        _refused(p, 0);
        assertFalse(_taken(p));
        assertEq(desk.withdrawalCount(), 0);

        _mintPrivate();
        uint256 id = _bring(p);
        assertTrue(_taken(p));
        assertEq(desk.withdrawal(id).refundHash, refundHash);
        assertEq(gate.onAztec(), 0);
    }

    /// @dev One unit sent lets one burn through. A cancel's refund puts the unit back, and the
    ///      second burn, which waited in the outbox, goes through then.
    function test_requestPrivateWithdrawal_refusesASecondBurnUntilACancelGivesTheUnitBack() public {
        _mintPrivate();
        uint256 first = _bring(_burn(SCRIPT, FEE));
        assertEq(gate.onAztec(), 0);
        AztecMessages.OutboxProof memory second = _burn(SCRIPT, FEE);
        _refused(second, 0);
        assertFalse(_taken(second));

        desk.cancelPrivateWithdrawal(first, CANCEL_KEY);
        assertEq(gate.onAztec(), UNIT);
        _bring(second);
        assertTrue(_taken(second));
        assertEq(gate.onAztec(), 0);
    }

    function test_requestPrivateWithdrawalAndReserve_isRefusedWholeBeyondTheTotal() public {
        AztecMessages.OutboxProof memory p = _burn(SCRIPT, FEE);
        uint256 place = desk.placeFor(FEE);
        bytes32 deposit = privateDeposit;
        uint256 balance = token.balanceOf(_account(0));
        vm.expectRevert(_moreThanSent(0));
        vm.prank(_account(0));
        desk.requestPrivateWithdrawalAndReserve(SCRIPT, FEE, refundHash, SECRET_HASH, p, place, deposit);
        // Nothing was recorded and no bond was taken, and the message waits in the outbox.
        assertEq(desk.withdrawalCount(), 0);
        assertEq(token.balanceOf(_account(0)), balance);
        assertFalse(_taken(p));
    }

    function test_cancelBurn_isRefusedBeyondTheTotalAndLeavesItAsItWas() public {
        AztecMessages.OutboxProof memory p = _burn(hex"6a00", FEE);
        vm.expectRevert(_moreThanSent(0));
        desk.cancelBurn(hex"6a00", FEE, refundHash, SECRET_HASH, p, CANCEL_KEY);
        assertFalse(_taken(p));

        _mintPrivate();
        desk.cancelBurn(hex"6a00", FEE, refundHash, SECRET_HASH, p, CANCEL_KEY);
        assertTrue(_taken(p));
        assertEq(gate.onAztec(), UNIT);
    }

    /// @dev A burn that becomes a withdrawal and is paid on time: the unit left Aztec with the burn,
    ///      and the payment sends nothing back.
    function test_provePayment_aPaidBurnLeavesNothingOnAztec() public {
        _mintPrivate();
        uint256 id = _bring(_burn(SCRIPT, FEE));
        vm.prank(_account(0));
        desk.reserve(id, privateDeposit);
        _pay(id, 0);
        assertEq(uint8(desk.withdrawal(id).status), uint8(WithdrawalDesk.Status.Paid));
        assertEq(gate.onAztec(), 0);
    }
}
