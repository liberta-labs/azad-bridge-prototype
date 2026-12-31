// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {AztecMessages, IAztecInbox, IAztecOutbox, IAztecRollup} from "../../src/interfaces/IAztecMessages.sol";
import {ZbtcMessagesLib} from "../../src/libraries/ZbtcMessagesLib.sol";

/// @notice A stand-in for Aztec's inbox that records what it was sent.
contract MockAztecInbox is IAztecInbox {
    AztecMessages.L2Actor public lastRecipient;
    bytes32 public lastContent;
    bytes32 public lastSecretHash;
    uint256 public sent;

    function sendL2Message(AztecMessages.L2Actor memory recipient, bytes32 content, bytes32 secretHash)
        external
        returns (bytes32 key, uint256 index)
    {
        lastRecipient = recipient;
        lastContent = content;
        lastSecretHash = secretHash;
        index = sent++;
        key = keccak256(abi.encode(recipient, content, secretHash, index));
    }
}

/// @notice A stand-in for Aztec's outbox. It takes any message whose hash the test marked as proven
///         for an epoch and leaf, once, and checks the recipient the way Aztec's outbox does.
contract MockAztecOutbox is IAztecOutbox {
    error MockAztecOutbox__NotProven();
    error MockAztecOutbox__AlreadyConsumed();
    error MockAztecOutbox__WrongRecipient();

    mapping(bytes32 key => bytes32 messageHash) public proven;
    mapping(bytes32 key => bool) public consumed;

    function prove(uint256 epoch, uint256 leafIndex, uint256 pathLength, bytes32 hash) external {
        proven[_key(epoch, 2 ** pathLength + leafIndex)] = hash;
    }

    function consume(
        AztecMessages.L2ToL1Msg calldata message,
        uint256 epoch,
        uint256,
        uint256 leafIndex,
        bytes32[] calldata path
    ) external {
        if (msg.sender != message.recipient.actor || block.chainid != message.recipient.chainId) {
            revert MockAztecOutbox__WrongRecipient();
        }
        bytes32 key = _key(epoch, 2 ** path.length + leafIndex);
        if (consumed[key]) revert MockAztecOutbox__AlreadyConsumed();
        if (proven[key] == bytes32(0) || proven[key] != messageHash(message)) revert MockAztecOutbox__NotProven();
        consumed[key] = true;
    }

    function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) external view returns (bool) {
        return consumed[_key(epoch, leafId)];
    }

    /// @notice The hash Aztec's outbox proves a message under.
    function messageHash(AztecMessages.L2ToL1Msg calldata m) public pure returns (bytes32) {
        return AztecMessages.sha256ToField(
            abi.encodePacked(m.sender.actor, m.sender.version, m.recipient.actor, m.recipient.chainId, m.content)
        );
    }

    function _key(uint256 epoch, uint256 leafId) internal pure returns (bytes32) {
        return keccak256(abi.encode(epoch, leafId));
    }
}

/// @notice A stand-in for an Aztec rollup that names a mock inbox and outbox.
contract MockAztecRollup is IAztecRollup {
    IAztecInbox internal immutable INBOX;
    IAztecOutbox internal immutable OUTBOX;
    uint256 internal immutable VERSION;

    constructor(IAztecInbox inbox, IAztecOutbox outbox, uint256 version) {
        INBOX = inbox;
        OUTBOX = outbox;
        VERSION = version;
    }

    function getInbox() external view returns (IAztecInbox) {
        return INBOX;
    }

    function getOutbox() external view returns (IAztecOutbox) {
        return OUTBOX;
    }

    function getVersion() external view returns (uint256) {
        return VERSION;
    }
}

/// @notice The message contents of `ZbtcMessagesLib`, as external calls a test can make with memory.
contract ZbtcContents {
    function mintContent(uint64 unit) external pure returns (bytes32) {
        return ZbtcMessagesLib.mintContent(unit);
    }

    function refundContent(uint64 amount) external pure returns (bytes32) {
        return ZbtcMessagesLib.refundContent(amount);
    }

    function burnContent(bytes calldata script, uint64 fee, bytes32 refundHash, bytes32 secretHash)
        external
        pure
        returns (bytes32)
    {
        return ZbtcMessagesLib.burnContent(script, fee, refundHash, secretHash);
    }
}
