//! The program the TypeScript clients call to build a circuit and to evaluate one.
//!
//!   circuit stand-in-key <key file>
//!   circuit stand-in-proof <x> <proof file>
//!   circuit sp1-key <key file>
//!   circuit claim-inputs <claim program key> <id>
//!   circuit sp1-proof <posted proof> <proof file>
//!   circuit id <chain id> <contract> <operator> <commit number> <position>
//!   circuit build <key file> <seed> <operator key> <operator> <folder> [<input>...]
//!   circuit rebuilt <claim program key> <id> <seed> <operator key> <operator>
//!   circuit rebuilt-for <key file> <seed> <operator key> <operator> [<input>...]
//!   circuit commitments <tables file> <operator>
//!   circuit reveal <secrets file> <proof file> <revealed file>
//!   circuit evaluate <key file> <tables file> <tables hash> <tables key> <revealed file> [<input>...]
//!
//! `stand-in-key` and `stand-in-proof` are STUBS: the stand-in statement's test key, and a valid
//! proof under it for the public input x (see `stand_in`). `id` prints a circuit's ID and, also a
//! STUB, the stand-in statement's input for it: `{"id": ..., "input": ...}`.
//!
//! `sp1-key` writes SP1's Groth16 key, the key a circuit is built for when its proofs come from
//! SP1. `claim-inputs` prints the inputs such a circuit folds in, for the claim program with that
//! key and the circuit with that ID: `{"inputs": [...]}`, five of them in the key's order (see
//! `claim`; what the claim program proves is a STUB). `sp1-proof` takes a proof as SP1 posts it, in
//! hex, and writes the proof inside it for `reveal`. It refuses one made under another key, and
//! one that carries another exit code, recursion root or nonce than a circuit folds in.
//!
//! `rebuilt` rebuilds a circuit from its seed and prints what a proof of the rebuild shows, in the
//! form `json::rebuilt_json` writes: the hashes of its entry that the seed fixes (see `rebuild`).
//! `rebuilt-for` rebuilds the circuit a seed gives for a key file with the inputs folded in, the
//! way `build` builds it, and prints the same but the public values, in the form
//! `json::rebuilt_values_json` writes. A checker of circuits built for a key that no claim program
//! makes, such as the stand-in statement's, compares an opened copy with it.
//!
//! `commitments` prints Celestia's commitment to each blob a copy's encrypted tables are cut into,
//! published by the operator with that address, and the hash of the three, which is an entry's
//! third hash: `{"commitments": [...], "hash": ...}` (see `blobs`).
//!
//! `build` builds the circuit that the seed gives for the key with the inputs folded in, every
//! public input of the key in its order, and works out what the operator with that x-only key and
//! that address commits for it. It writes three files into the folder: `tables.bin`, the encrypted
//! tables that are published; `secrets.json`, what only the builder knows; and `circuit.json`, the
//! entry and the hashes, scripts and commitments it is made from. It prints how long the build and
//! the commitments took: `{"buildSeconds": ..., "commitSeconds": ...}`.
//!
//! `reveal` writes what an operator reveals for a proof. `evaluate` checks the tables file against
//! the tables hash of its entry, decrypts it with the tables key and prints the outcome of
//! evaluating it on a revealed proof, against the key with the same inputs folded in.
//!
//! Keys and proofs are files in arkworks' compressed serialization. A seed, a hash, the tables key
//! and an x-only key are 32 bytes in hex, an address 20 bytes in hex, and an input or x a field
//! element of 32 bytes, big-endian, in hex, all with no prefix. A chain ID, a commit number and a
//! position are decimal numbers. A program key is 32 bytes in hex, the form SP1 prints one in
//! without its prefix. The JSON forms are in `json`.
//!
//! `evaluate` prints `{"result": "valid"}`, `{"result": "invalid", "secret": ...}` or
//! `{"result": "failed", "reason": ...}`, and exits with 0. `stand-in-key`, `stand-in-proof`,
//! `sp1-key`, `sp1-proof` and `reveal` print nothing when they succeed. A command that cannot run prints why on standard
//! error and exits with 1, or with 2 for a command line it does not take, and a crash exits with
//! another code. A failed evaluation is never reported as valid.

use ark_bn254::{Bn254, Fr};
use ark_groth16::{Proof, VerifyingKey};
use ark_serialize::{CanonicalDeserialize, CanonicalSerialize};
use circuit::{
    blobs, build, circuit_key, claim, committed, evaluate,
    id::{circuit_id, Place},
    json, proof_bits, rebuild, reveal, stand_in, Error,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, io::Write, path::Path, process::ExitCode, time::Instant};

