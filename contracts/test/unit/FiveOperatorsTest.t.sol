// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {stdJson} from "forge-std/StdJson.sol";
import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {ChallengeFixture} from "../utils/ChallengeFixture.sol";

/// @dev Five operators for each request, the number the paper states (SPEC.md section 12, stage 2
///      build order step 7l), on the fixture `challengeset5.json`, which the transaction builder
///      made for five: a request's fifteen messages and transactions, the committee's signatures
///      over them, the check that takes them, the mint on the record, and a spend that frees the
///      other four operators' shares. The deploy setting stays three; these tests set five.
contract FiveOperatorsTest is ChallengeFixture {
    using stdJson for string;

    uint256 internal constant UNIT = 5_000_000;
    uint256 internal constant OPERATORS = 5;

    function setUp() public {
        operatorCount = uint8(OPERATORS);
        fixtureFile = "test/fixtures/challengeset5.json";
        _deployAll();
    }

    function _describe() internal view returns (ChallengeSet.Description memory) {
        return set.describe(
            json.readBytes32(".outputKey"),
            _id(),
            json.readBytes32(".claim"),
            json.readBytes(".request"),
            abi.encode(_context())
        );
    }

    function test_signaturesPerRequest_isThreeForEachOfFiveOperators() public view {
        assertEq(set.OPERATORS_PER_REQUEST(), OPERATORS);
        assertEq(set.signaturesPerRequest(), 15);
        assertEq(portal.OPERATORS_PER_REQUEST(), OPERATORS);
    }

    /// @dev The contract works out the same transactions and messages as the builder, for each of
    ///      the five operators: the deposit that pays five tickets, each operator's claim and proof,
    ///      both payouts, and the fifteen messages in the request's order.
    function test_describe_matchesTheTransactionBuilderWithFiveOperators() public {
        _stockAndBonds(10);
        _openAndSign();
        ChallengeSet.Description memory d = _describe();

        assertEq(d.depositTxid, json.readBytes32(".depositTxid"));
        bytes32[] memory claims = json.readBytes32Array(".claimTxids");
        bytes32[] memory proofs = json.readBytes32Array(".proofTxids");
        bytes32[] memory quick = json.readBytes32Array(".quickPayoutTxids");
        bytes32[] memory slow = json.readBytes32Array(".slowPayoutTxids");
        assertEq(d.operators.length, OPERATORS);
        uint32[] memory ops = new uint32[](OPERATORS);
        for (uint256 i = 0; i < OPERATORS; i++) {
            assertEq(d.operators[i], i);
            assertEq(d.claimTxids[i], claims[i]);
            assertEq(d.proofTxids[i], proofs[i]);
            (bytes32 q, bytes32 s) = set.payoutTransactionIds(d.depositTxid, i, claims[i], proofs[i]);
            assertEq(q, quick[i]);
            assertEq(s, slow[i]);
            // forge-lint: disable-next-line(unsafe-typecast)
            ops[i] = uint32(i);
        }
        bytes32[] memory expected = json.readBytes32Array(".messages");
        assertEq(expected.length, 15);
        assertEq(d.messages.length, expected.length);
        for (uint256 m = 0; m < expected.length; m++) {
            assertEq(d.messages[m], expected[m]);
        }
        bytes32 outputKey = json.readBytes32(".outputKey");
        bytes32 claim = json.readBytes32(".claim");
        bytes memory request = json.readBytes(".request");
        assertEq(set.depositTransactionId(outputKey, _id(), claim, request, ops), d.depositTxid);
    }

    /// @dev Each of the fifteen messages on its own, as an accusation of a partial signature works
    ///      it out: message `index` belongs to the operator at place `index / 3`.
    function test_message_givesEachOfTheFifteenOnItsOwn() public {
        _stockAndBonds(10);
        _openAndSign();
        bytes32[] memory expected = json.readBytes32Array(".messages");
        bytes32 outputKey = json.readBytes32(".outputKey");
        bytes32 claim = json.readBytes32(".claim");
        bytes memory request = json.readBytes(".request");
        bytes memory context = abi.encode(_context());
        uint256 id = _id();
        for (uint256 m = 0; m < 15; m++) {
            assertEq(set.message(outputKey, id, claim, request, context, m), expected[m]);
        }
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__NoSuchMessage.selector, 15));
        set.message(outputKey, id, claim, request, context, 15);
    }

    /// @dev The mint records the five operators, each of which has a share locked behind the deposit.
    function test_mint_recordsFiveOperators() public {
        _stockAndBonds(10);
        _openAndSign();
        for (uint256 i = 0; i < OPERATORS; i++) {
            assertEq(portal.lockedOf(i), SHARE);
        }
        _mint(_confirm(_depositTxid(), MIN_CONFIRMATIONS));
        assertEq(token.balanceOf(_recipient()), UNIT);
        ChallengePortal.DepositRecord memory r = portal.depositOf(_depositTxid());
        assertEq(uint8(r.status), uint8(ChallengePortal.DepositStatus.Minted));
        // Operators 0 to 4, four bytes each from the left.
        bytes28 drawn = hex"00000000000000010000000200000003000000040000000000000000";
        assertEq(r.operators, drawn);
    }

    /// @dev The contract's own work finds the record the committee's word was for, and takes none of
    ///      the fifteen signatures changed.
    function test_check_takesFifteenSignaturesAndNoneChanged() public {
        _stockAndBonds(10);
        _openAndSign();
        ChallengePortal.Deposit memory deposit = _deposit();
        bytes memory context = abi.encode(_context());
        bytes memory items = json.readBytes(".finalSignatures");
        for (uint256 m = 0; m < 15; m += 7) {
            bytes memory bad = bytes.concat(items);
            bad[m * 128 + 64] ^= 0x01;
            vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotSigned.selector, _id(), EPOCH));
            portal.check(deposit, context, bad);
        }
        ChallengePortal.Record memory found = portal.check(deposit, context, items);
        assertEq(keccak256(abi.encode(found)), keccak256(abi.encode(record)));
    }

    /// @dev The last of the five operators pays itself a deposit no withdrawal is matched to: a
    ///      theft, which takes its share, and frees the other four.
    function test_proveSpend_aTheftByTheFifthOperatorFreesTheOtherFourShares() public {
        _stockAndBonds(10);
        _openAndSign();
        _mint(_confirm(_depositTxid(), MIN_CONFIRMATIONS));
        bytes memory payout = json.readBytes(".quickPayouts[4]");
        ChallengePortal.Inclusion memory at = _confirm(_txid(payout), MIN_CONFIRMATIONS);
        vm.expectEmit(address(portal));
        emit ChallengePortal.DepositStolen(_depositTxid(), _txid(payout));
        portal.proveSpend(_depositTxid(), _transactions(), payout, at);
        ChallengePortal.DepositRecord memory r = portal.depositOf(_depositTxid());
        assertEq(uint8(r.status), uint8(ChallengePortal.DepositStatus.Stolen));
        assertEq(r.payer, 4);
        // Places 0 to 3 freed.
        assertEq(r.freed, 0x0f);
        assertEq(portal.bondOf(4), 9 * SHARE);
        for (uint256 i = 0; i < OPERATORS; i++) {
            assertEq(portal.lockedOf(i), 0);
            if (i < 4) assertEq(portal.bondOf(i), 10 * SHARE);
        }
    }

    function test_releaseLapsed_freesAllFiveShares() public {
        _stockAndBonds(10);
        _openAndSign();
        vm.warp(portal.deadlineOf(_id(), EPOCH) + 1);
        portal.releaseLapsed(_id(), EPOCH, _id(), _context().assignment, new bytes32[](0));
        for (uint256 i = 0; i < OPERATORS; i++) {
            assertEq(portal.lockedOf(i), 0);
        }
    }
}

