//! A circuit's ID (SPEC.md section 8, settled). It is folded into the key a circuit is built for,
//! so a proof made for another circuit's ID is one this circuit takes as invalid.
//!
//! The ID is the SHA-256 of Solidity's standard encoding of six words: a tag, the chain's ID, the
//! address of the contract the circuit is committed to, the operator's address, the operator's
//! commit number and the copy's position in that commit. Numbers are big-endian and fill their
//! word from the right, and an address is the low 20 bytes of its word. Nobody posts an ID: a
//! checker works it out from the entry's place, so no two circuits can share one.

use crate::tag;
use sha2::{Digest, Sha256};

/// The first word: the tag's text, filled out with zeros.
pub const TAG: [u8; 32] = tag(b"azad-btc circuit id");

/// Where a circuit is committed: everything its ID is made from besides the tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Place {
    pub chain_id: u64,
    pub contract: [u8; 20],
    pub operator: [u8; 20],
    pub commit: u64,
    pub position: u32,
}

pub fn circuit_id(place: &Place) -> [u8; 32] {
    let mut words = [[0u8; 32]; 6];
    words[0] = TAG;
    words[1][24..].copy_from_slice(&place.chain_id.to_be_bytes());
    words[2][12..].copy_from_slice(&place.contract);
    words[3][12..].copy_from_slice(&place.operator);
    words[4][24..].copy_from_slice(&place.commit.to_be_bytes());
    words[5][28..].copy_from_slice(&place.position.to_be_bytes());
    Sha256::digest(words.concat()).into()
}
