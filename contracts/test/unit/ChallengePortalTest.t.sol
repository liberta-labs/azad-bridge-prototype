// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {stdJson} from "forge-std/StdJson.sol";
import {AztecGate} from "../../src/AztecGate.sol";
import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {BitcoinMerkleLib} from "../../src/libraries/BitcoinMerkleLib.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {ChallengeFixture} from "../utils/ChallengeFixture.sol";

contract ChallengePortalTest is ChallengeFixture {
    using stdJson for string;

    uint256 internal constant UNIT = 5_000_000;

    function setUp() public {
        _deployAll();
    }

    function _matchTo(uint256 operator) internal {
        vm.startPrank(address(desk));
        portal.hold(_depositTxid(), operator, 5);
        portal.finalize(_depositTxid(), 5);
        vm.stopPrank();
    }

    function _failure(string memory end, uint256 challengeDepth, uint256 endDepth)
        internal
        returns (ChallengePortal.Failure memory f)
    {
        f.challenge = json.readBytes(".challenge");
        f.challengeAt = _confirm(_txid(f.challenge), challengeDepth);
        f.end = json.readBytes(end);
        f.endAt = _confirm(_txid(f.end), endDepth);
    }

    /// @dev Puts `first` and `second` together in a new block on the tip.
    function _confirmTogether(bytes32 first, bytes32 second)
        internal
        returns (ChallengePortal.Inclusion memory a, ChallengePortal.Inclusion memory b)
    {
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes memory header = _timedHeader(BitcoinMerkleLib.hashPair(first, second), uint32(vm.getBlockTimestamp()));
        height++;
        headers.vouch(header, height);
        a.blockHash = _blockHash(header);
        b.blockHash = a.blockHash;
        a.proof = new bytes32[](1);
        a.proof[0] = second;
        b.index = 1;
        b.proof = new bytes32[](1);
        b.proof[0] = first;
    }

    /// @dev Puts the claim of the operator at `place` on Bitcoin and shows it to the portal.
    function _showClaim(uint256 place) internal {
        ChallengePortal.Transactions memory t = _transactions();
        portal.showClaim(_depositTxid(), place, t, _confirm(t.claimTxids[place], MIN_CONFIRMATIONS));
    }

    function _stillOpen(uint256 until) internal returns (bytes memory) {
        return
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__FailuresStillOpen.selector, _depositTxid(), until);
    }

    // -------------------- Deployment --------------------

    function test_constructor_deploysTheTokenAndTheReserve() public view {
        assertEq(token.PORTAL(), address(portal));
        assertEq(address(portal.RESERVE().TOKEN()), address(token));
        assertEq(portal.RESERVE().PORTAL(), address(portal));
        assertEq(portal.DEPOSIT_UNIT(), UNIT);
        assertEq(portal.operatorOf(_account(2)), 2);
    }

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(ChallengePortal.Settings memory s) external {
        new ChallengePortal(s);
    }

    /// @dev A deposit mints on its epoch's records, so they have to last as long as it may. Between the
    ///      end of an epoch and the opening that takes its records' storage there are at least
    ///      RECORD_EPOCHS less one whole mining periods.
    function test_constructor_needsRecordsThatLastTheMintWindow() public {
        ChallengePortal.Settings memory s = ChallengePortal.Settings({
            ceremony: ICeremony(address(ceremony)),
            headers: headers,
            desk: address(desk),
            minConfirmations: MIN_CONFIRMATIONS,
            failureConfirmations: FAILURE_CONFIRMATIONS,
            mintWindow: MINT_WINDOW,
            checkWindow: CHECK_WINDOW,
            share: SHARE,
            firstBonds: FIRST_BONDS,
            aztec: AztecGate(address(0))
        });
        uint256 period = uint256(ceremony.MIN_EPOCH_TIME()) + ceremony.REVEAL_WINDOW();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 enough = uint32(MINT_WINDOW / period + 1);
        ceremony.setRecordEpochs(enough);
        _nameTheNextPortal();
        this.build(s);
        ceremony.setRecordEpochs(enough - 1);
        _nameTheNextPortal();
        vm.expectRevert(ChallengePortal.ChallengePortal__InvalidSettings.selector);
        this.build(s);
    }

    /// @dev Gives the ceremony contract a transaction set whose bond holder is the contract this test
    ///      deploys after it, as a portal asks of its own.
    function _nameTheNextPortal() internal {
        ceremony.setTransactions(
            new ChallengeSet(_setSettings(vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1)))
        );
    }

    // -------------------- First bonds (STUB) --------------------

    function test_mintFirstBonds_givesAnAddressItsFirstBondsOnce() public {
        address operator = address(0x0b0b);
        assertEq(token.FIRST_BONDS(), FIRST_BONDS);
        vm.expectEmit(address(token));
        emit StubBridgedToken.FirstBondsMinted(operator, FIRST_BONDS);
        vm.prank(operator);
        token.mintFirstBonds();
        assertEq(token.balanceOf(operator), FIRST_BONDS);
        assertTrue(token.firstBondsTaken(operator));

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StubBridgedToken.StubBridgedToken__FirstBondsTaken.selector, operator));
        token.mintFirstBonds();
    }

    function test_mintFirstBonds_isOffWhenTheDeploymentSetsNoAmount() public {
        StubBridgedToken plain = new StubBridgedToken(address(this), 0);
        vm.expectRevert(StubBridgedToken.StubBridgedToken__NoFirstBonds.selector);
        plain.mintFirstBonds();
    }

    // -------------------- Epoch bond --------------------

    function test_postBond_takesABondFromWhoeverHasRegistered() public {
        address late = address(0x1a7e);
        vm.prank(late);
        token.mintFirstBonds();
        vm.startPrank(late);
        token.approve(address(portal), SHARE);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotOperator.selector, late));
        portal.postBond(1);

        // An operator that registers after the portal was deployed posts its bond like any other.
        set.register(
            json.readBytes32(".operators[0].key"),
            json.readBytes(".operators[0].script"),
            _hint(".operators[0].ticketHint")
        );
        vm.expectEmit(address(portal));
        emit ChallengePortal.BondPosted(3, SHARE);
        portal.postBond(1);
        vm.stopPrank();
        assertEq(portal.operatorOf(late), 3);
        assertEq(portal.bondOf(3), SHARE);
        assertEq(portal.freeShares(3), 1);
        assertEq(portal.lockedOf(3), 0);
    }

    /// @dev Shares come out in two steps. Retired while epoch 1 is being mined, they still back its
    ///      batch, which puts one of the ten behind its request, and the other nine are paid out once
    ///      it has opened.
    function test_withdrawBond_paysTheRetiredSharesNoDrawCountsAnyMore() public {
        _stockAndBonds(10);
        list.setMiningEpoch(EPOCH);
        address operator = _account(0);
        uint256 before = token.balanceOf(operator);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NothingDue.selector, 0));
        portal.withdrawBond();
        vm.expectEmit(address(portal));
        emit ChallengePortal.SharesRetired(0, 10);
        portal.retireShares(10);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NothingDue.selector, 0));
        portal.withdrawBond();
        vm.stopPrank();
        assertEq(portal.freeShares(0), 10);

        _openAndSign();
        list.setMiningEpoch(EPOCH + 1);
        assertEq(portal.lockedOf(0), SHARE);
        vm.expectEmit(address(portal));
        emit ChallengePortal.BondWithdrawn(0, 9 * SHARE);
        vm.prank(operator);
        portal.withdrawBond();
        assertEq(token.balanceOf(operator), before + 9 * SHARE);
        assertEq(portal.bondOf(0), SHARE);
        assertEq(portal.freeShares(0), 0);
        assertEq(portal.lockedOf(0), SHARE);
    }

    function test_retireShares_paysOutThoseThatAreDueFirst() public {
        _stockAndBonds(10);
        list.setMiningEpoch(EPOCH);
        address operator = _account(0);
        uint256 before = token.balanceOf(operator);
        vm.startPrank(operator);
        portal.retireShares(3);
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__TooFewShares.selector, 10, 11));
        portal.retireShares(8);
        vm.stopPrank();
        list.setMiningEpoch(EPOCH + 1);
        vm.prank(operator);
        portal.retireShares(5);
        assertEq(token.balanceOf(operator), before + 3 * SHARE);
        assertEq(portal.bondOf(0), 7 * SHARE);
        assertEq(portal.freeShares(0), 7);
        list.setMiningEpoch(EPOCH + 2);
        vm.prank(operator);
        portal.withdrawBond();
        assertEq(portal.bondOf(0), 2 * SHARE);
        assertEq(portal.freeShares(0), 2);
    }

    /// @dev A share that comes free again counts in no draw before the opening after the next one.
    function test_releaseLapsed_givesTheShareBackFromTheOpeningAfterTheNext() public {
        _stockAndBonds(1);
        _openAndSign();
        assertEq(portal.lockedOf(0), SHARE);
        assertEq(set.capacityOf(0, 10), 0);
        vm.warp(portal.deadlineOf(_id(), EPOCH) + 1);
        list.setMiningEpoch(5);
        portal.releaseLapsed(_id(), EPOCH, _id(), _context().assignment, new bytes32[](0));
        assertEq(portal.lockedOf(0), 0);
        (,,,,, uint24 shares, uint24 later, uint32 laterFrom,,) = set.backingOf(0);
        assertEq(shares, 1);
        assertEq(later, 1);
        assertEq(laterFrom, 6);
    }

    /// @dev The shares behind requests count too: each of them has to fit the set's count when it comes
    ///      free again.
    function test_postBond_refusesMoreSharesThanTheSetCounts() public {
        _stockAndBonds(1);
        _openAndSign();
        assertEq(portal.freeShares(0), 0);
        address operator = _account(0);
        uint256 most = type(uint24).max;
        _fund(operator, most * SHARE);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__BondTooLarge.selector, most + 1));
        portal.postBond(most);
        portal.postBond(most - 1);
        vm.stopPrank();
        assertEq(portal.bondOf(0), most * SHARE);
        assertEq(portal.freeShares(0), most - 1);
        // The request lapses, and its share fits.
        vm.warp(portal.deadlineOf(_id(), EPOCH) + 1);
        portal.releaseLapsed(_id(), EPOCH, _id(), _context().assignment, new bytes32[](0));
        assertEq(portal.freeShares(0), most);
    }

    function test_bond_isTakenOnlyFromAnOperator() public {
        bytes memory notOperator =
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotOperator.selector, address(this));
        vm.expectRevert(notOperator);
        portal.retireShares(1);
        vm.expectRevert(notOperator);
        portal.withdrawBond();
    }

    // -------------------- Mint --------------------

    function test_mint_mintsOnTheCommitteesWordOnceConfirmed() public {
        _stockAndBonds(10);
        _openAndSign();
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), SHARE);
        }
        assertEq(record.depositTxid, _depositTxid());
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        vm.expectEmit(address(portal));
        emit ChallengePortal.DepositSigned(_id(), signatures);
        vm.expectEmit(address(portal));
        emit ChallengePortal.Minted(_id(), _depositTxid(), _recipient(), UNIT);
        _mint(at);
        assertEq(token.balanceOf(_recipient()), UNIT);
        _assertState(ChallengePortal.RequestState.Minted);
        ChallengePortal.DepositRecord memory r = portal.depositOf(_depositTxid());
        assertEq(uint8(r.status), uint8(ChallengePortal.DepositStatus.Minted));
        ChallengePortal.Transactions memory t = _transactions();
        assertEq(r.transactions, keccak256(abi.encode(t.claimTxids, t.proofTxids)));
        // Operators 0, 1 and 2, four bytes each from the left.
        bytes28 drawn = hex"00000000000000010000000200000000000000000000000000000000";
        assertEq(r.operators, drawn);

        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__RequestSettled.selector, _id()));
        _mint(at);
    }

    function _assertState(ChallengePortal.RequestState expected) internal view {
        assertEq(uint8(portal.requestState(_id())), uint8(expected));
    }

    /// @dev The fixture's request is the second of a batch of three, whose records' leaves the tree
    ///      holds in order.
    function test_mint_provesTheRecordAtItsPlaceInTheBatch() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes32 leaf = keccak256(abi.encode(_id(), record));
        bytes32[] memory proof = new bytes32[](2);
        (proof[0], proof[1]) = (keccak256("the first record"), keccak256("the third record"));
        bytes32 root = keccak256(abi.encode(keccak256(abi.encode(proof[0], leaf)), proof[1]));
        // forge-lint: disable-next-line(unsafe-typecast)
        uint40 first = uint40(_id() - 1);
        ceremony.complete(EPOCH, first, 3, uint64(vm.getBlockTimestamp()), json.readBytes32(".outputKey"));
        ceremony.giveWord(EPOCH, root, bytes32(uint256(1)));
        vm.warp(vm.getBlockTimestamp() + 1 + CHECK_WINDOW);
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        bytes memory wrong = abi.encodeWithSelector(ChallengePortal.ChallengePortal__WrongRecord.selector, _id());

        // Each field of the record counts, and so do the proof and its length.
        for (uint256 i = 0; i < 6; i++) {
            ChallengePortal.Record memory r = record;
            if (i == 0) r.claim = bytes32(uint256(0xBAD));
            if (i == 1) r.isPrivate = true;
            if (i == 2) r.depositTxid = bytes32(uint256(1));
            if (i == 3) r.operators = bytes28(uint224(1));
            if (i == 4) r.transactions = bytes32(uint256(1));
            if (i == 5) r.signatures = bytes32(uint256(1));
            vm.expectRevert(wrong);
            portal.mint(_id(), EPOCH, r, signatures, proof, at);
        }
        vm.expectRevert(wrong);
        portal.mint(_id(), EPOCH, record, signatures, new bytes32[](0), at);
        (proof[0], proof[1]) = (proof[1], proof[0]);
        vm.expectRevert(wrong);
        portal.mint(_id(), EPOCH, record, signatures, proof, at);
        (proof[0], proof[1]) = (proof[1], proof[0]);
        // The record is the request's own: it mints no other request of the batch, nor one outside it.
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__WrongRecord.selector, _id() + 1));
        portal.mint(_id() + 1, EPOCH, record, signatures, proof, at);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotSigned.selector, _id() + 2, EPOCH));
        portal.mint(_id() + 2, EPOCH, record, signatures, proof, at);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 2));
        portal.mint(_id(), 2, record, signatures, proof, at);

        portal.mint(_id(), EPOCH, record, signatures, proof, at);
        assertEq(token.balanceOf(_recipient()), UNIT);
    }

    function test_mint_takesTheRecordsOwnSignatures() public {
        _stockAndBonds(10);
        _openAndSign();
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        bytes memory other = signatures;
        other[100] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__WrongRecord.selector, _id()));
        portal.mint(_id(), EPOCH, record, other, new bytes32[](0), at);
    }

    /// @dev The committee's word is never taken for a deposit that another request minted.
    function test_mint_takesADepositOnce() public {
        _minted();
        uint256 id = _id() + 1;
        bytes32 leaf = keccak256(abi.encode(id, record));
        // forge-lint: disable-next-line(unsafe-typecast)
        ceremony.complete(2, uint40(id), 1, uint64(vm.getBlockTimestamp()), json.readBytes32(".outputKey"));
        ceremony.giveWord(2, leaf, bytes32(uint256(1)));
        vm.warp(portal.opensAt(id, 2));
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__AlreadyMinted.selector, _depositTxid()));
        portal.mint(id, 2, record, signatures, new bytes32[](0), at);
    }

    function test_mint_waitsForConfirmations() public {
        _stockAndBonds(10);
        _openAndSign();
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS - 1);
        vm.expectRevert(
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__TooFewConfirmations.selector, 5, MIN_CONFIRMATIONS)
        );
        _mint(at);
    }

    function test_mint_waitsOutTheCheckWindowAndClosesAtTheDeadline() public {
        _stockAndBonds(10);
        uint256 end = vm.getBlockTimestamp() + 1;
        _openAndSign();
        uint64 opens = portal.opensAt(_id(), EPOCH);
        assertEq(opens, end + CHECK_WINDOW);
        uint64 deadline = portal.deadlineOf(_id(), EPOCH);
        assertEq(deadline, end + MINT_WINDOW);
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        vm.warp(opens - 1);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__MintNotOpen.selector, _id(), opens));
        _mint(at);
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__MintClosed.selector, _id(), deadline));
        _mint(at);
        vm.warp(deadline);
        _mint(at);
    }

    // -------------------- The second check --------------------

    /// @dev Has the epoch end again now, on the committee's word for `wrong` in the request's place.
    function _giveWordFor(ChallengePortal.Record memory wrong) internal {
        ceremony.complete(
            // forge-lint: disable-next-line(unsafe-typecast)
            EPOCH,
            uint40(_id()),
            1,
            uint64(vm.getBlockTimestamp()),
            json.readBytes32(".outputKey")
        );
        bytes32 leaf = keccak256(abi.encode(_id(), wrong));
        ceremony.giveWord(EPOCH, leaf, checks.write(bytes.concat(signatures, leaf)));
    }

    /// @dev The committee gave its word for a record that mints to somebody else. Once the contract has
    ///      worked the deposit out again, only what it found mints.
    function test_check_leavesOnlyTheRightRecordToMint() public {
        _stockAndBonds(10);
        _openAndSign();
        ChallengePortal.Record memory wrong = record;
        wrong.claim = bytes32(uint256(0xBAD));
        _giveWordFor(wrong);
        bytes memory context = abi.encode(_context());
        bytes memory items = json.readBytes(".finalSignatures");
        ChallengePortal.Deposit memory d = _deposit();
        vm.expectEmit(address(portal));
        emit ChallengePortal.DepositChecked(_id(), record, signatures);
        // Anyone may have it done.
        vm.prank(address(0xC0FFEE));
        portal.check(d, context, items);
        assertEq(portal.checkedRecord(_id()), keccak256(abi.encode(_id(), record)));
        // As the clients work it out.
        assertEq(portal.checkedRecord(_id()), json.readBytes32(".recordLeaf"));
        _assertState(ChallengePortal.RequestState.Open);

        // The epoch's mints wait all the same.
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        uint64 opens = portal.opensAt(_id(), EPOCH);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__MintNotOpen.selector, _id(), opens));
        _mint(at);
        vm.warp(opens);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__WrongRecord.selector, _id()));
        portal.mint(_id(), EPOCH, wrong, signatures, new bytes32[](0), at);
        _mint(at);
        assertEq(token.balanceOf(_recipient()), UNIT);
        assertEq(token.balanceOf(address(0xBAD)), 0);
    }

    /// @dev Checking a deposit whose record was right changes nothing for it.
    function test_check_ofARightRecordLeavesItsMintAsItWas() public {
        _stockAndBonds(10);
        _openAndSign();
        portal.check(_deposit(), abi.encode(_context()), json.readBytes(".finalSignatures"));
        _mint(_confirm(_depositTxid(), MIN_CONFIRMATIONS));
        assertEq(token.balanceOf(_recipient()), UNIT);
    }

    /// @dev An epoch that ended with every signature checked by the ceremony contract has no root, so
    ///      its deposits mint on this contract's own work alone, and wait for nothing.
    function test_mint_withoutTheCommitteesWordTakesACheck() public {
        _stockAndBonds(10);
        _openAndSign();
        ceremony.complete(
            // forge-lint: disable-next-line(unsafe-typecast)
            EPOCH,
            uint40(_id()),
            1,
            uint64(vm.getBlockTimestamp()),
            json.readBytes32(".outputKey")
        );
        assertEq(portal.opensAt(_id(), EPOCH), vm.getBlockTimestamp() + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__WrongRecord.selector, _id()));
        _mint(at);
        portal.check(_deposit(), abi.encode(_context()), json.readBytes(".finalSignatures"));
        _mint(at);
        assertEq(token.balanceOf(_recipient()), UNIT);
    }

    function test_check_refusesWhatTheCommitteeDidNotSign() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes memory context = abi.encode(_context());
        bytes memory items = json.readBytes(".finalSignatures");
        bytes memory notSigned =
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotSigned.selector, _id(), EPOCH);

        bytes memory bad = bytes.concat(items);
        bad[200] ^= 0x01;
        vm.expectRevert(notSigned);
        portal.check(_deposit(), context, bad);

        // The signatures of the first two messages, swapped, and one too many.
        bad = bytes.concat(items);
        for (uint256 i = 0; i < 128; i++) {
            (bad[i], bad[128 + i]) = (bad[128 + i], bad[i]);
        }
        vm.expectRevert(notSigned);
        portal.check(_deposit(), context, bad);
        vm.expectRevert(notSigned);
        portal.check(_deposit(), context, bytes.concat(items, new bytes(128)));

        ChallengePortal.Deposit memory d = _deposit();
        d.epoch = 2;
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, 2));
        portal.check(d, context, items);
        d = _deposit();
        d.depositor = address(0xBAD);
        vm.expectRevert(ChallengePortal.ChallengePortal__WrongRequest.selector);
        portal.check(d, context, items);
    }

    function test_check_isMadeOnceAndBeforeTheRequestIsSettled() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes memory context = abi.encode(_context());
        bytes memory items = json.readBytes(".finalSignatures");
        ChallengePortal.Deposit memory d = _deposit();
        uint256 snapshot = vm.snapshotState();
        portal.check(d, context, items);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__AlreadyChecked.selector, _id()));
        portal.check(d, context, items);

        vm.revertToState(snapshot);
        _mint(_confirm(_depositTxid(), MIN_CONFIRMATIONS));
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__RequestSettled.selector, _id()));
        portal.check(d, context, items);
    }

    // -------------------- The refusal --------------------

    /// @dev Has the committee give its word for a blob whose signature of message `index` does not hold,
    ///      with a record that names it. Returns the signature.
    function _giveWordForABadSignature(uint256 index) internal returns (bytes32 r, bytes32 s) {
        signatures[index * 64 + 40] ^= 0x01;
        record.signatures = keccak256(signatures);
        _giveWordFor(record);
        (r, s) = _signatureAt(index);
    }

    function _signatureAt(uint256 index) internal view returns (bytes32 r, bytes32 s) {
        bytes memory all = signatures;
        assembly ("memory-safe") {
            r := mload(add(add(all, 0x20), mul(index, 64)))
            s := mload(add(add(all, 0x40), mul(index, 64)))
        }
    }

    function test_refuse_stopsADepositWithABadSignatureForGood() public {
        _stockAndBonds(10);
        _openAndSign();
        (bytes32 r, bytes32 s) = _giveWordForABadSignature(7);
        vm.expectEmit(address(portal));
        emit ChallengePortal.DepositRefused(_id(), 7);
        vm.prank(address(0xC0FFEE));
        portal.refuse(_deposit(), abi.encode(_context()), 7, r, s, "");
        _assertState(ChallengePortal.RequestState.Refused);

        bytes memory settled = abi.encodeWithSelector(ChallengePortal.ChallengePortal__RequestSettled.selector, _id());
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        vm.warp(portal.opensAt(_id(), EPOCH));
        vm.expectRevert(settled);
        _mint(at);
        ChallengePortal.Deposit memory d = _deposit();
        bytes memory context = abi.encode(_context());
        bytes memory items = json.readBytes(".finalSignatures");
        vm.expectRevert(settled);
        portal.check(d, context, items);

        // Its operators' shares come free with the deadline, as those of any request that never mints.
        vm.warp(portal.deadlineOf(_id(), EPOCH) + 1);
        portal.releaseLapsed(_id(), EPOCH, _id(), _context().assignment, new bytes32[](0));
        _assertState(ChallengePortal.RequestState.Lapsed);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
        }
    }

    /// @dev The blob, its versioned hash and its KZG opening are real here, as the clients make them.
    function test_refuse_takesTheClientsBlobOpening() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes32 root = json.readBytes32(".refusal.root");
        bytes32 blobHash = json.readBytes32(".refusal.blobHash");
        uint256 index = json.readUint(".refusal.index");
        bytes32 r = json.readBytes32(".refusal.r");
        bytes32 s = json.readBytes32(".refusal.s");
        bytes memory opening = json.readBytes(".refusal.opening");
        // The request is the first of its batch, and its one record's leaf is the root.
        signatures[index * 64 + 40] ^= 0x01;
        record.signatures = keccak256(signatures);
        assertEq(root, keccak256(abi.encode(_id(), record)));
        ceremony.giveWord(EPOCH, root, blobHash);
        ChallengePortal.Deposit memory d = _deposit();
        bytes memory context = abi.encode(_context());

        bytes memory bad = bytes.concat(opening);
        bad[60] ^= 0x01;
        vm.expectRevert(ChallengePortal.ChallengePortal__NotInBlob.selector);
        portal.refuse{gas: 30_000_000}(d, context, index, r, s, bad);
        (bytes32 other, bytes32 half) = _signatureAt(index + 1);
        vm.expectRevert(ChallengePortal.ChallengePortal__NotInBlob.selector);
        portal.refuse{gas: 30_000_000}(d, context, index + 1, other, half, opening);

        portal.refuse(d, context, index, r, s, opening);
        _assertState(ChallengePortal.RequestState.Refused);
    }

    function test_refuse_cannotTouchADepositWhoseSignaturesHold() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes memory context = abi.encode(_context());
        ChallengePortal.Deposit memory d = _deposit();
        for (uint256 index = 0; index < 9; index++) {
            (bytes32 r, bytes32 s) = _signatureAt(index);
            vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__SignatureHolds.selector, index));
            portal.refuse(d, context, index, r, s, "");
            // A signature the blob does not have there, whether it holds elsewhere or nowhere.
            vm.expectRevert(ChallengePortal.ChallengePortal__NotInBlob.selector);
            portal.refuse(d, context, index, r, s ^ bytes32(uint256(1)), "");
            vm.expectRevert(ChallengePortal.ChallengePortal__NotInBlob.selector);
            portal.refuse(d, context, (index + 1) % 9, r, s, "");
        }
        (bytes32 leaf, bytes32 none) = (keccak256(abi.encode(_id(), record)), bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__NoSuchMessage.selector, 9));
        portal.refuse(d, context, 9, leaf, none, "");
        d.depositor = address(0xBAD);
        (bytes32 first, bytes32 second) = _signatureAt(0);
        vm.expectRevert(ChallengePortal.ChallengePortal__WrongRequest.selector);
        portal.refuse(d, context, 0, first, second, "");
        _assertState(ChallengePortal.RequestState.Open);
    }

    function test_refuse_isForAnEpochThatEndedOnItsWordAndARequestNobodyChecked() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes memory context = abi.encode(_context());
        ChallengePortal.Deposit memory d = _deposit();
        uint256 snapshot = vm.snapshotState();
        // With every signature checked by the ceremony contract there is no blob to open.
        ceremony.complete(
            // forge-lint: disable-next-line(unsafe-typecast)
            EPOCH,
            uint40(_id()),
            1,
            uint64(vm.getBlockTimestamp()),
            json.readBytes32(".outputKey")
        );
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotOnItsWord.selector, EPOCH));
        portal.refuse(d, context, 0, bytes32(0), bytes32(0), "");

        // The committee's signatures were shown to hold, so a bad one in its blob harms nobody.
        vm.revertToState(snapshot);
        portal.check(d, context, json.readBytes(".finalSignatures"));
        (bytes32 r, bytes32 s) = _giveWordForABadSignature(7);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__AlreadyChecked.selector, _id()));
        portal.refuse(d, context, 7, r, s, "");
    }

    // -------------------- Requests that never mint --------------------

    function test_releaseLapsed_freesTheSharesOfARequestThatNeverMinted() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes memory part = _context().assignment;
        bytes32[] memory none = new bytes32[](0);
        uint64 deadline = portal.deadlineOf(_id(), EPOCH);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__MintOpen.selector, _id(), deadline));
        portal.releaseLapsed(_id(), EPOCH, _id(), part, none);

        vm.warp(deadline + 1);
        bytes memory wrong = bytes.concat(part);
        wrong[0] = 0x02;
        vm.expectRevert(ChallengePortal.ChallengePortal__BadAssignment.selector);
        portal.releaseLapsed(_id(), EPOCH, _id(), wrong, none);

        vm.expectEmit(address(portal));
        emit ChallengePortal.LapsedReleased(_id());
        portal.releaseLapsed(_id(), EPOCH, _id(), part, none);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
        }
        bytes memory settled = abi.encodeWithSelector(ChallengePortal.ChallengePortal__RequestSettled.selector, _id());
        vm.expectRevert(settled);
        portal.releaseLapsed(_id(), EPOCH, _id(), part, none);
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        vm.expectRevert(settled);
        _mint(at);
    }

    /// @dev The records of the epoch that signed for a request are gone soon after the request's deadline.
    ///      A later epoch then shows the deadline has passed: one that opened with later requests, or with
    ///      none but none before them either, since the request's own epoch had ended by then.
    function test_releaseLapsed_takesALaterEpochOnceItOpenedAMintWindowAgo() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes memory part = _context().assignment;
        bytes32[] memory none = new bytes32[](0);
        uint64 later = EPOCH + 900;
        // forge-lint: disable-start(unsafe-typecast)
        uint64 openedAt = uint64(vm.getBlockTimestamp()) + 100;
        ceremony.openEpoch(later, openedAt, uint40(_id() + 1));
        vm.warp(openedAt + MINT_WINDOW);
        vm.expectRevert(
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__MintOpen.selector, _id(), openedAt + MINT_WINDOW)
        );
        portal.releaseLapsed(_id(), later, _id(), part, none);
        vm.warp(openedAt + MINT_WINDOW + 1);

        // An epoch that opened with the request, or with an earlier one, shows nothing of it unless it
        // completed. Neither does one that never opened.
        ceremony.openEpoch(later + 1, openedAt, uint40(_id()));
        // forge-lint: disable-end(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, later + 1));
        portal.releaseLapsed(_id(), later + 1, _id(), part, none);
        vm.expectRevert(abi.encodeWithSelector(ICeremony.Ceremony__NotComplete.selector, later + 2));
        portal.releaseLapsed(_id(), later + 2, _id(), part, none);

        vm.expectEmit(address(portal));
        emit ChallengePortal.LapsedReleased(_id());
        portal.releaseLapsed(_id(), later, _id(), part, none);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
        }
    }

    // -------------------- Spends --------------------

    function test_proveSpend_freesEveryShareWhenNobodyElseClaimed() public {
        _minted();
        _matchTo(0);
        bytes memory payout = json.readBytes(".slowPayouts[0]");
        ChallengePortal.Inclusion memory at = _confirm(_txid(payout), MIN_CONFIRMATIONS);
        uint256 spentHeight = height - MIN_CONFIRMATIONS + 1;
        bytes32 deposit = _depositTxid();
        ChallengePortal.Transactions memory t = _transactions();
        vm.expectEmit(address(portal));
        emit ChallengePortal.ShareReleased(deposit, 1);
        vm.expectEmit(address(portal));
        emit ChallengePortal.ShareReleased(deposit, 2);
        vm.expectEmit(address(portal));
        emit ChallengePortal.DepositSpent(deposit, _txid(payout));
        portal.proveSpend(deposit, t, payout, at);
        ChallengePortal.DepositRecord memory r = portal.depositOf(deposit);
        assertEq(uint8(r.status), uint8(ChallengePortal.DepositStatus.Spent));
        assertEq(r.spentHeight, spentHeight);
        assertEq(r.payer, 0);
        assertEq(r.freed, 6);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
            assertEq(portal.bondOf(i), 10 * SHARE);
        }

        // Nothing is left to free later.
        _mineEmpty(portal.FAILURE_WINDOW());
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NothingToFree.selector, deposit));
        portal.releaseShares(deposit);
    }

    /// @dev Operator 1 claimed the deposit as well, and operator 2 did not.
    function test_releaseShares_holdsOnlyTheOperatorsShownToHaveClaimed() public {
        _minted();
        _matchTo(0);
        _showClaim(1);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        assertEq(portal.lockedOf(0), 0);
        assertEq(portal.lockedOf(1), SHARE);
        assertEq(portal.lockedOf(2), 0);
        assertEq(portal.depositOf(_depositTxid()).freed, 4);

        uint256 until = portal.depositOf(_depositTxid()).spentHeight + portal.FAILURE_WINDOW();
        _mineEmpty(until - height - 1);
        vm.expectRevert(_stillOpen(until));
        portal.releaseShares(_depositTxid());
        _mineEmpty(1);
        vm.expectEmit(address(portal));
        emit ChallengePortal.ShareReleased(_depositTxid(), 1);
        portal.releaseShares(_depositTxid());
        assertEq(portal.depositOf(_depositTxid()).freed, 6);
        assertEq(portal.lockedOf(1), 0);
        assertEq(portal.bondOf(1), 10 * SHARE);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NothingToFree.selector, _depositTxid()));
        portal.releaseShares(_depositTxid());
    }

    // -------------------- Claims shown --------------------

    function test_showClaim_needsTheOperatorsClaimOnBitcoin() public {
        ChallengePortal.Transactions memory t = _transactions();
        bytes32 deposit = _depositTxid();
        ChallengePortal.Inclusion memory at = _confirm(t.claimTxids[1], MIN_CONFIRMATIONS - 1);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotMinted.selector, deposit));
        portal.showClaim(deposit, 1, t, at);
        _minted();

        // Operator 1's claim is not operator 0's.
        vm.expectRevert(ChallengePortal.ChallengePortal__NotInBlock.selector);
        portal.showClaim(deposit, 0, t, at);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NoSuchPlace.selector, 3));
        portal.showClaim(deposit, 3, t, at);
        vm.expectEmit(address(portal));
        emit ChallengePortal.ClaimShown(deposit, 1);
        portal.showClaim(deposit, 1, t, at);
        assertEq(portal.depositOf(deposit).claimed, 2);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__ClaimAlreadyShown.selector, deposit, 1));
        portal.showClaim(deposit, 1, t, at);

        t.claimTxids[2] = bytes32(uint256(1));
        vm.expectRevert(ChallengePortal.ChallengePortal__BadTransactions.selector);
        portal.showClaim(deposit, 2, t, at);
    }

    function test_showClaim_waitsForItsConfirmations() public {
        _minted();
        ChallengePortal.Transactions memory t = _transactions();
        ChallengePortal.Inclusion memory at = _confirm(t.claimTxids[1], MIN_CONFIRMATIONS - 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ChallengePortal.ChallengePortal__TooFewConfirmations.selector, MIN_CONFIRMATIONS - 1, MIN_CONFIRMATIONS
            )
        );
        portal.showClaim(_depositTxid(), 1, t, at);
    }

    /// @dev Operator 1 claims the deposit one block before operator 0's payout takes it. Its claim has
    ///      its confirmations one block before the payout does, so nobody can prove the payout, to
    ///      free operator 1's share, before the claim can be shown.
    function test_showClaim_comesInTimeForAClaimMinedBeforeTheSpend() public {
        _minted();
        _matchTo(0);
        bytes32 deposit = _depositTxid();
        ChallengePortal.Transactions memory t = _transactions();
        ChallengePortal.Inclusion memory claimAt = _confirm(t.claimTxids[1], 1);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        ChallengePortal.Inclusion memory payoutAt = _confirm(_txid(payout), MIN_CONFIRMATIONS - 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ChallengePortal.ChallengePortal__TooFewConfirmations.selector, MIN_CONFIRMATIONS - 1, MIN_CONFIRMATIONS
            )
        );
        portal.proveSpend(deposit, t, payout, payoutAt);
        portal.showClaim(deposit, 1, t, claimAt);
        _mineEmpty(1);
        portal.proveSpend(deposit, t, payout, payoutAt);
        assertEq(portal.lockedOf(1), SHARE);
        assertEq(portal.lockedOf(2), 0);
    }

    function test_showClaim_notOnceASpendIsProven() public {
        _minted();
        _matchTo(0);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        ChallengePortal.Transactions memory t = _transactions();
        ChallengePortal.Inclusion memory at = _confirm(t.claimTxids[1], MIN_CONFIRMATIONS);
        bytes32 deposit = _depositTxid();
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotMinted.selector, deposit));
        portal.showClaim(deposit, 1, t, at);
        assertEq(portal.lockedOf(1), 0);
    }

    /// @dev Operator 1 claims the deposit with no withdrawal behind the claim. Once that is shown,
    ///      it cannot serve a withdrawal from the deposit to answer a challenge with.
    function test_hold_refusesAnOperatorShownToHaveClaimed() public {
        _minted();
        _showClaim(1);
        vm.startPrank(address(desk));
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__CannotHold.selector, _depositTxid()));
        portal.hold(_depositTxid(), 1, 9);
        // The deposit stays open to its other operators.
        portal.hold(_depositTxid(), 2, 9);
        vm.stopPrank();
    }

    /// @dev An operator that reserved before its claim was shown can still prove its payment.
    function test_showClaim_leavesAHoldMadeBeforeIt() public {
        _minted();
        vm.prank(address(desk));
        portal.hold(_depositTxid(), 1, 9);
        _showClaim(1);
        vm.prank(address(desk));
        portal.finalize(_depositTxid(), 9);
        assertTrue(portal.matchStands(_depositTxid(), 9));
    }

    function test_releaseShares_needsASpentDeposit() public {
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotSpent.selector, _depositTxid()));
        portal.releaseShares(_depositTxid());
        _minted();
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotSpent.selector, _depositTxid()));
        portal.releaseShares(_depositTxid());
    }

    function test_failureWindow_isTheTimeoutAndTwiceTheFailureConfirmations() public view {
        assertEq(portal.FAILURE_WINDOW(), uint256(set.GRAPH().TIMEOUT_BLOCKS()) + 2 * FAILURE_CONFIRMATIONS);
    }

    function test_proveSpend_reportsATheftOfAnUnmatchedDepositAndTakesThePayersShare() public {
        _minted();
        // Operator 1 pays itself a deposit no paid withdrawal is matched to.
        bytes memory payout = json.readBytes(".quickPayouts[1]");
        ChallengePortal.Inclusion memory at = _confirm(_txid(payout), MIN_CONFIRMATIONS);
        vm.expectEmit(address(portal));
        emit ChallengePortal.DepositStolen(_depositTxid(), _txid(payout));
        portal.proveSpend(_depositTxid(), _transactions(), payout, at);
        assertEq(uint8(portal.depositOf(_depositTxid()).status), uint8(ChallengePortal.DepositStatus.Stolen));
        assertTrue(portal.RESERVE().stolen(_depositTxid()));
        // The payer's share went to the reserve, which burned it against the theft.
        assertEq(portal.bondOf(1), 9 * SHARE);
        assertEq(portal.RESERVE().owed(), UNIT - SHARE);
        assertEq(portal.depositOf(_depositTxid()).payer, 1);
        // The other operators claimed nothing, so their shares are free.
        assertEq(portal.depositOf(_depositTxid()).freed, 5);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
        }
        assertEq(portal.bondOf(0), 10 * SHARE);
        assertEq(portal.bondOf(2), 10 * SHARE);
    }

    function test_proveSpend_burnsNothingWhenAnotherOperatorTakesAMatchedDeposit() public {
        _minted();
        _matchTo(0);
        // Operator 1 pays itself the deposit that operator 0's paid withdrawal is matched to.
        bytes memory payout = json.readBytes(".quickPayouts[1]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        assertEq(uint8(portal.depositOf(_depositTxid()).status), uint8(ChallengePortal.DepositStatus.Stolen));
        // The matched withdrawal's tokens were burned, so the bridge is still backed: the reserve
        // keeps the payer's share and burns nothing.
        assertFalse(portal.RESERVE().stolen(_depositTxid()));
        assertEq(portal.bondOf(1), 9 * SHARE);
        assertEq(token.balanceOf(address(portal.RESERVE())), SHARE);
        assertEq(portal.RESERVE().owed(), 0);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
        }
        // Operator 0 could have challenged that claim, so its match stands.
        assertTrue(portal.matchStands(_depositTxid(), 5));
    }

    function test_proveSpend_dropsAMatchTheCommitteesKeysTook() public {
        _minted();
        _matchTo(0);
        bytes memory spend = _spendByTheKeys();
        portal.proveSpend(_depositTxid(), _transactions(), spend, _confirm(_txid(spend), MIN_CONFIRMATIONS));
        assertEq(uint8(portal.depositOf(_depositTxid()).status), uint8(ChallengePortal.DepositStatus.Stolen));
        // Nobody could have challenged it: the reserve covers the deposit, the match is dropped so
        // operator 0 can be repaid from another deposit, and no operator loses its share.
        assertTrue(portal.RESERVE().stolen(_depositTxid()));
        assertFalse(portal.matchStands(_depositTxid(), 5));
        assertEq(portal.depositOf(_depositTxid()).payer, type(uint8).max);
        assertEq(portal.depositOf(_depositTxid()).freed, 7);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
            assertEq(portal.bondOf(i), 10 * SHARE);
        }
    }

    function test_proveSpend_takesOnlyASpendOfTheDeposit() public {
        _minted();
        bytes memory challenge = json.readBytes(".challenge");
        ChallengePortal.Inclusion memory at = _confirm(_txid(challenge), MIN_CONFIRMATIONS);
        vm.expectRevert(ChallengePortal.ChallengePortal__NotASpend.selector);
        portal.proveSpend(_depositTxid(), _transactions(), challenge, at);

        bytes memory payout = json.readBytes(".quickPayouts[0]");
        ChallengePortal.Transactions memory wrong = _transactions();
        wrong.proofTxids[2] = bytes32(uint256(1));
        at = _confirm(_txid(payout), MIN_CONFIRMATIONS);
        vm.expectRevert(ChallengePortal.ChallengePortal__BadTransactions.selector);
        portal.proveSpend(_depositTxid(), wrong, payout, at);
    }

    // -------------------- Failed claims --------------------

    function test_proveFailedClaim_paysTheChallengerAndFreesTheDeposit() public {
        _minted();
        vm.prank(address(desk));
        portal.hold(_depositTxid(), 1, 9);
        ChallengePortal.Failure memory f = _failure(".cancel", 150, FAILURE_CONFIRMATIONS);
        address payee = json.readAddress(".payee");
        ChallengePortal.Transactions memory t = _transactions();
        vm.expectEmit(address(portal));
        emit ChallengePortal.ClaimFailed(_depositTxid(), 1, payee);
        portal.proveFailedClaim(_depositTxid(), 1, t, f);

        assertEq(token.balanceOf(payee), SHARE);
        assertEq(portal.bondOf(1), 9 * SHARE);
        assertEq(portal.lockedOf(1), 0);
        assertEq(portal.depositOf(_depositTxid()).failed, 2);
        (bool held,,,) = portal.holdOf(_depositTxid());
        assertFalse(held);

        // The operator whose claim failed can never hold the deposit again; another of its operators can.
        vm.startPrank(address(desk));
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__CannotHold.selector, _depositTxid()));
        portal.hold(_depositTxid(), 1, 10);
        portal.hold(_depositTxid(), 2, 10);
        vm.stopPrank();

        vm.expectRevert(
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__AlreadyFailed.selector, _depositTxid(), 1)
        );
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
    }

    function test_proveFailedClaim_paysTheReserveWhereTheChallengeNamesNobody() public {
        _minted();
        ChallengePortal.Failure memory f = _failure(".cancel", 1, 1);
        f.challenge = _spendOf(json.readBytes32(".claimTxids[1]"));
        f.challengeAt = _confirm(_txid(f.challenge), FAILURE_CONFIRMATIONS);
        ChallengePortal.Transactions memory t = _transactions();
        vm.expectEmit(address(portal));
        emit ChallengePortal.ClaimFailed(_depositTxid(), 1, address(0));
        portal.proveFailedClaim(_depositTxid(), 1, t, f);
        assertEq(token.balanceOf(address(portal.RESERVE())), SHARE);
        assertEq(portal.bondOf(1), 9 * SHARE);
        assertEq(portal.lockedOf(1), 0);
    }

    /// @dev Operator 1 paid a withdrawal for the deposit and its claim was challenged all the same. It
    ///      gave no proof, so the claim failed. Nobody is paid for that, and it keeps its share.
    function test_proveFailedClaim_paysNobodyWhereTheOperatorHadPaid() public {
        _minted();
        _matchTo(1);
        assertEq(portal.depositOf(_depositTxid()).paid, 2);
        _showClaim(1);
        ChallengePortal.Failure memory f = _failure(".timeout", 150, FAILURE_CONFIRMATIONS);
        ChallengePortal.Transactions memory t = _transactions();
        uint256 free = portal.freeShares(1);
        vm.expectEmit(address(portal));
        emit ChallengePortal.ShareReleased(_depositTxid(), 1);
        vm.expectEmit(address(portal));
        emit ChallengePortal.DepositReleased(_depositTxid());
        vm.expectEmit(address(portal));
        emit ChallengePortal.ClaimFailed(_depositTxid(), 1, address(0));
        portal.proveFailedClaim(_depositTxid(), 1, t, f);

        assertEq(token.balanceOf(json.readAddress(".payee")), 0);
        assertEq(token.balanceOf(address(portal.RESERVE())), 0);
        assertEq(portal.bondOf(1), 10 * SHARE);
        assertEq(portal.lockedOf(1), 0);
        assertEq(portal.freeShares(1), free + 1);
        assertEq(portal.depositOf(_depositTxid()).failed, 2);
        assertFalse(portal.matchStands(_depositTxid(), 5));

        // The deposit is free for its other operators, and one of them is paid by it.
        _matchTo(0);
        assertEq(portal.depositOf(_depositTxid()).paid, 3);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        assertEq(uint8(portal.depositOf(_depositTxid()).status), uint8(ChallengePortal.DepositStatus.Spent));
        // Every share came back once.
        _mineEmpty(portal.FAILURE_WINDOW());
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NothingToFree.selector, _depositTxid()));
        portal.releaseShares(_depositTxid());
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
            assertEq(portal.bondOf(i), 10 * SHARE);
        }
    }

    /// @dev Operator 1's claim was shown while its withdrawal was not paid yet, so whoever challenged it
    ///      was right to, and a payment proven later takes nothing from the challenger.
    function test_proveFailedClaim_paysTheChallengerOfAClaimShownBeforeThePayment() public {
        _minted();
        vm.prank(address(desk));
        portal.hold(_depositTxid(), 1, 5);
        _showClaim(1);
        vm.prank(address(desk));
        portal.finalize(_depositTxid(), 5);
        assertTrue(portal.matchStands(_depositTxid(), 5));
        assertEq(portal.depositOf(_depositTxid()).paid, 0);

        ChallengePortal.Failure memory f = _failure(".timeout", 150, FAILURE_CONFIRMATIONS);
        address payee = json.readAddress(".payee");
        vm.expectEmit(address(portal));
        emit ChallengePortal.ClaimFailed(_depositTxid(), 1, payee);
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
        assertEq(token.balanceOf(payee), SHARE);
        assertEq(portal.bondOf(1), 9 * SHARE);
        assertEq(portal.lockedOf(1), 0);
    }

    /// @dev The committee's keys took the deposit while operator 1's honest claim was under challenge,
    ///      which dropped its match. Its share is not the challenger's all the same.
    function test_proveFailedClaim_paysNobodyWhereThePaidOperatorsDepositWasStolen() public {
        _minted();
        _matchTo(1);
        _showClaim(1);
        ChallengePortal.Failure memory f;
        f.challenge = json.readBytes(".challenge");
        f.challengeAt = _confirm(_txid(f.challenge), 1);
        bytes memory spend = _spendByTheKeys();
        portal.proveSpend(_depositTxid(), _transactions(), spend, _confirm(_txid(spend), MIN_CONFIRMATIONS));
        assertFalse(portal.matchStands(_depositTxid(), 5));
        // Its claim was shown, so its share waits for the claim to fail or to be past failing.
        assertEq(portal.lockedOf(1), SHARE);
        f.end = json.readBytes(".timeout");
        f.endAt = _confirm(_txid(f.end), FAILURE_CONFIRMATIONS);
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
        assertEq(token.balanceOf(json.readAddress(".payee")), 0);
        assertEq(portal.bondOf(1), 10 * SHARE);
        assertEq(portal.lockedOf(1), 0);
    }

    function test_proveFailedClaim_takesAnotherOperatorsFailedClaimOnASpentDeposit() public {
        _minted();
        _matchTo(0);
        _showClaim(1);
        // Operator 1's claim is challenged, and then operator 0's payout spends the deposit.
        ChallengePortal.Failure memory f;
        f.challenge = json.readBytes(".challenge");
        f.challengeAt = _confirm(_txid(f.challenge), 1);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        f.end = json.readBytes(".timeout");
        f.endAt = _confirm(_txid(f.end), FAILURE_CONFIRMATIONS);
        address payee = json.readAddress(".payee");
        vm.expectEmit(address(portal));
        emit ChallengePortal.ClaimFailed(_depositTxid(), 1, payee);
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
        assertEq(token.balanceOf(payee), SHARE);
        assertEq(portal.bondOf(1), 9 * SHARE);
        assertEq(portal.lockedOf(1), 0);
        // The paid withdrawal's match is untouched.
        assertTrue(portal.matchStands(_depositTxid(), 5));

        // The failed claim took the only share that was still locked.
        _mineEmpty(portal.FAILURE_WINDOW());
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NothingToFree.selector, _depositTxid()));
        portal.releaseShares(_depositTxid());
        for (uint256 i = 0; i < 3; i++) {
            assertEq(portal.lockedOf(i), 0);
        }
        assertEq(portal.bondOf(0), 10 * SHARE);
        assertEq(portal.bondOf(2), 10 * SHARE);
    }

    /// @dev A challenge mined after the spend stopped nothing, since the deposit was gone, so it wins
    ///      nothing either, though the claim was shown. Otherwise anyone could take the share of an
    ///      operator whose claim the spend left behind, such as one with a paid withdrawal matched to
    ///      the deposit, unless it paid for its proof.
    function test_proveFailedClaim_refusesAChallengeMinedAfterTheSpend() public {
        _minted();
        _matchTo(0);
        _showClaim(1);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        ChallengePortal.Failure memory f = _failure(".timeout", FAILURE_CONFIRMATIONS + 1, FAILURE_CONFIRMATIONS);
        vm.expectRevert(
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__ChallengeAfterSpend.selector, _depositTxid(), 1)
        );
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
        // Its share is freed with the window.
        _mineEmpty(portal.FAILURE_WINDOW());
        portal.releaseShares(_depositTxid());
        assertEq(portal.lockedOf(1), 0);
        assertEq(portal.bondOf(1), 10 * SHARE);
    }

    /// @dev A challenge in the spend's own block came in time.
    function test_proveFailedClaim_takesAChallengeMinedWithTheSpend() public {
        _minted();
        _matchTo(0);
        _showClaim(1);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        ChallengePortal.Failure memory f;
        f.challenge = json.readBytes(".challenge");
        ChallengePortal.Inclusion memory spendAt;
        (spendAt, f.challengeAt) = _confirmTogether(_txid(payout), _txid(f.challenge));
        _mineEmpty(MIN_CONFIRMATIONS - 1);
        portal.proveSpend(_depositTxid(), _transactions(), payout, spendAt);
        f.end = json.readBytes(".timeout");
        f.endAt = _confirm(_txid(f.end), FAILURE_CONFIRMATIONS);
        address payee = json.readAddress(".payee");
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
        assertEq(token.balanceOf(payee), SHARE);
    }

    /// @dev Nobody showed operator 1's claim before operator 0's payout was proven, so its share is
    ///      free and the claim costs it nothing. A challenger shows a claim before it pays for a
    ///      challenge.
    function test_proveFailedClaim_refusesAClaimNobodyShowedBeforeTheSpend() public {
        _minted();
        _matchTo(0);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        ChallengePortal.Failure memory f = _failure(".cancel", 150, FAILURE_CONFIRMATIONS);
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__ShareFreed.selector, _depositTxid(), 1));
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
        assertEq(portal.bondOf(1), 10 * SHARE);
    }

    function test_proveFailedClaim_refusesThePayersPlace() public {
        _minted();
        // Operator 1's own payout took the deposit: its claim did not fail.
        bytes memory theft = json.readBytes(".quickPayouts[1]");
        portal.proveSpend(_depositTxid(), _transactions(), theft, _confirm(_txid(theft), MIN_CONFIRMATIONS));
        ChallengePortal.Failure memory f = _failure(".cancel", 150, FAILURE_CONFIRMATIONS);
        vm.expectRevert(
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__PlacePaidOut.selector, _depositTxid(), 1)
        );
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
    }

    function test_proveFailedClaim_closesWhenTheSharesAreFreed() public {
        _minted();
        _matchTo(0);
        _showClaim(1);
        bytes memory payout = json.readBytes(".quickPayouts[0]");
        portal.proveSpend(_depositTxid(), _transactions(), payout, _confirm(_txid(payout), MIN_CONFIRMATIONS));
        ChallengePortal.Failure memory f = _failure(".cancel", 150, FAILURE_CONFIRMATIONS);
        _mineEmpty(portal.FAILURE_WINDOW());
        portal.releaseShares(_depositTxid());
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__ShareFreed.selector, _depositTxid(), 1));
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
    }

    function test_proveFailedClaim_takesATimeout() public {
        _minted();
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), _failure(".timeout", 150, FAILURE_CONFIRMATIONS));
        assertEq(portal.depositOf(_depositTxid()).failed, 2);
    }

    function test_proveFailedClaim_needsAChallengeAndAnEnd() public {
        _minted();
        ChallengePortal.Failure memory f = _failure(".cancel", 150, FAILURE_CONFIRMATIONS);
        ChallengePortal.Transactions memory t = _transactions();

        // A timeout spends a proof coin, not the claim connector.
        ChallengePortal.Failure memory noChallenge = f;
        noChallenge.challenge = json.readBytes(".timeout");
        noChallenge.challengeAt = _confirm(_txid(noChallenge.challenge), 150);
        vm.expectRevert(ChallengePortal.ChallengePortal__NotAChallenge.selector);
        portal.proveFailedClaim(_depositTxid(), 1, t, noChallenge);

        // The quick payout spends the claim connector too, but it is the payout itself.
        f = _failure(".cancel", 150, FAILURE_CONFIRMATIONS);
        f.challenge = json.readBytes(".quickPayouts[1]");
        f.challengeAt = _confirm(_txid(f.challenge), 150);
        vm.expectRevert(ChallengePortal.ChallengePortal__NotAChallenge.selector);
        portal.proveFailedClaim(_depositTxid(), 1, t, f);

        // The slow payout spends the proof connector, but it is the payout itself.
        f = _failure(".slowPayouts[1]", 150, FAILURE_CONFIRMATIONS);
        vm.expectRevert(ChallengePortal.ChallengePortal__NotAFailure.selector);
        portal.proveFailedClaim(_depositTxid(), 1, t, f);

        // Another operator's claim is not this one.
        f = _failure(".cancel", 150, FAILURE_CONFIRMATIONS);
        vm.expectRevert(ChallengePortal.ChallengePortal__NotAChallenge.selector);
        portal.proveFailedClaim(_depositTxid(), 0, t, f);
    }

    function test_proveFailedClaim_waitsForItsConfirmations() public {
        _minted();
        ChallengePortal.Failure memory f = _failure(".cancel", 150, FAILURE_CONFIRMATIONS - 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ChallengePortal.ChallengePortal__TooFewConfirmations.selector,
                FAILURE_CONFIRMATIONS - 1,
                FAILURE_CONFIRMATIONS
            )
        );
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), f);
    }

    // -------------------- Holds --------------------

    function test_hold_onlyForTheDeskAndADepositsOwnOperators() public {
        _minted();
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotDesk.selector, address(this)));
        portal.hold(_depositTxid(), 0, 1);

        vm.startPrank(address(desk));
        bytes memory cannot =
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__CannotHold.selector, _depositTxid());
        vm.expectRevert(cannot);
        portal.hold(_depositTxid(), 7, 1);
        portal.hold(_depositTxid(), 2, 1);
        // One withdrawal at a time.
        vm.expectRevert(cannot);
        portal.hold(_depositTxid(), 0, 2);
        // A hold that is not final can be released; a final one cannot.
        portal.release(_depositTxid(), 1);
        portal.hold(_depositTxid(), 0, 2);
        portal.finalize(_depositTxid(), 2);
        vm.expectRevert(
            abi.encodeWithSelector(ChallengePortal.ChallengePortal__MatchIsFinal.selector, _depositTxid(), 2)
        );
        portal.release(_depositTxid(), 2);
        vm.stopPrank();
        assertTrue(portal.matchStands(_depositTxid(), 2));
    }

    function test_release_leavesADepositAFailedClaimFreedToItsNextHold() public {
        _minted();
        vm.prank(address(desk));
        portal.hold(_depositTxid(), 1, 1);
        // Operator 1's claim on the deposit fails while its reservation for withdrawal 1 holds it.
        portal.proveFailedClaim(_depositTxid(), 1, _transactions(), _failure(".cancel", 150, FAILURE_CONFIRMATIONS));
        (bool held,,,) = portal.holdOf(_depositTxid());
        assertFalse(held);

        vm.startPrank(address(desk));
        portal.hold(_depositTxid(), 0, 2);
        // Withdrawal 1's reservation ending, or its payment proven, changes nothing here.
        vm.recordLogs();
        portal.release(_depositTxid(), 1);
        portal.finalize(_depositTxid(), 1);
        assertEq(vm.getRecordedLogs().length, 0);
        vm.stopPrank();
        (bool stillHeld, bool last,, uint64 withdrawalId) = portal.holdOf(_depositTxid());
        assertTrue(stillHeld);
        assertFalse(last);
        assertEq(withdrawalId, 2);
        assertFalse(portal.matchStands(_depositTxid(), 1));
    }
}

