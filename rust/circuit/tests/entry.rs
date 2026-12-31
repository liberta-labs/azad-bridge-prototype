//! What an operator commits for a circuit: its ID, the encryption of its tables, the scripts of
//! the proof transaction, and the seven hashes of its entry.

use circuit::{
    blobs::{self, BLOBS},
    build, circuit_key, committed, evaluate,
    entry::ENTRY_BYTES,
    id::{circuit_id, Place, TAG},
    json::field_element_hex,
    proof_bits, reveal,
    scripts::{bit_ranges, leaf_hash, reveal_scripts, PROOF_COINS},
    stand_in,
    tables::{apply_stream, tables_key, KEY_TAG},
    Outcome, PROOF_BITS,
};
use sha2::{Digest, Sha256};

fn sha256(bytes: impl AsRef<[u8]>) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn place() -> Place {
    Place { chain_id: 31_337, contract: [0x11; 20], operator: [0x22; 20], commit: 5, position: 2 }
}

#[test]
fn an_id_is_the_hash_of_six_words_in_soliditys_standard_encoding() {
    let mut words = Vec::new();
    words.extend(TAG);
    words.extend([[0; 24].as_slice(), &31_337u64.to_be_bytes()].concat());
    words.extend([[0; 12].as_slice(), &[0x11; 20]].concat());
    words.extend([[0; 12].as_slice(), &[0x22; 20]].concat());
    words.extend([[0; 24].as_slice(), &5u64.to_be_bytes()].concat());
    words.extend([[0; 28].as_slice(), &2u32.to_be_bytes()].concat());
    assert_eq!(words.len(), 6 * 32);
    assert_eq!(circuit_id(&place()), sha256(&words));
    assert_eq!(TAG, *b"azad-btc circuit id\0\0\0\0\0\0\0\0\0\0\0\0\0");
    // The same ID worked out from the same six words with another SHA-256, for a contract's test
    // to check against.
    assert_eq!(hex::encode(circuit_id(&place())), "45e6af0381e5d5c59233867ec07416a38812a94a008b5848f908b7aa48c3703c");
}

#[test]
fn every_part_of_a_place_changes_the_id() {
    let id = circuit_id(&place());
    let others = [
        Place { chain_id: 1, ..place() },
        Place { contract: [0x12; 20], ..place() },
        Place { operator: [0x23; 20], ..place() },
        Place { commit: 6, ..place() },
        Place { position: 3, ..place() },
    ];
    for other in others {
        assert_ne!(circuit_id(&other), id, "{other:?}");
    }
}

#[test]
fn the_stand_in_input_is_the_ids_hash_with_its_top_three_bits_cleared() {
    let id = circuit_id(&place());
    let mut digest = sha256(id);
    digest[0] &= 0b0001_1111;
    assert_eq!(field_element_hex(&stand_in::input_for(&id)), hex::encode(digest));
}

#[test]
fn the_tables_key_is_the_hash_of_its_tag_and_the_seed() {
    assert_eq!(KEY_TAG, *b"azad-btc tables key\0\0\0\0\0\0\0\0\0\0\0\0\0");
    assert_eq!(tables_key(&[3; 32]), sha256([KEY_TAG, [3; 32]].concat()));
}

#[test]
fn the_stream_is_the_hash_of_the_key_and_a_four_byte_counter() {
    let key = tables_key(&[3; 32]);
    // Two whole blocks and part of a third.
    let mut bytes = vec![0u8; 70];
    apply_stream(&key, &mut bytes);
    for (counter, chunk) in bytes.chunks(32).enumerate() {
        let block = sha256([key.as_slice(), &(counter as u32).to_be_bytes()].concat());
        assert_eq!(chunk, &block[..chunk.len()]);
    }
    apply_stream(&key, &mut bytes);
    assert_eq!(bytes, vec![0u8; 70]);
}

#[test]
fn the_bits_are_split_over_the_coins_with_the_first_taking_the_extra() {
    assert_eq!(PROOF_COINS, 3);
    assert_eq!(bit_ranges(PROOF_BITS), [(0, 678), (678, 1_355), (1_355, PROOF_BITS)]);
}