const USAGE: &str = "usage:
  circuit stand-in-key <key file>
  circuit stand-in-proof <x> <proof file>
  circuit sp1-key <key file>
  circuit claim-inputs <claim program key> <id>
  circuit sp1-proof <posted proof> <proof file>
  circuit id <chain id> <contract> <operator> <commit number> <position>
  circuit build <key file> <seed> <operator key> <operator> <folder> [<input>...]
  circuit rebuilt <claim program key> <id> <seed> <operator key> <operator>
  circuit rebuilt-for <key file> <seed> <operator key> <operator> [<input>...]
  circuit commitments <tables file> <operator>
  circuit reveal <secrets file> <proof file> <revealed file>
  circuit evaluate <key file> <tables file> <tables hash> <tables key> <revealed file> [<input>...]";

enum Failure {
    Usage,
    Run(String),
}

impl From<Error> for Failure {
    fn from(e: Error) -> Self {
        Failure::Run(e.to_string())
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(Failure::Usage) => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
        Err(Failure::Run(reason)) => {
            eprintln!("circuit: {reason}");
            ExitCode::from(1)
        }
    }
}

fn run(args: &[String]) -> Result<(), Failure> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["stand-in-key", key_file] => write(key_file, &serialized(&stand_in::verifying_key()), false),
        ["stand-in-proof", x, proof_file] => {
            write(proof_file, &serialized(&stand_in::prove(json::field_element(x)?)), false)
        }
        ["sp1-key", key_file] => write(key_file, &serialized(&claim::verifier_key()?), false),
        ["claim-inputs", claim_key, id] => {
            let inputs = claim::inputs(&json::bytes32(claim_key, "a program key")?, &json::bytes32(id, "a circuit's ID")?);
            println!("{}", json!({ "inputs": inputs.iter().map(json::field_element_hex).collect::<Vec<_>>() }));
            Ok(())
        }
        ["sp1-proof", posted, proof_file] => {
            let posted = hex::decode(posted).map_err(|_| Failure::Run("a posted proof is bytes in hex".into()))?;
            write(proof_file, &serialized(&claim::proof(&posted)?), false)
        }
        ["rebuilt", claim_key, id, seed, operator_key, operator] => {
            let statement = rebuild::Statement {
                claim_key: json::bytes32(claim_key, "a program key")?,
                id: json::bytes32(id, "a circuit's ID")?,
                seed: json::seed(seed)?,
                operator_key: json::bytes32(operator_key, "an x-only key")?,
                operator: json::address(operator)?,
            };
            println!("{}", json::rebuilt_json(&statement, &rebuild::run(&statement)?));
            Ok(())
        }
        ["rebuilt-for", key_file, seed, operator_key, operator, inputs @ ..] => {
            let key = circuit_key(&read_key(key_file)?, &field_elements(inputs)?)?;
            let circuit = build(&key, json::seed(seed)?)?;
            let rebuilt =
                rebuild::rebuilt(&circuit, &json::bytes32(operator_key, "an x-only key")?, &json::address(operator)?)?;
            println!("{}", json::rebuilt_values_json(&rebuilt));
            Ok(())
        }
        ["commitments", tables_file, operator] => {
            let commitments = blobs::commitments(&read(tables_file)?, &json::address(operator)?)?;
            let hash = blobs::commitments_hash(&commitments);
            println!("{}", json!({ "commitments": commitments.map(hex::encode), "hash": hex::encode(hash) }));
            Ok(())
        }
        ["id", chain_id, contract, operator, commit, position] => {
            let place = Place {
                chain_id: number(chain_id, "a chain ID")?,
                contract: json::address(contract)?,
                operator: json::address(operator)?,
                commit: number(commit, "a commit number")?,
                position: number(position, "a position")?,
            };
            let id = circuit_id(&place);
            println!("{}", json!({ "id": hex::encode(id), "input": json::field_element_hex(&stand_in::input_for(&id)) }));
            Ok(())
        }
        ["build", key_file, seed, operator_key, operator, folder, inputs @ ..] => {
            let key = circuit_key(&read_key(key_file)?, &field_elements(inputs)?)?;
            let seed = json::seed(seed)?;
            let operator_key = json::bytes32(operator_key, "an x-only key")?;
            let operator = json::address(operator)?;

            let started = Instant::now();
            let circuit = build(&key, seed)?;
            let build_seconds = started.elapsed().as_secs_f64();
            let started = Instant::now();
            let committed = committed(&circuit, &seed, &operator_key, &operator)?;
            let commit_seconds = started.elapsed().as_secs_f64();

            fs::create_dir_all(folder).map_err(|e| Failure::Run(format!("{folder}: {e}")))?;
            let folder = Path::new(folder);
            write(&folder.join("tables.bin").to_string_lossy(), &circuit.tables, false)?;
            write(&folder.join("secrets.json").to_string_lossy(), json::secrets_json(&circuit).to_string().as_bytes(), true)?;
            write(&folder.join("circuit.json").to_string_lossy(), json::circuit_json(&committed).to_string().as_bytes(), false)?;
            println!("{}", json!({ "buildSeconds": build_seconds, "commitSeconds": commit_seconds }));
            Ok(())
        }
        ["reveal", secrets_file, proof_file, revealed_file] => {
            let labels = json::label_pairs_from_json(&read_json(secrets_file)?)?;
            let proof: Proof<Bn254> = deserialized(&read(proof_file)?, proof_file)?;
            let revealed = reveal(&labels, &proof_bits(&proof))?;
            write(revealed_file, json::revealed_json(&revealed).to_string().as_bytes(), false)
        }
        ["evaluate", key_file, tables_file, tables_hash, tables_key, revealed_file, inputs @ ..] => {
            let key = circuit_key(&read_key(key_file)?, &field_elements(inputs)?)?;
            let tables = read(tables_file)?;
            if Sha256::digest(&tables)[..] != json::bytes32(tables_hash, "the tables hash")?[..] {
                return Err(Failure::Run(format!("{tables_file} is not the tables its entry commits to")));
            }
            let tables_key = json::bytes32(tables_key, "the tables key")?;
            let revealed = json::revealed_from_json(&read_json(revealed_file)?)?;
            let outcome = evaluate(&key, &tables, &tables_key, &revealed)?;
            println!("{}", json::outcome_json(&outcome));
            Ok(())
        }
        _ => Err(Failure::Usage),
    }
}

