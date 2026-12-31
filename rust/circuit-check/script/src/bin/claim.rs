//! STUB: runs the stand-in claim program inside SP1's executor, with no proof made, and checks
//! that it commits the circuit ID it was given.
//!
//! Usage: SP1_PROVER=mock cargo run --release --bin claim -- <id>
//! The ID is 32 bytes in hex with no prefix.

use sp1_sdk::{
    blocking::{Prover, ProverClient},
    include_elf, Elf, SP1Stdin,
};

const PROGRAM: Elf = include_elf!("circuit-check-claim");

fn main() {
    sp1_sdk::utils::setup_logger();
    let id = hex::decode(std::env::args().nth(1).expect("a circuit's ID")).expect("the ID is hex");
    assert_eq!(id.len(), 32, "an ID is 32 bytes");

    let mut stdin = SP1Stdin::new();
    stdin.write_vec(id.clone());

    let client = ProverClient::from_env();
    let (output, report) = client.execute(PROGRAM, stdin).run().expect("the program did not run to its end");
    assert_eq!(output.as_slice(), id.as_slice(), "the claim program committed something other than the ID");

    println!("committed: {}", hex::encode(output.as_slice()));
    println!("steps: {}", report.total_instruction_count());
}
