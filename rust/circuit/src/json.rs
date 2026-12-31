//! The JSON files the program reads and writes, and the hex forms of seeds, keys, addresses and
//! field elements. Bytes are written as lowercase hex with no prefix.

use crate::{
    rebuild::{public_values, Rebuilt, Statement},
    scripts, Circuit, Committed, Error, Outcome, Revealed, PROOF_BITS,
};
use argo::garble::groth16_verifier::Label;
use ark_bn254::Fr;
use ark_ff::{BigInteger, PrimeField};
use serde_json::{json, Value};

/// What only a circuit's builder knows: `{"secret": ..., "tablesKey": ..., "labels": [[label of 0,
/// label of 1], ...]}`.
pub fn secrets_json(circuit: &Circuit) -> Value {
    let labels: Vec<_> = circuit.labels.iter().map(|[zero, one]| [hex::encode(zero), hex::encode(one)]).collect();
    json!({ "secret": hex::encode(circuit.secret), "tablesKey": hex::encode(circuit.tables_key), "labels": labels })
}

/// What an operator commits for a circuit, and what it is made from:
/// `{"entry": {"seed", "tables", "commitments", "proofInputs": [3], "cancel"}, "entryBytes",
/// "labelHashes": [[hash of label 0, hash of label 1], ...], "keyHash", "cancelHash",
/// "scripts": [3], "bitRanges": [[first, one past the last], ...], "blobCommitments": [3]}`.
pub fn circuit_json(committed: &Committed) -> Value {
    let entry = &committed.entry;
    let label_hashes: Vec<_> = committed.label_hashes.iter().map(|[zero, one]| [hex::encode(zero), hex::encode(one)]).collect();
    let bit_ranges: Vec<_> = scripts::bit_ranges(committed.label_hashes.len()).iter().map(|&(from, to)| [from, to]).collect();
    json!({
        "entry": {
            "seed": hex::encode(entry.seed),
            "tables": hex::encode(entry.tables),
            "commitments": hex::encode(entry.commitments),
            "proofInputs": entry.proof_inputs.iter().map(hex::encode).collect::<Vec<_>>(),
            "cancel": hex::encode(entry.cancel),
        },
        "entryBytes": hex::encode(entry.to_bytes()),
        "labelHashes": label_hashes,
        "keyHash": hex::encode(committed.key_hash),
        "cancelHash": hex::encode(committed.cancel_hash),
        "scripts": committed.scripts.iter().map(hex::encode).collect::<Vec<_>>(),
        "bitRanges": bit_ranges,
        "blobCommitments": committed.blob_commitments.iter().map(hex::encode).collect::<Vec<_>>(),
    })
}

/// What a proof of a circuit's rebuild shows: `{"tables", "commitments", "proofInputs": [3],
/// "cancel", "publicValues"}`. The public values are the words `rebuild::public_values` lays out.
pub fn rebuilt_json(statement: &Statement, rebuilt: &Rebuilt) -> Value {
    let mut value = rebuilt_values_json(rebuilt);
    value["publicValues"] = json!(hex::encode(public_values(statement, rebuilt)));
    value
}

/// What a rebuild gives, without a statement to prove it under: `{"tables", "commitments",
/// "proofInputs": [3], "cancel"}`.
pub fn rebuilt_values_json(rebuilt: &Rebuilt) -> Value {
    json!({
        "tables": hex::encode(rebuilt.tables),
        "commitments": hex::encode(rebuilt.commitments),
        "proofInputs": rebuilt.proof_inputs.iter().map(hex::encode).collect::<Vec<_>>(),
        "cancel": hex::encode(rebuilt.cancel),
    })
}

/// The label pairs in a secrets file.
pub fn label_pairs_from_json(value: &Value) -> Result<Vec<[Label; 2]>, Error> {
    one_per_bit(list(&value["labels"], "labels")?)?
        .iter()
        .enumerate()
        .map(|(bit, pair)| match list(pair, "a label pair")?.as_slice() {
            [zero, one] => Ok([label(zero, bit)?, label(one, bit)?]),
            _ => Err(Error::Form(format!("bit {bit} does not have two labels"))),
        })
        .collect()
}

