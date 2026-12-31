mod config;
mod messages;

use aztec::macros::aztec;

/// zBTC, the private wrapped bitcoin on Aztec (SPEC.md section 2.7, item 5; section 8, settled). Balances
/// are private notes, in satoshis, and the contract has no public balance at all (rule 18).
///
/// - A claim takes one unit for the portal's mint message whose claim hash is the hash of the secret
///   shown, and names the recipient in private. No Aztec address appears on L1 (section 2.2).
/// - A transfer moves any amount between private balances.
/// - A burn spends one whole unit and sends the portal a message naming a Bitcoin output script and the
///   operator's fee, after checking in private what the portal checks when it takes the message. It
///   carries two hashes of a secret the burner keeps (SPEC.md section 8, settled): the refund hash, which
///   the portal checks when the withdrawal is cancelled with the cancel key, and Aztec's hash of the
///   secret, under which the portal sends refunds. The message holds only a hash of these, so the burn
///   also posts them in the clear, in a public log under one fixed tag, where anyone can find the burn and
///   bring it to the portal. And it sends the burner an encrypted record of the burn (`BurnRecord`), which
///   their wallet keeps and finds again when restored from its seed.
/// - A refund claim takes the amount of the portal's refund message whose hash is the hash of the secret
///   shown: the unit of a cancelled withdrawal and the reservation bonds its request collected, or the
///   bonds alone once its payment is proven.
///
/// The contract keeps no supply of its own: the portal on L1 counts the mint and refund messages it sent
/// and the burns it took.
///
/// It trusts the portal and the rollup version it is deployed against, and nothing else. It has no owner
/// and no function that changes its settings.
#[aztec]
pub contract Zbtc {
    use crate::{
        config::Config,
        messages::{
            burn_content, burn_log, BURN_LOG_TAG, is_standard_script, MAX_SCRIPT_LEN, mint_content, refund_content,
            refund_hash, refund_secret_hash, script_halves,
        },
    };
    use aztec::{
        macros::{events::event, functions::{authorize_once, external, initializer, view}, storage::storage},
        messages::delivery::MessageDelivery,
        protocol::address::{AztecAddress, EthAddress},
        state_vars::{Owned, PublicImmutable},
    };
    use balance_set::BalanceSet;

    #[storage]
    struct Storage<Context> {
        config: PublicImmutable<Config, Context>,
        balances: Owned<BalanceSet<Context>, Context>,
    }

    /// A burn's record, sent encrypted to the burner. Their wallet keeps it, and finds it again by scanning
    /// the chain when it is restored from its seed. It holds no secret, because anyone the burner shows a
    /// viewing key to can read it, while the secret alone cancels the withdrawal and claims its refunds.
    /// The burner's wallet makes the secret from its seed and `secret_nonce`, and checks what it made
    /// against `secret_hash`. The script is padded and split as in the burn's public log.
    #[event]
    struct BurnRecord {
        secret_nonce: Field,
        secret_hash: Field,
        fee: u64,
        script_len: u32,
        script_high: Field,
        script_low: Field,
    }

    /// @param portal The portal on L1 that sends mint and refund messages and takes burns
    /// @param unit What one deposit is worth, in satoshis: a claim gives it and a burn spends it
    /// @param dust_limit The smallest Bitcoin output nodes relay, in satoshis. A burn's fee must leave the
    ///        payment at least this
    #[external("public")]
    #[initializer]
    fn constructor(portal: EthAddress, unit: u64, dust_limit: u64) {
        assert(!portal.is_zero(), "No portal");
        assert(unit > dust_limit, "The unit must exceed the dust limit");
        self.storage.config.initialize(Config { portal, unit, dust_limit });
    }

    #[external("private")]
    #[view]
    fn get_config() -> Config {
        self.storage.config.read()
    }

    /// Claims one unit for the portal's mint message whose claim hash is the hash of `secret`, and gives
    /// it to `recipient`. Anyone who knows the secret may claim, from any caller.
    ///
    /// Consuming the message emits its nullifier, so a message is claimed once. A wrong secret or index
    /// fails here in private and leaves no transaction behind, and a spent message's nullifier makes the
    /// node turn the transaction away.
    ///
    /// @param recipient Who receives the unit
    /// @param secret The secret behind the request's claim hash
    /// @param message_leaf_index Where the mint message sits in the L1-to-L2 message tree
    #[external("private")]
    fn claim(recipient: AztecAddress, secret: Field, message_leaf_index: Field) {
        let config = self.storage.config.read();
        self.context.consume_l1_to_l2_message(
            mint_content(config.unit),
            [secret],
            config.portal,
            message_leaf_index,
        );
        // Constrained delivery: the claimer may name someone else, who then gets a note they can read.
        self.storage.balances.at(recipient).add(config.unit as u128).deliver(
            MessageDelivery::onchain_constrained(),
        );
    }

    /// Claims the amount of the portal's refund message sent under Aztec's hash of `secret`, and gives it
    /// to `recipient`. Anyone who knows the secret may claim, from any caller; the cancel key, which a
    /// cancel makes public on L1, does not let anyone claim.
    ///
    /// @param recipient Who receives the refund
    /// @param amount The refund the message names, in satoshis
    /// @param secret The secret the burn's hashes were made from
    /// @param message_leaf_index Where the refund message sits in the L1-to-L2 message tree
    #[external("private")]
    fn claim_refund(recipient: AztecAddress, amount: u64, secret: Field, message_leaf_index: Field) {
        let config = self.storage.config.read();
        self.context.consume_l1_to_l2_message(refund_content(amount), [secret], config.portal, message_leaf_index);
        self.storage.balances.at(recipient).add(amount as u128).deliver(MessageDelivery::onchain_constrained());
    }

    /// Moves `amount` satoshis from the caller's balance to `to`'s.
    /// @param to The recipient
    /// @param amount The amount, in satoshis
    #[external("private")]
    fn transfer(to: AztecAddress, amount: u128) {
        let from = self.msg_sender();
        self.storage.balances.at(from).sub(amount).deliver(MessageDelivery::onchain_unconstrained());
        self.storage.balances.at(to).add(amount).deliver(MessageDelivery::onchain_constrained());
    }

    /// Spends one unit of `from`'s balance, sends the portal a burn message naming `script`, `fee` and the
    /// two hashes of `secret`, posts the same values in a public log under `BURN_LOG_TAG`, and sends
    /// `from` the burn's record (`BurnRecord`).
    /// `from` may call it with a nonce of zero; any other caller, such as the fee reserve, needs `from`'s
    /// authorization of exactly these arguments, which this call uses up.
    ///
    /// It checks what the portal checks when it takes the message, a standard output script and a fee
    /// that leaves the payment at least the dust limit, so a spent unit always has a withdrawal the
    /// portal can record.
    ///
    /// @param from Whose unit is burned
    /// @param script The Bitcoin output script to pay, padded with zeros to `MAX_SCRIPT_LEN` bytes
    /// @param script_len The script's length in bytes
    /// @param fee What the operator keeps, in satoshis: the payment is one unit less this
    /// @param secret A new secret the burner keeps: its cancel key cancels the withdrawal on L1, and the
    ///        secret itself claims the refund (`claim_refund`)
    /// @param secret_nonce The number the burner's wallet made `secret` from with its seed, which the
    ///        record keeps so that the wallet can make the secret again
    /// @param authwit_nonce Zero when `from` calls; otherwise the nonce in `from`'s authorization
    #[authorize_once("from", "authwit_nonce")]
    #[external("private")]
    fn burn(
        from: AztecAddress,
        script: [u8; MAX_SCRIPT_LEN],
        script_len: u32,
        fee: u64,
        secret: Field,
        secret_nonce: Field,
        authwit_nonce: Field,
    ) {
        let config = self.storage.config.read();
        assert(is_standard_script(script, script_len), "Not a standard output script");
        assert((fee as u128) + (config.dust_limit as u128) <= config.unit as u128, "Fee too high");

        self.storage.balances.at(from).sub(config.unit as u128).deliver(MessageDelivery::onchain_unconstrained());
        let refund = refund_hash(secret);
        let secret_hash = refund_secret_hash(secret);
        self.context.message_portal(config.portal, burn_content(fee, script, script_len, refund, secret_hash));
        // The log is not tied to a note, so nothing in the transaction can drop it while the message stays.
        self.context.emit_private_log_unsafe(BURN_LOG_TAG, burn_log(fee, script, script_len, refund, secret_hash));
        // The burner's own wallet makes this transaction, so the record needs no proof that it was encrypted
        // and tagged correctly: a wrong one would only lose the burner's own record.
        let (script_high, script_low) = script_halves(script);
        self.emit(BurnRecord { secret_nonce, secret_hash, fee, script_len, script_high, script_low }).deliver_to(
            from,
            MessageDelivery::onchain_unconstrained(),
        );
    }

    #[external("utility")]
    unconstrained fn balance_of(owner: AztecAddress) -> u128 {
        self.storage.balances.at(owner).balance_of()
    }
}
