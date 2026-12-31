//! Works out the key of each program a proof is made of, and writes the programs into a folder
//! for a GPU machine to prove. A program's key names the exact program, so a contract that holds
//! the key takes proofs of that program alone. A program built on another machine can come out
//! with other bytes and another key, which is why the GPU machine proves these files and builds
//! none of its own.
//!
//! Usage: SP1_PROVER=mock cargo run --release --bin keys -- <folder>
//!
//! It writes `rebuild.elf`, `claim.elf`, `withdrawal.elf` and `costs.elf`, and `programs.json`:
//! for each program its key, as SP1 prints one, and the SHA-256 of its file. The claim program is a
//! STUB (see `claim`), `withdrawal` is the reduced proof program that takes its place, and
//! `costs` is the trial program whose small job times the last step of a proof.

use serde_json::json;
use sha2::{Digest, Sha256};
use sp1_sdk::{
    blocking::{Prover, ProverClient},
    include_elf, Elf, HashableKey, ProvingKey,
};
use std::{fs, path::Path};

const PROGRAMS: [(&str, Elf); 4] = [
    ("rebuild", include_elf!("circuit-check-program")),
    ("claim", include_elf!("circuit-check-claim")),
    ("withdrawal", include_elf!("circuit-check-withdrawal")),
    ("costs", include_elf!("circuit-check-costs")),
];

fn main() {
    sp1_sdk::utils::setup_logger();
    let folder = std::env::args().nth(1).expect("a folder to write the programs into");
    let folder = Path::new(&folder);
    fs::create_dir_all(folder).expect("the folder could not be made");

    let client = ProverClient::from_env();
    let mut listed = serde_json::Map::new();
    for (name, elf) in PROGRAMS {
        let bytes: &[u8] = &elf;
        fs::write(folder.join(format!("{name}.elf")), bytes).expect("a program could not be written");
        let hash = hex::encode(Sha256::digest(bytes));
        let pk = client.setup(elf.clone()).expect("the program's keys could not be made");
        let key = pk.verifying_key().bytes32();
        println!("{name}: program key {key}, {} bytes, SHA-256 {hash}", bytes.len());
        listed.insert(name.to_string(), json!({ "programKey": key, "sha256": hash }));
    }
    let listed = serde_json::to_string_pretty(&listed).expect("the list serializes");
    fs::write(folder.join("programs.json"), listed + "\n").expect("the list could not be written");
}
