//! The statement a circuit is built for under SP1's key, and what a proof of a circuit's rebuild
//! shows.

use ark_bn254::Fr;
use ark_ff::{BigInteger, PrimeField};
use ark_groth16::{prepare_verifying_key, Groth16};
use circuit::{
    blobs, build, claim, committed, evaluate, proof_bits,
    rebuild::{public_values, rebuilt, run, Rebuilt, Statement, PUBLIC_BYTES},
    reveal, Outcome,
};
use sha2::{Digest, Sha256};

/// The proof this project made with SP1 6.10.0's GPU prover, with its program key and what the
/// program committed.
const OWN: &str = include_str!("../../sp1-proof-check/fixtures/own-v6.10-groth16-proof.json");

fn own(field: &str) -> Vec<u8> {
    let json: serde_json::Value = serde_json::from_str(OWN).unwrap();
    hex::decode(json[field].as_str().unwrap().trim_start_matches("0x")).unwrap()
}

fn statement() -> Statement {
    Statement { claim_key: [0x0a; 32], id: [0x1d; 32], seed: [0x5e; 32], operator_key: [0x33; 32], operator: [0x44; 20] }
}

fn number(x: &Fr) -> Vec<u8> {
    x.into_bigint().to_bytes_be()
}

#[test]
fn the_claim_program_commits_the_id_alone() {
    assert_eq!(claim::committed(&[7; 32]), [7; 32]);
}

#[test]
fn the_inputs_are_the_program_the_ids_hash_a_zero_exit_code_sp1s_root_and_a_zero_nonce() {
    let inputs = claim::inputs(&[0x0a; 32], &[0x1d; 32]);
    let mut digest: [u8; 32] = Sha256::digest([0x1d; 32]).into();
    digest[0] &= 0b0001_1111;
    assert_eq!(inputs[0], Fr::from_be_bytes_mod_order(&[0x0a; 32]));
    assert_eq!(inputs[1], Fr::from_be_bytes_mod_order(&digest));
    assert_eq!(inputs[2], Fr::from(0u64));
    assert_eq!(hex::encode(number(&inputs[3])), "002f850ee998974d6cc00e50cd0814b098c05bfade466d28573240d057f25352");
    assert_eq!(inputs[4], Fr::from(0u64));
}

#[test]
fn the_inputs_of_a_real_proof_are_the_folded_ones() {
    // The project's own proof is of a program that committed 32 bytes, as the claim program does,
    // so its committed bytes stand in for a circuit's ID here.
    let id: [u8; 32] = own("publicValues").try_into().unwrap();
    let inputs = claim::inputs(&own("vkey").try_into().unwrap(), &id);
    let proof = claim::proof(&own("proof")).unwrap();
    let key = prepare_verifying_key(&claim::verifier_key().unwrap());
    assert!(Groth16::<ark_bn254::Bn254>::verify_proof(&key, &proof, &inputs).unwrap());
}

#[test]
fn a_real_proof_goes_through_the_circuit_built_for_its_id_and_no_other() {
    let claim_key: [u8; 32] = own("vkey").try_into().unwrap();
    let id: [u8; 32] = own("publicValues").try_into().unwrap();
    let proof = claim::proof(&own("proof")).unwrap();
    let mut other = id;
    other[31] ^= 1;

    for (id, valid) in [(id, true), (other, false)] {
        let key = claim::key(&claim_key, &id).unwrap();
        let circuit = build(&key, [7; 32]).unwrap();
        let revealed = reveal(&circuit.labels, &proof_bits(&proof)).unwrap();
        let outcome = evaluate(&key, &circuit.tables, &circuit.tables_key, &revealed).unwrap();
        let expected = if valid { Outcome::Valid } else { Outcome::Invalid(circuit.secret) };
        assert_eq!(outcome, expected);
    }
}

#[test]
fn a_posted_proof_under_another_key_or_with_other_folded_inputs_is_refused() {
    let posted = own("proof");
    assert!(claim::proof(&posted).is_ok());

    let mut other_key = posted.clone();
    other_key[0] ^= 1;
    assert!(claim::proof(&other_key).is_err());
    // The exit code, the recursion root and the nonce, each 32 bytes after the four that name the key.
    for word in 0..3 {
        let mut changed = posted.clone();
        changed[4 + 32 * word + 31] ^= 1;
        assert!(claim::proof(&changed).is_err(), "word {word}");
    }
    assert!(claim::proof(&posted[..posted.len() - 1]).is_err());
}

