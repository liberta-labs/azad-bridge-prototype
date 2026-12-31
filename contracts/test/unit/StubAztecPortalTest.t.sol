// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {StubAztecPortal} from "../../src/StubAztecPortal.sol";
import {AztecMessages, IAztecRollup} from "../../src/interfaces/IAztecMessages.sol";
import {MockAztecInbox, MockAztecOutbox, MockAztecRollup, ZbtcContents} from "../utils/MockAztecMessages.sol";

contract StubAztecPortalTest is Test {
    StubAztecPortal internal portal;
    MockAztecInbox internal inbox;
    MockAztecOutbox internal outbox;
    MockAztecRollup internal rollup;
    ZbtcContents internal contents;

    address internal minter = makeAddr("minter");
    bytes32 internal constant ZBTC = bytes32(uint256(0x1234));
    uint256 internal constant VERSION = 7;
    uint64 internal constant UNIT = 5_000_000;
    uint64 internal constant DUST = 546;
    uint256 internal constant MAX_FIELD_VALUE = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000;
    bytes32 internal constant REFUND_HASH = bytes32(uint256(0xaaaa));
    bytes32 internal constant SECRET_HASH = bytes32(uint256(0xbbbb));

    function setUp() public {
        inbox = new MockAztecInbox();
        outbox = new MockAztecOutbox();
        rollup = new MockAztecRollup(inbox, outbox, VERSION);
        portal = new StubAztecPortal(_settings());
        contents = new ZbtcContents();
    }

    function _settings() internal view returns (StubAztecPortal.Settings memory) {
        return StubAztecPortal.Settings({
            rollup: IAztecRollup(address(rollup)), zbtc: ZBTC, minter: minter, depositUnit: UNIT, dustLimit: DUST
        });
    }

    function _segwitScript() internal pure returns (bytes memory) {
        return abi.encodePacked(hex"0014", bytes20(0x1111111111111111111111111111111111111111));
    }

    /// @dev Marks the burn of `script` and `fee` as proven at epoch 3, leaf 1, under a path of two
    ///      siblings, and returns where it sits.
    function _proveBurn(bytes memory script, uint64 fee) internal returns (AztecMessages.OutboxProof memory p) {
        AztecMessages.L2ToL1Msg memory m = AztecMessages.L2ToL1Msg({
            sender: AztecMessages.L2Actor(ZBTC, VERSION),
            recipient: AztecMessages.L1Actor(address(portal), block.chainid),
            content: contents.burnContent(script, fee, REFUND_HASH, SECRET_HASH)
        });
        outbox.prove(3, 1, 2, outbox.messageHash(m));
        p = _at();
    }

    function _at() internal pure returns (AztecMessages.OutboxProof memory p) {
        p.epoch = 3;
        p.numCheckpointsInEpoch = 1;
        p.leafIndex = 1;
        p.path = new bytes32[](2);
    }

    // -------------------- Settings --------------------

    function test_constructor_readsTheRollupOnce() public view {
        assertEq(address(portal.INBOX()), address(inbox));
        assertEq(address(portal.OUTBOX()), address(outbox));
        assertEq(portal.ROLLUP_VERSION(), VERSION);
        assertEq(portal.ZBTC(), ZBTC);
    }

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(StubAztecPortal.Settings memory s) external {
        new StubAztecPortal(s);
    }

    function test_constructor_refusesBadSettings() public {
        StubAztecPortal.Settings memory s = _settings();
        s.zbtc = bytes32(0);
        vm.expectRevert(StubAztecPortal.StubAztecPortal__InvalidSettings.selector);
        this.build(s);

        s = _settings();
        s.zbtc = bytes32(MAX_FIELD_VALUE + 1);
        vm.expectRevert(StubAztecPortal.StubAztecPortal__InvalidSettings.selector);
        this.build(s);

        s = _settings();
        s.minter = address(0);
        vm.expectRevert(StubAztecPortal.StubAztecPortal__InvalidSettings.selector);
        this.build(s);

        s = _settings();
        s.dustLimit = UNIT;
        vm.expectRevert(StubAztecPortal.StubAztecPortal__InvalidSettings.selector);
        this.build(s);
    }

    // -------------------- Mints and refunds --------------------

    function test_sendMint_sendsOneUnitToZbtcUnderTheClaimHash() public {
        bytes32 claimHash = bytes32(uint256(42));
        vm.prank(minter);
        (bytes32 key, uint256 index) = portal.sendMint(claimHash);

        (bytes32 actor, uint256 version) = inbox.lastRecipient();
        assertEq(actor, ZBTC);
        assertEq(version, VERSION);
        assertEq(inbox.lastContent(), contents.mintContent(UNIT));
        assertEq(inbox.lastSecretHash(), claimHash);
        assertEq(index, 0);
        assertEq(
            key, keccak256(abi.encode(AztecMessages.L2Actor(ZBTC, VERSION), contents.mintContent(UNIT), claimHash, 0))
        );
        assertEq(portal.mintCount(), 1);
    }

    function test_sendMint_takesTheMinterOnly() public {
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StubAztecPortal.StubAztecPortal__NotMinter.selector, stranger));
        portal.sendMint(bytes32(uint256(42)));
    }

    function test_sendMint_refusesAClaimHashOutsideTheField() public {
        bytes32 tooLarge = bytes32(MAX_FIELD_VALUE + 1);
        vm.prank(minter);
        vm.expectRevert(abi.encodeWithSelector(StubAztecPortal.StubAztecPortal__NotAField.selector, tooLarge));
        portal.sendMint(tooLarge);
    }

    function test_sendRefund_sendsTheAmountUnderTheSecretHash() public {
        vm.prank(minter);
        portal.sendRefund(SECRET_HASH, 12_345);
        assertEq(inbox.lastContent(), contents.refundContent(12_345));
        assertEq(inbox.lastSecretHash(), SECRET_HASH);

        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StubAztecPortal.StubAztecPortal__NotMinter.selector, stranger));
        portal.sendRefund(SECRET_HASH, 1);
    }

    // -------------------- Burns --------------------

    function test_consumeBurn_recordsAProvenBurnForAnyCaller() public {
        bytes memory script = _segwitScript();
        AztecMessages.OutboxProof memory p = _proveBurn(script, 10_000);

        vm.expectEmit(address(portal));
        emit StubAztecPortal.BurnRecorded(0, script, 10_000, REFUND_HASH, SECRET_HASH);
        vm.prank(makeAddr("anyone"));
        uint256 id = portal.consumeBurn(script, 10_000, REFUND_HASH, SECRET_HASH, p);

        assertEq(id, 0);
        assertEq(portal.burnCount(), 1);
        StubAztecPortal.Burn memory b = portal.burnOf(0);
        assertEq(b.fee, 10_000);
        assertEq(b.script, script);
        assertEq(b.refundHash, REFUND_HASH);
        assertEq(b.secretHash, SECRET_HASH);
        assertTrue(outbox.hasMessageBeenConsumedAtEpoch(3, (1 << 2) + 1));
    }

    function test_consumeBurn_takesAMessageOnce() public {
        bytes memory script = _segwitScript();
        AztecMessages.OutboxProof memory p = _proveBurn(script, 10_000);
        portal.consumeBurn(script, 10_000, REFUND_HASH, SECRET_HASH, p);

        vm.expectRevert(MockAztecOutbox.MockAztecOutbox__AlreadyConsumed.selector);
        portal.consumeBurn(script, 10_000, REFUND_HASH, SECRET_HASH, p);
    }

    function test_consumeBurn_refusesAMessageWithOtherContents() public {
        bytes memory script = _segwitScript();
        AztecMessages.OutboxProof memory p = _proveBurn(script, 10_000);

        vm.expectRevert(MockAztecOutbox.MockAztecOutbox__NotProven.selector);
        portal.consumeBurn(script, 10_001, REFUND_HASH, SECRET_HASH, p);
        vm.expectRevert(MockAztecOutbox.MockAztecOutbox__NotProven.selector);
        portal.consumeBurn(script, 10_000, SECRET_HASH, REFUND_HASH, p);
    }

    function test_consumeBurn_checksTheScriptAndFeeAsTheDeskDoes() public {
        bytes memory script = _segwitScript();

        vm.expectRevert(StubAztecPortal.StubAztecPortal__BadScript.selector);
        portal.consumeBurn(hex"6a00", 10_000, REFUND_HASH, SECRET_HASH, _at());

        uint64 tooHigh = UNIT - DUST + 1;
        vm.expectRevert(abi.encodeWithSelector(StubAztecPortal.StubAztecPortal__FeeTooHigh.selector, tooHigh));
        portal.consumeBurn(script, tooHigh, REFUND_HASH, SECRET_HASH, _at());

        uint64 highest = UNIT - DUST;
        AztecMessages.OutboxProof memory p = _proveBurn(script, highest);
        portal.consumeBurn(script, highest, REFUND_HASH, SECRET_HASH, p);
    }
}
