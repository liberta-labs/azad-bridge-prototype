// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {AztecGate} from "./AztecGate.sol";
import {AztecMessages} from "./interfaces/IAztecMessages.sol";
import {ChallengePortal} from "./ChallengePortal.sol";
import {ChallengeSet} from "./ChallengeSet.sol";
import {StubBridgedToken} from "./StubBridgedToken.sol";
import {IBitcoinHeaders} from "./interfaces/IBitcoinHeaders.sol";
import {BitcoinMerkleLib} from "./libraries/BitcoinMerkleLib.sol";
import {BitcoinTxLib} from "./libraries/BitcoinTxLib.sol";

/// @title WithdrawalDesk
/// @notice Stage 2's withdrawals (SPEC.md section 8, settled). A user locks one deposit unit of
///         the token and names a Bitcoin output script. An operator reserves the request with a
///         bond and names a deposit it will claim, pays the user on Bitcoin, and anyone proves the
///         payment. The proof burns the locked tokens and makes the match of operator, deposit
///         and withdrawal final in the portal.
/// @dev A reservation runs to a deadline counted in Bitcoin blocks, as the header source reports
///      them: the tip's height at the reservation, plus `RESERVATION_BLOCKS`, plus one block for
///      every ten minutes of the tip's age then, and never sooner than `MIN_RESERVATION_TIME`
///      after the reservation by the L1 clock. A reservation is refused while the tip's time is
///      more than `STALE_TIP_TIME` behind the L1 clock.
///
///      - A payment proven by the deadline returns the bond to the operator.
///      - A payment proven within `GRACE_BLOCKS` after it counts the same, and the bond goes to
///        the user.
///      - A payment shown to be in a block before the reservation runs out (`showPayment`) gives
///        the reservation `PAYMENT_CONFIRMATIONS` more blocks, once: the time the payment needs
///        to reach its confirmations. So one mined as late as the grace's last block can still be
///        proven, and the bond goes to the user as in the grace. Nobody gets the blocks for
///        nothing, since the user has been paid by then.
///      - With no proof by then the reservation is abandoned: half the bond goes to the user and
///        half to the portal's reserve, the operator can never reserve that request again, and
///        its deposit is released. Nothing is stored when that happens. It is settled by the next
///        call that meets it. The reserve's half makes an abandonment cost the operator something
///        even when it owns the request itself and would get the user's half back.
///
///      A payment counts only while its own operator's reservation holds the request. One proven
///      after the reservation ran out never counts, so an operator that cannot prove its payment
///      in time takes the payment's coins back while it is still unmined. Nor does one of an
///      operator that holds no reservation: nobody can pay the user from the side and take the
///      reserving operator's payment from it.
///
///      The payment is matched to the deposit its reservation named, and stays with it. An
///      operator whose claim on that deposit failed is not repaid from another one, so it answers
///      a challenge of an honest claim with its proof (`ChallengePortal`). Only an operator whose
///      deposit was stolen names another one, in a call of its own (`matchDeposit`): the committee's
///      keys took it, or another operator's payout of it was proven while no match of the payment
///      with it stood. One whose own payout took the deposit before its payment was proven does not,
///      so one payment never backs two deposits. Nor does one whose match stood when another
///      operator's payout was proven: it could have challenged that claim
///      (`ChallengePortal.proveSpend`).
///
///      The payment's tag names the withdrawal, the operator, the chain and this contract, so it
///      counts for that operator whoever proves it, and never for another deployment. The tag
///      and the stored operator take the full 32 bits of a position in the register, so no two
///      operators share either.
///
///      A private withdrawal is a burn of zBTC on Aztec, which anyone brings here from Aztec's
///      outbox through `AZTEC` (SPEC.md section 8, settled). It has no owner on L1: its tokens are
///      already burned, its user gets back what the reservation rules give a user as a refund on
///      Aztec, and its user cancels it with the cancel key behind its refund hash. A deployment with
///      no `AZTEC` takes no private withdrawals.
///
///      The gate refuses a burn beyond what it has sent to Aztec and not taken back
///      (`AztecGate.onAztec`), and with it the whole call that brought the burn: a request, one
///      with its reservation, and `cancelBurn`. The burn's message stays in Aztec's outbox.
///
///      Private requests come first. The private requests that wait, those open and held by no
///      reservation, are kept in a list sorted by fee, highest first, and a public request is not
///      reserved while the first of them names the same fee or a higher one. Whoever adds a private
///      request to the list names its place, which is checked against its neighbours, so the list
///      costs the same to keep at any length. A private request leaves the list when it is reserved,
///      paid or cancelled, and one whose reservation runs out unpaid comes back with `reopen`.
contract WithdrawalDesk {
    // -------------------- Errors --------------------
    error WithdrawalDesk__InvalidSettings();
    error WithdrawalDesk__BadScript();
    error WithdrawalDesk__FeeTooHigh(uint64 fee);
    error WithdrawalDesk__NotOwner(uint256 id);
    error WithdrawalDesk__NotOpen(uint256 id);
    error WithdrawalDesk__Reserved(uint256 id);
    error WithdrawalDesk__Blocked(uint256 id, uint256 operator);
    error WithdrawalDesk__TipStale(uint256 age);
    error WithdrawalDesk__TooFewConfirmations(uint256 have, uint256 needed);
    error WithdrawalDesk__NotInBlock();
    error WithdrawalDesk__PaymentUsed(bytes32 paymentTxid);
    error WithdrawalDesk__PaymentMissing(uint256 id);
    error WithdrawalDesk__NotPaidByCaller(uint256 id);
    error WithdrawalDesk__MatchStands(uint256 id);
    error WithdrawalDesk__ClaimFailed(uint256 id);
    error WithdrawalDesk__TransferFailed();
    error WithdrawalDesk__NoPrivateToken();
    error WithdrawalDesk__NotPrivate(uint256 id);
    error WithdrawalDesk__NotPublic(uint256 id);
    error WithdrawalDesk__WrongCancelKey(uint256 id);
    error WithdrawalDesk__PrivateWaits(uint256 id);
    error WithdrawalDesk__BadPlace(uint256 place);
    error WithdrawalDesk__NotAbandoned(uint256 id);
    error WithdrawalDesk__NotDesk(address caller);
    error WithdrawalDesk__NotReservedBy(uint256 id, uint256 operator);
    error WithdrawalDesk__PaymentAlreadyShown(uint256 id);

    // -------------------- Events --------------------
    event WithdrawalRequested(uint256 indexed id, address indexed owner, bytes script, uint64 fee);
    event WithdrawalReserved(
        uint256 indexed id, uint256 indexed operator, bytes32 depositTxid, uint64 deadlineHeight, uint64 minTime
    );
    /// @notice The operator's reservation ran out unpaid. Half its bond went to the user and half to
    ///         the reserve, and it may not reserve the request again.
    event ReservationAbandoned(uint256 indexed id, uint256 indexed operator);
    /// @notice The operator's payment was shown to be in a block, so its reservation now holds the
    ///         request while the tip is at `endHeight` or below.
    event PaymentShown(uint256 indexed id, uint256 indexed operator, bytes32 paymentTxid, uint64 endHeight);
    /// @notice The operator's payment was proven. `depositTxid` is the deposit its reservation named.
    event WithdrawalPaid(uint256 indexed id, uint256 indexed operator, bytes32 paymentTxid, bytes32 depositTxid);
    event WithdrawalMatched(uint256 indexed id, bytes32 indexed depositTxid);
    event WithdrawalCancelled(uint256 indexed id);
    /// @notice A burn on Aztec became private withdrawal `id`, with its refund hash and Aztec's hash
    ///         of its secret.
    event PrivateWithdrawalRequested(uint256 indexed id, bytes32 refundHash, bytes32 secretHash);
    /// @notice `caller` brought private withdrawal `id` and could not reserve it in the same call. The
    ///         request is open and waiting; `reason` is what the reservation reverted with.
    event ReservationRefused(uint256 indexed id, address indexed caller, bytes reason);
    /// @notice `amount` went back to private withdrawal `id`'s user on Aztec.
    event RefundSent(uint256 indexed id, uint256 amount);

    // -------------------- Types --------------------

    enum Status {
        None,
        Open,
        Paid,
        Cancelled
    }

    /// @notice A withdrawal request.
    /// @param owner The address that locked the tokens, which gets them back on a cancel
    /// @param fee What the operator keeps, in satoshis: it pays the user one unit less this
    /// @param status Where the request stands
    /// @param reserved Whether a reservation holds it
    /// @param operator The operator holding or last holding a reservation; once paid, the
    ///        operator that paid. A position in the register, which holds at most 2^32
    ///        operators, so it fits 32 bits
    /// @param deadlineHeight The reservation's deadline, as a height of the Bitcoin chain
    /// @param minTime The earliest moment the reservation can run out, by the L1 clock
    /// @param endHeight The tip's last height at which the reservation holds the request: the end of
    ///        its grace, and later once its payment was shown to be in a block
    /// @param paymentShown Whether the reservation's payment was shown to be in a block
    /// @param deposit The deposit the reservation, or the paid withdrawal's match, names; zero
    ///        for none
    /// @param script The Bitcoin output script the user is paid to
    /// @param refundHash For a private request, the SHA-256 of its cancel key
    /// @param secretHash For a private request, Aztec's hash of its secret, under which its refunds go
    /// @param collected For a private request, the reservation bonds it has collected and not yet
    ///        sent to Aztec, in satoshis
    struct Withdrawal {
        address owner;
        uint64 fee;
        Status status;
        bool reserved;
        uint32 operator;
        uint64 deadlineHeight;
        uint64 minTime;
        uint64 endHeight;
        bool paymentShown;
        bytes32 deposit;
        bytes script;
        bytes32 refundHash;
        bytes32 secretHash;
        uint64 collected;
    }

    /// @notice The contract's settings, fixed at deployment.
    /// @param portal The portal that holds the deposits and the token
    /// @param reservationBond The bond an operator posts to reserve a request, in the token's units
    /// @param staleTipTime Seconds the tip's time may be behind the L1 clock when a reservation is made
    /// @param reservationBlocks Blocks after the tip at the reservation until its deadline, before
    ///        the allowance for the tip's age
    /// @param graceBlocks Blocks after the deadline during which a payment still counts on time
    ///        for the request, with the bond going to the user
    /// @param minReservationTime Seconds after the reservation before which it never runs out
    /// @param paymentConfirmations The confirmations a payment needs before it counts, and the
    ///        blocks a reservation gains once its payment is shown to be in a block
    /// @param aztec The gate to zBTC on Aztec, or zero for a deployment with no private token
    struct Settings {
        ChallengePortal portal;
        uint256 reservationBond;
        uint64 staleTipTime;
        uint64 reservationBlocks;
        uint64 graceBlocks;
        uint64 minReservationTime;
        uint256 paymentConfirmations;
        AztecGate aztec;
    }

    // -------------------- Constants --------------------
    /// @dev The script of a payment's data output up to the tag: OP_RETURN, then a push of 32 bytes.
    bytes2 internal constant TAG_SCRIPT_PREFIX = 0x6a20;
    bytes internal constant TAG_DOMAIN = "azad-btc/withdrawal/stage2";
    /// @dev Ten minutes: the tip's age buys one block for each.
    uint256 internal constant BLOCK_TIME = 600;

    // -------------------- Immutables --------------------
    ChallengePortal public immutable PORTAL;
    ChallengeSet public immutable CHALLENGES;
    IBitcoinHeaders public immutable HEADERS;
    StubBridgedToken public immutable TOKEN;
    /// @notice What one withdrawal locks, in satoshis, the token's smallest unit.
    uint256 public immutable DEPOSIT_UNIT;
    /// @notice The smallest Bitcoin output nodes relay, in satoshis. A withdrawal pays at least this.
    uint256 public immutable DUST_LIMIT;
    uint256 public immutable RESERVATION_BOND;
    uint64 public immutable STALE_TIP_TIME;
    uint64 public immutable RESERVATION_BLOCKS;
    uint64 public immutable GRACE_BLOCKS;
    uint64 public immutable MIN_RESERVATION_TIME;
    uint256 public immutable PAYMENT_CONFIRMATIONS;
    /// @notice The gate to zBTC on Aztec, or zero when this deployment has no private token.
    AztecGate public immutable AZTEC;

    // -------------------- State --------------------
    /// @notice The withdrawal a Bitcoin payment was shown or proven for, plus one, or zero. A
    ///         payment counts for one withdrawal only.
    mapping(bytes32 paymentTxid => uint256 idPlusOne) public paymentOf;
    /// @notice The number of withdrawal requests ever made.
    uint256 public withdrawalCount;
    mapping(uint256 id => Withdrawal) internal _withdrawals;
    /// @notice The first private request in the waiting list, as its number plus one; zero when
    ///         none waits.
    uint256 public firstWaiting;
    /// @dev The waiting list's links, by a request's number plus one, so that zero means none.
    mapping(uint256 node => uint256) internal _nextWaiting;
    mapping(uint256 node => uint256) internal _prevWaiting;
    /// @notice Whether an operator's reservation of a withdrawal was abandoned, which bars it from
    ///         reserving that withdrawal again.
    mapping(uint256 id => mapping(uint256 operator => bool)) public blocked;

    // -------------------- Constructor --------------------
    /// @param s The settings
    constructor(Settings memory s) {
        if (
            address(s.portal) == address(0) || s.reservationBond == 0 || s.staleTipTime == 0 || s.reservationBlocks == 0
                || s.minReservationTime == 0 || s.paymentConfirmations == 0
        ) revert WithdrawalDesk__InvalidSettings();
        PORTAL = s.portal;
        CHALLENGES = s.portal.CHALLENGES();
        HEADERS = s.portal.HEADERS();
        TOKEN = s.portal.TOKEN();
        DEPOSIT_UNIT = s.portal.DEPOSIT_UNIT();
        DUST_LIMIT = CHALLENGES.DUST_LIMIT();
        RESERVATION_BOND = s.reservationBond;
        STALE_TIP_TIME = s.staleTipTime;
        RESERVATION_BLOCKS = s.reservationBlocks;
        GRACE_BLOCKS = s.graceBlocks;
        MIN_RESERVATION_TIME = s.minReservationTime;
        PAYMENT_CONFIRMATIONS = s.paymentConfirmations;
        AZTEC = s.aztec;
    }

    // -------------------- Users --------------------

    /// @notice Locks one deposit unit of the caller's tokens and asks for it to be paid out on
    ///         Bitcoin. The caller must have approved the amount.
    /// @param script The Bitcoin output script to pay: key hash, script hash, SegWit version 0 or Taproot
    /// @param fee What the operator keeps, in satoshis. The payment is one unit less this, and
    ///        must still be an output nodes relay
    /// @return id The withdrawal's number
    function requestWithdrawal(bytes calldata script, uint64 fee) external returns (uint256 id) {
        id = _request(script, fee);
    }

    /// @notice Locks one deposit unit as `requestWithdrawal` does and reserves the request for the
    ///         calling operator as `reserve` does, in one call, so no other operator can reserve it
    ///         in between. It is how an operator that holds the token pays itself out of a deposit
    ///         it serves, which frees that deposit's share of its bond. If the reservation fails,
    ///         the whole call reverts and nothing is locked. The caller must have approved the unit
    ///         and the reservation bond.
    /// @param script The Bitcoin output script to pay, as `requestWithdrawal` takes it
    /// @param fee What the operator keeps, in satoshis, as `requestWithdrawal` takes it
    /// @param depositTxid The deposit the reservation holds, as `reserve` takes it
    /// @return id The withdrawal's number
    function requestWithdrawalAndReserve(bytes calldata script, uint64 fee, bytes32 depositTxid)
        external
        returns (uint256 id)
    {
        id = _request(script, fee);
        _reserve(id, depositTxid, msg.sender);
    }

    /// @notice Takes a burn of zBTC from Aztec's outbox as a private withdrawal request, and puts it
    ///         in the waiting list. Anyone may call it: a burn names no caller on L1.
    /// @param script The Bitcoin output script the burn names
    /// @param fee The operator's fee the burn names, in satoshis
    /// @param refundHash The SHA-256 of the burn's cancel key
    /// @param secretHash Aztec's hash of the burn's secret
    /// @param proof Where the burn's message sits in Aztec's outbox
    /// @param place Its place in the waiting list: the waiting request it follows, as its number
    ///        plus one, or zero for the front. `placeFor` gives it
    /// @return id The withdrawal's number
    function requestPrivateWithdrawal(
        bytes calldata script,
        uint64 fee,
        bytes32 refundHash,
        bytes32 secretHash,
        AztecMessages.OutboxProof calldata proof,
        uint256 place
    ) external returns (uint256 id) {
        _checkRequest(script, fee);
        id = _takeBurn(script, fee, refundHash, secretHash, proof);
        _insertWaiting(id, place);
    }

    /// @notice Takes a burn of zBTC from Aztec's outbox as `requestPrivateWithdrawal` does, and
    ///         reserves the request for the calling operator as `reserve` does, in one call, so the
    ///         operator that brings a burn can be the one that serves it. If the reservation fails,
    ///         the request is recorded all the same, open and in the waiting list, and
    ///         `ReservationRefused` says why: the burn reaches the desk either way, unless the gate
    ///         refuses the burn itself.
    /// @param script The Bitcoin output script the burn names
    /// @param fee The operator's fee the burn names, in satoshis
    /// @param refundHash The SHA-256 of the burn's cancel key
    /// @param secretHash Aztec's hash of the burn's secret
    /// @param proof Where the burn's message sits in Aztec's outbox
    /// @param place Its place in the waiting list, as `requestPrivateWithdrawal` takes it
    /// @param depositTxid The deposit the reservation holds, as `reserve` takes it
    /// @return id The withdrawal's number
    /// @return reserved Whether the caller now holds the reservation
    function requestPrivateWithdrawalAndReserve(
        bytes calldata script,
        uint64 fee,
        bytes32 refundHash,
        bytes32 secretHash,
        AztecMessages.OutboxProof calldata proof,
        uint256 place,
        bytes32 depositTxid
    ) external returns (uint256 id, bool reserved) {
        _checkRequest(script, fee);
        id = _takeBurn(script, fee, refundHash, secretHash, proof);
        _insertWaiting(id, place);
        // Through an external call to the desk itself, so a reservation that reverts undoes only what
        // it did, and the request stays.
        try this.reserveFor(id, depositTxid, msg.sender) {
            reserved = true;
        } catch (bytes memory reason) {
            emit ReservationRefused(id, msg.sender, reason);
        }
    }

    /// @notice Cancels a private withdrawal, for whoever shows its cancel key, while no reservation
    ///         holds it, and sends the unit and the bonds it collected back to Aztec.
    /// @param id The withdrawal's number
    /// @param cancelKey The key whose SHA-256 is the request's refund hash
    function cancelPrivateWithdrawal(uint256 id, bytes32 cancelKey) external {
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Open) revert WithdrawalDesk__NotOpen(id);
        if (w.owner != address(0)) revert WithdrawalDesk__NotPrivate(id);
        _cancelPrivate(id, w, cancelKey);
    }

    /// @notice Cancels a burn that nobody has brought from Aztec's outbox yet: takes it as a private
    ///         withdrawal request, and cancels it in the same call. It takes a burn whose script or
    ///         fee `requestPrivateWithdrawal` refuses, so such a burn's tokens come back too.
    /// @param script The Bitcoin output script the burn names
    /// @param fee The operator's fee the burn names, in satoshis
    /// @param refundHash The SHA-256 of the burn's cancel key
    /// @param secretHash Aztec's hash of the burn's secret
    /// @param proof Where the burn's message sits in Aztec's outbox
    /// @param cancelKey The key whose SHA-256 is `refundHash`
    /// @return id The withdrawal's number
    function cancelBurn(
        bytes calldata script,
        uint64 fee,
        bytes32 refundHash,
        bytes32 secretHash,
        AztecMessages.OutboxProof calldata proof,
        bytes32 cancelKey
    ) external returns (uint256 id) {
        id = _takeBurn(script, fee, refundHash, secretHash, proof);
        _cancelPrivate(id, _withdrawals[id], cancelKey);
    }

    /// @notice Puts a private request whose reservation ran out unpaid back in the waiting list.
    ///         Anyone may call it.
    /// @param id The withdrawal's number
    /// @param place Its place in the waiting list, as `requestPrivateWithdrawal` takes it
    function reopen(uint256 id, uint256 place) external {
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Open) revert WithdrawalDesk__NotOpen(id);
        if (w.owner != address(0)) revert WithdrawalDesk__NotPrivate(id);
        if (!_abandoned(w)) revert WithdrawalDesk__NotAbandoned(id);
        _settleAbandoned(id, w);
        _insertWaiting(id, place);
    }

    /// @notice Settles a public request's reservation that ran out unpaid: half its bond goes to the
    ///         owner and half to the reserve, its operator may not reserve the request again, and
    ///         its deposit is free for other withdrawals. Anyone may call it. A private request's is
    ///         settled by `reopen`.
    /// @param id The withdrawal's number
    function settleAbandoned(uint256 id) external {
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Open) revert WithdrawalDesk__NotOpen(id);
        if (w.owner == address(0)) revert WithdrawalDesk__NotPublic(id);
        if (!_abandoned(w)) revert WithdrawalDesk__NotAbandoned(id);
        _settleAbandoned(id, w);
    }

    /// @notice Gives the locked tokens back. Only the owner may, and only while no reservation
    ///         holds the request.
    /// @param id The withdrawal's number
    function cancelWithdrawal(uint256 id) external {
        Withdrawal storage w = _withdrawals[id];
        if (w.owner != msg.sender) revert WithdrawalDesk__NotOwner(id);
        if (w.status != Status.Open) revert WithdrawalDesk__NotOpen(id);
        _settleAbandoned(id, w);
        if (w.reserved) revert WithdrawalDesk__Reserved(id);
        w.status = Status.Cancelled;
        _send(msg.sender, DEPOSIT_UNIT);
        emit WithdrawalCancelled(id);
    }

    // -------------------- Operators --------------------

    /// @notice Reserves an open withdrawal for the calling operator, which posts the reservation
    ///         bond, and holds the deposit it will claim. The caller must have approved the bond. A
    ///         public request is refused while a private one at the same fee or a higher one waits.
    /// @param id The withdrawal's number
    /// @param depositTxid A minted deposit the operator serves, that no reservation or match holds
    ///        and on which no claim of the operator failed
    function reserve(uint256 id, bytes32 depositTxid) external {
        _reserve(id, depositTxid, msg.sender);
    }

    /// @notice `reserve` for the operator whose account is `account`, which only the desk itself may
    ///         call, from `requestPrivateWithdrawalAndReserve`: an external call is what lets that
    ///         function catch a reservation that fails.
    /// @param id The withdrawal's number
    /// @param depositTxid The deposit the reservation holds, as `reserve` takes it
    /// @param account The operator's account, which posts the bond
    function reserveFor(uint256 id, bytes32 depositTxid, address account) external {
        if (msg.sender != address(this)) revert WithdrawalDesk__NotDesk(msg.sender);
        _reserve(id, depositTxid, account);
    }

    /// @dev `requestWithdrawal` for the caller.
    function _request(bytes calldata script, uint64 fee) internal returns (uint256 id) {
        _checkRequest(script, fee);
        id = withdrawalCount++;
        Withdrawal storage w = _withdrawals[id];
        w.owner = msg.sender;
        w.fee = fee;
        w.status = Status.Open;
        w.script = script;
        if (!TOKEN.transferFrom(msg.sender, address(this), DEPOSIT_UNIT)) revert WithdrawalDesk__TransferFailed();
        emit WithdrawalRequested(id, msg.sender, script, fee);
    }

    /// @dev `reserve` for the operator whose account is `account`.
    function _reserve(uint256 id, bytes32 depositTxid, address account) internal {
        uint256 operator = PORTAL.operatorOf(account);
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Open) revert WithdrawalDesk__NotOpen(id);
        _settleAbandoned(id, w);
        if (w.reserved) revert WithdrawalDesk__Reserved(id);
        if (blocked[id][operator]) revert WithdrawalDesk__Blocked(id, operator);
        if (w.owner != address(0)) {
            uint256 first = firstWaiting;
            if (first != 0 && _withdrawals[first - 1].fee >= w.fee) revert WithdrawalDesk__PrivateWaits(first - 1);
        } else {
            _removeWaiting(id);
        }

        (uint64 height, uint32 time) = HEADERS.tip();
        uint256 age = block.timestamp > time ? block.timestamp - time : 0;
        if (age > STALE_TIP_TIME) revert WithdrawalDesk__TipStale(age);
        PORTAL.hold(depositTxid, operator, id);

        w.reserved = true;
        // A position in the register, which holds at most 2^32 operators, so it fits 32 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        w.operator = uint32(operator);
        // The age is at most STALE_TIP_TIME, so its blocks fit 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        w.deadlineHeight = height + RESERVATION_BLOCKS + uint64((age + BLOCK_TIME - 1) / BLOCK_TIME);
        w.minTime = uint64(block.timestamp) + MIN_RESERVATION_TIME;
        w.endHeight = w.deadlineHeight + GRACE_BLOCKS;
        w.paymentShown = false;
        w.deposit = depositTxid;
        if (!TOKEN.transferFrom(account, address(this), RESERVATION_BOND)) revert WithdrawalDesk__TransferFailed();
        emit WithdrawalReserved(id, operator, depositTxid, w.deadlineHeight, w.minTime);
    }

    /// @notice Shows that `operator`'s payment of an open withdrawal is in a Bitcoin block, which
    ///         gives the operator's reservation `PAYMENT_CONFIRMATIONS` more blocks, once. It is for
    ///         a payment that would reach the confirmations `provePayment` needs only after the
    ///         reservation ran out. Anyone may call it: the payment's tag names the operator.
    /// @dev The blocks are counted from the end of the grace. Where blocks came so fast that the tip
    ///      is past it, and only the clock still keeps the reservation, they are counted from the tip.
    ///      Either way the payment has its confirmations while the tip is still below the new end.
    /// @param id The withdrawal's number
    /// @param operator The paying operator, by position in the transaction set's register
    /// @param payment The Bitcoin payment, serialized without witnesses
    /// @param inclusion Where the payment is on Bitcoin
    function showPayment(
        uint256 id,
        uint256 operator,
        bytes calldata payment,
        ChallengePortal.Inclusion calldata inclusion
    ) external {
        Withdrawal storage w = _withdrawals[id];
        bytes32 paymentTxid = _checkPayment(id, operator, payment, inclusion, 1);
        if (w.paymentShown) revert WithdrawalDesk__PaymentAlreadyShown(id);
        (uint64 height,) = HEADERS.tip();
        // The confirmations are a setting of a few blocks, so they fit 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 endHeight = (height > w.endHeight ? height : w.endHeight) + uint64(PAYMENT_CONFIRMATIONS);
        w.endHeight = endHeight;
        w.paymentShown = true;
        paymentOf[paymentTxid] = id + 1;
        emit PaymentShown(id, operator, paymentTxid, endHeight);
    }

    /// @notice Proves that `operator` paid an open withdrawal on Bitcoin, and burns the locked
    ///         tokens. Anyone may call it: the payment's tag names the operator.
    /// @dev The operator's reservation must hold the request and not have run out.
    /// @param id The withdrawal's number
    /// @param operator The paying operator, by position in the transaction set's register
    /// @param payment The Bitcoin payment, serialized without witnesses
    /// @param inclusion Where the payment is on Bitcoin
    function provePayment(
        uint256 id,
        uint256 operator,
        bytes calldata payment,
        ChallengePortal.Inclusion calldata inclusion
    ) external {
        Withdrawal storage w = _withdrawals[id];
        bytes32 paymentTxid = _checkPayment(id, operator, payment, inclusion, PAYMENT_CONFIRMATIONS);
        paymentOf[paymentTxid] = id + 1;

        // On time the bond returns to the operator, and after the deadline it goes to the user.
        if (_onTime(w)) _send(CHALLENGES.operatorAt(operator).account, RESERVATION_BOND);
        else _toUser(w, RESERVATION_BOND);
        PORTAL.finalize(w.deposit, id);
        w.reserved = false;
        w.status = Status.Paid;
        if (w.owner != address(0)) {
            TOKEN.burn(DEPOSIT_UNIT);
        } else {
            // The burn on Aztec already took the private user's tokens. What its reservations
            // collected goes to Aztec now.
            uint64 collected = w.collected;
            if (collected != 0) {
                w.collected = 0;
                _refund(id, w, collected);
            }
        }
        emit WithdrawalPaid(id, operator, paymentTxid, w.deposit);
    }

    /// @notice Matches a withdrawal the calling operator paid to another deposit it serves, when the
    ///         one it had was stolen and its match with that one does not stand: the committee's
    ///         keys took it, or another operator's payout of it was proven while no match with it stood.
    /// @dev A payment whose operator's claim failed has no match that stands either, and gets no other
    ///      deposit unless the first was stolen as well: an operator whose deposit is gone has no reason
    ///      to post its proof. A theft by the committee's keys counts whichever of the two is shown
    ///      first. Another operator's payout counts when it is shown after the failed claim, which ended
    ///      the match. Shown while the match stood, it leaves the match standing for good
    ///      (`ChallengePortal.proveSpend`).
    /// @param id The withdrawal's number
    /// @param depositTxid A minted deposit the operator serves, that no reservation or match holds
    ///        and on which no claim of the operator failed
    function matchDeposit(uint256 id, bytes32 depositTxid) external {
        uint256 operator = PORTAL.operatorOf(msg.sender);
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Paid || w.operator != operator) revert WithdrawalDesk__NotPaidByCaller(id);
        if (PORTAL.matchStands(w.deposit, id)) revert WithdrawalDesk__MatchStands(id);
        if (PORTAL.depositOf(w.deposit).status != ChallengePortal.DepositStatus.Stolen) {
            revert WithdrawalDesk__ClaimFailed(id);
        }
        PORTAL.hold(depositTxid, operator, id);
        PORTAL.finalize(depositTxid, id);
        w.deposit = depositTxid;
        emit WithdrawalMatched(id, depositTxid);
    }

    // -------------------- Views --------------------

    /// @notice A withdrawal request.
    function withdrawal(uint256 id) external view returns (Withdrawal memory) {
        return _withdrawals[id];
    }

    /// @notice The place in the waiting list for a private request naming `fee`: the waiting request
    ///         it would follow, as its number plus one, or zero for the front. A request follows
    ///         every waiting one at its fee or a higher one.
    function placeFor(uint64 fee) external view returns (uint256 place) {
        uint256 node = firstWaiting;
        while (node != 0 && _withdrawals[node - 1].fee >= fee) {
            place = node;
            node = _nextWaiting[node];
        }
    }

    /// @notice The waiting private requests, highest fee first, up to `max` of them.
    function waitingList(uint256 max) external view returns (uint256[] memory ids) {
        ids = new uint256[](max);
        uint256 count;
        for (uint256 node = firstWaiting; node != 0 && count < max; node = _nextWaiting[node]) {
            ids[count++] = node - 1;
        }
        assembly ("memory-safe") {
            mstore(ids, count)
        }
    }

    /// @notice Whether a withdrawal's reservation has run out unpaid, by the tip and the clock now.
    function isAbandoned(uint256 id) external view returns (bool) {
        return _abandoned(_withdrawals[id]);
    }

    /// @notice The 32 bytes a payment of withdrawal `id` by `operator` carries in its data output.
    /// @param id The withdrawal's number
    /// @param operator The paying operator, by position in the transaction set's register
    function withdrawalTag(uint256 id, uint256 operator) public view returns (bytes32) {
        // A position in the register, which holds at most 2^32 operators.
        // forge-lint: disable-next-line(unsafe-typecast)
        return sha256(abi.encodePacked(TAG_DOMAIN, block.chainid, address(this), id, uint32(operator)));
    }

    // -------------------- Internal --------------------

    /// @dev Reverts unless `operator`'s reservation holds open withdrawal `id` and has not run out,
    ///      and `payment` pays the withdrawal with the operator's tag, in a block with at least
    ///      `needed` confirmations. Returns the payment's ID.
    function _checkPayment(
        uint256 id,
        uint256 operator,
        bytes calldata payment,
        ChallengePortal.Inclusion calldata inclusion,
        uint256 needed
    ) internal view returns (bytes32 paymentTxid) {
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Open) revert WithdrawalDesk__NotOpen(id);
        if (!w.reserved || w.operator != operator || _abandoned(w)) {
            revert WithdrawalDesk__NotReservedBy(id, operator);
        }
        // A transaction with both outputs `_pays` needs is longer than 64 bytes, the size of an
        // inner node of a block's Merkle tree, so a proof cannot pass such a node off as a payment.
        paymentTxid = BitcoinTxLib.txid(payment);
        uint256 shownFor = paymentOf[paymentTxid];
        if (shownFor != 0 && shownFor != id + 1) revert WithdrawalDesk__PaymentUsed(paymentTxid);
        _checkInclusion(paymentTxid, inclusion, needed);
        if (!_pays(payment, keccak256(w.script), DEPOSIT_UNIT - w.fee, keccak256(_tagScript(id, operator)))) {
            revert WithdrawalDesk__PaymentMissing(id);
        }
    }

    /// @dev If the reservation has run out unpaid, gives half its bond to the user and half to the
    ///      portal's reserve, blocks its operator from the request, and releases its deposit.
    function _settleAbandoned(uint256 id, Withdrawal storage w) internal {
        if (!_abandoned(w)) return;
        uint256 operator = w.operator;
        w.reserved = false;
        blocked[id][operator] = true;
        PORTAL.release(w.deposit, id);
        w.deposit = 0;
        uint256 toUser = RESERVATION_BOND / 2;
        _toUser(w, toUser);
        _send(address(PORTAL.RESERVE()), RESERVATION_BOND - toUser);
        emit ReservationAbandoned(id, operator);
    }

    /// @dev Takes a burn from Aztec's outbox and records it as a private request, which is in no
    ///      list yet. It does not check the script or the fee.
    function _takeBurn(
        bytes calldata script,
        uint64 fee,
        bytes32 refundHash,
        bytes32 secretHash,
        AztecMessages.OutboxProof calldata proof
    ) internal returns (uint256 id) {
        if (address(AZTEC) == address(0)) revert WithdrawalDesk__NoPrivateToken();
        AZTEC.consumeBurn(script, fee, refundHash, secretHash, proof);
        id = withdrawalCount++;
        Withdrawal storage w = _withdrawals[id];
        w.fee = fee;
        w.status = Status.Open;
        w.script = script;
        w.refundHash = refundHash;
        w.secretHash = secretHash;
        emit WithdrawalRequested(id, address(0), script, fee);
        emit PrivateWithdrawalRequested(id, refundHash, secretHash);
    }

    /// @dev Cancels private request `id` for the holder of its cancel key, once no reservation
    ///      holds it, and sends its refund: the unit and the bonds it collected.
    function _cancelPrivate(uint256 id, Withdrawal storage w, bytes32 cancelKey) internal {
        if (sha256(abi.encodePacked(cancelKey)) != w.refundHash) revert WithdrawalDesk__WrongCancelKey(id);
        _settleAbandoned(id, w);
        if (w.reserved) revert WithdrawalDesk__Reserved(id);
        _removeWaiting(id);
        w.status = Status.Cancelled;
        // The unit fits 64 bits, as every amount of satoshis does.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 refund = uint64(DEPOSIT_UNIT) + w.collected;
        w.collected = 0;
        _refund(id, w, refund);
        emit WithdrawalCancelled(id);
    }

    /// @dev Gives the user of request `w` what the reservation rules give it: tokens to a public
    ///      request's owner, and to a private request's refund, burned here as aBTC and minted as
    ///      zBTC when the refund goes to Aztec. Both tokens stand on the same deposits, so the
    ///      exchange moves a claim from one to the other and adds none.
    function _toUser(Withdrawal storage w, uint256 amount) internal {
        if (w.owner != address(0)) {
            _send(w.owner, amount);
            return;
        }
        TOKEN.burn(amount);
        // A bond is a part of the unit, so it fits 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        w.collected += uint64(amount);
    }

    function _refund(uint256 id, Withdrawal storage w, uint64 amount) internal {
        AZTEC.sendRefund(w.secretHash, amount);
        emit RefundSent(id, amount);
    }

    /// @dev Puts waiting private request `id` after the node `place`, checking that its fee fits
    ///      between its neighbours': at most the fee before it, and more than the fee after it.
    function _insertWaiting(uint256 id, uint256 place) internal {
        uint64 fee = _withdrawals[id].fee;
        uint256 next;
        if (place == 0) {
            next = firstWaiting;
        } else {
            if (!_isWaiting(place) || _withdrawals[place - 1].fee < fee) revert WithdrawalDesk__BadPlace(place);
            next = _nextWaiting[place];
        }
        if (next != 0 && _withdrawals[next - 1].fee >= fee) revert WithdrawalDesk__BadPlace(place);
        uint256 node = id + 1;
        _prevWaiting[node] = place;
        _nextWaiting[node] = next;
        if (place == 0) firstWaiting = node;
        else _nextWaiting[place] = node;
        if (next != 0) _prevWaiting[next] = node;
    }

    /// @dev Takes request `id` out of the waiting list, if it is there.
    function _removeWaiting(uint256 id) internal {
        uint256 node = id + 1;
        if (!_isWaiting(node)) return;
        uint256 prev = _prevWaiting[node];
        uint256 next = _nextWaiting[node];
        if (prev == 0) firstWaiting = next;
        else _nextWaiting[prev] = next;
        if (next != 0) _prevWaiting[next] = prev;
        delete _prevWaiting[node];
        delete _nextWaiting[node];
    }

    function _isWaiting(uint256 node) internal view returns (bool) {
        return firstWaiting == node || _prevWaiting[node] != 0;
    }

    /// @dev Reverts unless a request names a script the desk pays and a fee that leaves the payment
    ///      an output nodes relay.
    function _checkRequest(bytes calldata script, uint64 fee) internal view {
        if (!_isStandardScript(script)) revert WithdrawalDesk__BadScript();
        if (uint256(fee) + DUST_LIMIT > DEPOSIT_UNIT) revert WithdrawalDesk__FeeTooHigh(fee);
    }

    /// @dev Whether a reservation is past its last height, and its earliest end by the clock.
    function _abandoned(Withdrawal storage w) internal view returns (bool) {
        if (!w.reserved) return false;
        (uint64 height,) = HEADERS.tip();
        return height > w.endHeight && block.timestamp > w.minTime;
    }

    /// @dev Whether a reservation is still before its deadline.
    function _onTime(Withdrawal storage w) internal view returns (bool) {
        (uint64 height,) = HEADERS.tip();
        return height <= w.deadlineHeight || block.timestamp <= w.minTime;
    }

    /// @dev Reverts unless `txid` is in a block the header source counts at least `needed`
    ///      confirmations for.
    function _checkInclusion(bytes32 txid, ChallengePortal.Inclusion calldata inclusion, uint256 needed) internal view {
        uint256 have = HEADERS.confirmations(inclusion.blockHash);
        if (have < needed) revert WithdrawalDesk__TooFewConfirmations(have, needed);
        if (!BitcoinMerkleLib.verify(HEADERS.merkleRoot(inclusion.blockHash), txid, inclusion.index, inclusion.proof)) {
            revert WithdrawalDesk__NotInBlock();
        }
    }

    function _tagScript(uint256 id, uint256 operator) internal view returns (bytes memory) {
        return abi.encodePacked(TAG_SCRIPT_PREFIX, withdrawalTag(id, operator));
    }

    /// @dev Whether a payment has an output of at least `amount` to the script hashing to
    ///      `scriptHash`, and an output whose script hashes to `tagHash`.
    function _pays(bytes calldata payment, bytes32 scriptHash, uint256 amount, bytes32 tagHash)
        internal
        pure
        returns (bool)
    {
        BitcoinTxLib.Output[] memory outs = BitcoinTxLib.outputs(payment);
        bool paid;
        bool tagged;
        for (uint256 i = 0; i < outs.length; i++) {
            if (outs[i].scriptHash == scriptHash && outs[i].value >= amount) paid = true;
            if (outs[i].scriptHash == tagHash) tagged = true;
        }
        return paid && tagged;
    }

    /// @dev Key hash, script hash, SegWit version 0 key hash or script hash, or Taproot.
    function _isStandardScript(bytes calldata s) internal pure returns (bool) {
        if (s.length == 25) {
            return s[0] == 0x76 && s[1] == 0xa9 && s[2] == 0x14 && s[23] == 0x88 && s[24] == 0xac;
        }
        if (s.length == 23) return s[0] == 0xa9 && s[1] == 0x14 && s[22] == 0x87;
        if (s.length == 22) return s[0] == 0x00 && s[1] == 0x14;
        if (s.length == 34) return (s[0] == 0x00 || s[0] == 0x51) && s[1] == 0x20;
        return false;
    }

    function _send(address to, uint256 amount) internal {
        // The portal's own token, so the transfer cannot call into another contract.
        if (!TOKEN.transfer(to, amount)) revert WithdrawalDesk__TransferFailed();
    }
}
