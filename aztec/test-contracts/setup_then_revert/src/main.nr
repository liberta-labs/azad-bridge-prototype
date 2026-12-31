use aztec::macros::aztec;

/// TEST ONLY: never deployed outside the tests. It makes a zBTC claim or burn in a transaction's setup
/// phase, the way the fee reserve does, and then enqueues a public call that always reverts. A
/// transaction the reserve pays has no later part to revert, since the reserve makes the only call, so
/// this contract stands in for one to show what the reserve relies on: a later revert keeps what the
/// claim or burn used up and gave.
///
/// It pays its own fees from Fee Juice it claims with `fund`.
#[aztec]
pub contract SetupThenRevert {
    use aztec::{
        macros::functions::{allow_phase_change, external},
        protocol::{address::AztecAddress, constants::FEE_JUICE_ADDRESS},
    };
    use fee_juice_interface::FeeJuice;
    use zbtc_contract::Zbtc;

    /// Takes Fee Juice bridged to this contract on L1, paying the transaction from it.
    #[external("private")]
    #[allow_phase_change]
    fn fund(amount: u128, secret: Field, message_leaf_index: Field) {
        self.call(FeeJuice::at(FEE_JUICE_ADDRESS).claim(self.address, amount, secret, message_leaf_index));
        self.context.set_as_fee_payer();
        self.context.end_setup();
    }

    #[external("private")]
    #[allow_phase_change]
    fn claim_then_revert(zbtc: AztecAddress, recipient: AztecAddress, secret: Field, message_leaf_index: Field) {
        self.call(Zbtc::at(zbtc).claim(recipient, secret, message_leaf_index));
        self.context.set_as_fee_payer();
        self.context.end_setup();
        self.enqueue_self.revert_always();
    }

    #[external("private")]
    #[allow_phase_change]
    fn burn_then_revert(
        zbtc: AztecAddress,
        from: AztecAddress,
        script: [u8; 34],
        script_len: u32,
        fee: u64,
        secret: Field,
        secret_nonce: Field,
        authwit_nonce: Field,
    ) {
        self.call(Zbtc::at(zbtc).burn(from, script, script_len, fee, secret, secret_nonce, authwit_nonce));
        self.context.set_as_fee_payer();
        self.context.end_setup();
        self.enqueue_self.revert_always();
    }

    #[external("public")]
    fn revert_always() {
        assert(false, "The later part reverts");
    }
}
