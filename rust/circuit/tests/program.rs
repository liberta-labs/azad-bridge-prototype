//! The `circuit` program run the way the clients run it, through its files.

use std::{
    fs,
    path::PathBuf,
    process::{Command, Output},
};

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_circuit")).args(args).output().unwrap()
}

/// Runs a command that must succeed, and gives what it printed.
fn ok(args: &[&str]) -> String {
    let output = run(args);
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap()
}

fn json(text: &str) -> serde_json::Value {
    serde_json::from_str(text).unwrap()
}

/// A folder of its own for one test, removed when the test ends.
struct Folder(PathBuf);

impl Folder {
    fn new(test: &str) -> Self {
        let path = std::env::temp_dir().join(format!("circuit-{test}-{}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        Folder(path)
    }

    fn path(&self, file: &str) -> String {
        self.0.join(file).to_string_lossy().into_owned()
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn the_program_builds_reveals_and_evaluates_through_its_files() {
    let folder = Folder::new("files");
    let (key, proof, other, revealed) =
        (folder.path("key.bin"), folder.path("proof.bin"), folder.path("other.bin"), folder.path("revealed.json"));
    let (secrets, tables, circuit) =
        (folder.path("circuit/secrets.json"), folder.path("circuit/tables.bin"), folder.path("circuit/circuit.json"));

    // The circuit at position 0 of a commit, and a proof made for the circuit at position 1.
    let contract = "11".repeat(20);
    let operator = "22".repeat(20);
    let mine = json(&ok(&["id", "31337", &contract, &operator, "5", "0"]));
    let theirs = json(&ok(&["id", "31337", &contract, &operator, "5", "1"]));
    let x = mine["input"].as_str().unwrap();
    assert_ne!(mine["id"], theirs["id"]);

    ok(&["stand-in-key", &key]);
    ok(&["stand-in-proof", x, &proof]);
    ok(&["stand-in-proof", theirs["input"].as_str().unwrap(), &other]);
    let timings = json(&ok(&["build", &key, &"07".repeat(32), &"33".repeat(32), &operator, &folder.path("circuit"), x]));
    assert!(timings["buildSeconds"].is_number() && timings["commitSeconds"].is_number());

    let built = json(&fs::read_to_string(&circuit).unwrap());
    let kept = json(&fs::read_to_string(&secrets).unwrap());
    let tables_hash = built["entry"]["tables"].as_str().unwrap();
    let tables_key = kept["tablesKey"].as_str().unwrap();
    assert_eq!(built["entryBytes"].as_str().unwrap().len(), 2 * 224);
    assert_eq!(built["scripts"].as_array().unwrap().len(), 3);

    // Celestia's commitments to the three blobs, worked out again from the tables file, and their
    // hash, which is the entry's.
    let commitments = json(&ok(&["commitments", &tables, &operator]));
    assert_eq!(built["blobCommitments"].as_array().unwrap().len(), 3);
    assert_eq!(commitments["commitments"], built["blobCommitments"]);
    assert_eq!(commitments["hash"], built["entry"]["commitments"]);
    // Another operator's namespace gives other commitments.
    let elsewhere = json(&ok(&["commitments", &tables, &"23".repeat(20)]));
    assert_ne!(elsewhere["hash"], built["entry"]["commitments"]);

    // A checker's rebuild from the seed alone gives every hash of the entry but the seed's.
    let rebuilt = json(&ok(&["rebuilt-for", &key, &"07".repeat(32), &"33".repeat(32), &operator, x]));
    for hash in ["tables", "commitments", "proofInputs", "cancel"] {
        assert_eq!(rebuilt[hash], built["entry"][hash], "{hash}");
    }

    ok(&["reveal", &secrets, &proof, &revealed]);
    let outcome = ok(&["evaluate", &key, &tables, tables_hash, tables_key, &revealed, x]);
    assert_eq!(outcome.trim(), r#"{"result":"valid"}"#);

    ok(&["reveal", &secrets, &other, &revealed]);
    let outcome = json(&ok(&["evaluate", &key, &tables, tables_hash, tables_key, &revealed, x]));
    assert_eq!(outcome["result"], "invalid");
    assert_eq!(outcome["secret"], kept["secret"]);

    // Tables that are not the ones the entry commits to are refused before they are read.
    let refused = run(&["evaluate", &key, &tables, &"00".repeat(32), tables_key, &revealed, x]);
    assert_eq!(refused.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&refused.stderr).contains("is not the tables its entry commits to"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&secrets).unwrap().permissions().mode() & 0o777, 0o600);
    }
}

#[test]
fn a_command_line_the_program_does_not_take_exits_with_2() {
    let cases: [&[&str]; 4] = [&[], &["build"], &["evaluate", "key", "tables"], &["prove"]];
    for args in cases {
        assert_eq!(run(args).status.code(), Some(2), "{args:?}");
    }
}

#[test]
fn an_input_not_below_the_modulus_is_refused() {
    let folder = Folder::new("modulus");
    let output = run(&["stand-in-proof", &"ff".repeat(32), &folder.path("proof.bin")]);
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("modulus"));
}