/// A revealed proof: `{"bits": "0110...", "labels": [label of each bit, ...]}`, with the bits in
/// the order of [`crate::proof_bits`].
pub fn revealed_json(revealed: &Revealed) -> Value {
    let bits: String = revealed.bits.iter().map(|&bit| if bit { '1' } else { '0' }).collect();
    let labels: Vec<_> = revealed.labels.iter().map(hex::encode).collect();
    json!({ "bits": bits, "labels": labels })
}

/// The revealed proof in a file of the form [`revealed_json`] writes.
pub fn revealed_from_json(value: &Value) -> Result<Revealed, Error> {
    let bits = text(&value["bits"], "the bits")?
        .chars()
        .map(|c| match c {
            '0' => Ok(false),
            '1' => Ok(true),
            other => Err(Error::Form(format!("{other:?} is not a bit"))),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let labels = one_per_bit(list(&value["labels"], "labels")?)?
        .iter()
        .enumerate()
        .map(|(bit, item)| label(item, bit))
        .collect::<Result<_, _>>()?;
    one_per_bit(&bits)?;
    Ok(Revealed { bits, labels })
}

/// `{"result": "valid"}`, `{"result": "invalid", "secret": ...}` or
/// `{"result": "failed", "reason": ...}`.
pub fn outcome_json(outcome: &Outcome) -> Value {
    match outcome {
        Outcome::Valid => json!({ "result": "valid" }),
        Outcome::Invalid(secret) => json!({ "result": "invalid", "secret": hex::encode(secret) }),
        Outcome::Failed(reason) => json!({ "result": "failed", "reason": reason }),
    }
}

/// A seed: 32 bytes in hex.
pub fn seed(text: &str) -> Result<[u8; 32], Error> {
    fixed(text, "a seed")
}

/// 32 bytes in hex, such as an x-only key, a hash or the tables' key.
pub fn bytes32(text: &str, what: &str) -> Result<[u8; 32], Error> {
    fixed(text, what)
}

/// An Ethereum address: 20 bytes in hex.
pub fn address(text: &str) -> Result<[u8; 20], Error> {
    fixed(text, "an address")
}

/// A field element: 32 bytes, big-endian, in hex, below the field's modulus.
pub fn field_element(text: &str) -> Result<Fr, Error> {
    let bytes: [u8; 32] = fixed(text, "a field element")?;
    let x = Fr::from_be_bytes_mod_order(&bytes);
    if x.into_bigint().to_bytes_be() != bytes {
        return Err(Error::Form(format!("{text} is not below the field's modulus")));
    }
    Ok(x)
}

/// The form [`field_element`] reads.
pub fn field_element_hex(x: &Fr) -> String {
    hex::encode(x.into_bigint().to_bytes_be())
}

fn fixed<const N: usize>(text: &str, what: &str) -> Result<[u8; N], Error> {
    hex::decode(text)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| Error::Form(format!("{what} is {N} bytes in hex, and {text:?} is not")))
}

fn label(value: &Value, bit: usize) -> Result<Label, Error> {
    fixed(text(value, "a label")?, &format!("the label of bit {bit}"))
}

fn text<'a>(value: &'a Value, what: &str) -> Result<&'a str, Error> {
    value.as_str().ok_or_else(|| Error::Form(format!("{what} must be a string")))
}

fn list<'a>(value: &'a Value, what: &str) -> Result<&'a Vec<Value>, Error> {
    value.as_array().ok_or_else(|| Error::Form(format!("{what} must be a list")))
}

fn one_per_bit<T>(items: &[T]) -> Result<&[T], Error> {
    if items.len() == PROOF_BITS {
        Ok(items)
    } else {
        Err(Error::Count { expected: PROOF_BITS, actual: items.len() })
    }
}