/// @dev The gas of what a deposit needs of the portal, with the design's five operators and the deploy
///      setting's three: the mint on the committee's word, at the first place of a full batch of 60, and
///      the second check, which works the deposit out in full. Every test is isolated,
///      so a figure is a whole transaction's: its base cost, its posted data and its execution, with
///      every storage slot it reaches cold. `forge test -vv` prints them. That setting holds only for
///      the tests a contract declares itself, so the two contracts below each declare theirs.
abstract contract DepositGasFixture is ChallengeFixture {
    using stdJson for string;

    function _label() internal view returns (string memory) {
        return string.concat(" with ", vm.toString(operatorCount), " operators");
    }

    function _measureMint() internal {
        _stockAndBonds(10);
        _openAndSign();
        // The first of 60 leaves has a sibling at each of the tree's six levels.
        bytes32 node = keccak256(abi.encode(_id(), record));
        bytes32[] memory proof = new bytes32[](6);
        for (uint256 i = 0; i < proof.length; i++) {
            proof[i] = keccak256(abi.encode("a sibling", i));
            node = keccak256(abi.encode(node, proof[i]));
        }
        uint64 end = uint64(vm.getBlockTimestamp());
        // forge-lint: disable-next-line(unsafe-typecast)
        ceremony.complete(EPOCH, uint40(_id()), 60, end, json.readBytes32(".outputKey"));
        ceremony.giveWord(EPOCH, node, bytes32(uint256(1)));
        vm.warp(portal.opensAt(_id(), EPOCH));
        ChallengePortal.Inclusion memory at = _confirm(_depositTxid(), MIN_CONFIRMATIONS);
        ChallengePortal.Record memory r = record;
        bytes memory s = signatures;
        portal.mint(_id(), EPOCH, r, s, proof, at);
        emit log_named_uint(string.concat("gas: a mint", _label()), vm.lastCallGas().gasTotalUsed);
    }

    function _measureCheck() internal {
        _stockAndBonds(10);
        _openAndSign();
        ChallengePortal.Deposit memory deposit = _deposit();
        bytes memory context = abi.encode(_context());
        bytes memory items = json.readBytes(".finalSignatures");
        portal.check(deposit, context, items);
        emit log_named_uint(string.concat("gas: a second check", _label()), vm.lastCallGas().gasTotalUsed);
        // An isolated call pays for its data. Without that these figures mean nothing.
        assertGt(vm.lastCallGas().gasTotalUsed, 21_000 + 16 * 128 * json.readBytes32Array(".messages").length);
    }
}

contract FiveOperatorsDepositGasTest is DepositGasFixture {
    function setUp() public {
        operatorCount = 5;
        fixtureFile = "test/fixtures/challengeset5.json";
        _deployAll();
    }

    /// forge-config: default.isolate = true
    function test_gas_mintOnTheCommitteesWord() public {
        _measureMint();
    }

    /// forge-config: default.isolate = true
    function test_gas_checkOfADeposit() public {
        _measureCheck();
    }
}

contract ThreeOperatorsDepositGasTest is DepositGasFixture {
    function setUp() public {
        _deployAll();
    }

    /// forge-config: default.isolate = true
    function test_gas_mintOnTheCommitteesWord() public {
        _measureMint();
    }

    /// forge-config: default.isolate = true
    function test_gas_checkOfADeposit() public {
        _measureCheck();
    }
}
