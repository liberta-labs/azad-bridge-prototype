use aztec::protocol::{address::AztecAddress, traits::{Deserialize, Packable, Serialize}};
use std::meta::derive;

/// The reserve's settings, fixed at deployment: the token it pays claims and burns for, and the caps on
/// a transaction paid from its common Fee Juice. They are kept in one struct because a private read of a
/// `PublicImmutable` costs the same whatever it holds.
///
/// The caps bound what one transaction can cost the reserve, gas limit times fee per unit of gas, and
/// keep spam from outbidding real users for its balance with a higher priority fee. They are fixed, so a
/// rise in Aztec's base fee above `max_fee_per_*_gas` stops the reserve paying until a new one is
/// deployed.
///
/// @param zbtc The zBTC token
/// @param max_da_gas The most data-availability gas a paid transaction may reserve
/// @param max_l2_gas The most L2 gas a paid transaction may reserve
/// @param max_fee_per_da_gas The most a paid transaction may offer per unit of data-availability gas
/// @param max_fee_per_l2_gas The most a paid transaction may offer per unit of L2 gas
/// @param max_priority_fee_per_da_gas The most priority fee per unit of data-availability gas
/// @param max_priority_fee_per_l2_gas The most priority fee per unit of L2 gas
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Config {
    pub zbtc: AztecAddress,
    pub max_da_gas: u32,
    pub max_l2_gas: u32,
    pub max_fee_per_da_gas: u128,
    pub max_fee_per_l2_gas: u128,
    pub max_priority_fee_per_da_gas: u128,
    pub max_priority_fee_per_l2_gas: u128,
}
