//! TRIAL: what parts of a circuit check cost inside the prover. One program with four jobs, so each
//! can be run and counted on its own:
//!
//! - `ENCRYPT` makes the SHA-256 stream that encrypts a table and combines it with a buffer of
//!   that length (SPEC.md section 8, settled);
//! - `HASH` takes the SHA-256 of a buffer that size, which is the plain hash of the encrypted
//!   tables that an entry holds (SPEC.md section 8, settled);
//! - `COMMITMENTS` works out Celestia's commitments to the three blobs a buffer that size is cut
//!   into, which the rebuild works out for an opened copy (SPEC.md section 8, settled);
//! - `ADD` adds points with the prover's built-in BN254 addition. `prove` proves a small job of it
//!   to time the stages of a proof after the first, which work on a proof of one fixed shape and
//!   so cost about the same whatever was proven.

#![no_main]
sp1_zkvm::entrypoint!(main);

use sha2::{Digest, Sha256};
use sp1_lib::{bn254::Bn254Point, utils::AffinePoint};

const ENCRYPT: u8 = 1;
const ADD: u8 = 2;
const HASH: u8 = 3;
const COMMITMENTS: u8 = 4;

pub fn main() {
    let job = sp1_zkvm::io::read::<u8>();
    let size = sp1_zkvm::io::read::<u32>() as usize;
    let out: [u8; 32] = match job {
        ENCRYPT => encrypt(size),
        ADD => add(size),
        HASH => hash(size),
        COMMITMENTS => commitments(size),
        _ => panic!("no such job"),
    };
    sp1_zkvm::io::commit_slice(&out);
}

/// The stream of MGF1 with SHA-256: block `i` is the hash of the key and `i` as four bytes.
fn encrypt(len: usize) -> [u8; 32] {
    let key: [u8; 32] = sp1_zkvm::io::read_vec().try_into().unwrap();
    let mut table = vec![0x5au8; len];
    for (counter, chunk) in table.chunks_mut(32).enumerate() {
        let block = Sha256::new().chain_update(key).chain_update((counter as u32).to_be_bytes()).finalize();
        for (byte, pad) in chunk.iter_mut().zip(block) {
            *byte ^= pad;
        }
    }
    // A short digest of the result, so the work cannot be skipped.
    let mut fold = [0u8; 32];
    for chunk in table.chunks(32) {
        for (out, byte) in fold.iter_mut().zip(chunk) {
            *out ^= byte;
        }
    }
    fold
}

/// The SHA-256 of a buffer of `len` bytes, filled the way `encrypt` fills its own.
fn hash(len: usize) -> [u8; 32] {
    Sha256::digest(vec![0x5au8; len]).into()
}

/// Celestia's commitments to the three blobs a buffer of `len` bytes, filled the way `encrypt` fills
/// its own, is cut into: pieces of a third of its length, rounded up, the last taking what is left.
/// They are folded into one.
fn commitments(len: usize) -> [u8; 32] {
    let buffer = vec![0x5au8; len];
    let namespace = celestia::Namespace::v0([0x70; 10]);
    let mut fold = [0u8; 32];
    for blob in buffer.chunks(len.div_ceil(3)) {
        for (out, byte) in fold.iter_mut().zip(celestia::commitment(&namespace, blob)) {
            *out ^= byte;
        }
    }
    fold
}

/// `count` additions of the generator to a running point, each one a call to the built-in.
fn add(count: usize) -> [u8; 32] {
    let generator = Bn254Point::new([1, 0, 0, 0, 2, 0, 0, 0]);
    let mut sum = generator;
    sum.double();
    for _ in 0..count {
        sum.add_assign(&generator);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&sum.to_le_bytes()[..32]);
    out
}
