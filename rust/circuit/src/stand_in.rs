//! STUB: a stand-in for the statement a withdrawal proof proves, with a Groth16 key made by
//! arkworks. The real statement is stage 3's (SPEC.md section 12). The key's setup is drawn from
//! a public seed, so anyone can forge a proof under it: it is a test key, and a proof under it
//! shows nothing about a withdrawal.
//!
//! The statement is knowledge of a and b with a·b = x, for the one public input x. A circuit built
//! for one x takes a proof for that x as valid and gives up its secret on a proof for any other.
//! x is made from a circuit's ID by [`input_for`], so a proof for another circuit's ID is invalid.

use ark_bn254::{Bn254, Fr};
use sha2::{Digest, Sha256};
use ark_ff::{BigInteger, Field, PrimeField};
use ark_groth16::{Groth16, Proof, ProvingKey, VerifyingKey};
use ark_relations::{
    gr1cs::{ConstraintSynthesizer, ConstraintSystemRef, SynthesisError},
    lc,
};
use ark_snark::SNARK;
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;

/// The seed the setup draws from. It is public, which is what makes the key a test key.
const SETUP_SEED: [u8; 32] = *b"azad-btc stand-in statement key.";

/// Knowledge of a and b with a·b = x.
struct Product {
    a: Option<Fr>,
    b: Option<Fr>,
}

impl ConstraintSynthesizer<Fr> for Product {
    fn generate_constraints(self, cs: ConstraintSystemRef<Fr>) -> Result<(), SynthesisError> {
        let a = self.a.ok_or(SynthesisError::AssignmentMissing);
        let b = self.b.ok_or(SynthesisError::AssignmentMissing);
        let a_var = cs.new_witness_variable(|| a)?;
        let b_var = cs.new_witness_variable(|| b)?;
        let x_var = cs.new_input_variable(|| Ok(a? * b?))?;
        cs.enforce_r1cs_constraint(|| lc!() + a_var, || lc!() + b_var, || lc!() + x_var)
    }
}

fn setup() -> (ProvingKey<Bn254>, VerifyingKey<Bn254>) {
    let mut rng = ChaCha20Rng::from_seed(SETUP_SEED);
    Groth16::<Bn254>::circuit_specific_setup(Product { a: None, b: None }, &mut rng)
        .expect("the stand-in statement has a setup")
}

/// The public input for the circuit with this ID. A withdrawal proof's program outputs the ID of
/// the circuit it is for, and SP1 turns a program's output into a public input by hashing it with
/// SHA-256 and clearing the top three bits. x is made from the ID the same way.
pub fn input_for(id: &[u8; 32]) -> Fr {
    let mut digest: [u8; 32] = Sha256::digest(id).into();
    digest[0] &= 0b0001_1111;
    Fr::from_be_bytes_mod_order(&digest)
}

/// The stand-in statement's verifying key, the same on every call.
pub fn verifying_key() -> VerifyingKey<Bn254> {
    setup().1
}

/// A valid proof of the stand-in statement for `x`, with a = x and b = 1. The prover's randomness
/// is drawn from x, so one x always gives the same proof.
pub fn prove(x: Fr) -> Proof<Bn254> {
    let (key, _) = setup();
    let mut seed = [0; 32];
    seed.copy_from_slice(&x.into_bigint().to_bytes_le());
    let mut rng = ChaCha20Rng::from_seed(seed);
    Groth16::<Bn254>::prove(&key, Product { a: Some(x), b: Some(Fr::ONE) }, &mut rng).expect("x times one is x")
}
