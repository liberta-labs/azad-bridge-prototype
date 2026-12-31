//! Makes Groth16 proofs of the programs `keys` wrote into a folder, and writes each proof into a
//! file with its program's key and what the program committed.
//!
//! Usage, on a machine with an NVIDIA GPU (SP1 asks for 24 GB of memory and the CUDA 12 runtime):
//!
//!   cargo run --release --features cuda,native-gnark --bin prove -- <prover> <programs folder> <job>
//!
//! where the prover is `cuda` and the job is one of
//!
//!   claim <proofs file> <id>...
//!   withdrawal <proofs file> <input file>...
//!   rebuild <proof file> <claim program key> <id> <seed> <operator key> <operator>
//!   wrap <proof file>
//!
//! `claim` proves the claim program once for each circuit ID, and writes the list of proofs again
//! after each one. STUB: the claim program is a stand-in (see `claim`). `withdrawal` proves the
//! reduced proof program once for each input `src/withdrawalProof.ts` gathered, and writes its list
//! the same way: each proof is listed under the circuit ID the program committed, so whatever reads
//! the claim program's proofs reads these too. `rebuild` proves a
//! circuit's rebuild. `wrap` proves a small job of the costs program: the steps after a proof's
//! first work on a proof of one fixed shape, so they cost about the same whatever was proven, and
//! a small job times them.
//!
//! IDs, keys, seeds and the operator's address are hex with no prefix. A proof is written as
//! `{"vkey", "publicValues", "proof"}`, each in hex after `0x`, with `"seconds"`, how long making
//! it took. A circuit ID's proof also carries `"id"`.
//!
//! The prover `mock` makes no proof: it runs each program and writes a file of the same form with
//! an empty proof, which is how this program is tried on a machine with no GPU.
//!
//! With `native-gnark` the Groth16 step runs in this process and needs Go to build. Without it
//! SP1 runs that step in Docker.
//!
//! The program uses SP1's async API inside a Tokio runtime. SP1's GPU client releases a proving
//! key and its connection to the GPU server by spawning a Tokio task when they are dropped, so
//! they must be dropped inside a runtime.

use serde_json::{json, Value};
use sp1_sdk::{Elf, HashableKey, ProveRequest, Prover, ProverClient, ProvingKey, SP1Stdin};
use std::{fs, path::Path, sync::Arc, time::Instant};

/// The costs program's job that adds curve points, and how many it adds here.
const ADD_JOB: u8 = 2;
const ADDITIONS: u32 = 1_000;

#[tokio::main]
async fn main() {
    sp1_sdk::utils::setup_logger();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [prover, programs, job @ ..] = args.as_slice() else { panic!("a prover, a programs folder and a job") };
    let job: Vec<&str> = job.iter().map(String::as_str).collect();

    let started = Instant::now();
    match prover.as_str() {
        "mock" => run(&ProverClient::builder().mock().build().await, programs, &job, started).await,
        #[cfg(feature = "cuda")]
        "cuda" => run(&ProverClient::builder().cuda().build().await, programs, &job, started).await,
        other => panic!("no such prover in this build: {other}"),
    }
}

