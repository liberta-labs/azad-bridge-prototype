mod checks;
mod config;

use aztec::macros::aztec;

/// The fee reserve: pays Aztec's fees for zBTC's claims, refund claims and burns, so that a fee payer of
/// the user's own does not link their transactions (SPEC.md section 8, settled, on how users pay Aztec's
/// fees). It has no owner and no function that moves Fee Juice out: Aztec spends a fee payer's Fee Juice
/// only on fees.
///
/// Its Fee Juice is common: anyone adds to it with `fund`, from Fee Juice bridged to the reserve on L1.
/// The balance is public, so anyone can see when it runs low. Each claim it pays uses up a mint or refund
/// message the portal sent, and each burn a whole unit, so every fee it pays buys a real claim or burn.
/// The portal sends a refund only for a burn it took, so refund claims cost the reserve no more than one
/// per burn and one per paid withdrawal that collected bonds. It pays for nothing else:
/// each user's own transactions, such as transfers, are paid from that user's credit in `FeeCredit`, a
/// contract of its own with a balance of its own.
///
/// A claim or burn it pays must be the transaction's first call and makes the claim or burn itself, its
/// gas settings must be within the caps, and every check is private: a failed private check leaves no
/// transaction to pay for. The claim or burn, what it uses up and what it gives, happens before setup
/// ends, and Aztec keeps the setup's effects when a later part of a transaction reverts. A claim or burn
/// the reserve cannot cover is turned away by the node and costs nothing.
///
/// Every transaction it pays names it as the fee payer, so the payer does not tell one user from
/// another.
#[aztec]
pub contract FeeReserve {
    use crate::{checks::{assert_first_call_within_caps, fee_limit}, config::Config};
    use aztec::{
        macros::{functions::{allow_phase_change, external, initializer, view}, storage::storage},
        protocol::{address::AztecAddress, constants::FEE_JUICE_ADDRESS},
        state_vars::PublicImmutable,
    };
    use fee_juice_interface::FeeJuice;
    use zbtc_contract::Zbtc;

    #[storage]
    struct Storage<Context> {
        config: PublicImmutable<Config, Context>,
    }

    /// @param zbtc The zBTC token
    /// @param max_da_gas The most data-availability gas a paid transaction may reserve
    /// @param max_l2_gas The most L2 gas a paid transaction may reserve
    /// @param max_fee_per_da_gas The most it may offer per unit of data-availability gas
    /// @param max_fee_per_l2_gas The most it may offer per unit of L2 gas
    /// @param max_priority_fee_per_da_gas The most priority fee per unit of data-availability gas
    /// @param max_priority_fee_per_l2_gas The most priority fee per unit of L2 gas
    #[external("public")]
    #[initializer]
    fn constructor(
        zbtc: AztecAddress,
        max_da_gas: u32,
        max_l2_gas: u32,
        max_fee_per_da_gas: u128,
        max_fee_per_l2_gas: u128,
        max_priority_fee_per_da_gas: u128,
        max_priority_fee_per_l2_gas: u128,
    ) {
        assert(!zbtc.is_zero(), "No token");
        self.storage.config.initialize(
            Config {
                zbtc,
                max_da_gas,
                max_l2_gas,
                max_fee_per_da_gas,
                max_fee_per_l2_gas,
                max_priority_fee_per_da_gas,
                max_priority_fee_per_l2_gas,
            },
        );
    }

    #[external("private")]
    #[view]
    fn get_config() -> Config {
        self.storage.config.read()
    }

    /// Claims a zBTC mint message for `recipient` and pays the transaction. See `Zbtc::claim` for the
    /// arguments.
    #[external("private")]
    #[allow_phase_change]
    fn claim(recipient: AztecAddress, secret: Field, message_leaf_index: Field) {
        let config = self.storage.config.read();
        assert_first_call_within_caps(self.context, config);
        self.call(Zbtc::at(config.zbtc).claim(recipient, secret, message_leaf_index));
        self.context.set_as_fee_payer();
        self.context.end_setup();
    }

    /// Claims a zBTC refund message for `recipient` and pays the transaction. See `Zbtc::claim_refund` for
    /// the arguments.
    #[external("private")]
    #[allow_phase_change]
    fn claim_refund(recipient: AztecAddress, amount: u64, secret: Field, message_leaf_index: Field) {
        let config = self.storage.config.read();
        assert_first_call_within_caps(self.context, config);
        self.call(Zbtc::at(config.zbtc).claim_refund(recipient, amount, secret, message_leaf_index));
        self.context.set_as_fee_payer();
        self.context.end_setup();
    }

    /// Burns one of `from`'s units through zBTC, with `from`'s authorization of the reserve as caller,
    /// and pays the transaction. See `Zbtc::burn` for the arguments.
    #[external("private")]
    #[allow_phase_change]
    fn burn(
        from: AztecAddress,
        script: [u8; 34],
        script_len: u32,
        fee: u64,
        secret: Field,
        secret_nonce: Field,
        authwit_nonce: Field,
    ) {
        let config = self.storage.config.read();
        assert_first_call_within_caps(self.context, config);
        self.call(Zbtc::at(config.zbtc).burn(from, script, script_len, fee, secret, secret_nonce, authwit_nonce));
        self.context.set_as_fee_payer();
        self.context.end_setup();
    }

    /// Takes Fee Juice bridged to the reserve on L1 into its common Fee Juice. The transaction pays its
    /// own fee out of the amount, so funding never costs the reserve: an amount below the transaction's
    /// fee limit is refused.
    /// @param amount The amount bridged, in Fee Juice's smallest unit
    /// @param secret The secret behind the bridge message's secret hash
    /// @param message_leaf_index Where the bridge message sits in the L1-to-L2 message tree
    #[external("private")]
    #[allow_phase_change]
    fn fund(amount: u128, secret: Field, message_leaf_index: Field) {
        assert(amount >= fee_limit(self.context.gas_settings()), "Amount below the fee limit");
        self.call(FeeJuice::at(FEE_JUICE_ADDRESS).claim(self.address, amount, secret, message_leaf_index));
        self.context.set_as_fee_payer();
        self.context.end_setup();
    }
}
