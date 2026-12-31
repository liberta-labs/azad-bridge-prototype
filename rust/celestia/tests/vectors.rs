//! The values Celestia's own Go libraries made in `test/vectors/celestia/commitments.json` (see
//! `test/vectors/celestia/go`): for each blob its share count, its subtree width and sizes, its
//! shares and its commitment, and where Celestia's rules let a blob start.

use celestia::{
    commitment, min_square_size, next_share_index, shares, subtree_roots, subtree_width, tree_sizes, Namespace,
    NAMESPACE_SIZE,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../../test/vectors/celestia/commitments.json")).unwrap()
}

fn bytes(value: &Value) -> Vec<u8> {
    hex::decode(value.as_str().unwrap().trim_start_matches("0x")).unwrap()
}

fn number(value: &Value) -> usize {
    value.as_u64().unwrap() as usize
}

/// The file every case is cut from: chunk j is SHA-256 of j as eight big-endian bytes, and the file
/// is the chunks in order, cut to `len` bytes.
fn test_file(len: usize) -> Vec<u8> {
    let mut file = Vec::with_capacity(len + 32);
    let mut j = 0u64;
    while file.len() < len {
        file.extend(Sha256::digest(j.to_be_bytes()));
        j += 1;
    }
    file.truncate(len);
    file
}

#[test]
fn every_blob_has_the_shares_and_the_commitment_celestias_code_gives() {
    let vectors = vectors();
    let file = test_file(number(&vectors["tablesBytes"]));
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() >= 14);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let namespace = Namespace(bytes(&case["namespace"]).try_into().unwrap());
        let data = match case["text"].as_str() {
            Some(text) => text.as_bytes().to_vec(),
            None => file[number(&case["offset"])..][..number(&case["length"])].to_vec(),
        };
        assert_eq!(data.len(), number(&case["length"]), "{name}");

        let mut hash = Sha256::new();
        let mut count = 0;
        for share in shares(&namespace, &data) {
            hash.update(share);
            count += 1;
        }
        assert_eq!(count, number(&case["shares"]), "{name}: shares");
        assert_eq!(celestia::share_count(data.len()), count, "{name}: share count");
        assert_eq!(hash.finalize().to_vec(), bytes(&case["sharesSha256"]), "{name}: the shares");
        assert_eq!(min_square_size(count), number(&case["minSquareSize"]), "{name}: smallest square");
        let width = subtree_width(count);
        assert_eq!(width, number(&case["subtreeWidth"]), "{name}: subtree width");
        let sizes: Vec<usize> = case["treeSizes"].as_array().unwrap().iter().map(number).collect();
        assert_eq!(tree_sizes(count, width), sizes, "{name}: subtree sizes");
        if let Some(roots) = case["subtreeRoots"].as_array() {
            let ours: Vec<Vec<u8>> = subtree_roots(&namespace, &data).iter().map(|node| node.to_vec()).collect();
            assert_eq!(ours, roots.iter().map(bytes).collect::<Vec<_>>(), "{name}: subtree roots");
        }
        assert_eq!(commitment(&namespace, &data).to_vec(), bytes(&case["commitment"]), "{name}: commitment");
    }
}

#[test]
fn a_blob_starts_where_celestias_code_starts_it() {
    for case in vectors()["nextShareIndex"].as_array().unwrap() {
        assert_eq!(next_share_index(number(&case["cursor"]), number(&case["shares"])), number(&case["index"]), "{case}");
    }
}

#[test]
fn a_blob_takes_a_namespace_of_version_0_that_celestia_does_not_keep() {
    assert!(!Namespace::PARITY.takes_blobs());
    assert!(!Namespace::TAIL_PADDING.takes_blobs());
    // The transactions' namespace, version 0 with the ID 0...01, and the greatest of version 0's
    // reserved ones.
    let mut tx = [0u8; NAMESPACE_SIZE];
    tx[NAMESPACE_SIZE - 1] = 1;
    assert!(!Namespace(tx).takes_blobs());
    assert!(!Namespace::v0([0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff]).takes_blobs());
    assert!(Namespace::v0([0, 0, 0, 0, 0, 0, 0, 0, 1, 0]).takes_blobs());
    assert!(Namespace::v0(*b"0123456789").takes_blobs());
    // A version 0 ID must start with eighteen zero bytes.
    let mut long = Namespace::v0(*b"0123456789").0;
    long[18] = 1;
    assert!(!Namespace(long).takes_blobs());
}
