//! The block Celestia's own Go libraries laid out and extended in
//! `test/vectors/celestia/stand-in-block.json` (see `test/vectors/celestia/go`): its square, its
//! extension, its roots, and the proofs of a place in it.

use celestia::{commitment, share_count, Namespace, Node, NAMESPACE_SIZE};
use celestia_stand_in::{data_root, extend, fits, layout, prove_place, Blob, PlaceProof, Square, MAX_SQUARE_SIZE};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../../test/vectors/celestia/stand-in-block.json")).unwrap()
}

fn bytes(value: &Value) -> Vec<u8> {
    hex::decode(value.as_str().unwrap().trim_start_matches("0x")).unwrap()
}

fn number(value: &Value) -> usize {
    value.as_u64().unwrap() as usize
}

fn hash_all<T: AsRef<[u8]>>(items: &[T]) -> Vec<u8> {
    let mut hasher = Sha256::new();
    for item in items {
        hasher.update(item);
    }
    hasher.finalize().to_vec()
}

/// The file every blob is cut from: chunk j is SHA-256 of j as eight big-endian bytes, and the
/// file is the chunks in order, cut to `len` bytes.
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

/// The block's blobs, in the file's order, which is the order of their namespaces.
fn blobs(vectors: &Value) -> Vec<Blob> {
    let listed = vectors["blobs"].as_array().unwrap();
    let file = test_file(listed.iter().map(|b| number(&b["offset"]) + number(&b["length"])).max().unwrap());
    listed
        .iter()
        .map(|b| Blob {
            namespace: Namespace(bytes(&b["namespace"]).try_into().unwrap()),
            data: file[number(&b["offset"])..number(&b["offset"]) + number(&b["length"])].to_vec(),
        })
        .collect()
}

fn nodes(value: &Value) -> Vec<Node> {
    value.as_array().unwrap().iter().map(|n| bytes(n).try_into().unwrap()).collect()
}

fn proof_of(value: &Value) -> PlaceProof {
    let rows = value["rows"].as_array().unwrap().iter().map(number).collect();
    let row_side_nodes =
        value["rowSideNodes"].as_array().unwrap().iter().map(|n| bytes(n).try_into().unwrap()).collect();
    let list = |key: &str| value.get(key).filter(|v| !v.is_null()).map(nodes).unwrap_or_default();
    PlaceProof {
        rows,
        row_roots: nodes(&value["rowRoots"]),
        row_side_nodes,
        subtree_roots: list("subtreeRoots"),
        subtree_side_nodes: list("subtreeSideNodes"),
        subtree_side_counts: value
            .get("subtreeSideCounts")
            .filter(|v| !v.is_null())
            .map(|v| v.as_array().unwrap().iter().map(number).collect())
            .unwrap_or_default(),
    }
}

/// The block's square, extension and roots, as `extend` and the roots make them.
struct Made {
    square: Square,
    roots: Vec<Node>,
}

fn made(vectors: &Value) -> Made {
    let blobs = blobs(vectors);
    let square = layout(&blobs).unwrap();
    let eds = extend(&square);
    assert_eq!(hash_all(&eds.shares), bytes(&vectors["edsSha256"]), "the extended square");
    let (rows, columns) = (eds.row_roots(), eds.column_roots());
    assert_eq!(hash_all(&rows), bytes(&vectors["rowRootsSha256"]), "the row roots");
    assert_eq!(hash_all(&columns), bytes(&vectors["columnRootsSha256"]), "the column roots");
    assert_eq!(data_root(&rows, &columns).to_vec(), bytes(&vectors["dataRoot"]), "the data root");
    Made { square, roots: [rows, columns].concat() }
}

#[test]
fn the_block_has_celestias_square_extension_roots_and_data_root() {
    let vectors = vectors();
    let blobs = blobs(&vectors);
    let square = layout(&blobs).unwrap();
    assert_eq!(square.size, number(&vectors["squareSize"]));
    assert_eq!(hash_all(&square.shares), bytes(&vectors["odsSha256"]), "the original square");
    for (i, listed) in vectors["blobs"].as_array().unwrap().iter().enumerate() {
        assert_eq!(square.starts[i], number(&listed["start"]), "blob {i}'s start");
        assert_eq!(share_count(blobs[i].data.len()), number(&listed["shares"]), "blob {i}'s shares");
        assert_eq!(commitment(&blobs[i].namespace, &blobs[i].data).to_vec(), bytes(&listed["commitment"]));
    }
    made(&vectors);
}

#[test]
fn a_place_in_the_block_has_the_proof_celestias_trees_give() {
    let vectors = vectors();
    let Made { square, roots } = made(&vectors);
    let place = &vectors["place"];
    let table = &vectors["blobs"][1];
    let proof = prove_place(&square, &roots, number(&place["start"]), number(&table["shares"])).unwrap();
    assert_eq!(proof, proof_of(place));
}

#[test]
fn a_place_past_the_squares_end_is_proven_by_row_zero() {
    let vectors = vectors();
    let Made { square, roots } = made(&vectors);
    let outside = &vectors["outside"];
    let table = &vectors["blobs"][1];
    let proof = prove_place(&square, &roots, number(&outside["start"]), number(&table["shares"])).unwrap();
    assert_eq!(proof, proof_of(outside));
}

#[test]
fn the_square_read_back_proves_the_same() {
    let vectors = vectors();
    let Made { square, roots } = made(&vectors);
    let read_back = Square::from_shares(square.shares.clone()).unwrap();
    let table = &vectors["blobs"][1];
    let start = number(&vectors["place"]["start"]);
    assert_eq!(
        prove_place(&read_back, &roots, start, number(&table["shares"])).unwrap(),
        prove_place(&square, &roots, start, number(&table["shares"])).unwrap()
    );
}

/// The blobs given in another order than their namespaces' lie in the same places, and each start
/// is given for the blob in its own place in the list.
#[test]
fn blobs_are_laid_out_in_order_of_namespace() {
    let vectors = vectors();
    let mut blobs = blobs(&vectors);
    blobs.reverse();
    let square = layout(&blobs).unwrap();
    assert_eq!(hash_all(&square.shares), bytes(&vectors["odsSha256"]));
    assert_eq!(square.starts, vec![number(&vectors["blobs"][1]["start"]), number(&vectors["blobs"][0]["start"])]);
}

#[test]
fn a_block_holds_no_more_than_its_widest_square() {
    let vectors = vectors();
    let table = blobs(&vectors).pop().unwrap();
    let mut second = table.clone();
    second.namespace.0[NAMESPACE_SIZE - 1] ^= 1;
    assert!(fits(&[table.clone()]));
    assert!(!fits(&[table.clone(), second.clone()]));
    assert!(layout(&[table, second]).unwrap_err().0.contains(&MAX_SQUARE_SIZE.to_string()));
}

#[test]
fn a_place_off_its_blobs_alignment_is_refused() {
    let vectors = vectors();
    let Made { square, roots } = made(&vectors);
    let table = &vectors["blobs"][1];
    assert!(prove_place(&square, &roots, 64, number(&table["shares"])).is_err());
    assert!(prove_place(&square, &roots[1..], 128, number(&table["shares"])).is_err());
}
