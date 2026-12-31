//! Rebuilds one garbled circuit from its seed inside the prover, and commits what the rebuild
//! shows (SPEC.md section 8, settled): the hashes of the circuit's entry that the seed fixes, one of
//! which is of Celestia's commitments to the blobs of its encrypted tables.
//!
//! It reads five values: the claim program's key, the circuit's ID, the seed and the operator's
//! x-only key, each of 32 bytes, and the operator's EVM address, of 20. It commits the eleven words
//! `circuit::rebuild::public_values` lays out, which name all five. The contract that checks a
//! proof of this program works those words out from what it holds and from what the challenger
//! says the rebuild gave, so a proof for other inputs or other results does not check.
//!
//! The rebuild is `circuit`'s own code, the code an operator builds its circuits and works out its
//! commitments with.

#![no_main]
sp1_zkvm::entrypoint!(main);

use circuit::{
    build, claim,
    rebuild::{public_values, rebuilt, Statement},
};

fn read<const N: usize>() -> [u8; N] {
    sp1_zkvm::io::read_vec().try_into().expect("an input of another length")
}

pub fn main() {
    let statement = Statement { claim_key: read(), id: read(), seed: read(), operator_key: read(), operator: read() };

    println!("cycle-tracker-report-start: key");
    let key = claim::key(&statement.claim_key, &statement.id).expect("SP1's key makes a circuit key");
    println!("cycle-tracker-report-end: key");

    println!("cycle-tracker-report-start: build");
    let circuit = build(&key, statement.seed).expect("the circuit builds");
    println!("cycle-tracker-report-end: build");

    println!("cycle-tracker-report-start: hashes and commitments");
    let rebuilt = rebuilt(&circuit, &statement.operator_key, &statement.operator).expect("the tables take three blobs");
    println!("cycle-tracker-report-end: hashes and commitments");

    sp1_zkvm::io::commit_slice(&public_values(&statement, &rebuilt));
}
