// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {AztecMessages} from "../interfaces/IAztecMessages.sol";

/// @title ZbtcMessagesLib
/// @notice The contents of the messages between L1 and zBTC on Aztec (SPEC.md section 8, settled). Each
///         is SHA-256, cut to a field, of a tag and the message's fields, built from the same bytes as
///         zBTC's `mint_content`, `refund_content` and `burn_content`, so a change here is a change
///         there.
library ZbtcMessagesLib {
    error ZbtcMessagesLib__ScriptTooLong(uint256 length);

    /// @dev The longest standard output script: SegWit version 0 script hash or Taproot. A burn's
    ///      content carries the script padded with zeros to this length.
    uint256 internal constant MAX_SCRIPT_LENGTH = 34;
    bytes internal constant MINT_TAG = "azad-btc/zbtc/mint";
    bytes internal constant REFUND_TAG = "azad-btc/zbtc/refund";
    bytes internal constant BURN_TAG = "azad-btc/zbtc/burn";

    /// @notice A mint message's content: the tag "azad-btc/zbtc/mint" and the unit as 8 big-endian bytes.
    /// @param unit The unit, in satoshis
    function mintContent(uint64 unit) internal pure returns (bytes32) {
        return AztecMessages.sha256ToField(abi.encodePacked(MINT_TAG, unit));
    }

    /// @notice A refund message's content: the tag "azad-btc/zbtc/refund" and the amount as 8 big-endian
    ///         bytes.
    /// @param amount The refund, in satoshis
    function refundContent(uint64 amount) internal pure returns (bytes32) {
        return AztecMessages.sha256ToField(abi.encodePacked(REFUND_TAG, amount));
    }

    /// @notice A burn message's content: the tag "azad-btc/zbtc/burn", the fee as 8 big-endian bytes, the
    ///         script's length as one byte, the script padded with zeros to 34 bytes, the refund hash
    ///         and Aztec's hash of the burn's secret.
    /// @param script The Bitcoin output script, at most 34 bytes
    /// @param fee The operator's fee, in satoshis
    /// @param refundHash The SHA-256 of the burn's cancel key
    /// @param secretHash Aztec's hash of the burn's secret
    function burnContent(bytes calldata script, uint64 fee, bytes32 refundHash, bytes32 secretHash)
        internal
        pure
        returns (bytes32)
    {
        if (script.length > MAX_SCRIPT_LENGTH) revert ZbtcMessagesLib__ScriptTooLong(script.length);
        bytes memory padded = new bytes(MAX_SCRIPT_LENGTH);
        for (uint256 i; i < script.length; ++i) {
            padded[i] = script[i];
        }
        // The length is at most 34, so it fits one byte.
        // forge-lint: disable-next-line(unsafe-typecast)
        return AztecMessages.sha256ToField(
            abi.encodePacked(BURN_TAG, fee, uint8(script.length), padded, refundHash, secretHash)
        );
    }
}