/// The label hashes of the shared vectors: bit b's hash for value v is the SHA-256 of the tag, b as
/// two bytes, most significant first, and v as one byte.
fn vector_label_hashes(tag: &str) -> Vec<[[u8; 32]; 2]> {
    (0..PROOF_BITS)
        .map(|bit| std::array::from_fn(|value| sha256([tag.as_bytes(), &(bit as u16).to_be_bytes(), &[value as u8]].concat())))
        .collect()
}

/// The vectors `test/unit/challenge-set.test.ts` checks the TypeScript scripts against too, so the
/// two builders of these scripts cannot drift apart.
#[test]
fn the_reveal_scripts_are_the_ones_of_the_shared_vectors() {
    let vectors: serde_json::Value = serde_json::from_str(include_str!("../../../test/vectors/reveal-scripts.json")).unwrap();
    let field = |name: &str| -> [u8; 32] { hex::decode(vectors[name].as_str().unwrap()).unwrap().try_into().unwrap() };
    let hashes = vector_label_hashes(vectors["labelHashTag"].as_str().unwrap());
    let scripts = reveal_scripts(&hashes, &field("keyHash"), &field("operatorKey"));

    let lengths: Vec<usize> = scripts.iter().map(Vec::len).collect();
    let leaves: Vec<String> = scripts.iter().map(|script| hex::encode(leaf_hash(script))).collect();
    assert_eq!(serde_json::json!(lengths), vectors["scriptBytes"]);
    assert_eq!(serde_json::json!(leaves), vectors["leafHashes"]);

    // The first script checks the key, every script then checks 73 bytes a bit, and each ends with
    // the operator's signature.
    let key_check = [&[0xa8, 0x20][..], &field("keyHash"), &[0x88]].concat();
    assert!(scripts[0].starts_with(&key_check));
    let signature_check = [&[0x20][..], &field("operatorKey"), &[0xac]].concat();
    for (script, (from, to)) in scripts.iter().zip(bit_ranges(PROOF_BITS)) {
        assert!(script.ends_with(&signature_check));
        let key_bytes = if from == 0 { key_check.len() } else { 0 };
        assert_eq!(script.len(), key_bytes + 73 * (to - from) + signature_check.len());
    }
}

#[test]
fn an_entry_is_made_of_the_hashes_the_scripts_and_the_commitments_hold() {
    let id = circuit_id(&place());
    let x = stand_in::input_for(&id);
    let key = circuit_key(&stand_in::verifying_key(), &[x]).unwrap();
    let seed = [9; 32];
    let operator_key = [0x33; 32];
    let operator = [0x22; 20];
    let circuit = build(&key, seed).unwrap();
    let committed = committed(&circuit, &seed, &operator_key, &operator).unwrap();
    let entry = &committed.entry;

    // The hashes Bitcoin's scripts hold.
    assert!(circuit.labels.iter().zip(&committed.label_hashes).all(|([zero, one], [h0, h1])| *h0 == sha256(zero) && *h1 == sha256(one)));
    assert_eq!(committed.key_hash, sha256(circuit.tables_key));
    assert_eq!(committed.cancel_hash, sha256(circuit.secret));
    assert_eq!(committed.scripts, reveal_scripts(&committed.label_hashes, &committed.key_hash, &operator_key));

    // The entry's seven hashes, in their order.
    assert_eq!(entry.seed, sha256(seed));
    assert_eq!(entry.tables, sha256(&circuit.tables));
    // The third is of Celestia's commitments to the tables' three blobs, in the namespace the
    // operator's address names.
    let namespace = celestia::Namespace::v0(operator[..10].try_into().unwrap());
    let commitments = blobs::cut(&circuit.tables).map(|blob| celestia::commitment(&namespace, blob));
    assert_eq!(committed.blob_commitments, commitments);
    assert_eq!(entry.commitments, sha256(commitments.concat()));
    assert_eq!(entry.proof_inputs, committed.scripts.each_ref().map(|script| leaf_hash(script)));
    assert_eq!(entry.cancel, committed.cancel_hash);
    let bytes = entry.to_bytes();
    assert_eq!(bytes.len(), ENTRY_BYTES);
    let words: Vec<[u8; 32]> = bytes.chunks(32).map(|word| word.try_into().unwrap()).collect();
    assert_eq!(words, [entry.seed, entry.tables, entry.commitments, entry.proof_inputs[0], entry.proof_inputs[1], entry.proof_inputs[2], entry.cancel]);

    // What a proof for another circuit's ID gives up is the secret the cancel hash locks, and a
    // proof for this circuit's ID gives nothing.
    let other = stand_in::input_for(&circuit_id(&Place { position: 3, ..place() }));
    let revealed = reveal(&circuit.labels, &proof_bits(&stand_in::prove(other))).unwrap();
    match evaluate(&key, &circuit.tables, &circuit.tables_key, &revealed).unwrap() {
        Outcome::Invalid(secret) => assert_eq!(sha256(secret), committed.cancel_hash),
        outcome => panic!("a proof for another ID gave {outcome:?}"),
    }
    let revealed = reveal(&circuit.labels, &proof_bits(&stand_in::prove(x))).unwrap();
    assert_eq!(evaluate(&key, &circuit.tables, &circuit.tables_key, &revealed).unwrap(), Outcome::Valid);
}