#[test]
fn a_rebuild_gives_the_hashes_of_the_entry_the_seed_fixes() {
    let statement = statement();
    let key = claim::key(&statement.claim_key, &statement.id).unwrap();
    let circuit = build(&key, statement.seed).unwrap();
    let rebuilt = rebuilt(&circuit, &statement.operator_key, &statement.operator).unwrap();

    // The entry the operator commits for the same circuit holds the same hashes.
    let entry = committed(&circuit, &statement.seed, &statement.operator_key, &statement.operator).unwrap().entry;
    assert_eq!(rebuilt.tables, entry.tables);
    assert_eq!(rebuilt.commitments, entry.commitments);
    assert_eq!(rebuilt.proof_inputs, entry.proof_inputs);
    assert_eq!(rebuilt.cancel, entry.cancel);

    // Worked out here from the tables and the secret: the commitments are Celestia's, to the
    // tables' three blobs in the namespace the operator's address names.
    assert_eq!(rebuilt.tables, <[u8; 32]>::from(Sha256::digest(&circuit.tables)));
    assert_eq!(rebuilt.cancel, <[u8; 32]>::from(Sha256::digest(circuit.secret)));
    let namespace = celestia::Namespace::v0(statement.operator[..10].try_into().unwrap());
    let commitments = blobs::cut(&circuit.tables).map(|blob| celestia::commitment(&namespace, blob));
    assert_eq!(rebuilt.commitments, <[u8; 32]>::from(Sha256::digest(commitments.concat())));

    // The rebuild from the statement alone gives the same.
    assert_eq!(run(&statement).unwrap(), rebuilt);
}

#[test]
fn every_part_of_a_statement_changes_what_a_rebuild_shows() {
    let statement = statement();
    let shown = run(&statement).unwrap();
    // Another claim program or another ID is another circuit key, which moves the tables and so
    // their commitments. The secret and the labels are drawn from the seed alone, so the cancel and
    // the scripts stay. Another seed moves everything. Another operator's key moves the scripts
    // alone, and another operator's address the commitments alone.
    let other_key = Statement { claim_key: [0x0b; 32], ..statement };
    let other_id = Statement { id: [0x1e; 32], ..statement };
    for other in [other_key, other_id] {
        let other = run(&other).unwrap();
        assert_ne!(other.tables, shown.tables);
        assert_ne!(other.commitments, shown.commitments);
        assert_eq!(Rebuilt { tables: shown.tables, commitments: shown.commitments, ..other }, shown);
    }

    let other_seed = run(&Statement { seed: [0x5f; 32], ..statement }).unwrap();
    assert_ne!(other_seed.tables, shown.tables);
    assert_ne!(other_seed.commitments, shown.commitments);
    assert_ne!(other_seed.cancel, shown.cancel);
    assert_ne!(other_seed.proof_inputs, shown.proof_inputs);

    let other_operator_key = run(&Statement { operator_key: [0x34; 32], ..statement }).unwrap();
    assert_ne!(other_operator_key.proof_inputs, shown.proof_inputs);
    assert_eq!(Rebuilt { proof_inputs: shown.proof_inputs, ..other_operator_key }, shown);

    let other_operator = run(&Statement { operator: [0x45; 20], ..statement }).unwrap();
    assert_ne!(other_operator.commitments, shown.commitments);
    assert_eq!(Rebuilt { commitments: shown.commitments, ..other_operator }, shown);
}

#[test]
fn the_public_values_are_eleven_words_in_soliditys_standard_encoding() {
    let statement = statement();
    let rebuilt = Rebuilt {
        tables: [0xa1; 32],
        commitments: [0xa2; 32],
        proof_inputs: [[0xb1; 32], [0xb2; 32], [0xb3; 32]],
        cancel: [0xc1; 32],
    };
    let mut expected = Vec::new();
    expected.extend(statement.claim_key);
    expected.extend(statement.id);
    expected.extend(statement.seed);
    expected.extend(statement.operator_key);
    // The operator's address, in the low 20 bytes of its word.
    expected.extend([[0u8; 12].as_slice(), &[0x44; 20]].concat());
    expected.extend([0xa1; 32]);
    expected.extend([0xa2; 32]);
    expected.extend([0xb1; 32]);
    expected.extend([0xb2; 32]);
    expected.extend([0xb3; 32]);
    expected.extend([0xc1; 32]);
    assert_eq!(expected.len(), PUBLIC_BYTES);
    assert_eq!(public_values(&statement, &rebuilt).as_slice(), expected.as_slice());
    // The hash of the same words, which the judge contract's test checks its own encoding against.
    assert_eq!(hex::encode(Sha256::digest(&expected)), "7322f0b61a92700ebbb1a5b923377cb9392974ea93f57f01e2902d5a0d39680d");
}