/// @dev A private request's deposit, with a gate to zBTC on mock Aztec contracts.
contract ChallengePortalPrivateMintTest is ChallengeFixture {
    using stdJson for string;

    function setUp() public {
        withAztec = true;
        _deployAll();
        _stockAndBonds(10);
        _openAndSign(_privateDeposit(), json.readBytes(".private.finalSignatures"));
    }

    function _privateDeposit() internal view returns (ChallengePortal.Deposit memory d) {
        d = _deposit();
        d.claim = json.readBytes32(".private.claim");
        d.request = json.readBytes(".private.request");
    }

    function test_mint_aPrivateRequestSendsAMintMessageToAztec() public {
        bytes32 depositTxid = json.readBytes32(".private.depositTxid");
        uint256 unit = portal.DEPOSIT_UNIT();
        uint256 supply = token.totalSupply();
        ChallengePortal.Inclusion memory at = _confirm(depositTxid, MIN_CONFIRMATIONS);
        vm.expectEmit(address(portal));
        emit ChallengePortal.Minted(_id(), depositTxid, address(0), unit);
        _mint(at);

        (bytes32 actor, uint256 version) = inbox.lastRecipient();
        assertEq(actor, ZBTC);
        assertEq(version, ROLLUP_VERSION);
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(inbox.lastContent(), gate.mintContent(uint64(unit)));
        assertEq(inbox.lastSecretHash(), json.readBytes32(".private.claim"));
        // No public token is minted for it, and the gate counts the unit as sent to Aztec.
        assertEq(token.totalSupply(), supply);
        assertEq(gate.onAztec(), unit);
        assertEq(uint8(portal.requestState(_id())), uint8(ChallengePortal.RequestState.Minted));
    }

    /// @dev What the contract works out of a private request says so.
    function test_check_ofAPrivateRequestFindsItsRecord() public {
        bytes memory context = abi.encode(_context());
        bytes memory items = json.readBytes(".private.finalSignatures");
        ChallengePortal.Deposit memory d = _privateDeposit();
        // The public request's signatures are over another deposit's messages.
        bytes memory others = json.readBytes(".finalSignatures");
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotSigned.selector, _id(), EPOCH));
        portal.check(d, context, others);
        ChallengePortal.Record memory found = portal.check(d, context, items);
        assertTrue(found.isPrivate);
        assertEq(keccak256(abi.encode(found)), keccak256(abi.encode(record)));
        assertEq(portal.checkedRecord(_id()), json.readBytes32(".private.recordLeaf"));
        _mint(_confirm(found.depositTxid, MIN_CONFIRMATIONS));
        assertEq(inbox.lastSecretHash(), d.claim);
    }

    function test_gate_takesMintsFromThePortalOnly() public {
        vm.expectRevert(abi.encodeWithSelector(AztecGate.AztecGate__NotPortal.selector, address(this)));
        gate.sendMint(bytes32(uint256(1)));
        vm.expectRevert(abi.encodeWithSelector(AztecGate.AztecGate__NotDesk.selector, address(this)));
        gate.sendRefund(bytes32(uint256(1)), 1);
    }
}

/// @dev A bridge with no gate to Aztec.
contract ChallengePortalNoGateTest is ChallengeFixture {
    using stdJson for string;

    function setUp() public {
        _deployAll();
    }

    function test_validate_refusesAPrivateRequestWithoutAGate() public {
        vm.expectRevert(ChallengeSet.ChallengeSet__NoPrivateToken.selector);
        set.validate(json.readBytes32(".private.claim"), json.readBytes(".private.request"));
        assertEq(address(portal.AZTEC()), address(0));
        assertEq(address(desk.AZTEC()), address(0));
    }
}