/// The file the shared Celestia vectors are cut from: chunk j is SHA-256 of j as eight big-endian
/// bytes, and the file is the chunks in order, cut to `len` bytes.
fn vector_file(len: usize) -> Vec<u8> {
    let mut file = Vec::with_capacity(len + 32);
    let mut j = 0u64;
    while file.len() < len {
        file.extend(sha256(j.to_be_bytes()));
        j += 1;
    }
    file.truncate(len);
    file
}

/// The commitments Celestia's own Go code gave for the three blobs a file of a circuit's tables'
/// size is cut into (`test/vectors/celestia`), published by the operator with this address.
#[test]
fn tables_are_cut_into_three_blobs_whose_commitments_celestias_code_gives() {
    let vectors: serde_json::Value = serde_json::from_str(include_str!("../../../test/vectors/celestia/commitments.json")).unwrap();
    let tables = vector_file(vectors["tablesBytes"].as_u64().unwrap() as usize);
    let operator: [u8; 20] = hex::decode("70997970c51812dc3a010c7d01b50e0d17dc79c8").unwrap().try_into().unwrap();
    let pieces = blobs::cut(&tables);
    let commitments = blobs::commitments(&tables, &operator).unwrap();
    for blob in 0..BLOBS {
        let name = format!("table blob {blob}");
        let case = vectors["cases"].as_array().unwrap().iter().find(|case| case["name"] == name.as_str()).unwrap();
        let field = |key: &str| hex::decode(case[key].as_str().unwrap().trim_start_matches("0x")).unwrap();
        let (offset, length) = (case["offset"].as_u64().unwrap() as usize, case["length"].as_u64().unwrap() as usize);
        assert_eq!(pieces[blob], &tables[offset..offset + length], "{name}");
        assert_eq!(blobs::namespace(&operator).0.to_vec(), field("namespace"), "{name}");
        assert_eq!(commitments[blob].to_vec(), field("commitment"), "{name}");
    }
}

#[test]
fn the_last_blob_takes_what_is_left_and_tables_too_short_for_three_have_none() {
    let tables: Vec<u8> = (0..11).collect();
    assert_eq!(blobs::cut(&tables), [&tables[..4], &tables[4..8], &tables[8..]]);
    assert_eq!(blobs::cut(&tables[..9]), [&tables[..3], &tables[3..6], &tables[6..9]]);
    assert_eq!(blobs::cut(&tables[..7]), [&tables[..3], &tables[3..6], &tables[6..7]]);
    assert!(blobs::commitments(&tables[..3], &[0x22; 20]).is_ok());
    // Two bytes are cut into pieces of one, which leaves nothing for the last.
    assert!(blobs::commitments(&tables[..2], &[0x22; 20]).is_err());
    assert!(blobs::commitments(&[], &[0x22; 20]).is_err());
}

#[test]
fn the_namespace_is_version_0_with_the_first_ten_bytes_of_the_address() {
    let operator: [u8; 20] = std::array::from_fn(|i| i as u8 + 1);
    let namespace = blobs::namespace(&operator);
    assert_eq!(namespace.0[..19], [0; 19]);
    assert_eq!(namespace.0[19..], operator[..10]);
    assert!(namespace.takes_blobs());
    let mut other = operator;
    other[10] ^= 1;
    assert_eq!(blobs::namespace(&other), namespace);
    other[9] ^= 1;
    assert_ne!(blobs::namespace(&other), namespace);
}
