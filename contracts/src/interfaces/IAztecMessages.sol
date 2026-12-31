// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title AztecMessages
/// @notice The parts of Aztec's L1 messaging that the portal uses, in the shapes of Aztec's own
///         `DataStructures` and `Hash` libraries at the version the portal is deployed against (Aztec
///         6.1.0). A struct here encodes exactly as Aztec's does, so calls to the inbox and outbox
///         match their selectors.
library AztecMessages {
    /// @notice The largest element of Aztec's field: anything sent to Aztec must fit it.
    uint256 internal constant MAX_FIELD_VALUE = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000;

    /// @param actor The contract on L1
    /// @param chainId The L1 chain's ID
    struct L1Actor {
        address actor;
        uint256 chainId;
    }

    /// @param actor The contract's Aztec address
    /// @param version The Aztec rollup version
    struct L2Actor {
        bytes32 actor;
        uint256 version;
    }

    /// @param sender The Aztec contract that sent the message
    /// @param recipient The L1 contract that may consume it
    /// @param content The message's content, a field element
    struct L2ToL1Msg {
        L2Actor sender;
        L1Actor recipient;
        bytes32 content;
    }

    /// @notice Where an L2-to-L1 message sits in the outbox: the arguments `IAztecOutbox.consume`
    ///         takes after the message.
    /// @param epoch The Aztec epoch whose proof covers the message
    /// @param numCheckpointsInEpoch The epoch's checkpoint count, which picks the root the path is under
    /// @param leafIndex The message's place in that root's tree
    /// @param path The sibling path from the message to the root
    struct OutboxProof {
        uint256 epoch;
        uint256 numCheckpointsInEpoch;
        uint256 leafIndex;
        bytes32[] path;
    }

    /// @notice SHA-256 of `data`, cut to its first 31 bytes so that it fits Aztec's field. Aztec's
    ///         contracts work out the same value from the same bytes.
    function sha256ToField(bytes memory data) internal pure returns (bytes32) {
        return bytes32(bytes.concat(new bytes(1), bytes31(sha256(data))));
    }
}

/// @title IAztecRollup
/// @notice The part of an Aztec rollup the portal reads once, at deployment.
interface IAztecRollup {
    function getInbox() external view returns (IAztecInbox);
    function getOutbox() external view returns (IAztecOutbox);
    function getVersion() external view returns (uint256);
}

/// @title IAztecInbox
/// @notice Aztec's inbox on L1, which takes messages to Aztec contracts.
interface IAztecInbox {
    /// @notice Sends `content` to `recipient`, to be consumed by whoever shows the secret behind
    ///         `secretHash`. The recipient's address, the content and the secret hash must each fit
    ///         Aztec's field.
    /// @return key The message's hash
    /// @return index The message's place in the L1-to-L2 message tree
    function sendL2Message(AztecMessages.L2Actor memory recipient, bytes32 content, bytes32 secretHash)
        external
        returns (bytes32 key, uint256 index);
}

/// @title IAztecOutbox
/// @notice Aztec's outbox on L1, which holds the messages of proven epochs until their recipients
///         consume them.
interface IAztecOutbox {
    /// @notice Consumes `message` for its recipient, the caller. It reverts unless the message is in
    ///         the proven root of `epoch` at `leafIndex`, and it never consumes one message twice.
    /// @param message The message
    /// @param epoch The Aztec epoch whose proof covers the message
    /// @param numCheckpointsInEpoch The epoch's checkpoint count, which picks the root the path is under
    /// @param leafIndex The message's place in that root's tree
    /// @param path The sibling path from the message to the root
    function consume(
        AztecMessages.L2ToL1Msg calldata message,
        uint256 epoch,
        uint256 numCheckpointsInEpoch,
        uint256 leafIndex,
        bytes32[] calldata path
    ) external;

    /// @notice Whether the message with leaf ID `leafId` in `epoch` has been consumed. A message's leaf
    ///         ID is `2 ** path.length + leafIndex`, with the path and index given to `consume`.
    function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) external view returns (bool);
}
