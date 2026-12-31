//! The statement a circuit is built for (SPEC.md section 12, "Stage 2 build order", step 5): an
//! SP1 proof that the claim program ran to its end and committed what a claim through this circuit
//! commits. The circuit's key is SP1's Groth16 key with all five public inputs of such a proof
//! folded in, so a proof made for another program, for another circuit or by another release of
//! the prover is one the circuit takes as invalid.
//!
//! STUB: what the claim program proves is a stand-in. It commits the ID of the circuit it is run
//! for and checks nothing, so a valid proof shows nothing about a withdrawal. The real statement
//! is stage 3's (SPEC.md section 12).

use crate::{circuit_key, CircuitKey, Error};
use ark_bn254::{Bn254, Fr};
use ark_groth16::VerifyingKey;
use sp1_proof_check::{folded_inputs, posted_proof, verifying_key, KEY_BYTES};

/// What the claim program commits when it is run for the circuit with this ID. STUB: the ID alone.
pub fn committed(id: &[u8; 32]) -> &[u8] {
    id
}

/// The five public inputs of a proof that the program with `claim_key` ran for the circuit with
/// this ID.
pub fn inputs(claim_key: &[u8; 32], id: &[u8; 32]) -> [Fr; 5] {
    folded_inputs(claim_key, committed(id))
}

/// SP1's Groth16 verifying key, the key every circuit is built for.
pub fn verifier_key() -> Result<VerifyingKey<Bn254>, Error> {
    verifying_key(KEY_BYTES).map_err(|e| Error::Key(format!("SP1's key does not read: {e:?}")))
}

/// The key of the circuit with this ID, for the claim program with `claim_key`.
pub fn key(claim_key: &[u8; 32], id: &[u8; 32]) -> Result<CircuitKey, Error> {
    circuit_key(&verifier_key()?, &inputs(claim_key, id))
}

/// The proof inside a posted SP1 proof, which an operator reveals bit by bit. A proof made under
/// another key than SP1's is refused, and so is one that carries another exit code, recursion root
/// or nonce than a circuit folds in: a circuit takes such a proof as invalid, and an operator has
/// to learn that before it reveals one.
pub fn proof(posted: &[u8]) -> Result<ark_groth16::Proof<Bn254>, Error> {
    let posted = posted_proof(posted, KEY_BYTES).map_err(|e| Error::Form(format!("not a proof under SP1's key: {e:?}")))?;
    if !posted.carries_the_folded_inputs() {
        return Err(Error::Form("the proof carries another exit code, recursion root or nonce than a circuit folds in".into()));
    }
    Ok(posted.proof)
}
