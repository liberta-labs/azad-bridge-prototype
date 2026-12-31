// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {StubWithdrawalSet} from "../../src/StubWithdrawalSet.sol";
import {Secp256k1Lib} from "../../src/libraries/Secp256k1Lib.sol";

/// @dev The fixture's transaction IDs, connector keys and messages come from the client's own
///      transaction builder.
contract StubWithdrawalSetTest is Test {
    using stdJson for string;

    StubWithdrawalSet internal set;
    string internal json;

    function setUp() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile("test/fixtures/txset.json");
        set = _deploy(_configWaitingBlocks());
        uint256 count = _count("connectors");
        for (uint256 i = 0; i < count; i++) {
            _register(set, string.concat(".connectors[", vm.toString(i), "]"));
        }
    }

    // -------------------- Helpers --------------------

    function _configWaitingBlocks() internal view returns (uint16) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(json.readUint(".config.waitingBlocks"));
    }

    function _deploy(uint16 waitingBlocks) internal returns (StubWithdrawalSet) {
        return new StubWithdrawalSet(
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64(json.readUint(".config.depositUnit")),
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64(json.readUint(".config.ticket")),
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64(json.readUint(".config.dustLimit")),
            json.readBytesArray(".config.operatorScripts"),
            json.readBytes32(".config.verifierKey"),
            waitingBlocks
        );
    }

    /// @dev Registers the connector of the fixture entry at `at` and checks the key it gets.
    function _register(StubWithdrawalSet target, string memory at) internal {
        bytes32 outputKey = json.readBytes32(string.concat(at, ".outputKey"));
        target.registerConnector(
            outputKey, json.readUint(string.concat(at, ".hintX")), json.readUint(string.concat(at, ".hintY"))
        );
        assertEq(target.connectorKey(outputKey), json.readBytes32(string.concat(at, ".connectorKey")), at);
    }

    function _count(string memory list) internal view returns (uint256 count) {
        while (vm.keyExistsJson(json, string.concat(".", list, "[", vm.toString(count), "]"))) count++;
    }

    function _selector(string memory name) internal pure returns (bytes4) {
        bytes32 id = keccak256(bytes(name));
        if (id == keccak256("BadClaim")) return StubWithdrawalSet.StubWithdrawalSet__BadClaim.selector;
        if (id == keccak256("BadInputCount")) return StubWithdrawalSet.StubWithdrawalSet__BadInputCount.selector;
        if (id == keccak256("InputNotSegWit")) return StubWithdrawalSet.StubWithdrawalSet__InputNotSegWit.selector;
        if (id == keccak256("InputsTooSmall")) return StubWithdrawalSet.StubWithdrawalSet__InputsTooSmall.selector;
        if (id == keccak256("ChangeBelowDust")) return StubWithdrawalSet.StubWithdrawalSet__ChangeBelowDust.selector;
        if (id == keccak256("BadChangeScript")) return StubWithdrawalSet.StubWithdrawalSet__BadChangeScript.selector;
        if (id == keccak256("NotCanonical")) return StubWithdrawalSet.StubWithdrawalSet__NotCanonical.selector;
        if (id == keccak256("AmountTooLarge")) return StubWithdrawalSet.StubWithdrawalSet__AmountTooLarge.selector;
        revert("unknown error name in the fixture");
    }

    // -------------------- Settings --------------------

    function test_constructor_keepsTheSettings() public view {
        assertEq(set.operatorCount(), 3);
        assertEq(set.signaturesPerRequest(), 9);
        assertEq(set.operatorScript(2), json.readBytesArray(".config.operatorScripts")[2]);
        assertEq(set.DEPOSIT_UNIT(), json.readUint(".config.depositUnit"));
        assertEq(set.TICKET(), json.readUint(".config.ticket"));
        assertEq(set.VERIFIER_KEY(), json.readBytes32(".config.verifierKey"));
        assertEq(set.WAITING_BLOCKS(), json.readUint(".config.waitingBlocks"));
    }

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(uint64 unit, uint64 ticket, bytes[] memory scripts, bytes32 verifier, uint16 waiting) external {
        new StubWithdrawalSet(unit, ticket, 546, scripts, verifier, waiting);
    }

    function test_constructor_rejectsBadSettings() public {
        bytes[] memory scripts = json.readBytesArray(".config.operatorScripts");
        bytes32 verifier = json.readBytes32(".config.verifierKey");
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__InvalidParams.selector);
        this.build(1_000_000, 330, new bytes[](0), verifier, 3);
        // A deposit unit below the dust limit, a ticket below the Taproot dust limit, no waiting.
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__InvalidParams.selector);
        this.build(545, 330, scripts, verifier, 3);
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__InvalidParams.selector);
        this.build(1_000_000, 329, scripts, verifier, 3);
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__InvalidParams.selector);
        this.build(1_000_000, 330, scripts, verifier, 0);
        // A verifier key that is no curve point's x coordinate.
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__InvalidParams.selector);
        this.build(1_000_000, 330, scripts, bytes32(uint256(5)), 3);

        bytes[] memory many = new bytes[](set.MAX_OPERATORS() + 1);
        for (uint256 i = 0; i < many.length; i++) {
            many[i] = scripts[0];
        }
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__InvalidParams.selector);
        this.build(1_000_000, 330, many, verifier, 3);

        // An operator script that is not SegWit: a key hash, then an empty script.
        scripts[1] = hex"76a914bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb88ac";
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__InvalidParams.selector);
        this.build(1_000_000, 330, scripts, verifier, 3);
        scripts[1] = "";
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__InvalidParams.selector);
        this.build(1_000_000, 330, scripts, verifier, 3);
    }

    // -------------------- Connectors --------------------

    function test_registerConnector_checksTheHint() public {
        StubWithdrawalSet fresh = _deploy(_configWaitingBlocks());
        bytes32 outputKey = json.readBytes32(".connectors[0].outputKey");
        bytes32 connectorKey = json.readBytes32(".connectors[0].connectorKey");
        uint256 hintX = json.readUint(".connectors[0].hintX");
        uint256 hintY = json.readUint(".connectors[0].hintY");

        // Another committee's product, the right product's negation, and no point at all.
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__BadHint.selector);
        fresh.registerConnector(outputKey, json.readUint(".connectors[1].hintX"), json.readUint(".connectors[1].hintY"));
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__BadHint.selector);
        fresh.registerConnector(outputKey, hintX, Secp256k1Lib.P - hintY);
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__BadHint.selector);
        fresh.registerConnector(outputKey, hintX, hintY ^ 1);
        assertEq(fresh.connectorKey(outputKey), bytes32(0));

        vm.expectEmit(address(fresh));
        emit StubWithdrawalSet.ConnectorRegistered(outputKey, connectorKey);
        fresh.registerConnector(outputKey, hintX, hintY);
        assertEq(fresh.connectorKey(outputKey), connectorKey);

        // Registering again changes nothing, whatever the hint.
        vm.recordLogs();
        fresh.registerConnector(outputKey, 0, 0);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(fresh.connectorKey(outputKey), connectorKey);
    }

    function test_messages_needARegisteredConnector() public {
        StubWithdrawalSet fresh = _deploy(_configWaitingBlocks());
        bytes32 outputKey = json.readBytes32(".valid[0].outputKey");
        uint256 id = json.readUint(".valid[0].id");
        bytes32 claim = json.readBytes32(".valid[0].claim");
        bytes memory request = json.readBytes(".valid[0].request");

        // The deposit transaction does not involve the connector.
        assertEq(fresh.depositTransactionId(outputKey, id, claim, request), json.readBytes32(".valid[0].depositTxid"));
        bytes memory notRegistered =
            abi.encodeWithSelector(StubWithdrawalSet.StubWithdrawalSet__ConnectorNotRegistered.selector, outputKey);
        vm.expectRevert(notRegistered);
        fresh.message(outputKey, id, claim, request, "", 0);
        vm.expectRevert(notRegistered);
        fresh.messages(outputKey, id, claim, request);
    }

    /// @dev The number of blocks to wait is written into the connector's payout path, and its
    ///      encoding changes length at these values. A registration only succeeds when the
    ///      contract works out the same connector tweak the client made the hint from.
    function test_messages_matchTheBuilderForEveryLengthOfWaitingPeriod() public {
        uint256 count = _count("waiting");
        assertEq(count, 11);
        for (uint256 i = 0; i < count; i++) {
            string memory at = string.concat(".waiting[", vm.toString(i), "]");
            // forge-lint: disable-next-line(unsafe-typecast)
            StubWithdrawalSet other = _deploy(uint16(json.readUint(string.concat(at, ".waitingBlocks"))));
            _register(other, string.concat(at, ".connector"));
            bytes32 outputKey = json.readBytes32(string.concat(at, ".connector.outputKey"));
            uint256 id = json.readUint(string.concat(at, ".id"));
            bytes32 claim = json.readBytes32(string.concat(at, ".claim"));
            bytes memory request = json.readBytes(string.concat(at, ".request"));
            assertEq(
                other.messages(outputKey, id, claim, request), json.readBytes32Array(string.concat(at, ".messages")), at
            );
        }
    }

    // -------------------- Messages --------------------

    function test_messages_matchTheTransactionBuilder() public view {
        uint256 count = _count("valid");
        assertEq(count, 8);
        for (uint256 i = 0; i < count; i++) {
            string memory at = string.concat(".valid[", vm.toString(i), "]");
            bytes32 outputKey = json.readBytes32(string.concat(at, ".outputKey"));
            uint256 id = json.readUint(string.concat(at, ".id"));
            bytes32 claim = json.readBytes32(string.concat(at, ".claim"));
            bytes memory request = json.readBytes(string.concat(at, ".request"));
            bytes32[] memory expected = json.readBytes32Array(string.concat(at, ".messages"));
            bytes32[] memory claimTxids = json.readBytes32Array(string.concat(at, ".claimTxids"));

            set.validate(claim, request);
            bytes32 depositTxid = set.depositTransactionId(outputKey, id, claim, request);
            assertEq(depositTxid, json.readBytes32(string.concat(at, ".depositTxid")), at);
            assertEq(claimTxids.length, 3, at);
            for (uint256 operator = 0; operator < claimTxids.length; operator++) {
                assertEq(
                    set.claimTransactionId(depositTxid, operator, set.connectorKey(outputKey)), claimTxids[operator], at
                );
            }
            assertEq(set.messages(outputKey, id, claim, request), expected, at);
            for (uint256 m = 0; m < expected.length; m++) {
                assertEq(set.message(outputKey, id, claim, request, "", m), expected[m], at);
            }
        }
    }

    function test_messages_dependOnTheCommitteeKeyAndTheOperator() public view {
        // The first request of each of the two committees.
        bytes32 claim = json.readBytes32(".valid[0].claim");
        bytes memory request = json.readBytes(".valid[0].request");
        bytes32 a = json.readBytes32(".valid[0].outputKey");
        bytes32 b = json.readBytes32(".valid[4].outputKey");
        assertNotEq(a, b);
        assertEq(json.readBytes(".valid[4].request"), request);
        assertNotEq(set.depositTransactionId(a, 0, claim, request), set.depositTransactionId(b, 0, claim, request));
        assertNotEq(set.message(a, 0, claim, request, "", 0), set.message(b, 0, claim, request, "", 0));

        bytes32[] memory all = set.messages(a, 0, claim, request);
        for (uint256 i = 0; i < all.length; i++) {
            for (uint256 j = i + 1; j < all.length; j++) {
                assertNotEq(all[i], all[j]);
            }
        }
    }

    /// @dev The same coins under another claim value are another deposit transaction, so a copy
    ///      of a request cannot share its transaction ID.
    function test_messages_dependOnTheClaimValue() public view {
        bytes memory request = json.readBytes(".valid[0].request");
        bytes32 claim = json.readBytes32(".valid[0].claim");
        bytes32 outputKey = json.readBytes32(".valid[0].outputKey");
        bytes32 other = bytes32(uint256(claim) ^ 1);
        assertNotEq(
            set.depositTransactionId(outputKey, 0, claim, request),
            set.depositTransactionId(outputKey, 0, other, request)
        );
        assertNotEq(set.message(outputKey, 0, claim, request, "", 0), set.message(outputKey, 0, other, request, "", 0));
    }

    /// @dev A copy of a request, with the same coins and the same claim value, is queued under
    ///      another ID. The ceremony contract takes each message once, so the copy must share no
    ///      message with the original, whichever two IDs they have.
    function testFuzz_messages_differForEveryRequestId(uint64 a, uint64 b) public view {
        vm.assume(a != b);
        bytes memory request = json.readBytes(".valid[1].request");
        bytes32 claim = json.readBytes32(".valid[1].claim");
        bytes32 outputKey = json.readBytes32(".valid[1].outputKey");
        assertNotEq(
            set.depositTransactionId(outputKey, a, claim, request),
            set.depositTransactionId(outputKey, b, claim, request)
        );
        bytes32[] memory first = set.messages(outputKey, a, claim, request);
        bytes32[] memory second = set.messages(outputKey, b, claim, request);
        for (uint256 i = 0; i < first.length; i++) {
            for (uint256 j = 0; j < second.length; j++) {
                assertNotEq(first[i], second[j]);
            }
        }
    }

    function test_message_rejectsAnIdTheDepositCannotCarry() public {
        bytes memory request = json.readBytes(".valid[0].request");
        bytes32 claim = json.readBytes32(".valid[0].claim");
        bytes32 outputKey = json.readBytes32(".valid[0].outputKey");
        // The deposit transaction writes the ID in 8 bytes.
        uint256 largest = type(uint64).max;
        set.messages(outputKey, largest, claim, request);
        bytes memory tooLarge =
            abi.encodeWithSelector(StubWithdrawalSet.StubWithdrawalSet__BadRequestId.selector, largest + 1);
        vm.expectRevert(tooLarge);
        set.depositTransactionId(outputKey, largest + 1, claim, request);
        vm.expectRevert(tooLarge);
        set.message(outputKey, largest + 1, claim, request, "", 0);
        vm.expectRevert(tooLarge);
        set.messages(outputKey, largest + 1, claim, request);
    }

    function test_message_rejectsAnUnknownOperator() public {
        bytes memory request = json.readBytes(".valid[0].request");
        bytes32 claim = json.readBytes32(".valid[0].claim");
        bytes32 outputKey = json.readBytes32(".valid[0].outputKey");
        bytes memory noFourth = abi.encodeWithSelector(StubWithdrawalSet.StubWithdrawalSet__NoSuchOperator.selector, 3);
        // Messages 0 to 8 belong to the three operators. Message 9 would be a fourth's.
        set.message(outputKey, 0, claim, request, "", 8);
        vm.expectRevert(noFourth);
        set.message(outputKey, 0, claim, request, "", 9);
        vm.expectRevert(noFourth);
        set.operatorScript(3);
        vm.expectRevert(noFourth);
        set.claimTransactionId(bytes32(0), 3, bytes32(0));
    }

    function test_message_rejectsAContext() public {
        bytes memory request = json.readBytes(".valid[0].request");
        bytes32 claim = json.readBytes32(".valid[0].claim");
        bytes32 outputKey = json.readBytes32(".valid[0].outputKey");
        vm.expectRevert(StubWithdrawalSet.StubWithdrawalSet__UnexpectedContext.selector);
        set.message(outputKey, 0, claim, request, hex"00", 0);
    }

    function test_openBatch_takesEveryRequestOffered() public view {
        assertEq(set.openBatch(1, 0, 0), 0);
        assertEq(set.openBatch(7, 40, 100), 100);
    }

    // -------------------- Requests --------------------

    function test_validate_rejectsWhatTheClientRejects() public {
        uint256 count = _count("invalid");
        assertEq(count, 14);
        bytes32 outputKey = json.readBytes32(".connectors[0].outputKey");
        for (uint256 i = 0; i < count; i++) {
            string memory at = string.concat(".invalid[", vm.toString(i), "]");
            bytes32 claim = json.readBytes32(string.concat(at, ".claim"));
            bytes memory request = json.readBytes(string.concat(at, ".request"));
            bytes4 selector = _selector(json.readString(string.concat(at, ".error")));
            vm.expectPartialRevert(selector);
            set.validate(claim, request);
            vm.expectPartialRevert(selector);
            set.messages(outputKey, 0, claim, request);
        }
    }

    function test_validate_rejectsBytesThatAreNotARequest() public {
        bytes32 claim = json.readBytes32(".valid[0].claim");
        vm.expectRevert();
        set.validate(claim, hex"1234");
    }
}
