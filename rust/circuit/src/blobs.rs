//! How a copy's encrypted tables are published on Celestia (SPEC.md section 8, settled): cut into
//! [`BLOBS`] blobs by a pinned rule, each published under the operator's own namespace with share
//! version 0, and each named by Celestia's commitment to it. An entry holds the SHA-256 of the
//! three commitments, so the rebuild of an opened copy works them out from the tables and the
//! operator's address alone, and a challenger checks a kept copy's blobs against them.

use crate::Error;
use celestia::{commitment, Namespace};
use sha2::{Digest, Sha256};

/// The blobs a copy's encrypted tables are cut into. A Celestia transaction holds at most 8 MiB
/// (CIP-38), and a circuit's tables of about 18 MB take three.
pub const BLOBS: usize = 3;

/// The operator's namespace: version 0, with the first ten bytes of its EVM address as the part of
/// the ID that a user picks.
pub fn namespace(operator: &[u8; 20]) -> Namespace {
    let mut sub_id = [0u8; 10];
    sub_id.copy_from_slice(&operator[..10]);
    Namespace::v0(sub_id)
}

/// The blobs `tables` is cut into: from the start, pieces of the tables' length over [`BLOBS`],
/// rounded up, and the last piece takes what is left.
pub fn cut(tables: &[u8]) -> [&[u8]; BLOBS] {
    let piece = tables.len().div_ceil(BLOBS);
    std::array::from_fn(|i| &tables[(i * piece).min(tables.len())..((i + 1) * piece).min(tables.len())])
}

/// Celestia's commitment to each blob of `tables`, published by the operator whose address is
/// `operator`. Tables too short to give every blob a byte have none.
pub fn commitments(tables: &[u8], operator: &[u8; 20]) -> Result<[[u8; 32]; BLOBS], Error> {
    let pieces = cut(tables);
    if pieces.iter().any(|piece| piece.is_empty()) {
        return Err(Error::Form(format!("{} bytes of tables cannot be cut into {BLOBS} blobs", tables.len())));
    }
    let namespace = namespace(operator);
    Ok(pieces.map(|piece| commitment(&namespace, piece)))
}

/// What an entry holds of the commitments: the SHA-256 of the three, in order.
pub fn commitments_hash(commitments: &[[u8; 32]; BLOBS]) -> [u8; 32] {
    Sha256::digest(commitments.concat()).into()
}
