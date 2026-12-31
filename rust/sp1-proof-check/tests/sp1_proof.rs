//! Groth16 proofs from SP1, checked with the converted key and then run through a garbled
//! circuit built for that key: one that SP1 published, and one this project made on a GPU.

use argo::garble::groth16_verifier::{garble, Input, InputBits, PublicInput, VerifierKey};
use ark_bn254::{Bn254, Fr};
use ark_groth16::{prepare_verifying_key, Groth16, VerifyingKey};
use sp1_proof_check::{folded_inputs, posted_proof, public_inputs, verifying_key, Error, PostedProof, KEY_BYTES};

/// SP1's Groth16 key for its 6.0 releases, and the sample proof its project template ships.
const KEY: &[u8] = include_bytes!("../fixtures/sp1-v6.0-groth16-vk.bin");
const SAMPLE: &str = include_str!("../fixtures/sp1-v6.0-groth16-fixture.json");

/// SP1's Groth16 key from its 6.1.0 release on, which its verifier contract on Ethereum uses,
/// and a proof made with SP1 6.10.0's GPU prover: `prove wrap 1 2 3 4` of `circuit-check`.
const CURRENT_KEY: &[u8] = include_bytes!("../fixtures/sp1-v6.10-groth16-vk.bin");
const OWN: &str = include_str!("../fixtures/own-v6.10-groth16-proof.json");

struct Sample {
    key: VerifyingKey<Bn254>,
    posted: PostedProof,
    inputs: [Fr; 5],
}

fn read(json: &str, key: &[u8]) -> Sample {
    let json: serde_json::Value = serde_json::from_str(json).unwrap();
    let field = |name: &str| hex::decode(json[name].as_str().unwrap().trim_start_matches("0x")).unwrap();
    let posted = posted_proof(&field("proof"), key).unwrap();
    let inputs = public_inputs(&field("vkey").try_into().unwrap(), &field("publicValues"), &posted);
    Sample { key: verifying_key(key).unwrap(), posted, inputs }
}

fn sample() -> Sample {
    read(SAMPLE, KEY)
}

fn own() -> Sample {
    read(OWN, CURRENT_KEY)
}

fn verifies(key: &VerifyingKey<Bn254>, sample: &Sample, inputs: &[Fr; 5]) -> bool {
    Groth16::<Bn254>::verify_proof(&prepare_verifying_key(key), &sample.posted.proof, inputs).unwrap()
}

/// The proof's bits, run through a circuit garbled for `inputs`. A valid proof gives nothing.
fn through_a_circuit(sample: &Sample, inputs: &[Fr; 5]) -> Option<bool> {
    let key = VerifierKey::<0>::from_groth16(&sample.key, &inputs.map(PublicInput::Constant)).unwrap();
    let garbling = garble(&key, [7; 32]).unwrap();
    let proof = &sample.posted.proof;
    let bits = InputBits::from(&Input::<0> { A: proof.a.into(), B: proof.b.into(), C: proof.c.into(), x: [] });
    let labels = garbling.input_mac_key.encode_bits(&bits);
    let revealed = garbling.table.evaluate_bits(&key, &bits, &labels).unwrap();
    revealed.map(|secret| secret == garbling.secret)
}

/// Each of the five inputs in turn: another program, another output, another exit code, another
/// root of recursion keys, another nonce. The proof fails for each, and the circuit built for
/// each gives up its secret.
fn any_other_input_gives_up_the_secret(sample: &Sample) {
    for changed in 0..5 {
        let mut inputs = sample.inputs;
        inputs[changed] += Fr::from(1u64);
        assert!(!verifies(&sample.key, sample, &inputs), "input {changed}");
        assert_eq!(through_a_circuit(sample, &inputs), Some(true), "input {changed}");
    }
}

#[test]
fn the_key_has_five_public_inputs() {
    assert_eq!(sample().key.gamma_abc_g1.len(), 1 + 5);
}

#[test]
fn the_published_proof_verifies_under_the_converted_key() {
    let sample = sample();
    assert!(verifies(&sample.key, &sample, &sample.inputs));
}

#[test]
fn the_published_proof_has_a_zero_nonce_and_exit_code() {
    let sample = sample();
    assert_eq!(sample.posted.nonce, [0; 32]);
    assert_eq!(sample.posted.exit_code, [0; 32]);
}

#[test]
fn a_proof_made_with_another_key_is_refused() {
    let json: serde_json::Value = serde_json::from_str(SAMPLE).unwrap();
    let proof = hex::decode(json["proof"].as_str().unwrap().trim_start_matches("0x")).unwrap();
    let mut other_key = KEY.to_vec();
    other_key[100] ^= 1;
    assert_eq!(posted_proof(&proof, &other_key).err(), Some(Error::WrongKey));
    // The two releases' keys do not take each other's proofs either.
    assert_eq!(posted_proof(&proof, CURRENT_KEY).err(), Some(Error::WrongKey));
}

#[test]
fn a_circuit_built_for_the_proofs_inputs_takes_it_as_valid() {
    let sample = sample();
    assert_eq!(through_a_circuit(&sample, &sample.inputs), None);
}

#[test]
fn a_circuit_built_for_any_other_input_gives_up_its_secret() {
    any_other_input_gives_up_the_secret(&sample());
}

#[test]
fn the_current_key_converts_and_has_the_same_shape() {
    let key = verifying_key(CURRENT_KEY).unwrap();
    assert_eq!(key.gamma_abc_g1.len(), 1 + 5);
    assert_ne!(key, sample().key);
}

#[test]
fn the_projects_own_proof_verifies_under_the_current_key() {
    let own = own();
    assert!(verifies(&own.key, &own, &own.inputs));
}

#[test]
fn the_projects_own_proof_has_a_zero_nonce_though_another_was_asked_for() {
    // The GPU prover was given the nonce the fixture records, and the proof carries zero. A
    // circuit is built for one fixed nonce, so zero is the value to build it for.
    let json: serde_json::Value = serde_json::from_str(OWN).unwrap();
    assert_ne!(json["nonceAskedFor"], serde_json::json!([0, 0, 0, 0]));
    let own = own();
    assert_eq!(own.posted.nonce, [0; 32]);
    assert_eq!(own.posted.exit_code, [0; 32]);
}

#[test]
fn a_circuit_built_for_the_projects_own_proof_takes_it_as_valid() {
    let own = own();
    assert_eq!(through_a_circuit(&own, &own.inputs), None);
}

#[test]
fn a_circuit_built_for_any_other_input_gives_up_its_secret_on_the_projects_own_proof() {
    any_other_input_gives_up_the_secret(&own());
}

#[test]
fn the_key_circuits_are_built_for_is_the_current_key() {
    assert_eq!(KEY_BYTES, CURRENT_KEY);
}

#[test]
fn the_folded_inputs_are_the_ones_the_projects_own_proof_was_made_for() {
    let json: serde_json::Value = serde_json::from_str(OWN).unwrap();
    let field = |name: &str| hex::decode(json[name].as_str().unwrap().trim_start_matches("0x")).unwrap();
    let own = own();
    assert!(own.posted.carries_the_folded_inputs());
    assert_eq!(folded_inputs(&field("vkey").try_into().unwrap(), &field("publicValues")), own.inputs);
}

#[test]
fn a_proof_of_the_earlier_release_does_not_carry_the_folded_inputs() {
    // Its recursion root is the earlier release's.
    assert!(!sample().posted.carries_the_folded_inputs());
}
