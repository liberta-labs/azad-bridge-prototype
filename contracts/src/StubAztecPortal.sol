// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {AztecMessages, IAztecInbox, IAztecOutbox, IAztecRollup} from "./interfaces/IAztecMessages.sol";
import {ZbtcMessagesLib} from "./libraries/ZbtcMessagesLib.sol";

/// @title StubAztecPortal
/// @notice STUB. A stand-in for the bridge's gate to Aztec (`AztecGate`), for tests of zBTC on Aztec
///         alone. It sends the gate's messages to Aztec's inbox and takes the gate's burn messages from
///         Aztec's outbox, with two stand-ins for the bridge around them:
///         - A trusted key, the minter, sends a mint message for any claim hash and a refund message
///           for any amount, where the gate takes them from the portal and the desk. The minter must
///           never be used where zBTC has value.
///         - A burn is only recorded here, where the desk takes it as a withdrawal request. It keeps
///           no total of what it sent, so it takes any proven burn, where the gate refuses one
///           beyond what it has sent to Aztec and not taken back.
/// @dev It trusts one Aztec rollup version, read from `rollup` when it is deployed, and takes burn
///      messages only from the zBTC contract named then (SPEC.md section 2.7, item 5). Anyone may
///      bring a proven burn message, since a burn names no caller on L1 (section 2.3). The outbox
///      consumes each message once.
contract StubAztecPortal {
    // -------------------- Errors --------------------
    error StubAztecPortal__InvalidSettings();
    error StubAztecPortal__NotMinter(address caller);
    error StubAztecPortal__NotAField(bytes32 value);
    error StubAztecPortal__BadScript();
    error StubAztecPortal__FeeTooHigh(uint64 fee);

    // -------------------- Events --------------------
    /// @notice A mint message for one unit went to Aztec under `claimHash`.
    /// @param key The message's hash
    /// @param index The message's place in the L1-to-L2 message tree, which the claim names
    event MintSent(bytes32 indexed claimHash, bytes32 key, uint256 index);
    /// @notice A refund message for `amount` went to Aztec under `secretHash`.
    /// @param key The message's hash
    /// @param index The message's place in the L1-to-L2 message tree, which the claim names
    event RefundSent(bytes32 indexed secretHash, uint64 amount, bytes32 key, uint256 index);
    /// @notice A burn message was taken from the outbox and recorded as burn `id`.
    event BurnRecorded(uint256 indexed id, bytes script, uint64 fee, bytes32 refundHash, bytes32 secretHash);

    // -------------------- Types --------------------

    /// @notice The portal's settings, fixed at deployment.
    /// @param rollup The Aztec rollup whose inbox and outbox the portal uses, and whose version it trusts
    /// @param zbtc zBTC's Aztec address
    /// @param minter STUB: the key that sends mint and refund messages
    /// @param depositUnit What one deposit is worth, in satoshis: each mint message is for one unit
    /// @param dustLimit The smallest Bitcoin output nodes relay, in satoshis
    struct Settings {
        IAztecRollup rollup;
        bytes32 zbtc;
        address minter;
        uint64 depositUnit;
        uint64 dustLimit;
    }

    /// @notice A recorded burn.
    /// @param fee What the operator keeps, in satoshis: the payment is one unit less this
    /// @param script The Bitcoin output script to pay
    /// @param refundHash The SHA-256 of the burn's cancel key
    /// @param secretHash Aztec's hash of the burn's secret
    struct Burn {
        uint64 fee;
        bytes script;
        bytes32 refundHash;
        bytes32 secretHash;
    }

    // -------------------- Immutables --------------------
    IAztecInbox public immutable INBOX;
    IAztecOutbox public immutable OUTBOX;
    uint256 public immutable ROLLUP_VERSION;
    bytes32 public immutable ZBTC;
    /// @notice STUB: the only address that may send mint and refund messages.
    address public immutable MINTER;
    uint64 public immutable DEPOSIT_UNIT;
    uint64 public immutable DUST_LIMIT;

    // -------------------- State --------------------
    /// @notice The number of mint messages sent.
    uint256 public mintCount;
    /// @notice The number of burns recorded.
    uint256 public burnCount;
    mapping(uint256 id => Burn) internal _burns;

    // -------------------- Constructor --------------------
    /// @param s The settings
    constructor(Settings memory s) {
        if (
            address(s.rollup) == address(0) || s.zbtc == bytes32(0) || uint256(s.zbtc) > AztecMessages.MAX_FIELD_VALUE
                || s.minter == address(0) || s.depositUnit <= s.dustLimit
        ) revert StubAztecPortal__InvalidSettings();
        INBOX = s.rollup.getInbox();
        OUTBOX = s.rollup.getOutbox();
        ROLLUP_VERSION = s.rollup.getVersion();
        ZBTC = s.zbtc;
        MINTER = s.minter;
        DEPOSIT_UNIT = s.depositUnit;
        DUST_LIMIT = s.dustLimit;
    }

    // -------------------- Mints --------------------

    /// @notice STUB: sends Aztec a mint message for one unit, which whoever knows the secret behind
    ///         `claimHash` claims on zBTC. Only the minter may call it.
    /// @param claimHash The hash of the depositor's secret, as Aztec hashes a message's secret
    /// @return key The message's hash
    /// @return index The message's place in the L1-to-L2 message tree
    function sendMint(bytes32 claimHash) external returns (bytes32 key, uint256 index) {
        if (msg.sender != MINTER) revert StubAztecPortal__NotMinter(msg.sender);
        if (uint256(claimHash) > AztecMessages.MAX_FIELD_VALUE) revert StubAztecPortal__NotAField(claimHash);
        mintCount++;
        (key, index) = INBOX.sendL2Message(
            AztecMessages.L2Actor(ZBTC, ROLLUP_VERSION), ZbtcMessagesLib.mintContent(DEPOSIT_UNIT), claimHash
        );
        emit MintSent(claimHash, key, index);
    }

    /// @notice STUB: sends Aztec a refund message for `amount`, which whoever knows the secret behind
    ///         `secretHash` claims on zBTC. Only the minter may call it.
    /// @param secretHash Aztec's hash of the secret
    /// @param amount The refund, in satoshis
    /// @return key The message's hash
    /// @return index The message's place in the L1-to-L2 message tree
    function sendRefund(bytes32 secretHash, uint64 amount) external returns (bytes32 key, uint256 index) {
        if (msg.sender != MINTER) revert StubAztecPortal__NotMinter(msg.sender);
        if (uint256(secretHash) > AztecMessages.MAX_FIELD_VALUE) revert StubAztecPortal__NotAField(secretHash);
        (key, index) = INBOX.sendL2Message(
            AztecMessages.L2Actor(ZBTC, ROLLUP_VERSION), ZbtcMessagesLib.refundContent(amount), secretHash
        );
        emit RefundSent(secretHash, amount, key, index);
    }

    // -------------------- Burns --------------------

    /// @notice Takes a proven burn message from the outbox and records the burn. Anyone may call it.
    /// @dev The script and fee are checked as `WithdrawalDesk.requestWithdrawal` checks them. zBTC checks
    ///      the same before it burns, so a proven burn message always passes.
    /// @param script The Bitcoin output script the burn names: key hash, script hash, SegWit version 0
    ///        or Taproot
    /// @param fee The operator's fee the burn names, in satoshis
    /// @param refundHash The SHA-256 of the burn's cancel key
    /// @param secretHash Aztec's hash of the burn's secret
    /// @param proof Where the message sits in the outbox
    /// @return id The burn's number
    function consumeBurn(
        bytes calldata script,
        uint64 fee,
        bytes32 refundHash,
        bytes32 secretHash,
        AztecMessages.OutboxProof calldata proof
    ) external returns (uint256 id) {
        if (!_isStandardScript(script)) revert StubAztecPortal__BadScript();
        if (uint256(fee) + DUST_LIMIT > DEPOSIT_UNIT) revert StubAztecPortal__FeeTooHigh(fee);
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
        id = burnCount++;
        Burn storage b = _burns[id];
        b.fee = fee;
        b.script = script;
        b.refundHash = refundHash;
        b.secretHash = secretHash;
        emit BurnRecorded(id, script, fee, refundHash, secretHash);
    }

    /// @notice The burn recorded as `id`.
    function burnOf(uint256 id) external view returns (Burn memory) {
        return _burns[id];
    }

    // -------------------- Internal --------------------

    /// @dev The output scripts `WithdrawalDesk` pays: key hash, script hash, SegWit version 0 key hash or
    ///      script hash, and Taproot.
    function _isStandardScript(bytes calldata s) internal pure returns (bool) {
        if (s.length == 25) {
            return s[0] == 0x76 && s[1] == 0xa9 && s[2] == 0x14 && s[23] == 0x88 && s[24] == 0xac;
        }
        if (s.length == 23) return s[0] == 0xa9 && s[1] == 0x14 && s[22] == 0x87;
        if (s.length == 22) return s[0] == 0x00 && s[1] == 0x14;
        if (s.length == 34) return (s[0] == 0x00 || s[0] == 0x51) && s[1] == 0x20;
        return false;
    }
}