fn number<T: std::str::FromStr>(text: &str, what: &str) -> Result<T, Failure> {
    text.parse().map_err(|_| Failure::Run(format!("{what} is a decimal number, and {text:?} is not")))
}

fn field_elements(texts: &[&str]) -> Result<Vec<Fr>, Failure> {
    texts.iter().map(|text| json::field_element(text).map_err(Failure::from)).collect()
}

fn read_key(path: &str) -> Result<VerifyingKey<Bn254>, Failure> {
    deserialized(&read(path)?, path)
}

/// A value in arkworks' compressed serialization, which checks that each point is in its group,
/// and nothing after it.
fn deserialized<T: CanonicalDeserialize>(bytes: &[u8], path: &str) -> Result<T, Failure> {
    let mut rest = bytes;
    match T::deserialize_compressed(&mut rest) {
        Ok(value) if rest.is_empty() => Ok(value),
        Ok(_) => Err(Failure::Run(format!("{path}: {} bytes past the value", rest.len()))),
        Err(e) => Err(Failure::Run(format!("{path}: {e}"))),
    }
}

fn serialized<T: CanonicalSerialize>(value: &T) -> Vec<u8> {
    let mut bytes = Vec::new();
    value.serialize_compressed(&mut bytes).expect("a value serializes into memory");
    bytes
}

fn read(path: &str) -> Result<Vec<u8>, Failure> {
    fs::read(path).map_err(|e| Failure::Run(format!("{path}: {e}")))
}

fn read_json(path: &str) -> Result<serde_json::Value, Failure> {
    serde_json::from_slice(&read(path)?).map_err(|e| Failure::Run(format!("{path}: {e}")))
}

/// Writes a file whole. On Unix a secret one is readable by its owner alone, since it holds the
/// circuit's secret, the tables' key and both labels of every bit.
fn write(path: &str, bytes: &[u8], secret: bool) -> Result<(), Failure> {
    let failed = |e: std::io::Error| Failure::Run(format!("{path}: {e}"));
    let mut file = fs::File::create(path).map_err(failed)?;
    // The file is empty until its permissions are set, also when it existed before.
    #[cfg(unix)]
    if secret {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600)).map_err(failed)?;
    }
    #[cfg(not(unix))]
    let _ = secret;
    file.write_all(bytes).map_err(failed)
}
