// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {AztecGate} from "../../src/AztecGate.sol";
import {AztecMessages, IAztecRollup} from "../../src/interfaces/IAztecMessages.sol";
import {MockAztecInbox, MockAztecOutbox, MockAztecRollup} from "../utils/MockAztecMessages.sol";

/// @dev The part of the portal and of the desk the gate reads when it is deployed.
contract GatedStandIn {
    // Named as the portal's and the desk's getters, which the gate calls.
    // forge-lint: disable-next-line(mixed-case-variable)
    address public immutable AZTEC;
    // forge-lint: disable-next-line(mixed-case-variable)
    uint256 public immutable DEPOSIT_UNIT;

    constructor(address aztec, uint256 unit) {
        AZTEC = aztec;
        DEPOSIT_UNIT = unit;
    }
}

/// @dev The gate's running total of what it has sent to Aztec and not taken back, with stand-ins for
///      the portal and the desk, whose calls the test makes itself.
contract AztecGateTest is Test {
    uint64 internal constant UNIT = 5_000_000;
    uint64 internal constant FEE = 10_000;
    bytes32 internal constant ZBTC = bytes32(uint256(0x2b7c));
    uint256 internal constant ROLLUP_VERSION = 7;
    bytes internal constant SCRIPT = hex"0014000000000000000000000000000000000000c0de";
    bytes32 internal constant REFUND_HASH = bytes32(uint256(0x4ef));
    bytes32 internal constant SECRET_HASH = bytes32(uint256(0x5ec2e7));

    MockAztecOutbox internal outbox;
    address internal portal;
    address internal desk;
    AztecGate internal gate;
    uint256 internal leaf;
    uint256 internal claims;

    function setUp() public {
        outbox = new MockAztecOutbox();
        MockAztecRollup rollup = new MockAztecRollup(new MockAztecInbox(), outbox, ROLLUP_VERSION);
        uint256 nonce = vm.getNonce(address(this));
        address gateAt = vm.computeCreateAddress(address(this), nonce + 2);
        portal = address(new GatedStandIn(gateAt, UNIT));
        desk = address(new GatedStandIn(gateAt, UNIT));
        gate = new AztecGate(
            AztecGate.Settings({rollup: IAztecRollup(address(rollup)), zbtc: ZBTC, portal: portal, desk: desk})
        );
        assertEq(address(gate), gateAt);
    }

    /// @dev Has the outbox prove a burn at a leaf of its own.
    function _burn() internal returns (AztecMessages.OutboxProof memory p) {
        AztecMessages.L2ToL1Msg memory m = AztecMessages.L2ToL1Msg({
            sender: AztecMessages.L2Actor(ZBTC, ROLLUP_VERSION),
            recipient: AztecMessages.L1Actor(address(gate), block.chainid),
            content: gate.burnContent(SCRIPT, FEE, REFUND_HASH, SECRET_HASH)
        });
        p.epoch = 1;
        p.numCheckpointsInEpoch = 1;
        p.leafIndex = leaf++;
        p.path = new bytes32[](4);
        outbox.prove(p.epoch, p.leafIndex, p.path.length, outbox.messageHash(m));
    }

    function _sendMint() internal {
        vm.prank(portal);
        gate.sendMint(bytes32(++claims));
    }

    function _sendRefund(uint64 amount) internal {
        vm.prank(desk);
        gate.sendRefund(SECRET_HASH, amount);
    }

    function _consume(AztecMessages.OutboxProof memory p) internal {
        vm.prank(desk);
        gate.consumeBurn(SCRIPT, FEE, REFUND_HASH, SECRET_HASH, p);
    }

    /// @dev Consumes `p` and expects the gate to refuse it, with `total` sent and not taken back.
    function _refused(AztecMessages.OutboxProof memory p, uint256 total) internal {
        vm.prank(desk);
        vm.expectRevert(abi.encodeWithSelector(AztecGate.AztecGate__MoreThanSent.selector, total, UNIT));
        gate.consumeBurn(SCRIPT, FEE, REFUND_HASH, SECRET_HASH, p);
    }

    function _taken(AztecMessages.OutboxProof memory p) internal view returns (bool) {
        return outbox.hasMessageBeenConsumedAtEpoch(p.epoch, 2 ** p.path.length + p.leafIndex);
    }

    // -------------------- The paths that move the total --------------------

    function test_onAztec_startsAtZero() public view {
        assertEq(gate.onAztec(), 0);
    }

    function test_sendMint_addsTheUnit() public {
        _sendMint();
        assertEq(gate.onAztec(), UNIT);
        _sendMint();
        assertEq(gate.onAztec(), 2 * UNIT);
    }

    function test_sendRefund_addsItsAmount() public {
        _sendRefund(12_345);
        assertEq(gate.onAztec(), 12_345);
        _sendRefund(UNIT);
        assertEq(gate.onAztec(), UNIT + 12_345);
    }

    function test_consumeBurn_takesTheUnitOff() public {
        _sendMint();
        _sendRefund(6_250);
        AztecMessages.OutboxProof memory p = _burn();
        _consume(p);
        assertEq(gate.onAztec(), 6_250);
        assertTrue(_taken(p));
    }

    // -------------------- Refusals --------------------

    /// @dev The limit: a burn beyond what was sent waits in the outbox, and a later mint lets it
    ///      through.
    function test_consumeBurn_refusesABurnBeyondTheTotalAndTakesItOnceAMintRaisedIt() public {
        AztecMessages.OutboxProof memory p = _burn();
        _refused(p, 0);
        assertFalse(_taken(p));
        assertEq(gate.onAztec(), 0);

        _sendMint();
        _consume(p);
        assertTrue(_taken(p));
        assertEq(gate.onAztec(), 0);
    }

    function test_consumeBurn_refusesWhileTheTotalIsShortOfAUnit() public {
        _sendRefund(UNIT - 1);
        AztecMessages.OutboxProof memory p = _burn();
        _refused(p, UNIT - 1);
        assertFalse(_taken(p));

        _sendRefund(1);
        _consume(p);
        assertEq(gate.onAztec(), 0);
    }

    function test_consumeBurn_refusesASecondBurnOfOneUnit() public {
        _sendMint();
        AztecMessages.OutboxProof memory first = _burn();
        AztecMessages.OutboxProof memory second = _burn();
        _consume(first);
        _refused(second, 0);
        assertFalse(_taken(second));
    }

    // -------------------- Fuzzing --------------------

    /// @dev Whatever mints and refunds were sent, burns are taken for each whole unit of them and the
    ///      next is refused, leaving what is short of a unit.
    function testFuzz_consumeBurn_takesOneBurnForEachWholeUnitSent(uint8 mints, uint64 refunded) public {
        mints = uint8(bound(mints, 0, 12));
        refunded = uint64(bound(refunded, 0, 4 * uint256(UNIT)));
        for (uint256 i = 0; i < mints; i++) {
            _sendMint();
        }
        if (refunded != 0) _sendRefund(refunded);

        uint256 sent = uint256(mints) * UNIT + refunded;
        for (uint256 i = 0; i < sent / UNIT; i++) {
            _consume(_burn());
        }
        AztecMessages.OutboxProof memory p = _burn();
        _refused(p, sent % UNIT);
        assertFalse(_taken(p));
        assertEq(gate.onAztec(), sent % UNIT);
    }

    /// @dev Any order of mints, refunds and burns: the total is what was sent less a unit for each
    ///      burn taken, and a burn is refused exactly when the total is short of a unit, with its
    ///      message left in the outbox.
    function testFuzz_onAztec_isWhatWasSentLessWhatWasTaken(uint256[] calldata steps) public {
        uint256 sent;
        uint256 taken;
        uint256 count = steps.length < 48 ? steps.length : 48;
        for (uint256 i = 0; i < count; i++) {
            uint256 kind = steps[i] % 3;
            if (kind == 0) {
                _sendMint();
                sent += UNIT;
            } else if (kind == 1) {
                // forge-lint: disable-next-line(unsafe-typecast)
                uint64 amount = uint64(bound(steps[i] >> 8, 1, 2 * uint256(UNIT)));
                _sendRefund(amount);
                sent += amount;
            } else {
                AztecMessages.OutboxProof memory p = _burn();
                if (sent - taken < UNIT) {
                    _refused(p, sent - taken);
                    assertFalse(_taken(p));
                } else {
                    _consume(p);
                    taken += UNIT;
                    assertTrue(_taken(p));
                }
            }
            assertEq(gate.onAztec(), sent - taken);
        }
    }
}
