//! Runs one job of the costs program inside SP1's executor, with no proof made, and reports how
//! many steps it took.
//!
//! Usage: SP1_PROVER=mock cargo run --release --bin costs -- <encrypt|add|hash|commitments> <size>
//! The size is bytes for `encrypt`, `hash` and `commitments`, and additions for `add`.

use sp1_sdk::{
    blocking::{Prover, ProverClient},
    include_elf, Elf, SP1Stdin,
};

const PROGRAM: Elf = include_elf!("circuit-check-costs");

fn main() {
    sp1_sdk::utils::setup_logger();
    let mut args = std::env::args().skip(1);
    let job = args.next().expect("a job: encrypt, add, hash or commitments");
    let size: u32 = args.next().expect("a size").parse().expect("the size is a number");

    let mut stdin = SP1Stdin::new();
    match job.as_str() {
        "encrypt" => {
            stdin.write(&1u8);
            stdin.write(&size);
            stdin.write_vec(vec![7u8; 32]);
        }
        "add" => {
            stdin.write(&2u8);
            stdin.write(&size);
        }
        "hash" => {
            stdin.write(&3u8);
            stdin.write(&size);
        }
        "commitments" => {
            stdin.write(&4u8);
            stdin.write(&size);
        }
        other => panic!("no such job: {other}"),
    }

    let client = ProverClient::from_env();
    let started = std::time::Instant::now();
    let (_, report) = client.execute(PROGRAM, stdin).run().expect("the program did not run to its end");
    println!("job: {job}, size: {size}");
    println!("steps: {}", report.total_instruction_count());
    println!("ran in: {:.1} s", started.elapsed().as_secs_f64());
    println!("{report}");
}
