//! The encryption of a circuit's tables (SPEC.md section 8, settled). The tables are combined by
//! XOR with SHA-256 in counter mode, the way MGF1 builds its stream: block i of the stream is the
//! SHA-256 of the key and of i as four bytes, most significant first. The key is 32 bytes, derived
//! from the circuit's seed by a hash with a tag of its own, so Argo's draws from the seed stay as
//! they are. A key encrypts one table once, so the stream needs no nonce, and the entry's hash of
//! the encrypted tables stands in for an integrity tag.

use crate::tag;
use sha2::{Digest, Sha256};

/// The word hashed before the seed to make the key: the tag's text, filled out with zeros.
pub const KEY_TAG: [u8; 32] = tag(b"azad-btc tables key");

/// The key to the tables of the circuit `seed` builds.
pub fn tables_key(seed: &[u8; 32]) -> [u8; 32] {
    Sha256::new().chain_update(KEY_TAG).chain_update(seed).finalize().into()
}

/// Combines `bytes` with the stream under `key`. The same call encrypts and decrypts.
pub fn apply_stream(key: &[u8; 32], bytes: &mut [u8]) {
    for (counter, chunk) in bytes.chunks_mut(32).enumerate() {
        let counter = u32::try_from(counter).expect("a table is far shorter than 2^32 blocks of the stream");
        let block = Sha256::new().chain_update(key).chain_update(counter.to_be_bytes()).finalize();
        chunk.iter_mut().zip(block).for_each(|(byte, pad)| *byte ^= pad);
    }
}
