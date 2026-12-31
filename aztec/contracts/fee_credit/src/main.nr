use aztec::macros::aztec;

/// The fee credit: pays each user's own Aztec transactions, such as zBTC transfers, from a private credit
/// that only that user can spend (SPEC.md section 8, settled, on how users pay Aztec's fees). It has no
/// owner, no settings and no function that moves Fee Juice out: Aztec spends a fee payer's Fee Juice
/// only on fees.
///
/// It is a contract of its own, beside the fee reserve, so that its Fee Juice is a balance of its own:
/// claims and burns, which the reserve pays, can never use Fee Juice that backs a credit, and every
/// credit stays backed.
///
/// - A user loads a credit with `load_credit` from Fee Juice bridged to this contract under the hash of
///   a secret. The bridge message names this contract and not the user, so only the secret ties the
///   deposit on L1 to the credit.
/// - `pay_fee` charges the caller's credit the transaction's whole fee limit before setup ends, so a
///   transaction that reverts later still pays from its own credit. What the transaction does not use
///   stays in this contract's balance, owned by no credit.
///
/// Every transaction it pays names it as the fee payer, so the payer does not tell one user from
/// another.
#[aztec]
pub contract FeeCredit {
    use aztec::{
        macros::{functions::{allow_phase_change, external}, storage::storage},
        messages::delivery::MessageDelivery,
        protocol::{abis::gas_settings::GasSettings, address::AztecAddress, constants::FEE_JUICE_ADDRESS},
        state_vars::Owned,
    };
    use balance_set::BalanceSet;
    use fee_juice_interface::FeeJuice;

    #[storage]
    struct Storage<Context> {
        credits: Owned<BalanceSet<Context>, Context>,
    }

    /// The most a transaction with these settings can cost its fee payer: each gas limit times the most
    /// it offers per unit of that gas. Aztec charges no more than this, priority fee included, and the
    /// teardown's gas sits inside the gas limits.
    #[contract_library_method]
    fn fee_limit(settings: GasSettings) -> u128 {
        (settings.gas_limits.da_gas as u128) * settings.max_fees_per_gas.fee_per_da_gas
            + (settings.gas_limits.l2_gas as u128) * settings.max_fees_per_gas.fee_per_l2_gas
    }

    /// Takes Fee Juice bridged to this contract on L1 as the caller's credit, less this transaction's fee
    /// limit, which pays for the transaction. So a new user needs no other payer for their first
    /// transaction.
    /// @param amount The amount bridged, in Fee Juice's smallest unit
    /// @param secret The secret behind the bridge message's secret hash
    /// @param message_leaf_index Where the bridge message sits in the L1-to-L2 message tree
    #[external("private")]
    #[allow_phase_change]
    fn load_credit(amount: u128, secret: Field, message_leaf_index: Field) {
        let owner = self.msg_sender();
        let charged = fee_limit(self.context.gas_settings());
        assert(amount >= charged, "Amount below the fee limit");
        self.call(FeeJuice::at(FEE_JUICE_ADDRESS).claim(self.address, amount, secret, message_leaf_index));
        self.storage.credits.at(owner).add(amount - charged).deliver(MessageDelivery::onchain_unconstrained());
        self.context.set_as_fee_payer();
        self.context.end_setup();
    }

    /// Pays the caller's transaction from the caller's credit, which is charged the transaction's whole
    /// fee limit. The caller calls it first, before the calls the fee pays for.
    #[external("private")]
    #[allow_phase_change]
    fn pay_fee() {
        let owner = self.msg_sender();
        let charged = fee_limit(self.context.gas_settings());
        self.storage.credits.at(owner).sub(charged).deliver(MessageDelivery::onchain_unconstrained());
        self.context.set_as_fee_payer();
        self.context.end_setup();
    }

    #[external("utility")]
    unconstrained fn credit_of(owner: AztecAddress) -> u128 {
        self.storage.credits.at(owner).balance_of()
    }
}
