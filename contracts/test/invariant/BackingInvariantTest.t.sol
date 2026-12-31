// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {AztecGate} from "../../src/AztecGate.sol";
import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {Reserve} from "../../src/Reserve.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {StubHeaderSource} from "../../src/StubHeaderSource.sol";
import {WithdrawalDesk} from "../../src/WithdrawalDesk.sol";
import {AztecMessages, IAztecRollup} from "../../src/interfaces/IAztecMessages.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {ISignatureChecks} from "../../src/interfaces/ISignatureChecks.sol";
import {ITransactionSet} from "../../src/interfaces/ITransactionSet.sol";
import {BitcoinBlocks} from "../utils/BitcoinBlocks.sol";
import {FakeCeremony} from "../utils/ChallengeFixture.sol";
import {MockAztecInbox, MockAztecOutbox, MockAztecRollup} from "../utils/MockAztecMessages.sol";

/// @dev Takes every committee signature list as valid: one signature for each 128 bytes.
contract AcceptingChecks {
    function firstInvalidFinal(bytes32, bytes calldata items) external pure returns (uint256) {
        return items.length / 128;
    }
}

/// @dev A stand-in transaction set that describes each request in a few made-up words, so a test can
///      mint as many deposits as it likes. Every request is served by operators 0, 1 and 2, its deposit
///      transaction's ID comes from its ID alone, and each operator's two payouts are transactions that
///      spend the deposit's output and name the operator in a data output. It answers the calls the
///      portal and the desk make of a transaction set, under the same names, and only counts the shares
///      the portal gives each operator: it puts none behind a request.
contract HandSet is BitcoinBlocks {
    bytes internal constant PAYOUT_SCRIPT = hex"0014bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // Named as the transaction set's getter, which the portal calls.
    // forge-lint: disable-next-line(mixed-case-variable)
    address public immutable BOND;
    uint64 public constant DEPOSIT_UNIT = 1_000_000;
    uint64 public constant DUST_LIMIT = 546;
    uint256 public constant OPERATORS_PER_REQUEST = 3;
    uint16 public constant TIMEOUT_BLOCKS = 10;

    mapping(address account => uint256) public operatorSlot;
    /// @notice The shares the portal added to each operator's count: those it posted, and those that came
    ///         back from behind a deposit.
    mapping(uint256 operator => uint256) public sharesAdded;
    ChallengeSet.Operator[] internal _operators;

    constructor(address bond) {
        BOND = bond;
    }

    /// @dev The set is its own graph, which the portal asks only for `TIMEOUT_BLOCKS`.
    // forge-lint: disable-next-line(mixed-case-function)
    function GRAPH() external view returns (address) {
        return address(this);
    }

    function register(address account) external {
        _operators.push(ChallengeSet.Operator({account: account, key: 0, ticketKey: 0, script: ""}));
        operatorSlot[account] = _operators.length;
    }

    function operatorAt(uint256 index) external view returns (ChallengeSet.Operator memory) {
        return _operators[index];
    }

    /// @dev The portal adds shares to an operator's count as it posts a bond or frees a deposit's share.
    function addShares(uint256 operator, uint256 count) external {
        sharesAdded[operator] += count;
    }

    /// @dev Every request's operators as a record holds them: the position of each place's operator in
    ///      four bytes, places 0, 1 and 2 taken by operators 0, 1 and 2.
    function operatorsWord() external pure returns (bytes28) {
        return bytes28(abi.encodePacked(uint32(0), uint32(1), uint32(2)));
    }

    function payoutTransactionIds(bytes32 depositTxid, uint256 operator, bytes32, bytes32)
        external
        pure
        returns (bytes32 quick, bytes32 slow)
    {
        quick = _paymentTxid(payout(depositTxid, operator, false));
        slow = _paymentTxid(payout(depositTxid, operator, true));
    }

    function depositTxidOf(uint256 id) public pure returns (bytes32) {
        return keccak256(abi.encode("deposit", id));
    }

    function messageOf(uint256 id) public pure returns (bytes32) {
        return keccak256(abi.encode("message", id));
    }

    function transactionsOf(uint256 id) public pure returns (ChallengePortal.Transactions memory t) {
        t.claimTxids = new bytes32[](OPERATORS_PER_REQUEST);
        t.proofTxids = new bytes32[](OPERATORS_PER_REQUEST);
        for (uint256 j = 0; j < OPERATORS_PER_REQUEST; j++) {
            t.claimTxids[j] = keccak256(abi.encode("claim", id, j));
            t.proofTxids[j] = keccak256(abi.encode("proof", id, j));
        }
    }

    /// @dev An operator's quick or slow payout of a deposit.
    function payout(bytes32 depositTxid, uint256 operator, bool slow) public pure returns (bytes memory) {
        return _payment(PAYOUT_SCRIPT, DEPOSIT_UNIT, bytes32(operator * 2 + (slow ? 1 : 0)), depositTxid);
    }

    /// @dev A spend of a deposit that is none of its operators' payouts, as the committee's keys
    ///      could make.
    function committeeSpend(bytes32 depositTxid) external pure returns (bytes memory) {
        return _payment(PAYOUT_SCRIPT, DEPOSIT_UNIT, keccak256("the committee's keys"), depositTxid);
    }

    /// @dev A spend of a claim's connector by none of the payouts, which names `payee` in its first output:
    ///      a data output with a push of 20 bytes.
    function challenge(bytes32 claimTxid, address payee) external pure returns (bytes memory) {
        return _payment(abi.encodePacked(hex"6a14", payee), 0, keccak256("a challenge"), claimTxid);
    }

    /// @dev A spend of a proof transaction's connector by none of the payouts.
    function cancel(bytes32 proofTxid) external pure returns (bytes memory) {
        return _payment(PAYOUT_SCRIPT, DUST_LIMIT, keccak256("a cancel"), proofTxid);
    }
}

