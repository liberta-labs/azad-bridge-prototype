use crate::config::Config;
use aztec::{context::PrivateContext, protocol::abis::gas_settings::GasSettings};

/// The most a transaction with these settings can cost its fee payer: each gas limit times the most it
/// offers per unit of that gas. Aztec charges no more than this, priority fee included, and the
/// teardown's gas sits inside the gas limits.
pub fn fee_limit(settings: GasSettings) -> u128 {
    (settings.gas_limits.da_gas as u128) * settings.max_fees_per_gas.fee_per_da_gas
        + (settings.gas_limits.l2_gas as u128) * settings.max_fees_per_gas.fee_per_l2_gas
}

/// Checks that the reserve may pay this transaction from its common Fee Juice: the calling function is
/// the transaction's first call, and the gas settings are within the caps.
///
/// The first call of a transaction is the only private call with no caller. A function that is the
/// first call makes every other call in the transaction itself, so when it makes only the claim or the
/// burn, nothing else runs at the reserve's cost.
///
/// The teardown's gas must be zero, because the reserve sets no teardown.
pub fn assert_first_call_within_caps(context: &mut PrivateContext, config: Config) {
    assert(context.maybe_msg_sender().is_none(), "The reserve pays only as the transaction's first call");
    let settings = context.gas_settings();
    assert(settings.gas_limits.da_gas <= config.max_da_gas, "DA gas limit over the cap");
    assert(settings.gas_limits.l2_gas <= config.max_l2_gas, "L2 gas limit over the cap");
    assert((settings.teardown_gas_limits.da_gas == 0) & (settings.teardown_gas_limits.l2_gas == 0), "No teardown");
    assert(settings.max_fees_per_gas.fee_per_da_gas <= config.max_fee_per_da_gas, "DA gas fee over the cap");
    assert(settings.max_fees_per_gas.fee_per_l2_gas <= config.max_fee_per_l2_gas, "L2 gas fee over the cap");
    assert(
        settings.max_priority_fees_per_gas.fee_per_da_gas <= config.max_priority_fee_per_da_gas,
        "DA priority fee over the cap",
    );
    assert(
        settings.max_priority_fees_per_gas.fee_per_l2_gas <= config.max_priority_fee_per_l2_gas,
        "L2 priority fee over the cap",
    );
}
