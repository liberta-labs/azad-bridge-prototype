// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {StubHeaderSource} from "../../src/StubHeaderSource.sol";
import {StubPortal} from "../../src/StubPortal.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {BitcoinTxLib} from "../../src/libraries/BitcoinTxLib.sol";
import {BitcoinBlocks} from "../utils/BitcoinBlocks.sol";
import {CeremonyFixture} from "../utils/CeremonyFixture.sol";

/// @dev The committee's signatures come from the ceremony fixtures. The Bitcoin blocks are built
///      here, around the deposit transaction ID the transaction set derives.
contract StubPortalTest is CeremonyFixture, BitcoinBlocks {
    StubHeaderSource internal headers;
    StubPortal internal portal;
    StubBridgedToken internal token;

    address internal constant RELAYER = address(0x4E1A7);
    address internal constant STRANGER = address(0x57A4);
    address internal constant OPERATOR_0 = address(0x0A10);
    address internal constant OPERATOR_1 = address(0x0A11);
    address internal constant OPERATOR_2 = address(0x0A12);
    uint256 internal constant MIN_CONFIRMATIONS = 2;
    uint256 internal constant DEPOSIT_UNIT = 1_000_000;
    uint64 internal constant RESERVATION_TIME = 1 hours;
    uint64 internal constant FEE = 2_000;
    /// @dev The user's Bitcoin script: a SegWit version 0 key hash.
    bytes internal constant USER_SCRIPT = hex"0014aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    /// @dev The committee's final signatures for each request the last signed batch held, as a
    ///      minter picks them out of the ceremony's log. Kept here so a mint can follow
    ///      `vm.expectRevert` with no other call in between.
    mapping(uint256 id => bytes) internal signatures;

    function setUp() public {
        _deploy();
        headers = new StubHeaderSource(RELAYER);
        portal = new StubPortal(ceremony, headers, MIN_CONFIRMATIONS, _operators(), RESERVATION_TIME);
        token = portal.TOKEN();
    }

    function _operators() internal pure returns (address[] memory operators) {
        operators = new address[](3);
        operators[0] = OPERATOR_0;
        operators[1] = OPERATOR_1;
        operators[2] = OPERATOR_2;
    }

    // -------------------- Helpers --------------------

    function _recipient() internal view returns (address) {
        return address(uint160(uint256(claim)));
    }

    /// @dev Queues the first two fixture requests and signs for them off-chain in epoch 1.
    function _signBatch() internal {
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        _complete("batch");
    }

    /// @dev Posts the final signatures of `round`, which signs for requests 0 and 1, and keeps
    ///      each request's signatures for its mint.
    function _complete(string memory round) internal {
        _submitFinal(round);
        signatures[0] = _itemsOf(round, 0);
        signatures[1] = _itemsOf(round, 1);
    }

    function _deposit(uint256 id, uint64 epoch) internal view returns (StubPortal.Deposit memory) {
        return StubPortal.Deposit({id: id, epoch: epoch, depositor: address(this), claim: claim, request: _request(id)});
    }

    function _txid(string memory round, uint256 id) internal view returns (bytes32) {
        return transactions.depositTransactionId(_outputKey(round), id, claim, _request(id));
    }

    function _vouch(bytes memory header, uint64 height) internal returns (bytes32) {
        vm.prank(RELAYER);
        headers.vouch(header, height);
        return _blockHash(header);
    }

    /// @dev Puts `txid` in a block of five transactions at `height`, which the relayer vouches for.
    function _include(bytes32 txid, uint32 height) internal returns (StubPortal.Inclusion memory inclusion) {
        bytes32[] memory txids = _blockWith(txid, 3, 5);
        (bytes32 root, bytes32[] memory proof) = _tree(txids, 3);
        inclusion = StubPortal.Inclusion({blockHash: _vouch(_header(root, height), height), index: 3, proof: proof});
    }

    /// @dev Adds an empty block on top, which gives the block below it one more confirmation.
    function _bury(uint32 height) internal {
        _vouch(_header(keccak256(abi.encode("an empty block", height)), height), height);
    }

    // -------------------- Construction --------------------

    function test_constructor_deploysATokenOnlyThePortalMints() public {
        assertEq(address(portal.CEREMONY()), address(ceremony));
        assertEq(address(portal.TRANSACTIONS()), address(transactions));
        assertEq(portal.DEPOSIT_UNIT(), DEPOSIT_UNIT);
        assertEq(portal.RESERVATION_TIME(), RESERVATION_TIME);
        assertEq(portal.operatorCount(), 3);
        assertEq(portal.operatorAddress(1), OPERATOR_1);
        assertEq(token.PORTAL(), address(portal));
        assertEq(token.decimals(), 8);
        assertEq(token.totalSupply(), 0);

        vm.expectRevert(abi.encodeWithSelector(StubBridgedToken.StubBridgedToken__NotPortal.selector, address(this)));
        token.mint(address(this), 1);
        vm.expectRevert(abi.encodeWithSelector(StubBridgedToken.StubBridgedToken__NotPortal.selector, address(this)));
        token.lock(_recipient(), 1);
    }

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(uint256 minConfirmations, address[] memory operators, uint64 reservationTime) external {
        new StubPortal(ceremony, headers, minConfirmations, operators, reservationTime);
    }

    function test_constructor_rejectsBadSettings() public {
        address[] memory operators = _operators();
        vm.expectRevert(StubPortal.StubPortal__InvalidParams.selector);
        this.build(0, operators, RESERVATION_TIME);
        vm.expectRevert(StubPortal.StubPortal__InvalidParams.selector);
        this.build(MIN_CONFIRMATIONS, operators, 0);
        // One address for each operator of the transaction set, and no repeats.
        address[] memory two = new address[](2);
        two[0] = OPERATOR_0;
        two[1] = OPERATOR_1;
        vm.expectRevert(StubPortal.StubPortal__InvalidParams.selector);
        this.build(MIN_CONFIRMATIONS, two, RESERVATION_TIME);
        operators[2] = OPERATOR_0;
        vm.expectRevert(StubPortal.StubPortal__InvalidParams.selector);
        this.build(MIN_CONFIRMATIONS, operators, RESERVATION_TIME);
    }

    // -------------------- Mint --------------------

    function test_mint_paysOneDepositUnitToTheRecipientTheRequestNames() public {
        _signBatch();
        bytes32 txid = _txid("batch", 0);
        StubPortal.Inclusion memory inclusion = _include(txid, 100);
        _bury(101);

        // Anyone can send the proof. The token goes to the request's recipient all the same.
        vm.expectEmit(address(portal));
        emit StubPortal.Minted(0, txid, _recipient(), DEPOSIT_UNIT);
        vm.prank(STRANGER);
        assertEq(portal.mint(_deposit(0, 1), signatures[0], inclusion), txid);

        assertEq(token.balanceOf(_recipient()), DEPOSIT_UNIT);
        assertEq(token.balanceOf(STRANGER), 0);
        assertEq(token.totalSupply(), DEPOSIT_UNIT);
        assertTrue(portal.minted(txid));

        // The second request of the batch is another deposit, and mints on its own.
        bytes32 second = _txid("batch", 1);
        assertNotEq(second, txid);
        StubPortal.Inclusion memory other = _include(second, 102);
        _bury(103);
        portal.mint(_deposit(1, 1), signatures[1], other);
        assertEq(token.balanceOf(_recipient()), 2 * DEPOSIT_UNIT);
    }

    function test_mint_waitsForEnoughConfirmations() public {
        _signBatch();
        StubPortal.Inclusion memory inclusion = _include(_txid("batch", 0), 100);
        vm.expectRevert(
            abi.encodeWithSelector(StubPortal.StubPortal__TooFewConfirmations.selector, 1, MIN_CONFIRMATIONS)
        );
        portal.mint(_deposit(0, 1), signatures[0], inclusion);

        _bury(101);
        portal.mint(_deposit(0, 1), signatures[0], inclusion);
        assertEq(token.balanceOf(_recipient()), DEPOSIT_UNIT);
    }

    function test_mint_happensOncePerDeposit() public {
        _signBatch();
        bytes32 txid = _txid("batch", 0);
        StubPortal.Inclusion memory inclusion = _include(txid, 100);
        _bury(101);
        portal.mint(_deposit(0, 1), signatures[0], inclusion);

        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__AlreadyMinted.selector, txid));
        portal.mint(_deposit(0, 1), signatures[0], inclusion);
        assertEq(token.totalSupply(), DEPOSIT_UNIT);
    }

    function test_mint_rejectsARequestTheCeremonyDoesNotHold() public {
        _signBatch();
        StubPortal.Inclusion memory inclusion = _include(_txid("batch", 0), 100);
        _bury(101);

        StubPortal.Deposit memory deposit = _deposit(0, 1);
        deposit.depositor = STRANGER;
        vm.expectRevert(StubPortal.StubPortal__WrongRequest.selector);
        portal.mint(deposit, signatures[0], inclusion);

        // Another recipient is another request, which nobody queued.
        deposit = _deposit(0, 1);
        deposit.claim = bytes32(uint256(uint160(STRANGER)));
        vm.expectRevert(StubPortal.StubPortal__WrongRequest.selector);
        portal.mint(deposit, signatures[0], inclusion);

        deposit = _deposit(0, 1);
        deposit.request = _request(1);
        vm.expectRevert(StubPortal.StubPortal__WrongRequest.selector);
        portal.mint(deposit, signatures[0], inclusion);
        assertEq(token.totalSupply(), 0);
    }

    function test_mint_needsACommitteeToHaveSignedForTheRequest() public {
        _queue(0);
        _queue(1);
        _queue(2);
        _openFirstEpoch();
        // Nothing is signed yet, so there is no committee key.
        StubPortal.Inclusion memory unsigned = _include(keccak256("any transaction"), 100);
        _bury(101);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 1));
        portal.mint(_deposit(0, 1), signatures[0], unsigned);

        // The committee's key is stored and its signatures exist, but the epoch has not
        // completed, so the batch can still go to another committee.
        _aggregateKey("batch");
        signatures[0] = _itemsOf("batch", 0);
        StubPortal.Inclusion memory early = _include(_txid("batch", 0), 102);
        _bury(103);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 1));
        portal.mint(_deposit(0, 1), signatures[0], early);

        _complete("batch");
        StubPortal.Inclusion memory inclusion = _include(_txid("batch", 0), 104);
        _bury(105);
        // Epoch 2 did not sign for it.
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 2));
        portal.mint(_deposit(0, 2), signatures[0], inclusion);
        // The third request was past the batch cap, so epoch 1 did not sign for it.
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotSigned.selector, 2, 1));
        portal.mint(_deposit(2, 1), signatures[2], inclusion);

        portal.mint(_deposit(0, 1), signatures[0], inclusion);
        assertEq(token.totalSupply(), DEPOSIT_UNIT);
    }

    function test_mint_checksTheCommitteesSignatureForEachMessage() public {
        _signBatch();
        StubPortal.Inclusion memory inclusion = _include(_txid("batch", 0), 100);
        _bury(101);
        bytes memory good = signatures[0];
        bytes memory notSigned = abi.encodeWithSelector(StubPortal.StubPortal__NotSigned.selector, 0, 1);

        // The committee's signatures for the other request of the batch.
        vm.expectRevert(notSigned);
        portal.mint(_deposit(0, 1), signatures[1], inclusion);

        // The right signatures in another order: two of them swapped.
        bytes memory moved = bytes.concat(good);
        for (uint256 i = 0; i < 128; i++) {
            (moved[i], moved[128 + i]) = (moved[128 + i], moved[i]);
        }
        signatures[0] = moved;
        vm.expectRevert(notSigned);
        portal.mint(_deposit(0, 1), signatures[0], inclusion);

        // One signature short, and none at all.
        signatures[0] = _slice(good, 0, good.length - 128);
        vm.expectRevert(notSigned);
        portal.mint(_deposit(0, 1), signatures[0], inclusion);
        signatures[0] = "";
        vm.expectRevert(notSigned);
        portal.mint(_deposit(0, 1), signatures[0], inclusion);

        // The right messages, with one signature that does not verify.
        bytes memory forged = bytes.concat(good);
        forged[5 * 128 + 70] ^= 0x01;
        signatures[0] = forged;
        vm.expectRevert(notSigned);
        portal.mint(_deposit(0, 1), signatures[0], inclusion);
        assertEq(token.totalSupply(), 0);

        signatures[0] = good;
        portal.mint(_deposit(0, 1), signatures[0], inclusion);
        assertEq(token.totalSupply(), DEPOSIT_UNIT);
    }

    function test_mint_rejectsABlockWithoutTheDeposit() public {
        _signBatch();
        bytes32 txid = _txid("batch", 0);
        // A block that holds another request's deposit, and the right block at the wrong position.
        StubPortal.Inclusion memory other = _include(_txid("batch", 1), 100);
        StubPortal.Inclusion memory right = _include(txid, 101);
        _bury(102);

        vm.expectRevert(StubPortal.StubPortal__NotInBlock.selector);
        portal.mint(_deposit(0, 1), signatures[0], other);

        right.index = 2;
        vm.expectRevert(StubPortal.StubPortal__NotInBlock.selector);
        portal.mint(_deposit(0, 1), signatures[0], right);

        right.index = 3;
        right.proof[0] ^= bytes32(uint256(1));
        vm.expectRevert(StubPortal.StubPortal__NotInBlock.selector);
        portal.mint(_deposit(0, 1), signatures[0], right);
        assertEq(token.totalSupply(), 0);
    }

    function test_mint_rejectsABlockTheChainDropped() public {
        _signBatch();
        StubPortal.Inclusion memory inclusion = _include(_txid("batch", 0), 100);
        _bury(101);
        // The relayer reports another block at the deposit's height, and one on top of it.
        _vouch(_header(keccak256("another block"), 7), 100);
        _vouch(_header(keccak256("its child"), 8), 101);

        vm.expectRevert(
            abi.encodeWithSelector(StubPortal.StubPortal__TooFewConfirmations.selector, 0, MIN_CONFIRMATIONS)
        );
        portal.mint(_deposit(0, 1), signatures[0], inclusion);
        assertEq(token.totalSupply(), 0);
    }

    /// @dev Epoch 1 fails and its batch is signed by the committee of epoch 2, under another key.
    ///      The deposit that confirms is the one to that committee's address.
    function test_mint_followsABatchCarriedOverFromAFailedEpoch() public {
        _queue(0);
        _queue(1);
        _openFirstEpoch();
        // Nobody posts a nonce, so the epoch fails at its first nonce deadline.
        _passDeadline();
        _passDeadline();
        _openNextEpoch();
        _complete("carriedBatch");

        bytes32 txid = _txid("carriedBatch", 0);
        assertNotEq(txid, _txid("batch", 0));
        StubPortal.Inclusion memory inclusion = _include(txid, 100);
        _bury(101);

        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 1));
        portal.mint(_deposit(0, 1), signatures[0], inclusion);

        assertEq(portal.mint(_deposit(0, 2), signatures[0], inclusion), txid);
        assertEq(token.balanceOf(_recipient()), DEPOSIT_UNIT);
    }

    function test_mint_rejectsAnotherEpochThatCompleted() public {
        _signBatch();
        // Epoch 2 completes too, with a heartbeat under a key of its own.
        _openNextEpoch();
        _submitFinal("secondHeartbeat");
        StubPortal.Inclusion memory inclusion = _include(_txid("batch", 0), 100);
        _bury(101);

        // Epoch 2 completed, but the request was not in its batch.
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotSigned.selector, 0, 2));
        portal.mint(_deposit(0, 2), signatures[0], inclusion);
        portal.mint(_deposit(0, 1), signatures[0], inclusion);
        assertEq(token.balanceOf(_recipient()), DEPOSIT_UNIT);
    }

    // -------------------- Withdrawal helpers --------------------

    /// @dev Mints the first fixture deposit, whose recipient then holds one deposit unit.
    function _mintOne() internal returns (bytes32 txid) {
        _signBatch();
        txid = _txid("batch", 0);
        StubPortal.Inclusion memory inclusion = _include(txid, 100);
        _bury(101);
        portal.mint(_deposit(0, 1), signatures[0], inclusion);
    }

    function _requestWithdrawal() internal returns (uint256 id) {
        vm.prank(_recipient());
        id = portal.requestWithdrawal(USER_SCRIPT, FEE);
    }

    function _reserve(address operator, uint256 id) internal {
        vm.prank(operator);
        portal.reserve(id);
    }

    /// @dev Puts a payment in a block and buries it under one more.
    function _confirm(bytes memory payment, uint32 height) internal returns (StubPortal.Inclusion memory inclusion) {
        inclusion = _include(_paymentTxid(payment), height);
        _bury(height + 1);
    }

    /// @dev The honest payment of withdrawal `id` by `operator`: one unit less the fee, tagged.
    function _paid(uint256 id, uint16 operator, uint32 height)
        internal
        returns (bytes memory payment, StubPortal.Inclusion memory)
    {
        bytes32 tag = portal.withdrawalTag(id, operator);
        // forge-lint: disable-next-line(unsafe-typecast)
        payment = _payment(USER_SCRIPT, uint64(DEPOSIT_UNIT) - FEE, tag, keccak256(abi.encode(id, operator)));
        return (payment, _confirm(payment, height));
    }

    // -------------------- Withdrawal requests --------------------

    function test_requestWithdrawal_locksOneUnit() public {
        _mintOne();
        vm.expectEmit(address(portal));
        emit StubPortal.WithdrawalRequested(0, _recipient(), USER_SCRIPT, FEE);
        uint256 id = _requestWithdrawal();
        assertEq(id, 0);
        assertEq(token.balanceOf(_recipient()), 0);
        assertEq(token.balanceOf(address(portal)), DEPOSIT_UNIT);
        StubPortal.Withdrawal memory w = portal.withdrawal(id);
        assertEq(w.owner, _recipient());
        assertEq(w.fee, FEE);
        assertEq(uint8(w.status), uint8(StubPortal.Status.Open));
        assertEq(w.script, USER_SCRIPT);
        assertEq(w.reservedUntil, 0);
    }

    function test_requestWithdrawal_rejectsABadScriptATooHighFeeOrTooFewTokens() public {
        _mintOne();
        vm.startPrank(_recipient());
        vm.expectRevert(StubPortal.StubPortal__BadScript.selector);
        portal.requestWithdrawal(hex"6a0401020304", FEE);
        // The payment must still be an output nodes relay: at least 546 satoshis.
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__FeeTooHigh.selector, 999_455));
        portal.requestWithdrawal(USER_SCRIPT, 999_455);
        portal.requestWithdrawal(USER_SCRIPT, 999_454);
        // The one unit is locked now.
        vm.expectRevert();
        portal.requestWithdrawal(USER_SCRIPT, FEE);
        vm.stopPrank();
    }

    function test_requestWithdrawal_acceptsEveryStandardScript() public {
        _mintOne();
        bytes[5] memory scripts = [
            bytes(hex"76a914bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb88ac"),
            bytes(hex"a914cccccccccccccccccccccccccccccccccccccccc87"),
            bytes(hex"0014dddddddddddddddddddddddddddddddddddddddd"),
            bytes(hex"0020eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"),
            bytes(hex"5120ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff")
        ];
        for (uint256 i = 0; i < scripts.length; i++) {
            vm.prank(_recipient());
            uint256 id = portal.requestWithdrawal(scripts[i], FEE);
            vm.prank(_recipient());
            portal.cancelWithdrawal(id);
        }
    }

    // -------------------- Cancelling --------------------

    function test_cancelWithdrawal_returnsTheTokensWhenNotReserved() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotOwner.selector, id));
        portal.cancelWithdrawal(id);

        vm.expectEmit(address(portal));
        emit StubPortal.WithdrawalCancelled(id);
        vm.prank(_recipient());
        portal.cancelWithdrawal(id);
        assertEq(token.balanceOf(_recipient()), DEPOSIT_UNIT);
        assertEq(uint8(portal.withdrawal(id).status), uint8(StubPortal.Status.Cancelled));

        // A cancelled request can be neither cancelled again nor reserved.
        vm.prank(_recipient());
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotOpen.selector, id));
        portal.cancelWithdrawal(id);
        vm.prank(OPERATOR_0);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotOpen.selector, id));
        portal.reserve(id);
    }

    function test_cancelWithdrawal_waitsWhileAReservationHolds() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        _reserve(OPERATOR_0, id);
        uint64 until = uint64(vm.getBlockTimestamp()) + RESERVATION_TIME;

        vm.prank(_recipient());
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__Reserved.selector, id, until));
        portal.cancelWithdrawal(id);

        vm.warp(until);
        vm.prank(_recipient());
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__Reserved.selector, id, until));
        portal.cancelWithdrawal(id);

        vm.warp(until + 1);
        vm.prank(_recipient());
        portal.cancelWithdrawal(id);
        assertEq(token.balanceOf(_recipient()), DEPOSIT_UNIT);
    }

    // -------------------- Reservations --------------------

    function test_reserve_givesTheFirstOperatorTheReservationTime() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotOperator.selector, STRANGER));
        portal.reserve(id);

        uint64 until = uint64(vm.getBlockTimestamp()) + RESERVATION_TIME;
        vm.expectEmit(address(portal));
        emit StubPortal.WithdrawalReserved(id, 1, until);
        _reserve(OPERATOR_1, id);
        assertEq(portal.withdrawal(id).reservedBy, 1);
        assertEq(portal.withdrawal(id).reservedUntil, until);

        vm.prank(OPERATOR_2);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__Reserved.selector, id, until));
        portal.reserve(id);
    }

    function test_reserve_blocksAnOperatorThatLetItRunOut() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        _reserve(OPERATOR_0, id);
        vm.warp(vm.getBlockTimestamp() + RESERVATION_TIME + 1);

        // The operator that let it run out cannot take it again, even straight away.
        vm.prank(OPERATOR_0);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__Blocked.selector, id, 0));
        portal.reserve(id);

        // The next reservation records the block, and logs it.
        vm.expectEmit(address(portal));
        emit StubPortal.OperatorBlocked(id, 0);
        vm.expectEmit(address(portal));
        emit StubPortal.WithdrawalReserved(id, 1, uint64(vm.getBlockTimestamp()) + RESERVATION_TIME);
        _reserve(OPERATOR_1, id);
        vm.warp(vm.getBlockTimestamp() + RESERVATION_TIME + 1);
        vm.prank(OPERATOR_0);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__Blocked.selector, id, 0));
        portal.reserve(id);
        vm.prank(OPERATOR_1);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__Blocked.selector, id, 1));
        portal.reserve(id);

        vm.expectEmit(address(portal));
        emit StubPortal.OperatorBlocked(id, 1);
        _reserve(OPERATOR_2, id);
        assertEq(portal.withdrawal(id).blocked, 3);
    }

    // -------------------- Proof of payment --------------------

    function test_provePayment_burnsTheTokens() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        _reserve(OPERATOR_2, id);
        (bytes memory payment, StubPortal.Inclusion memory inclusion) = _paid(id, 2, 200);

        vm.expectEmit(address(portal));
        emit StubPortal.WithdrawalPaid(id, 2, _paymentTxid(payment));
        vm.prank(OPERATOR_2);
        portal.provePayment(id, payment, inclusion);
        assertEq(uint8(portal.withdrawal(id).status), uint8(StubPortal.Status.Paid));
        assertTrue(portal.paymentUsed(_paymentTxid(payment)));
        assertEq(token.totalSupply(), 0);
        assertEq(token.balanceOf(address(portal)), 0);

        // Paid is final: the user cannot cancel.
        vm.prank(_recipient());
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotOpen.selector, id));
        portal.cancelWithdrawal(id);
    }

    function test_provePayment_onlyByTheOperatorHoldingTheReservation() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        (bytes memory payment, StubPortal.Inclusion memory inclusion) = _paid(id, 1, 200);

        vm.prank(OPERATOR_0);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotReservedByCaller.selector, id));
        portal.provePayment(id, payment, inclusion);

        _reserve(OPERATOR_1, id);
        vm.prank(OPERATOR_0);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotReservedByCaller.selector, id));
        portal.provePayment(id, payment, inclusion);

        // A proof after the reservation ran out does not count.
        vm.warp(vm.getBlockTimestamp() + RESERVATION_TIME + 1);
        vm.prank(OPERATOR_1);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotReservedByCaller.selector, id));
        portal.provePayment(id, payment, inclusion);
    }

    function test_provePayment_countsAPaymentOnlyForTheOperatorThatMadeIt() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        _reserve(OPERATOR_0, id);
        (bytes memory late, StubPortal.Inclusion memory lateInclusion) = _paid(id, 0, 200);
        vm.warp(vm.getBlockTimestamp() + RESERVATION_TIME + 1);

        // Operator 0 paid but proved too late. The next operator to reserve cannot pass that
        // payment off as its own.
        _reserve(OPERATOR_1, id);
        vm.prank(OPERATOR_1);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__PaymentMissing.selector, id));
        portal.provePayment(id, late, lateInclusion);

        (bytes memory own, StubPortal.Inclusion memory ownInclusion) = _paid(id, 1, 202);
        vm.prank(OPERATOR_1);
        portal.provePayment(id, own, ownInclusion);
        assertEq(uint8(portal.withdrawal(id).status), uint8(StubPortal.Status.Paid));
        assertFalse(portal.paymentUsed(_paymentTxid(late)));
    }

    function test_provePayment_needsTheFullAmountAndTheTag() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        _reserve(OPERATOR_0, id);
        bytes32 tag = portal.withdrawalTag(id, 0);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 amount = uint64(DEPOSIT_UNIT) - FEE;

        bytes memory short = _payment(USER_SCRIPT, amount - 1, tag, "short");
        bytes memory elsewhere = _payment(hex"0014bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", amount, tag, "elsewhere");
        bytes memory untagged = _payment(USER_SCRIPT, amount, portal.withdrawalTag(id + 1, 0), "untagged");
        bytes memory otherOperator = _payment(USER_SCRIPT, amount, portal.withdrawalTag(id, 1), "other operator");
        bytes[4] memory wrong = [short, elsewhere, untagged, otherOperator];
        for (uint256 i = 0; i < wrong.length; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            StubPortal.Inclusion memory inclusion = _confirm(wrong[i], uint32(300 + 2 * i));
            vm.prank(OPERATOR_0);
            vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__PaymentMissing.selector, id));
            portal.provePayment(id, wrong[i], inclusion);
        }

        // Paying more than asked is fine.
        bytes memory generous = _payment(USER_SCRIPT, amount + 1, tag, "generous");
        StubPortal.Inclusion memory confirmed = _confirm(generous, 310);
        vm.prank(OPERATOR_0);
        portal.provePayment(id, generous, confirmed);
    }

    function test_provePayment_needsAConfirmedPaymentThatCountsOnce() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        _reserve(OPERATOR_0, id);
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes memory payment = _payment(USER_SCRIPT, uint64(DEPOSIT_UNIT) - FEE, portal.withdrawalTag(id, 0), "once");
        StubPortal.Inclusion memory inclusion = _include(_paymentTxid(payment), 400);

        vm.prank(OPERATOR_0);
        vm.expectRevert(
            abi.encodeWithSelector(StubPortal.StubPortal__TooFewConfirmations.selector, 1, MIN_CONFIRMATIONS)
        );
        portal.provePayment(id, payment, inclusion);

        _bury(401);
        StubPortal.Inclusion memory misplaced = inclusion;
        misplaced.index = 2;
        vm.prank(OPERATOR_0);
        vm.expectRevert(StubPortal.StubPortal__NotInBlock.selector);
        portal.provePayment(id, payment, misplaced);

        misplaced.index = 3;
        vm.prank(OPERATOR_0);
        portal.provePayment(id, payment, misplaced);

        vm.prank(OPERATOR_0);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotOpen.selector, id));
        portal.provePayment(id, payment, misplaced);
    }

    function test_provePayment_rejectsAPaymentAlreadyCounted() public {
        _signBatch();
        StubPortal.Inclusion memory first = _include(_txid("batch", 0), 100);
        StubPortal.Inclusion memory second = _include(_txid("batch", 1), 101);
        _bury(102);
        portal.mint(_deposit(0, 1), signatures[0], first);
        portal.mint(_deposit(1, 1), signatures[1], second);
        uint256 a = _requestWithdrawal();
        uint256 b = _requestWithdrawal();
        _reserve(OPERATOR_0, a);
        _reserve(OPERATOR_0, b);
        (bytes memory payment, StubPortal.Inclusion memory inclusion) = _paid(a, 0, 200);
        vm.prank(OPERATOR_0);
        portal.provePayment(a, payment, inclusion);

        // A prank goes to the next call, even one to the SHA-256 precompile, so the expected
        // error is worked out before it.
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__PaymentUsed.selector, _paymentTxid(payment)));
        vm.prank(OPERATOR_0);
        portal.provePayment(b, payment, inclusion);
    }

    function test_provePayment_refusesAPaymentWithWitnessesOrTrailingBytes() public {
        _mintOne();
        uint256 id = _requestWithdrawal();
        _reserve(OPERATOR_0, id);
        bytes32 tag = portal.withdrawalTag(id, 0);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 amount = uint64(DEPOSIT_UNIT) - FEE;

        // The same payment with its witness: the marker and flag after the version, and one
        // 64-byte item for the input before the lock time.
        bytes memory withWitness = bytes.concat(
            abi.encodePacked(bytes7(0x02000000000101), keccak256("witness"), bytes10(0x0000000000ffffffff02)),
            abi.encodePacked(_le64(amount), bytes1(0x16), USER_SCRIPT, bytes11(0x0000000000000000226a20), tag),
            abi.encodePacked(
                bytes2(0x0140), keccak256("signature, first half"), keccak256("signature, second half"), bytes4(0)
            )
        );
        bytes memory trailing = abi.encodePacked(_payment(USER_SCRIPT, amount, tag, "trailing"), bytes1(0));
        bytes[2] memory malformed = [withWitness, trailing];
        for (uint256 i = 0; i < malformed.length; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            StubPortal.Inclusion memory inclusion = _confirm(malformed[i], uint32(500 + 2 * i));
            vm.prank(OPERATOR_0);
            vm.expectRevert(BitcoinTxLib.BitcoinTxLib__Malformed.selector);
            portal.provePayment(id, malformed[i], inclusion);
        }
    }

    // -------------------- Claiming a deposit --------------------

    function test_claimDeposit_recordsTheMatchOnce() public {
        bytes32 deposit = _mintOne();
        uint256 id = _requestWithdrawal();
        _reserve(OPERATOR_1, id);
        (bytes memory payment, StubPortal.Inclusion memory inclusion) = _paid(id, 1, 200);

        vm.prank(OPERATOR_1);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotPaidByCaller.selector, id));
        portal.claimDeposit(id, deposit);

        vm.prank(OPERATOR_1);
        portal.provePayment(id, payment, inclusion);

        vm.prank(OPERATOR_0);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__NotPaidByCaller.selector, id));
        portal.claimDeposit(id, deposit);
        vm.prank(OPERATOR_1);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__DepositNotMinted.selector, bytes32(uint256(1))));
        portal.claimDeposit(id, bytes32(uint256(1)));

        vm.expectEmit(address(portal));
        emit StubPortal.DepositClaimed(deposit, 1, id);
        vm.prank(OPERATOR_1);
        portal.claimDeposit(id, deposit);
        (bool claimed, uint16 operator, uint256 withdrawalId) = portal.claimOf(deposit);
        assertTrue(claimed);
        assertEq(operator, 1);
        assertEq(withdrawalId, id);
        assertTrue(portal.withdrawal(id).claimed);

        vm.prank(OPERATOR_1);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__AlreadyClaimed.selector, id));
        portal.claimDeposit(id, deposit);
    }

    function test_claimDeposit_takesEachDepositOnce() public {
        _signBatch();
        bytes32 deposit = _txid("batch", 0);
        StubPortal.Inclusion memory first = _include(deposit, 100);
        StubPortal.Inclusion memory second = _include(_txid("batch", 1), 101);
        _bury(102);
        portal.mint(_deposit(0, 1), signatures[0], first);
        portal.mint(_deposit(1, 1), signatures[1], second);
        uint256 a = _requestWithdrawal();
        uint256 b = _requestWithdrawal();
        _reserve(OPERATOR_0, a);
        _reserve(OPERATOR_1, b);
        (bytes memory paymentA, StubPortal.Inclusion memory inclusionA) = _paid(a, 0, 200);
        (bytes memory paymentB, StubPortal.Inclusion memory inclusionB) = _paid(b, 1, 202);
        vm.prank(OPERATOR_0);
        portal.provePayment(a, paymentA, inclusionA);
        vm.prank(OPERATOR_1);
        portal.provePayment(b, paymentB, inclusionB);

        vm.prank(OPERATOR_0);
        portal.claimDeposit(a, deposit);
        vm.prank(OPERATOR_1);
        vm.expectRevert(abi.encodeWithSelector(StubPortal.StubPortal__DepositClaimed.selector, deposit));
        portal.claimDeposit(b, deposit);
        // Worked out before the prank, since it calls the transaction set.
        bytes32 other = _txid("batch", 1);
        vm.prank(OPERATOR_1);
        portal.claimDeposit(b, other);
    }
}