/// @dev Drives the bridge's deposits and both tokens at random: public and private deposits mint,
///      users ask for public withdrawals, burns come from Aztec, operators reserve, pay and let
///      reservations run out, users cancel, operators' claims are shown and fail, deposits are spent by an
///      allowed payout, by another operator's payout or by the committee's keys, the shares such spends
///      left locked come free, operators that paid name another deposit, and the reserve burns what thefts
///      are owed.
///
///      Aztec here is broken: its outbox proves any burn message the handler makes, whether or not
///      anybody ever held the unit on Aztec. Only the gate's total stands between those burns and
///      the deposits.
///
///      A call the contracts refuse changes nothing. The handler counts what the gate sent to Aztec
///      and took back from the logs of the calls that went through, and counts a refusal by the gate
///      that came while its total covered a unit, or a burn it took while it did not. It also keeps
///      which operator's payment was proven for a deposit before a claim of its there was shown, and
///      counts a failed claim whose share went the other way.
contract BackingHandler is Test, BitcoinBlocks {
    bytes internal constant SCRIPT = hex"0014000000000000000000000000000000000000c0de";
    bytes internal constant NONSTANDARD_SCRIPT = hex"6a00";
    bytes32 internal constant CANCEL_KEY = bytes32(uint256(0xc4));
    bytes32 internal constant SECRET_HASH = bytes32(uint256(0x5ec2e7));
    uint256 internal constant MAX_DEPOSITS = 40;
    /// @notice The shares each operator posts: two for each deposit the handler can mint.
    uint256 public constant SHARES_POSTED = 2 * MAX_DEPOSITS;
    /// @dev Who every challenge names.
    address internal constant CHALLENGER = address(0xC4A11E46E);

    HandSet internal immutable SET;
    FakeCeremony internal immutable CEREMONY;
    StubHeaderSource internal immutable HEADERS;
    ChallengePortal internal immutable PORTAL;
    WithdrawalDesk internal immutable DESK;
    AztecGate internal immutable GATE;
    MockAztecOutbox internal immutable OUTBOX;
    StubBridgedToken internal immutable TOKEN;
    Reserve internal immutable RESERVE;
    address internal immutable RELAYER;
    uint64 internal immutable UNIT;
    bytes32 internal immutable ZBTC;
    uint256 internal immutable ROLLUP_VERSION;
    /// @dev The SHA-256 of the cancel key every burn here names.
    bytes32 internal immutable REFUND_HASH;

    address[] internal operators;
    address[] internal users;
    uint64 internal height;
    uint256 internal leaf;
    uint256 internal salt;

    /// @dev A burn the gate refused, whose message is still in the outbox.
    struct Burn {
        uint64 fee;
        AztecMessages.OutboxProof proof;
    }

    Burn[] internal refused;

    /// @dev The claims shown, by deposit and place, each with where its challenge is on Bitcoin.
    mapping(bytes32 depositTxid => mapping(uint256 place => bool)) internal shown;
    mapping(bytes32 depositTxid => mapping(uint256 place => ChallengePortal.Inclusion)) internal challengedAt;
    /// @dev The places whose payment was proven for a deposit while no claim of theirs there was shown.
    mapping(bytes32 depositTxid => mapping(uint256 place => bool)) internal paidFirst;

    /// @notice The requests minted, in order, by their deposits' IDs.
    bytes32[] public minted;
    /// @notice What the stub's first-bond mint gave out, backed by no bitcoin.
    uint256 public firstBonds;
    /// @notice What the gate's logs say it sent to Aztec, and what the desk's say it took back.
    uint256 public sentToAztec;
    uint256 public takenFromAztec;
    /// @notice Refusals by the gate while its total covered a unit, and burns it took while it did not.
    uint256 public wrongRefusals;
    /// @notice Paid withdrawals matched to another deposit though the one they had was not stolen.
    uint256 public wrongMatches;
    /// @notice Failed claims that paid the challenger though a payment was proven before they were shown,
    ///         or did not though none was.
    uint256 public wrongShares;

    constructor(
        HandSet set,
        FakeCeremony ceremony,
        StubHeaderSource headers,
        ChallengePortal portal,
        WithdrawalDesk desk,
        AztecGate gate,
        MockAztecOutbox outbox,
        address relayer,
        uint64 startHeight
    ) {
        SET = set;
        CEREMONY = ceremony;
        HEADERS = headers;
        PORTAL = portal;
        DESK = desk;
        GATE = gate;
        OUTBOX = outbox;
        TOKEN = portal.TOKEN();
        RESERVE = portal.RESERVE();
        RELAYER = relayer;
        UNIT = gate.DEPOSIT_UNIT();
        ZBTC = gate.ZBTC();
        ROLLUP_VERSION = gate.ROLLUP_VERSION();
        REFUND_HASH = sha256(abi.encodePacked(CANCEL_KEY));
        height = startHeight;
    }

    /// @dev Registers the operators, gives each its first bonds, and posts part of them as its epoch
    ///      bond, enough for every deposit the handler mints; and makes the users that public deposits
    ///      mint to.
    function setUpParties() external {
        for (uint256 i = 0; i < SET.OPERATORS_PER_REQUEST(); i++) {
            address account = makeAddr(string.concat("operator", vm.toString(i)));
            operators.push(account);
            SET.register(account);
            vm.startPrank(account);
            TOKEN.mintFirstBonds();
            TOKEN.approve(address(PORTAL), type(uint256).max);
            TOKEN.approve(address(DESK), type(uint256).max);
            PORTAL.postBond(SHARES_POSTED);
            vm.stopPrank();
            firstBonds += TOKEN.FIRST_BONDS();
        }
        for (uint256 i = 0; i < 3; i++) {
            address user = makeAddr(string.concat("user", vm.toString(i)));
            users.push(user);
            vm.prank(user);
            TOKEN.approve(address(DESK), type(uint256).max);
        }
    }

    function mintedCount() external view returns (uint256) {
        return minted.length;
    }

    // -------------------- Deposits --------------------

    /// @dev A public request's deposit mints the token to a user.
    function mintPublic(uint256 userSeed) external {
        address user = users[_bound(userSeed, 0, users.length - 1)];
        _mint(bytes32(uint256(uint160(user))), false);
    }

    /// @dev A private request's deposit sends a mint message to Aztec.
    function mintPrivate(uint256 claimSeed) external {
        // Below 2^248, so on Aztec's field.
        _mint(bytes32(claimSeed >> 8), true);
    }

    /// @dev Proves a spend of a minted deposit: `kind` 0 is the payout of the operator its hold names,
    ///      or operator 0's when nothing holds it, 1 another operator's payout, and 2 a spend by the
    ///      committee's keys. An operator whose claim failed has no payout of the deposit left.
    function spend(uint256 depositSeed, uint256 kind, bool slow) external {
        if (minted.length == 0) return;
        uint256 id = _bound(depositSeed, 0, minted.length - 1);
        bytes32 depositTxid = minted[id];
        (bool held,, uint8 place,) = PORTAL.holdOf(depositTxid);
        uint256 payer = held ? place : 0;
        kind = _bound(kind, 0, 2);
        if (kind == 1) payer = (payer + 1) % SET.OPERATORS_PER_REQUEST();
        bytes memory tx_;
        if (kind == 2) tx_ = SET.committeeSpend(depositTxid);
        else if ((PORTAL.depositOf(depositTxid).failed >> payer) & 1 == 1) return;
        else tx_ = SET.payout(depositTxid, payer, slow);
        ChallengePortal.Inclusion memory at = _confirm(_paymentTxid(tx_), PORTAL.MIN_CONFIRMATIONS());
        ChallengePortal.Transactions memory t = SET.transactionsOf(id);
        try PORTAL.proveSpend(depositTxid, t, tx_, at) {} catch {}
    }

    /// @dev Shows a claim on a minted deposit, whose challenge is mined after it: that of the operator its
    ///      hold names, or with `other`, or when nothing holds it, that of any of its operators.
    function showClaim(uint256 depositSeed, uint256 placeSeed, bool other) external {
        if (minted.length == 0) return;
        uint256 id = _bound(depositSeed, 0, minted.length - 1);
        uint256 place = _claimant(minted[id], placeSeed, other);
        ChallengePortal.Transactions memory t = SET.transactionsOf(id);
        ChallengePortal.Inclusion memory at = _confirm(t.claimTxids[place], 1);
        ChallengePortal.Inclusion memory challenge =
            _confirm(_paymentTxid(SET.challenge(t.claimTxids[place], CHALLENGER)), PORTAL.MIN_CONFIRMATIONS());
        try PORTAL.showClaim(minted[id], place, t, at) {
            shown[minted[id]][place] = true;
            challengedAt[minted[id]][place] = challenge;
        } catch {}
    }

    /// @dev Proves that a claim on a minted deposit failed, chosen as in `showClaim`. The challenge of a
    ///      claim that was shown is the one mined then, so it can be older than a spend of the deposit.
    function failClaim(uint256 depositSeed, uint256 placeSeed, bool other) external {
        if (minted.length == 0) return;
        uint256 id = _bound(depositSeed, 0, minted.length - 1);
        bytes32 depositTxid = minted[id];
        uint256 place = _claimant(depositTxid, placeSeed, other);
        ChallengePortal.Transactions memory t = SET.transactionsOf(id);
        uint256 confirmations = PORTAL.FAILURE_CONFIRMATIONS();
        ChallengePortal.Failure memory f;
        f.challenge = SET.challenge(t.claimTxids[place], CHALLENGER);
        f.challengeAt = shown[depositTxid][place]
            ? challengedAt[depositTxid][place]
            : _confirm(_paymentTxid(f.challenge), confirmations);
        f.end = SET.cancel(t.proofTxids[place]);
        f.endAt = _confirm(_paymentTxid(f.end), confirmations);
        uint256 bond = PORTAL.bondOf(place);
        uint256 balance = TOKEN.balanceOf(CHALLENGER);
        try PORTAL.proveFailedClaim(depositTxid, place, t, f) {
            uint256 due = paidFirst[depositTxid][place] ? 0 : PORTAL.SHARE();
            if (bond - PORTAL.bondOf(place) != due || TOKEN.balanceOf(CHALLENGER) - balance != due) wrongShares++;
        } catch {}
    }

    /// @dev Frees the shares a spend left locked, once no failure of their claims can be proven any more.
    function releaseShares(uint256 depositSeed) external {
        if (minted.length == 0) return;
        try PORTAL.releaseShares(minted[_bound(depositSeed, 0, minted.length - 1)]) {} catch {}
    }

    function burnOwed() external {
        RESERVE.burnOwed();
    }

    // -------------------- Withdrawals --------------------

    function requestPublic(uint256 userSeed, uint256 feeSeed) external {
        address user = users[_bound(userSeed, 0, users.length - 1)];
        if (TOKEN.balanceOf(user) < UNIT) return;
        uint64 fee = _fee(feeSeed);
        vm.prank(user);
        DESK.requestWithdrawal(SCRIPT, fee);
    }

    /// @dev A burn from Aztec, brought as a private withdrawal request.
    function bringBurn(uint256 feeSeed) external {
        uint64 fee = _fee(feeSeed);
        Burn memory b = Burn({fee: fee, proof: _proveBurn(SCRIPT, fee)});
        _bring(b);
    }

    /// @dev A burn from Aztec, brought by an operator that reserves it in the same call.
    function bringBurnAndReserve(uint256 feeSeed, uint256 operatorSeed, uint256 depositSeed) external {
        if (minted.length == 0) return;
        uint64 fee = _fee(feeSeed);
        AztecMessages.OutboxProof memory proof = _proveBurn(SCRIPT, fee);
        bytes32 deposit = minted[_bound(depositSeed, 0, minted.length - 1)];
        uint256 place = DESK.placeFor(fee);
        uint256 before = GATE.onAztec();
        vm.recordLogs();
        vm.prank(operators[_bound(operatorSeed, 0, operators.length - 1)]);
        try DESK.requestPrivateWithdrawalAndReserve(SCRIPT, fee, REFUND_HASH, SECRET_HASH, proof, place, deposit) {
            _tally(before);
        } catch (bytes memory reason) {
            _refusal(before, reason, Burn({fee: fee, proof: proof}), true);
        }
    }

    /// @dev A burn the gate refused, brought again.
    function bringAgain(uint256 indexSeed) external {
        if (refused.length == 0) return;
        uint256 i = _bound(indexSeed, 0, refused.length - 1);
        Burn memory b = refused[i];
        refused[i] = refused[refused.length - 1];
        refused.pop();
        _bring(b);
    }

    /// @dev A burn from Aztec, taken and cancelled in one call. A burn whose script no request
    ///      takes comes back the same way.
    function cancelBurn(uint256 feeSeed, bool standard) external {
        bytes memory script = standard ? SCRIPT : NONSTANDARD_SCRIPT;
        uint64 fee = _fee(feeSeed);
        AztecMessages.OutboxProof memory proof = _proveBurn(script, fee);
        uint256 before = GATE.onAztec();
        vm.recordLogs();
        try DESK.cancelBurn(script, fee, REFUND_HASH, SECRET_HASH, proof, CANCEL_KEY) {
            _tally(before);
        } catch (bytes memory reason) {
            // Only a burn with a standard script can be brought again as a request.
            _refusal(before, reason, Burn({fee: fee, proof: proof}), standard);
        }
    }

    function reserve(uint256 idSeed, uint256 operatorSeed, uint256 depositSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any || minted.length == 0) return;
        bytes32 deposit = minted[_bound(depositSeed, 0, minted.length - 1)];
        vm.prank(operators[_bound(operatorSeed, 0, operators.length - 1)]);
        try DESK.reserve(id, deposit) {} catch {}
    }

    /// @dev The reserving operator pays the withdrawal on Bitcoin, and its payment is proven.
    function pay(uint256 idSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any) return;
        WithdrawalDesk.Withdrawal memory w = DESK.withdrawal(id);
        if (w.status != WithdrawalDesk.Status.Open || !w.reserved) return;
        bytes memory payment =
            _payment(w.script, UNIT - w.fee, DESK.withdrawalTag(id, w.operator), keccak256(abi.encode("pay", salt++)));
        ChallengePortal.Inclusion memory at = _confirm(_paymentTxid(payment), DESK.PAYMENT_CONFIRMATIONS());
        vm.recordLogs();
        try DESK.provePayment(id, w.operator, payment, at) {
            _tally(GATE.onAztec());
            _notePaid(id);
        } catch {
            vm.getRecordedLogs();
        }
    }

    /// @dev The operator that paid a withdrawal names another deposit for it.
    function matchAgain(uint256 idSeed, uint256 depositSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any) return;
        WithdrawalDesk.Withdrawal memory w = DESK.withdrawal(id);
        if (w.status != WithdrawalDesk.Status.Paid) return;
        bool stolen = PORTAL.depositOf(w.deposit).status == ChallengePortal.DepositStatus.Stolen;
        vm.prank(operators[w.operator]);
        try DESK.matchDeposit(id, minted[_bound(depositSeed, 0, minted.length - 1)]) {
            if (!stolen) wrongMatches++;
            _notePaid(id);
        } catch {}
    }

    /// @dev Time and Bitcoin blocks pass, so reservations hold or run out.
    function wait(uint256 secondsSeed, uint256 blocksSeed) external {
        vm.warp(vm.getBlockTimestamp() + _bound(secondsSeed, 0, 2 hours));
        _mineEmpty(_bound(blocksSeed, 0, 12));
    }

    /// @dev Settles a reservation that ran out: `reopen` for a private request, `settleAbandoned`
    ///      for a public one.
    function settle(uint256 idSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any) return;
        if (DESK.withdrawal(id).owner == address(0)) {
            uint64 fee = DESK.withdrawal(id).fee;
            try DESK.reopen(id, DESK.placeFor(fee)) {} catch {}
        } else {
            try DESK.settleAbandoned(id) {} catch {}
        }
    }

    function cancel(uint256 idSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any) return;
        address owner = DESK.withdrawal(id).owner;
        vm.recordLogs();
        if (owner == address(0)) {
            try DESK.cancelPrivateWithdrawal(id, CANCEL_KEY) {
                _tally(GATE.onAztec());
            } catch {
                vm.getRecordedLogs();
            }
        } else {
            vm.prank(owner);
            try DESK.cancelWithdrawal(id) {} catch {}
            vm.getRecordedLogs();
        }
    }

    // -------------------- Internal --------------------

    /// @dev The place of the operator a deposit's hold names, or with `other`, or when nothing holds it, any
    ///      place. Each operator has the place of its own number on every deposit.
    function _claimant(bytes32 depositTxid, uint256 placeSeed, bool other) internal view returns (uint256) {
        (bool held,, uint8 holder,) = PORTAL.holdOf(depositTxid);
        return held && !other ? holder : _bound(placeSeed, 0, SET.OPERATORS_PER_REQUEST() - 1);
    }

    /// @dev A withdrawal was just paid, or matched to another deposit. Where the match stands, its operator's
    ///      payment is behind any claim of its there that nobody has shown yet.
    function _notePaid(uint256 id) internal {
        WithdrawalDesk.Withdrawal memory w = DESK.withdrawal(id);
        if (!PORTAL.matchStands(w.deposit, id) || shown[w.deposit][w.operator]) return;
        paidFirst[w.deposit][w.operator] = true;
    }

    function _mint(bytes32 claim, bool isPrivate) internal {
        if (minted.length == MAX_DEPOSITS) return;
        uint256 id = minted.length;
        bytes32 depositTxid = SET.depositTxidOf(id);
        ChallengePortal.Transactions memory t = SET.transactionsOf(id);
        // The committee's signature over the request's one message: its r and s.
        bytes memory signatures = abi.encodePacked(SET.messageOf(id), bytes32(0));
        ChallengePortal.Record memory record = ChallengePortal.Record({
            claim: claim,
            isPrivate: isPrivate,
            depositTxid: depositTxid,
            operators: SET.operatorsWord(),
            transactions: keccak256(abi.encode(t.claimTxids, t.proofTxids)),
            signatures: keccak256(signatures)
        });
        // Each request is its own epoch's batch, which ended on its committee's word for the request's
        // record one check window ago, so the deposit mints now. A batch of one record has the record's
        // hash for its root. There are at most MAX_DEPOSITS, so the epoch and the request fit.
        // forge-lint: disable-next-line(unsafe-typecast)
        (uint64 epoch, uint40 first) = (uint64(id + 1), uint40(id));
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 phaseEnd = uint64(vm.getBlockTimestamp()) - PORTAL.CHECK_WINDOW() - 1;
        CEREMONY.complete(epoch, first, 1, phaseEnd, bytes32(uint256(0xc0)));
        CEREMONY.giveWord(epoch, keccak256(abi.encode(id, record)), bytes32(0));
        ChallengePortal.Inclusion memory at = _confirm(depositTxid, PORTAL.MIN_CONFIRMATIONS());
        vm.recordLogs();
        PORTAL.mint(id, epoch, record, signatures, new bytes32[](0), at);
        _tally(GATE.onAztec());
        minted.push(depositTxid);
    }

    function _bring(Burn memory b) internal {
        uint256 place = DESK.placeFor(b.fee);
        uint256 before = GATE.onAztec();
        vm.recordLogs();
        try DESK.requestPrivateWithdrawal(SCRIPT, b.fee, REFUND_HASH, SECRET_HASH, b.proof, place) {
            _tally(before);
        } catch (bytes memory reason) {
            _refusal(before, reason, b, true);
        }
    }

    /// @dev Counts what the logs of a call that went through sent to Aztec and took back. A burn taken
    ///      while the total, `before`, was short of a unit is counted wrong.
    function _tally(uint256 before) internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            Vm.Log memory l = logs[i];
            if (l.emitter == address(GATE) && l.topics[0] == AztecGate.MintSent.selector) {
                sentToAztec += UNIT;
            } else if (l.emitter == address(GATE) && l.topics[0] == AztecGate.RefundSent.selector) {
                (uint64 amount,,) = abi.decode(l.data, (uint64, bytes32, uint256));
                sentToAztec += amount;
            } else if (l.emitter == address(DESK) && l.topics[0] == WithdrawalDesk.PrivateWithdrawalRequested.selector)
            {
                takenFromAztec += UNIT;
                if (before < UNIT) wrongRefusals++;
            }
        }
    }

    /// @dev A call that brought burn `b` reverted. A refusal by the gate must come exactly when its
    ///      total, `before`, was short of a unit, and leave the message in the outbox. With `keep`, a
    ///      burn the gate refused is kept to bring again.
    function _refusal(uint256 before, bytes memory reason, Burn memory b, bool keep) internal {
        vm.getRecordedLogs();
        // The first four bytes of the revert data are the error's selector.
        // forge-lint: disable-next-line(unsafe-typecast)
        bool byGate = bytes4(reason) == AztecGate.AztecGate__MoreThanSent.selector;
        if (byGate != (before < UNIT)) wrongRefusals++;
        if (!byGate) return;
        if (
            keccak256(reason)
                != keccak256(abi.encodeWithSelector(AztecGate.AztecGate__MoreThanSent.selector, before, UNIT))
        ) {
            wrongRefusals++;
        }
        if (OUTBOX.hasMessageBeenConsumedAtEpoch(b.proof.epoch, 2 ** b.proof.path.length + b.proof.leafIndex)) {
            wrongRefusals++;
        }
        if (keep) refused.push(b);
    }

    /// @dev Has Aztec's outbox prove a burn naming `script` and `fee` at a new leaf, whether or not
    ///      anybody burned a unit for it.
    function _proveBurn(bytes memory script, uint64 fee) internal returns (AztecMessages.OutboxProof memory p) {
        AztecMessages.L2ToL1Msg memory m = AztecMessages.L2ToL1Msg({
            sender: AztecMessages.L2Actor(ZBTC, ROLLUP_VERSION),
            recipient: AztecMessages.L1Actor(address(GATE), block.chainid),
            content: GATE.burnContent(script, fee, REFUND_HASH, SECRET_HASH)
        });
        p.epoch = 1;
        p.numCheckpointsInEpoch = 1;
        p.leafIndex = leaf++;
        p.path = new bytes32[](4);
        OUTBOX.prove(p.epoch, p.leafIndex, p.path.length, OUTBOX.messageHash(m));
    }

    function _fee(uint256 seed) internal view returns (uint64) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(_bound(seed, 0, UNIT - SET.DUST_LIMIT()));
    }

    function _withdrawal(uint256 seed) internal view returns (bool any, uint256 id) {
        uint256 count = DESK.withdrawalCount();
        if (count == 0) return (false, 0);
        return (true, _bound(seed, 0, count - 1));
    }

    /// @dev Puts `txid` alone in a new block on the tip, then buries it until it has `confirmations`.
    function _confirm(bytes32 txid, uint256 confirmations) internal returns (ChallengePortal.Inclusion memory at) {
        bytes memory header = _timedHeader(txid);
        height++;
        vm.prank(RELAYER);
        HEADERS.vouch(header, height);
        at.blockHash = _blockHash(header);
        at.proof = new bytes32[](0);
        _mineEmpty(confirmations - 1);
    }

    function _mineEmpty(uint256 blocks) internal {
        for (uint256 i = 0; i < blocks; i++) {
            height++;
            vm.prank(RELAYER);
            HEADERS.vouch(_timedHeader(keccak256(abi.encode("an empty block", height))), height);
        }
    }

    /// @dev A header with a chosen Merkle root, timed now.
    function _timedHeader(bytes32 root) internal view returns (bytes memory) {
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 time = uint32(vm.getBlockTimestamp());
        // A header holds its time little-endian.
        uint32 le = ((time & 0xff) << 24) | (((time >> 8) & 0xff) << 16) | (((time >> 16) & 0xff) << 8) | (time >> 24);
        return abi.encodePacked(bytes4(0x00000020), bytes32(0), root, bytes4(le), bytes4(0xffff7f20), bytes4(0));
    }
}

