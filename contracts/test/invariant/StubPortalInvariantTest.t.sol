// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {StubHeaderSource} from "../../src/StubHeaderSource.sol";
import {StubPortal} from "../../src/StubPortal.sol";
import {BitcoinBlocks} from "../utils/BitcoinBlocks.sol";
import {CeremonyFixture} from "../utils/CeremonyFixture.sol";

/// @dev Makes random withdrawal calls on a portal that has minted two deposits to one user: the
///      user requests and cancels, three operators reserve, pay and claim, and time passes. A call
///      the portal refuses changes nothing. Every payment an operator proves is a real, confirmed
///      and tagged payment, so whether a proof counts is decided by the portal alone.
contract PortalHandler is CommonBase, StdUtils, BitcoinBlocks {
    bytes internal constant USER_SCRIPT = hex"0014aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    StubPortal internal immutable PORTAL;
    StubHeaderSource internal immutable HEADERS;
    StubBridgedToken internal immutable TOKEN;
    address internal immutable USER;
    address internal immutable RELAYER;
    address[] internal operators;
    bytes32[] internal deposits;
    /// @dev The height of the next block the relayer vouches for, above every block of the setup.
    uint32 internal height = 1000;

    /// @notice The payments the portal counted, the deposits it let an operator claim, and the
    ///         payments it counted for an operator other than the one that made them.
    uint256 public paidCount;
    uint256 public claimCount;
    uint256 public paidForAnother;

    constructor(
        StubPortal portal,
        StubHeaderSource headers,
        address user,
        address relayer,
        address[] memory operators_,
        bytes32[] memory deposits_
    ) {
        PORTAL = portal;
        HEADERS = headers;
        TOKEN = portal.TOKEN();
        USER = user;
        RELAYER = relayer;
        operators = operators_;
        deposits = deposits_;
    }

    function requestWithdrawal(uint256 feeSeed) external {
        uint256 unit = PORTAL.DEPOSIT_UNIT();
        if (TOKEN.balanceOf(USER) < unit) return;
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 fee = uint64(_bound(feeSeed, 0, unit - PORTAL.DUST_LIMIT()));
        vm.prank(USER);
        PORTAL.requestWithdrawal(USER_SCRIPT, fee);
    }

    function cancelWithdrawal(uint256 idSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any) return;
        vm.prank(USER);
        try PORTAL.cancelWithdrawal(id) {} catch {}
    }

    function reserve(uint256 idSeed, uint256 operatorSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any) return;
        vm.prank(_operator(operatorSeed));
        try PORTAL.reserve(id) {} catch {}
    }

    /// @dev Operator `payerSeed` pays the withdrawal, and operator `proverSeed` proves that
    ///      payment, which is most often another operator's.
    function provePayment(uint256 idSeed, uint256 payerSeed, uint256 proverSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any) return;
        StubPortal.Withdrawal memory w = PORTAL.withdrawal(id);
        uint16 payer = _operatorIndex(payerSeed);
        uint16 prover = _operatorIndex(proverSeed);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 amount = uint64(PORTAL.DEPOSIT_UNIT() - w.fee);
        bytes32 tag = PORTAL.withdrawalTag(id, payer);
        bytes memory payment = _payment(w.script, amount, tag, keccak256(abi.encode(id, height)));
        StubPortal.Inclusion memory inclusion = _confirm(_paymentTxid(payment));
        vm.prank(operators[prover]);
        try PORTAL.provePayment(id, payment, inclusion) {
            paidCount++;
            if (payer != prover) paidForAnother++;
        } catch {}
    }

    function claimDeposit(uint256 idSeed, uint256 operatorSeed, uint256 depositSeed) external {
        (bool any, uint256 id) = _withdrawal(idSeed);
        if (!any) return;
        bytes32 deposit = deposits[_bound(depositSeed, 0, deposits.length - 1)];
        vm.prank(_operator(operatorSeed));
        try PORTAL.claimDeposit(id, deposit) {
            claimCount++;
        } catch {}
    }

    /// @dev Lets up to two reservation times pass, so reservations both hold and run out.
    function wait(uint256 secondsSeed) external {
        vm.warp(vm.getBlockTimestamp() + _bound(secondsSeed, 1, 2 * PORTAL.RESERVATION_TIME()));
    }

    function _withdrawal(uint256 seed) internal view returns (bool any, uint256 id) {
        uint256 count = PORTAL.withdrawalCount();
        if (count == 0) return (false, 0);
        return (true, _bound(seed, 0, count - 1));
    }

    function _operator(uint256 seed) internal view returns (address) {
        return operators[_operatorIndex(seed)];
    }

    function _operatorIndex(uint256 seed) internal view returns (uint16) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(_bound(seed, 0, operators.length - 1));
    }

    /// @dev Puts `txid` in a new block, buries that block under one more, and returns where the
    ///      transaction is.
    function _confirm(bytes32 txid) internal returns (StubPortal.Inclusion memory inclusion) {
        (bytes32 root, bytes32[] memory proof) = _tree(_blockWith(txid, 1, 3), 1);
        bytes memory header = _header(root, height);
        vm.prank(RELAYER);
        HEADERS.vouch(header, height);
        inclusion = StubPortal.Inclusion({blockHash: _blockHash(header), index: 1, proof: proof});
        height++;
        vm.prank(RELAYER);
        HEADERS.vouch(_header(keccak256(abi.encode("an empty block", height)), height), height);
        height++;
    }
}