async fn run<P: Prover>(client: &P, programs: &str, job: &[&str], started: Instant) {
    println!("prover ready in: {:.1} s", started.elapsed().as_secs_f64());
    match job {
        ["claim", proofs_file, ids @ ..] => {
            let pk = setup(client, program(programs, "claim")).await;
            let mut proofs = Vec::new();
            for id in ids {
                let mut stdin = SP1Stdin::new();
                stdin.write_vec(bytes(id, "a circuit's ID", 32));
                let mut proof = prove(client, &pk, stdin).await;
                proof["id"] = json!(format!("0x{id}"));
                proofs.push(proof);
                // Written after each proof, so a proof that fails keeps those made before it.
                write(proofs_file, &Value::Array(proofs.clone()));
            }
        }
        ["withdrawal", proofs_file, inputs @ ..] => {
            let pk = setup(client, program(programs, "withdrawal")).await;
            let mut proofs = Vec::new();
            for path in inputs {
                let text = fs::read_to_string(path).unwrap_or_else(|e| panic!("{path}: {e}"));
                let input: withdrawal_check::Input =
                    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{path} is not an input: {e}"));
                let mut stdin = SP1Stdin::new();
                stdin.write(&input);
                let mut proof = prove(client, &pk, stdin).await;
                // The program commits the circuit's ID and nothing else.
                proof["id"] = proof["publicValues"].clone();
                proofs.push(proof);
                write(proofs_file, &Value::Array(proofs.clone()));
            }
        }
        ["rebuild", proof_file, claim_key, id, seed, operator_key, operator] => {
            let mut stdin = SP1Stdin::new();
            for (text, what, len) in [
                (claim_key, "the claim program's key", 32),
                (id, "the circuit's ID", 32),
                (seed, "the seed", 32),
                (operator_key, "the operator's key", 32),
                (operator, "the operator's address", 20),
            ] {
                stdin.write_vec(bytes(text, what, len));
            }
            let pk = setup(client, program(programs, "rebuild")).await;
            write(proof_file, &prove(client, &pk, stdin).await);
        }
        ["wrap", proof_file] => {
            let mut stdin = SP1Stdin::new();
            stdin.write(&ADD_JOB);
            stdin.write(&ADDITIONS);
            let pk = setup(client, program(programs, "costs")).await;
            write(proof_file, &prove(client, &pk, stdin).await);
        }
        _ => panic!("no such job: {job:?}"),
    }
}

/// A program `keys` wrote into the folder.
fn program(folder: &str, name: &str) -> Elf {
    let path = Path::new(folder).join(format!("{name}.elf"));
    let bytes = fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    Elf::Dynamic(Arc::from(bytes))
}

/// `len` bytes in hex.
fn bytes(text: &str, what: &str, len: usize) -> Vec<u8> {
    let bytes = hex::decode(text).unwrap_or_else(|_| panic!("{what} is hex"));
    assert_eq!(bytes.len(), len, "{what} is {len} bytes");
    bytes
}

/// A program's proving key, which a job sets up once and proves each of its inputs with. The GPU
/// server forgets a key when the client drops it, and a second setup of the same program in the
/// same process gives back a key the server no longer holds, so a proof with it fails.
async fn setup<P: Prover>(client: &P, elf: Elf) -> P::ProvingKey {
    let started = Instant::now();
    let pk = client.setup(elf).await.unwrap_or_else(|e| panic!("the program's keys could not be made: {e}"));
    println!("program key: {}, made in {:.1} s", pk.verifying_key().bytes32(), started.elapsed().as_secs_f64());
    pk
}

/// A Groth16 proof of one run of a program, checked before it is given back.
async fn prove<P: Prover>(client: &P, pk: &P::ProvingKey, stdin: SP1Stdin) -> Value {
    let started = Instant::now();
    let proof = client.prove(pk, stdin).groth16().await.unwrap_or_else(|e| panic!("the proof was not made: {e}"));
    let seconds = started.elapsed().as_secs_f64();
    println!("Groth16 proof made in: {seconds:.1} s");

    client.verify(&proof, pk.verifying_key(), None).unwrap_or_else(|e| panic!("the proof does not verify: {e}"));
    json!({
        "vkey": pk.verifying_key().bytes32(),
        "publicValues": format!("0x{}", hex::encode(proof.public_values.as_slice())),
        "proof": format!("0x{}", hex::encode(proof.bytes())),
        "seconds": seconds,
    })
}

fn write(path: &str, value: &Value) {
    let text = serde_json::to_string_pretty(value).expect("a proof serializes");
    fs::write(path, text + "\n").unwrap_or_else(|e| panic!("{path}: {e}"));
    println!("written: {path}");
}