/// @dev The bitcoin the bridge holds backs both tokens, whatever Aztec sends: the deposits minted and
///      not yet spent, with what the reserve is still owed for thefts, are never less than the public
///      token's supply and what the gate has sent to Aztec and not taken back. The public token's
///      supply counts the stub's first bonds, which no bitcoin backs, so they are added to the
///      bitcoin's side.
contract BackingInvariantTest is Test {
    address internal constant RELAYER = address(0x4E1A7);
    bytes32 internal constant ZBTC = bytes32(uint256(0x2b7c));
    uint256 internal constant ROLLUP_VERSION = 7;
    uint64 internal constant START_HEIGHT = 1000;
    /// @dev A time late enough that an epoch can have ended a check window before the first mint.
    uint256 internal constant START_TIME = 1_700_000_000;

    HandSet internal set;
    ChallengePortal internal portal;
    WithdrawalDesk internal desk;
    AztecGate internal gate;
    StubBridgedToken internal token;
    Reserve internal reserve;
    BackingHandler internal handler;

    function setUp() public {
        vm.warp(START_TIME);
        StubHeaderSource headers = new StubHeaderSource(RELAYER);
        FakeCeremony ceremony = new FakeCeremony(ISignatureChecks(address(new AcceptingChecks())));
        MockAztecOutbox outbox = new MockAztecOutbox();
        MockAztecRollup rollup = new MockAztecRollup(new MockAztecInbox(), outbox, ROLLUP_VERSION);

        // The set names the portal, which names the desk, and both name the gate: each address is
        // worked out first.
        uint256 nonce = vm.getNonce(address(this));
        address portalAt = vm.computeCreateAddress(address(this), nonce + 1);
        address deskAt = vm.computeCreateAddress(address(this), nonce + 2);
        address gateAt = vm.computeCreateAddress(address(this), nonce + 3);
        set = new HandSet(portalAt);
        ceremony.setTransactions(ITransactionSet(address(set)));
        portal = new ChallengePortal(
            ChallengePortal.Settings({
                ceremony: ICeremony(address(ceremony)),
                headers: headers,
                desk: deskAt,
                minConfirmations: 2,
                failureConfirmations: 6,
                mintWindow: 7 days,
                checkWindow: 1 hours,
                share: 25_000,
                firstBonds: 10_000_000,
                aztec: AztecGate(gateAt)
            })
        );
        desk = new WithdrawalDesk(
            WithdrawalDesk.Settings({
                portal: portal,
                reservationBond: 12_500,
                staleTipTime: 1 hours,
                reservationBlocks: 6,
                graceBlocks: 2,
                minReservationTime: 1 hours,
                paymentConfirmations: 2,
                aztec: AztecGate(gateAt)
            })
        );
        gate = new AztecGate(
            AztecGate.Settings({
                rollup: IAztecRollup(address(rollup)), zbtc: ZBTC, portal: address(portal), desk: address(desk)
            })
        );
        assertEq(address(portal), portalAt);
        assertEq(address(desk), deskAt);
        assertEq(address(gate), gateAt);
        token = portal.TOKEN();
        reserve = portal.RESERVE();

        handler = new BackingHandler(set, ceremony, headers, portal, desk, gate, outbox, RELAYER, START_HEIGHT);
        handler.setUpParties();
        vm.prank(RELAYER);
        headers.vouch(
            abi.encodePacked(bytes4(0x00000020), bytes32(0), bytes32(0), bytes4(0), bytes4(0xffff7f20), bytes4(0)),
            START_HEIGHT
        );
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](18);
        selectors[0] = BackingHandler.mintPublic.selector;
        selectors[1] = BackingHandler.mintPrivate.selector;
        selectors[2] = BackingHandler.spend.selector;
        selectors[3] = BackingHandler.burnOwed.selector;
        selectors[4] = BackingHandler.requestPublic.selector;
        selectors[5] = BackingHandler.bringBurn.selector;
        selectors[6] = BackingHandler.bringBurnAndReserve.selector;
        selectors[7] = BackingHandler.bringAgain.selector;
        selectors[8] = BackingHandler.cancelBurn.selector;
        selectors[9] = BackingHandler.reserve.selector;
        selectors[10] = BackingHandler.pay.selector;
        selectors[11] = BackingHandler.wait.selector;
        selectors[12] = BackingHandler.settle.selector;
        selectors[13] = BackingHandler.cancel.selector;
        selectors[14] = BackingHandler.failClaim.selector;
        selectors[15] = BackingHandler.matchAgain.selector;
        selectors[16] = BackingHandler.showClaim.selector;
        selectors[17] = BackingHandler.releaseShares.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// @dev The deposits minted and not yet spent, by payout or by theft.
    function _held() internal view returns (uint256 held) {
        uint256 count = handler.mintedCount();
        for (uint256 i = 0; i < count; i++) {
            if (portal.depositOf(handler.minted(i)).status == ChallengePortal.DepositStatus.Minted) {
                held += portal.DEPOSIT_UNIT();
            }
        }
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 100
    function invariant_theBitcoinHeldBacksThePublicTokenAndWhatWasSentToAztec() public view {
        assertGe(_held() + reserve.owed() + handler.firstBonds(), token.totalSupply() + gate.onAztec());
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 100
    function invariant_theGatesTotalIsWhatItSentLessWhatItTookBack() public view {
        assertEq(gate.onAztec(), handler.sentToAztec() - handler.takenFromAztec());
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 100
    function invariant_theGateRefusesABurnExactlyWhenItsTotalIsShortOfAUnit() public view {
        assertEq(handler.wrongRefusals(), 0);
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 100
    function invariant_aPaymentMovesOnlyFromAStolenDeposit() public view {
        assertEq(handler.wrongMatches(), 0);
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 100
    function invariant_aFailedClaimPaysTheChallengerUnlessItsPaymentWasProvenBeforeItWasShown() public view {
        assertEq(handler.wrongShares(), 0);
    }

    /// @dev One share of each operator is behind each deposit. Once the operator's part in the deposit is
    ///      settled, that share came back once or was lost once, and until then neither.
    ///
    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 100
    function invariant_everyShareIsSettledOnce() public view {
        uint256 posted = handler.SHARES_POSTED();
        uint256 count = handler.mintedCount();
        for (uint256 operator = 0; operator < set.OPERATORS_PER_REQUEST(); operator++) {
            uint256 settled;
            for (uint256 i = 0; i < count; i++) {
                ChallengePortal.DepositRecord memory r = portal.depositOf(handler.minted(i));
                bool paidOut = r.status != ChallengePortal.DepositStatus.Minted && r.payer == operator;
                if (paidOut || ((r.failed | r.freed) >> operator) & 1 == 1) settled++;
            }
            uint256 back = set.sharesAdded(operator) - posted;
            uint256 lost = posted - portal.bondOf(operator) / portal.SHARE();
            assertEq(back + lost, settled);
        }
    }
}
