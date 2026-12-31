//! The scripts of the proof transaction's three inputs, and their Taproot leaf hashes, which are
//! three of an entry's hashes (SPEC.md section 8, settled). An operator reveals one label for each
//! bit of its proof, each as the preimage of a hash in one of these scripts.
//!
//! They are byte for byte the scripts `src/challengeSet.ts` builds for its proof coins from the
//! same hashes, so the committee signs over transactions whose scripts this entry fixes.

use sha2::{Digest, Sha256};

/// A Tapscript input may put at most 1,000 items on the stack (BIP-342), so a proof of 2,032 bits
/// is revealed over three inputs.
pub const PROOF_COINS: usize = 3;
/// The leaf version of a Tapscript (BIP-341).
pub const LEAF_VERSION: u8 = 0xc0;

const OP_DUP: u8 = 0x76;
const OP_EQUAL: u8 = 0x87;
const OP_EQUALVERIFY: u8 = 0x88;
const OP_SWAP: u8 = 0x7c;
const OP_BOOLOR: u8 = 0x9b;
const OP_VERIFY: u8 = 0x69;
const OP_SHA256: u8 = 0xa8;
const OP_CHECKSIG: u8 = 0xac;
/// Pushes the 32 bytes that follow.
const OP_PUSHBYTES_32: u8 = 0x20;

/// Which bits each coin's script checks, from the first to one past the last: as evenly as they
/// go, the first coins taking the extra.
pub fn bit_ranges(bits: usize) -> [(usize, usize); PROOF_COINS] {
    let mut ranges = [(0, 0); PROOF_COINS];
    let mut from = 0;
    for (coin, range) in ranges.iter_mut().enumerate() {
        let to = from + (bits - from).div_ceil(PROOF_COINS - coin);
        *range = (from, to);
        from = to;
    }
    ranges
}

/// The reveal scripts of the three coins. Each takes one item off the stack for each of its bits
/// and insists that the item's SHA-256 is one of that bit's two label hashes. The first coin
/// checks the tables' key before its bits. The operator's signature comes last, so nobody else can
/// spend a coin with labels the operator revealed elsewhere.
pub fn reveal_scripts(label_hashes: &[[[u8; 32]; 2]], key_hash: &[u8; 32], operator_key: &[u8; 32]) -> [Vec<u8>; PROOF_COINS] {
    let ranges = bit_ranges(label_hashes.len());
    std::array::from_fn(|coin| {
        let (from, to) = ranges[coin];
        let mut script = Vec::with_capacity(35 + 73 * (to - from) + 34);
        if coin == 0 {
            script.push(OP_SHA256);
            push(&mut script, key_hash);
            script.push(OP_EQUALVERIFY);
        }
        for [zero, one] in &label_hashes[from..to] {
            script.extend([OP_SHA256, OP_DUP]);
            push(&mut script, zero);
            script.extend([OP_EQUAL, OP_SWAP]);
            push(&mut script, one);
            script.extend([OP_EQUAL, OP_BOOLOR, OP_VERIFY]);
        }
        push(&mut script, operator_key);
        script.push(OP_CHECKSIG);
        script
    })
}

/// A script's leaf hash (BIP-341): the tagged hash "TapLeaf" of the leaf version, the script's
/// length and the script.
pub fn leaf_hash(script: &[u8]) -> [u8; 32] {
    let tag = Sha256::digest(b"TapLeaf");
    Sha256::new()
        .chain_update(tag)
        .chain_update(tag)
        .chain_update([LEAF_VERSION])
        .chain_update(compact_size(script.len()))
        .chain_update(script)
        .finalize()
        .into()
}

fn push(script: &mut Vec<u8>, bytes: &[u8; 32]) {
    script.push(OP_PUSHBYTES_32);
    script.extend(bytes);
}

/// Bitcoin's variable-length count.
fn compact_size(n: usize) -> Vec<u8> {
    match n {
        0..0xfd => vec![n as u8],
        0xfd..=0xffff => [&[0xfd][..], &(n as u16).to_le_bytes()].concat(),
        _ => [&[0xfe][..], &u32::try_from(n).expect("a script is shorter than 4 GB").to_le_bytes()].concat(),
    }
}