/// @dev The portal's accounting holds after any sequence of withdrawal calls.
contract StubPortalInvariantTest is CeremonyFixture, BitcoinBlocks {
    address internal constant RELAYER = address(0x4E1A7);
    uint256 internal constant MIN_CONFIRMATIONS = 2;
    uint64 internal constant RESERVATION_TIME = 1 hours;
    uint256 internal constant MINTED = 2;

    StubHeaderSource internal headers;
    StubPortal internal portal;
    StubBridgedToken internal token;
    PortalHandler internal handler;
    address internal user;
    bytes32[] internal deposits;

    function setUp() public {
        _deploy();
        headers = new StubHeaderSource(RELAYER);
        address[] memory operators = new address[](3);
        operators[0] = address(0x0A10);
        operators[1] = address(0x0A11);
        operators[2] = address(0x0A12);
        portal = new StubPortal(ceremony, headers, MIN_CONFIRMATIONS, operators, RESERVATION_TIME);
        token = portal.TOKEN();
        user = address(uint160(uint256(claim)));

        _queue(0);
        _queue(1);
        _openFirstEpoch();
        _submitFinal("batch");
        for (uint256 i = 0; i < MINTED; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            deposits.push(_mintDeposit(i, uint32(100 + 2 * i)));
        }
        assertEq(token.balanceOf(user), MINTED * portal.DEPOSIT_UNIT());

        handler = new PortalHandler(portal, headers, user, RELAYER, operators, deposits);
        targetContract(address(handler));
    }

    /// @dev Mints fixture request `id`, signed in epoch 1, from a block at height `at`.
    function _mintDeposit(uint256 id, uint32 at) internal returns (bytes32 txid) {
        txid = transactions.depositTransactionId(_outputKey("batch"), id, claim, _request(id));
        (bytes32 root, bytes32[] memory proof) = _tree(_blockWith(txid, 0, 2), 0);
        bytes memory header = _header(root, at);
        vm.prank(RELAYER);
        headers.vouch(header, at);
        vm.prank(RELAYER);
        headers.vouch(_header(keccak256(abi.encode("an empty block", at)), at + 1), at + 1);
        portal.mint(
            StubPortal.Deposit({id: id, epoch: 1, depositor: address(this), claim: claim, request: _request(id)}),
            _itemsOf("batch", id),
            StubPortal.Inclusion({blockHash: _blockHash(header), index: 0, proof: proof})
        );
    }

    /// @dev The withdrawals that are open and paid, and those whose operator has claimed a deposit.
    function _tally() internal view returns (uint256 open, uint256 paid, uint256 claimed) {
        uint256 count = portal.withdrawalCount();
        for (uint256 id = 0; id < count; id++) {
            StubPortal.Withdrawal memory w = portal.withdrawal(id);
            if (w.status == StubPortal.Status.Open) open++;
            else if (w.status == StubPortal.Status.Paid) paid++;
            if (w.claimed) claimed++;
        }
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 40
    function invariant_everyTokenIsTheUsersOrLockedForAnOpenWithdrawal() public view {
        (uint256 open, uint256 paid,) = _tally();
        uint256 unit = portal.DEPOSIT_UNIT();
        assertEq(token.balanceOf(address(portal)), open * unit);
        assertEq(token.totalSupply(), (MINTED - paid) * unit);
        assertEq(token.balanceOf(user) + token.balanceOf(address(portal)), token.totalSupply());
        assertEq(paid, handler.paidCount());
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 40
    function invariant_eachClaimedDepositBacksOnePaymentByTheSameOperator() public view {
        uint256 claimedDeposits;
        for (uint256 i = 0; i < deposits.length; i++) {
            (bool claimedOne, uint16 operator, uint256 withdrawalId) = portal.claimOf(deposits[i]);
            if (!claimedOne) continue;
            claimedDeposits++;
            StubPortal.Withdrawal memory w = portal.withdrawal(withdrawalId);
            assertEq(uint8(w.status), uint8(StubPortal.Status.Paid));
            assertTrue(w.claimed);
            assertEq(w.reservedBy, operator);
        }
        (,, uint256 claimedWithdrawals) = _tally();
        assertEq(claimedDeposits, claimedWithdrawals);
        assertEq(claimedDeposits, handler.claimCount());
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 40
    function invariant_noWithdrawalIsPaidByAnOperatorThatLetItLapse() public view {
        uint256 count = portal.withdrawalCount();
        for (uint256 id = 0; id < count; id++) {
            StubPortal.Withdrawal memory w = portal.withdrawal(id);
            if (w.status != StubPortal.Status.Paid) continue;
            assertEq(w.blocked & (uint256(1) << w.reservedBy), 0);
        }
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 40
    function invariant_aPaymentCountsOnlyForTheOperatorThatMadeIt() public view {
        assertEq(handler.paidForAnother(), 0);
    }
}
