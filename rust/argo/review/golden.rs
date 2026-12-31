//! T2 of the azad-btc review: prints a hash of every instance garbled from a fixed list of
//! seeds and verifier keys, so that builds for different targets can be compared byte for
//! byte. The hash covers the serialized table, which holds the gid, then the secret and every
//! label pair, as the crate's golden-vector test does. A binary rather than a test, so that it
//! builds without the dev-dependencies, which do not build on big-endian targets.

use argo::garble::groth16_verifier::{VerifierKey, garble};
use ark_bn254::{Bn254, G1Affine, G2Affine};
use ark_ec::{AffineRepr, pairing::Pairing};
use ark_serialize::CanonicalSerialize;
use ark_std::UniformRand;
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;

/// The same keys as the crate's golden-vector test.
fn verifier_key<const N: usize>(seed: u8) -> VerifierKey<N> {
    let mut rng = ChaCha20Rng::from_seed([!seed; 32]);
    VerifierKey {
        G1: std::array::from_fn(|_| G1Affine::rand(&mut rng)),
        H1: G2Affine::rand(&mut rng),
        H2: G2Affine::rand(&mut rng),
        c: Bn254::pairing(G1Affine::rand(&mut rng), G2Affine::generator()).0,
    }
}

fn instance_hash<const N: usize>(seed: u8) -> String {
    let garbling = garble(&verifier_key::<N>(seed), [seed; 32]).unwrap();
    let mut bytes = Vec::new();
    garbling.table.serialize_compressed(&mut bytes).unwrap();
    garbling.secret.serialize_compressed(&mut bytes).unwrap();
    for pair in garbling.input_mac_key.label_pairs() {
        bytes.extend(pair.as_flattened());
    }
    blake3::hash(&bytes).to_hex().to_string()
}

fn main() {
    let endian = if cfg!(target_endian = "big") { "big" } else { "little" };
    println!(
        "target: {} {}, {}-bit, {}-endian",
        std::env::consts::ARCH,
        std::env::consts::OS,
        usize::BITS,
        endian
    );
    for seed in 0..4u8 {
        println!("N = 0, seed {seed}: {}", instance_hash::<0>(seed));
        println!("N = 1, seed {seed}: {}", instance_hash::<1>(seed));
        println!("N = 2, seed {seed}: {}", instance_hash::<2>(seed));
    }
}
