//! Runs the circuit rebuild inside SP1's executor, with no proof made, and reports how many
//! steps it took and what it committed.
//!
//! Usage: SP1_PROVER=mock cargo run --release -- <claim program key> <id> <seed> <operator key> <operator> [expected]
//! The first four are 32 bytes in hex with no prefix, and the operator's address is 20. `expected`
//! is the public values that `circuit rebuilt` prints for the same five on an ordinary machine.
//! When it is given, the run fails unless the program inside the prover committed the same bytes.

use sp1_sdk::{
    blocking::{Prover, ProverClient},
    include_elf, Elf, SP1Stdin,
};

const PROGRAM: Elf = include_elf!("circuit-check-program");

fn main() {
    sp1_sdk::utils::setup_logger();
    let mut args = std::env::args().skip(1);
    let mut stdin = SP1Stdin::new();
    for (what, len) in [
        ("the claim program's key", 32),
        ("the circuit's ID", 32),
        ("the seed", 32),
        ("the operator's key", 32),
        ("the operator's address", 20),
    ] {
        let bytes = hex::decode(args.next().unwrap_or_else(|| panic!("{what} is missing"))).unwrap_or_else(|_| panic!("{what} is hex"));
        assert_eq!(bytes.len(), len, "{what} is {len} bytes");
        stdin.write_vec(bytes);
    }
    let expected = args.next();

    let client = ProverClient::from_env();
    let started = std::time::Instant::now();
    let (output, report) = client.execute(PROGRAM, stdin).run().expect("the program did not run to its end");
    let committed = hex::encode(output.as_slice());

    println!("public values: {committed}");
    println!("steps: {}", report.total_instruction_count());
    println!("ran in: {:.1} s", started.elapsed().as_secs_f64());
    let mut sections: Vec<_> = report.cycle_tracker.iter().collect();
    sections.sort();
    for (name, steps) in sections {
        println!("steps in {name}: {steps}");
    }
    println!("{report}");

    if let Some(expected) = expected {
        assert_eq!(committed, expected, "the prover's program rebuilt the circuit otherwise than an ordinary machine");
        println!("matches the ordinary build");
    }
}
