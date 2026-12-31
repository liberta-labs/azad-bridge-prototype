use aztec::protocol::{address::EthAddress, traits::{Deserialize, Packable, Serialize}};
use std::meta::derive;

/// zBTC's settings, fixed at deployment. They are kept in one struct because a private read of a
/// `PublicImmutable` costs the same whatever it holds.
/// @param portal The portal on L1 that sends mint messages and takes burns
/// @param unit What one deposit is worth, in satoshis
/// @param dust_limit The smallest Bitcoin output nodes relay, in satoshis
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Config {
    pub portal: EthAddress,
    pub unit: u64,
    pub dust_limit: u64,
}
