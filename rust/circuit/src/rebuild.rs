//! What a proof of a circuit's rebuild shows (SPEC.md section 8, settled). A checker rebuilds an
//! opened copy from its seed. One that finds the copy's entry differs from the rebuild proves the
//! rebuild, and the contract compares what the proof shows with the entry the operator committed.
//! The checker on an ordinary machine and the program inside the prover both work the rebuild out
//! with this code, so the two cannot disagree on what a seed gives.
//!
//! A rebuild works out Celestia's commitments to the encrypted tables' blobs in full, from the
//! tables and the operator's namespace, so an operator posts nothing for an opened copy but its
//! seed.
//!
//! The proof's public values name everything the rebuild depends on: the claim program's key and
//! the circuit's ID, which make the circuit's key, the seed, the operator's x-only key, which is in
//! the reveal scripts, and the operator's address, which names its namespace. A proof of a rebuild
//! with any of them changed has other public values, so it shows nothing about this copy.

use crate::{blobs, build, claim, locks, Circuit, Error};
use sha2::{Digest, Sha256};

/// What a rebuild is of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Statement {
    /// The key of the claim program the circuit is built for.
    pub claim_key: [u8; 32],
    /// The circuit's ID.
    pub id: [u8; 32],
    pub seed: [u8; 32],
    /// The x-only key of the operator that committed the circuit.
    pub operator_key: [u8; 32],
    /// The EVM address of the same operator.
    pub operator: [u8; 20],
}

/// What a rebuild gives: the hashes of an entry that the seed fixes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rebuilt {
    /// SHA-256 of the encrypted tables.
    pub tables: [u8; 32],
    /// SHA-256 of Celestia's commitments to the encrypted tables' blobs.
    pub commitments: [u8; 32],
    /// The leaf hash of each proof coin's reveal script.
    pub proof_inputs: [[u8; 32]; 3],
    /// SHA-256 of the circuit's secret.
    pub cancel: [u8; 32],
}

/// What `circuit` gives for the operator with `operator_key` and the address `operator`.
pub fn rebuilt(circuit: &Circuit, operator_key: &[u8; 32], operator: &[u8; 20]) -> Result<Rebuilt, Error> {
    let locks = locks(circuit, operator_key);
    let commitments = blobs::commitments_hash(&blobs::commitments(&circuit.tables, operator)?);
    Ok(Rebuilt {
        tables: Sha256::digest(&circuit.tables).into(),
        commitments,
        proof_inputs: locks.proof_inputs(),
        cancel: locks.cancel_hash,
    })
}

/// Rebuilds the circuit a statement names, from nothing but the statement.
pub fn run(statement: &Statement) -> Result<Rebuilt, Error> {
    let key = claim::key(&statement.claim_key, &statement.id)?;
    let circuit = build(&key, statement.seed)?;
    rebuilt(&circuit, &statement.operator_key, &statement.operator)
}

/// The bytes of [`public_values`].
pub const PUBLIC_BYTES: usize = 11 * 32;

/// The proof's public values: eleven 32-byte words, as Solidity's `abi.encode` lays them out. They
/// are the claim program's key, the circuit's ID, the seed, the operator's key, the operator's
/// address in the low 20 bytes of its word, the hash of the encrypted tables, the hash of their
/// commitments, the three proof inputs and the cancel.
pub fn public_values(statement: &Statement, rebuilt: &Rebuilt) -> [u8; PUBLIC_BYTES] {
    let mut operator = [0u8; 32];
    operator[12..].copy_from_slice(&statement.operator);
    let words = [
        statement.claim_key,
        statement.id,
        statement.seed,
        statement.operator_key,
        operator,
        rebuilt.tables,
        rebuilt.commitments,
        rebuilt.proof_inputs[0],
        rebuilt.proof_inputs[1],
        rebuilt.proof_inputs[2],
        rebuilt.cancel,
    ];
    let mut bytes = [0u8; PUBLIC_BYTES];
    bytes.copy_from_slice(&words.concat());
    bytes
}
