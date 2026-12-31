// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {AztecMessages, IAztecInbox, IAztecOutbox, IAztecRollup} from "./interfaces/IAztecMessages.sol";
import {ZbtcMessagesLib} from "./libraries/ZbtcMessagesLib.sol";

/// @title IGated
/// @notice A bridge contract that names its gate to Aztec.
interface IGated {
    function AZTEC() external view returns (address);
    function DEPOSIT_UNIT() external view returns (uint256);
}

/// @title AztecGate
/// @notice The Aztec half of the portal (SPEC.md section 2.7, item 5; section 8, settled): it sends
///         zBTC's mint and refund messages to Aztec's inbox and takes zBTC's burn messages from Aztec's
///         outbox, for the bridge's own contracts. `ChallengePortal` sends a mint message when a
///         private request's deposit mints. `WithdrawalDesk` takes a burn as a private withdrawal
///         request, and sends refunds back to Aztec: the unit of a cancelled request, and the
///         reservation bonds a private request collected.
/// @dev It trusts one Aztec rollup version, read from `rollup` when it is deployed, and takes burn
///      messages only from the zBTC contract named then (SPEC.md section 2.7, item 5). The outbox
///      consumes each message once, so a burn becomes one withdrawal request.
///
///      A burn carries two hashes of a secret its user keeps (SPEC.md section 8, settled): the refund
///      hash, the SHA-256 of a cancel key made from the secret, which the desk checks at a cancel, and
///      Aztec's own hash of the secret, under which refunds are sent. Aztec pays a message out only to
///      whoever shows the secret behind the hash it was sent under, so a refund needs the secret itself
///      and not the cancel key, which a cancel makes public.
///
///      The gate keeps a running total, `onAztec`, of what it has sent to Aztec and not taken back,
///      and refuses a burn that would take it below zero (SPEC.md section 8, settled). Every message
///      to or from zBTC passes through here, and a unit of zBTC exists on a sound Aztec only where a
///      mint or a refund the gate sent was claimed, so a real burn is never refused. A false burn,
///      from a bug in zBTC or in Aztec's proofs, can then take at most what was sent to Aztec, and
///      never the bitcoin behind the public token. A refused burn reverts before the outbox uses its
///      message up, so it can be brought again once the total has risen.
contract AztecGate {
    // -------------------- Errors --------------------
    error AztecGate__InvalidSettings();
    error AztecGate__NotPortal(address caller);
    error AztecGate__NotDesk(address caller);
    error AztecGate__NotAField(bytes32 value);
    /// @notice A burn of `amount` would take the total sent to Aztec, `onAztec`, below zero.
    error AztecGate__MoreThanSent(uint256 onAztec, uint256 amount);

    // -------------------- Events --------------------
    /// @notice A mint message for one unit went to Aztec under `claimHash`.
    /// @param key The message's hash
    /// @param index The message's place in the L1-to-L2 message tree, which the claim names
    event MintSent(bytes32 indexed claimHash, bytes32 key, uint256 index);
    /// @notice A refund message for `amount` went to Aztec under `secretHash`.
    /// @param key The message's hash
    /// @param index The message's place in the L1-to-L2 message tree, which the claim names
    event RefundSent(bytes32 indexed secretHash, uint64 amount, bytes32 key, uint256 index);

    // -------------------- Types --------------------

    /// @notice The gate's settings, fixed at deployment.
    /// @param rollup The Aztec rollup whose inbox and outbox the gate uses, and whose version it trusts
    /// @param zbtc zBTC's Aztec address
    /// @param portal The only address that may send mint messages: the bridge's portal, which must
    ///        name this gate
    /// @param desk The only address that may take burns and send refunds: the bridge's withdrawal
    ///        desk, which must name this gate
    struct Settings {
        IAztecRollup rollup;
        bytes32 zbtc;
        address portal;
        address desk;
    }

    // -------------------- Immutables --------------------
    IAztecInbox public immutable INBOX;
    IAztecOutbox public immutable OUTBOX;
    uint256 public immutable ROLLUP_VERSION;
    bytes32 public immutable ZBTC;
    address public immutable PORTAL;
    address public immutable DESK;
    /// @notice What one deposit is worth, in satoshis, as the portal has it: each mint message is
    ///         for one unit.
    uint64 public immutable DEPOSIT_UNIT;

    // -------------------- State --------------------
    /// @notice What the gate has sent to Aztec and not taken back, in satoshis: a unit for each mint
    ///         message and the amount of each refund message, less a unit for each burn it took.
    uint256 public onAztec;

    // -------------------- Constructor --------------------
    /// @param s The settings
    constructor(Settings memory s) {
        if (
            address(s.rollup) == address(0) || s.zbtc == bytes32(0) || uint256(s.zbtc) > AztecMessages.MAX_FIELD_VALUE
                || s.portal == address(0) || s.desk == address(0)
        ) revert AztecGate__InvalidSettings();
        // The portal and the desk are deployed first, each told the address this gate would get.
        if (IGated(s.portal).AZTEC() != address(this) || IGated(s.desk).AZTEC() != address(this)) {
            revert AztecGate__InvalidSettings();
        }
        INBOX = s.rollup.getInbox();
        OUTBOX = s.rollup.getOutbox();
        ROLLUP_VERSION = s.rollup.getVersion();
        ZBTC = s.zbtc;
        PORTAL = s.portal;
        DESK = s.desk;
        // The transaction set keeps the unit in 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        DEPOSIT_UNIT = uint64(IGated(s.portal).DEPOSIT_UNIT());
    }

    // -------------------- Mints and refunds --------------------

    /// @notice Sends Aztec a mint message for one unit, which whoever knows the secret behind
    ///         `claimHash` claims on zBTC. Only the portal may call it, for a minted deposit.
    /// @param claimHash The private request's claim hash: Aztec's hash of the depositor's secret
    /// @return key The message's hash
    /// @return index The message's place in the L1-to-L2 message tree
    function sendMint(bytes32 claimHash) external returns (bytes32 key, uint256 index) {
        if (msg.sender != PORTAL) revert AztecGate__NotPortal(msg.sender);
        if (uint256(claimHash) > AztecMessages.MAX_FIELD_VALUE) revert AztecGate__NotAField(claimHash);
        onAztec += DEPOSIT_UNIT;
        (key, index) = INBOX.sendL2Message(
            AztecMessages.L2Actor(ZBTC, ROLLUP_VERSION), ZbtcMessagesLib.mintContent(DEPOSIT_UNIT), claimHash
        );
        emit MintSent(claimHash, key, index);
    }

    /// @notice Sends Aztec a refund message for `amount`, which whoever knows the secret behind
    ///         `secretHash` claims on zBTC. Only the desk may call it.
    /// @dev The desk sends the unit of a burn it cancelled, which the burn took off the total, and
    ///      the reservation bonds a private request collected, which it burned as the public token
    ///      first. So the amount moves to Aztec from the public token or comes back from a burn, and
    ///      the bitcoin behind it stays counted once.
    /// @param secretHash Aztec's hash of the secret, as the burn named it. zBTC took it as a field.
    /// @param amount The refund, in satoshis
    /// @return key The message's hash
    /// @return index The message's place in the L1-to-L2 message tree
    function sendRefund(bytes32 secretHash, uint64 amount) external returns (bytes32 key, uint256 index) {
        if (msg.sender != DESK) revert AztecGate__NotDesk(msg.sender);
        onAztec += amount;
        (key, index) = INBOX.sendL2Message(
            AztecMessages.L2Actor(ZBTC, ROLLUP_VERSION), ZbtcMessagesLib.refundContent(amount), secretHash
        );
        emit RefundSent(secretHash, amount, key, index);
    }

    // -------------------- Burns --------------------

    /// @notice Takes a proven burn message from the outbox, and a unit off the total sent to Aztec.
    ///         Only the desk may call it, which records the burn as a withdrawal request. A burn the
    ///         total does not cover is refused, and its message stays in the outbox.
    /// @param script The Bitcoin output script the burn names
    /// @param fee The operator's fee the burn names, in satoshis
    /// @param refundHash The SHA-256 of the burn's cancel key
    /// @param secretHash Aztec's hash of the burn's secret, under which refunds are sent
    /// @param proof Where the message sits in the outbox
    function consumeBurn(
        bytes calldata script,
        uint64 fee,
        bytes32 refundHash,
        bytes32 secretHash,
        AztecMessages.OutboxProof calldata proof
    ) external {
        if (msg.sender != DESK) revert AztecGate__NotDesk(msg.sender);
        uint256 total = onAztec;
        if (total < DEPOSIT_UNIT) revert AztecGate__MoreThanSent(total, DEPOSIT_UNIT);
        unchecked {
            onAztec = total - DEPOSIT_UNIT;
        }
        OUTBOX.consume(
            AztecMessages.L2ToL1Msg({
                sender: AztecMessages.L2Actor(ZBTC, ROLLUP_VERSION),
                recipient: AztecMessages.L1Actor(address(this), block.chainid),
                content: ZbtcMessagesLib.burnContent(script, fee, refundHash, secretHash)
            }),
            proof.epoch,
            proof.numCheckpointsInEpoch,
            proof.leafIndex,
            proof.path
        );
    }

    // -------------------- Message contents --------------------

    /// @notice A mint message's content (`ZbtcMessagesLib.mintContent`).
    function mintContent(uint64 unit) external pure returns (bytes32) {
        return ZbtcMessagesLib.mintContent(unit);
    }

    /// @notice A refund message's content (`ZbtcMessagesLib.refundContent`).
    function refundContent(uint64 amount) external pure returns (bytes32) {
        return ZbtcMessagesLib.refundContent(amount);
    }

    /// @notice A burn message's content (`ZbtcMessagesLib.burnContent`).
    function burnContent(bytes calldata script, uint64 fee, bytes32 refundHash, bytes32 secretHash)
        external
        pure
        returns (bytes32)
    {
        return ZbtcMessagesLib.burnContent(script, fee, refundHash, secretHash);
    }
}
