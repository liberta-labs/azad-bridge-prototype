//! Runs the reduced proof program on an input that `src/withdrawalProof.ts` gathered, with no proof
//! made: inside SP1's executor, and with `--native` on this machine alone, with the same checks.
//!
//! Usage: cargo run --release --bin withdrawal -- <input.json> [--native]
//!        cargo run --release --bin withdrawal -- --settings
//!
//! It prints one line of JSON: `{"id": <hex>, "steps": <n>}` for an input the program takes, with
//! the steps only from the executor, or `{"refused": <reason>}` for one it refuses, and then exits
//! with 1. Inside the executor the reason is the one the same checks give natively, since the
//! executor reports only that the program stopped.
//!
//! With `--settings` it reads no input and prints what this build holds, as
//! `{"depositUnit": <satoshis>, "finalitySigner": <hex>}`: a run asks before its first deposit,
//! since a build for another deposit unit refuses every input the run would gather.

use serde_json::json;
use sp1_sdk::{
    blocking::{Prover, ProverClient},
    include_elf, Elf, SP1Stdin,
};

const PROGRAM: Elf = include_elf!("circuit-check-withdrawal");

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--settings") {
        let settings = json!({
            "depositUnit": withdrawal_check::settings::DEPOSIT_UNIT,
            "finalitySigner": hex::encode(withdrawal_check::settings::FINALITY_SIGNER),
        });
        println!("{settings}");
        return;
    }
    let path = args.iter().find(|a| !a.starts_with("--")).expect("an input file");
    let native = args.iter().any(|a| a == "--native");
    let text = std::fs::read_to_string(path).expect("the input file could not be read");
    let input: withdrawal_check::Input = serde_json::from_str(&text).expect("the input file is not an input");

    let checked = withdrawal_check::check(&input);
    if native {
        match checked {
            Ok(id) => println!("{}", json!({ "id": hex::encode(id) })),
            Err(refusal) => refuse(&refusal.0),
        }
        return;
    }

    let mut stdin = SP1Stdin::new();
    stdin.write(&input);
    // The mock client executes as the others do and makes no proof, so it sets up none of what
    // proving needs, which takes the CPU client minutes.
    let client = ProverClient::builder().mock().build();
    // A program that stops on a refusal ends with an exit code other than zero, which the report
    // carries: the executor itself returns its result either way.
    let ran = match client.execute(PROGRAM, stdin).run() {
        Ok((output, report)) if report.exit_code == 0 => Ok((output, report)),
        Ok((_, report)) => Err(format!("exit code {}", report.exit_code)),
        Err(err) => Err(err.to_string()),
    };
    match ran {
        Ok((output, report)) => {
            let id: [u8; 32] = output.as_slice().try_into().expect("the program committed something other than an ID");
            assert_eq!(Ok(id), checked.map_err(|r| r.0), "the program and the native checks disagree");
            println!("{}", json!({ "id": hex::encode(id), "steps": report.total_instruction_count() }));
        }
        Err(stopped) => match checked {
            Err(refusal) => refuse(&refusal.0),
            Ok(_) => panic!("the program stopped ({stopped}) where the native checks take the input"),
        },
    }
}

fn refuse(reason: &str) -> ! {
    println!("{}", json!({ "refused": reason }));
    std::process::exit(1);
}
