//! The program the TypeScript stand-in for Celestia runs to make each block and each proof of a
//! place (`src/celestiaStandIn.ts`), and that the client of a real Celestia node runs to make
//! proofs of places (`src/celestiaLightNode.ts`).
//!
//!   celestia-stand-in block <blobs file> <folder>
//!   celestia-stand-in prove <folder> <start> <shares>
//!
//! `block` is the STUB, the stand-in's block maker. It reads blobs waiting to be published from
//! the blobs file: for each, its 29-byte namespace, its length in four bytes, most significant
//! first, and its data. It lays out the longest run of them from the first that one block holds,
//! extends the square, and writes two files into the folder: `square.bin`, the original square's
//! shares row by row, and `block.json`, which gives the square's width, the data root, how many
//! blobs the block took, each taken blob's first share, share count and commitment in the order
//! the file gives them, and the extended square's row roots and column roots. It prints
//! `{"taken": ..., "squareSize": ..., "dataRoot": ...}`.
//!
//! `prove` prints what the block in the folder holds where a blob of that many shares would start
//! at that share, with its paths to the data root, in the form of
//! `contracts/test/fixtures/celestia-block.json`'s places: `{"squareSize": ..., "rows": [...],
//! "rowRoots": [...], "rowSideNodes": [...], "subtreeRoots": [...], "subtreeSideNodes": [...],
//! "subtreeSideCounts": [...]}`. It needs only `square.bin` and the roots in `block.json`, and
//! refuses a square that does not extend to those roots.
//!
//! Hashes and nodes are hex with a 0x prefix, and numbers decimal. A command that cannot run
//! prints why on standard error and exits with 1, or with 2 for a command line it does not take.

use celestia::{commitment, share_count, Namespace, Node, Share, NAMESPACE_SIZE, NODE_SIZE, SHARE_SIZE};
use celestia_stand_in::{data_root, extend, fits, layout, prove_place, Blob, Error, Square};
use serde_json::{json, Value};
use std::{fs, path::Path, process::ExitCode};

const USAGE: &str = "usage:
  celestia-stand-in block <blobs file> <folder>
  celestia-stand-in prove <folder> <start> <shares>";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args.as_slice() {
        ["block", blobs, folder] => block(Path::new(blobs), Path::new(folder)),
        ["prove", folder, start, shares] => prove(Path::new(folder), start, shares),
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    match result {
        Ok(out) => {
            println!("{out}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("celestia-stand-in: {err}");
            ExitCode::from(1)
        }
    }
}

fn block(blobs_file: &Path, folder: &Path) -> Result<Value, Error> {
    let blobs = read_blobs(&read(blobs_file)?)?;
    let taken = (1..=blobs.len()).rev().find(|&n| fits(&blobs[..n])).ok_or_else(|| {
        Error(format!("the first blob, of {} bytes, does not fit in a block", blobs[0].data.len()))
    })?;
    let blobs = &blobs[..taken];
    let square = layout(blobs)?;
    let eds = extend(&square);
    let (row_roots, column_roots) = (eds.row_roots(), eds.column_roots());
    let root = data_root(&row_roots, &column_roots);
    let placed: Vec<Value> = blobs
        .iter()
        .zip(&square.starts)
        .map(|(blob, start)| {
            json!({
                "start": start,
                "shares": share_count(blob.data.len()),
                "commitment": hex0x(&commitment(&blob.namespace, &blob.data)),
            })
        })
        .collect();
    let file = json!({
        "squareSize": square.size,
        "dataRoot": hex0x(&root),
        "taken": taken,
        "blobs": placed,
        "rowRoots": row_roots.iter().map(|n| hex0x(n)).collect::<Vec<_>>(),
        "columnRoots": column_roots.iter().map(|n| hex0x(n)).collect::<Vec<_>>(),
    });
    fs::create_dir_all(folder).map_err(|err| Error(format!("{}: {err}", folder.display())))?;
    write(&folder.join("square.bin"), &square.shares.concat())?;
    write(&folder.join("block.json"), file.to_string().as_bytes())?;
    Ok(json!({ "taken": taken, "squareSize": square.size, "dataRoot": hex0x(&root) }))
}

fn prove(folder: &Path, start: &str, shares: &str) -> Result<Value, Error> {
    let start: usize = start.parse().map_err(|_| Error(format!("not a share index: {start}")))?;
    let shares: usize = shares.parse().map_err(|_| Error(format!("not a share count: {shares}")))?;
    let bytes = read(&folder.join("square.bin"))?;
    if bytes.len() % SHARE_SIZE != 0 {
        return Err(Error(format!("square.bin holds {} bytes, not whole shares", bytes.len())));
    }
    let square = Square::from_shares(
        bytes.chunks_exact(SHARE_SIZE).map(|chunk| Share::try_from(chunk).expect("a whole share")).collect(),
    )?;
    let file: Value = serde_json::from_slice(&read(&folder.join("block.json"))?)
        .map_err(|err| Error(format!("block.json: {err}")))?;
    let mut roots = nodes(&file["rowRoots"])?;
    roots.extend(nodes(&file["columnRoots"])?);
    // A proof's paths run through the extended rows, so the square has to extend to exactly the
    // roots its paths end in. This holds for a block the stand-in made; for a square read from a
    // Celestia node, it shows the node's shares and erasure code agree with the block's header.
    let eds = extend(&square);
    if eds.row_roots().into_iter().chain(eds.column_roots()).ne(roots.iter().copied()) {
        return Err(Error("square.bin does not extend to the row and column roots in block.json".into()));
    }
    let proof = prove_place(&square, &roots, start, shares)?;
    Ok(json!({
        "squareSize": square.size,
        "rows": proof.rows,
        "rowRoots": proof.row_roots.iter().map(|n| hex0x(n)).collect::<Vec<_>>(),
        "rowSideNodes": proof.row_side_nodes.iter().map(|n| hex0x(n)).collect::<Vec<_>>(),
        "subtreeRoots": proof.subtree_roots.iter().map(|n| hex0x(n)).collect::<Vec<_>>(),
        "subtreeSideNodes": proof.subtree_side_nodes.iter().map(|n| hex0x(n)).collect::<Vec<_>>(),
        "subtreeSideCounts": proof.subtree_side_counts,
    }))
}

/// The blobs of a blobs file, in its order.
fn read_blobs(bytes: &[u8]) -> Result<Vec<Blob>, Error> {
    let mut blobs = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let head = bytes
            .get(at..at + NAMESPACE_SIZE + 4)
            .ok_or_else(|| Error(format!("the blobs file ends inside the head of blob {}", blobs.len())))?;
        let namespace = Namespace(head[..NAMESPACE_SIZE].try_into().expect("a namespace's bytes"));
        let length = u32::from_be_bytes(head[NAMESPACE_SIZE..].try_into().expect("four bytes")) as usize;
        at += NAMESPACE_SIZE + 4;
        let data = bytes
            .get(at..at + length)
            .ok_or_else(|| Error(format!("the blobs file ends inside blob {}", blobs.len())))?;
        if !namespace.takes_blobs() || data.is_empty() {
            return Err(Error(format!("blob {} is empty or under a namespace that takes no blobs", blobs.len())));
        }
        blobs.push(Blob { namespace, data: data.to_vec() });
        at += length;
    }
    if blobs.is_empty() {
        return Err(Error("the blobs file holds no blob".into()));
    }
    Ok(blobs)
}

fn nodes(value: &Value) -> Result<Vec<Node>, Error> {
    value
        .as_array()
        .ok_or_else(|| Error("block.json has no list of roots".into()))?
        .iter()
        .map(|node| {
            let text = node.as_str().unwrap_or_default();
            let bytes = hex::decode(text.trim_start_matches("0x")).map_err(|_| Error(format!("not a node: {text}")))?;
            Node::try_from(bytes.as_slice()).map_err(|_| Error(format!("a node is {NODE_SIZE} bytes, not {}", bytes.len())))
        })
        .collect()
}

fn read(path: &Path) -> Result<Vec<u8>, Error> {
    fs::read(path).map_err(|err| Error(format!("{}: {err}", path.display())))
}

fn write(path: &Path, bytes: &[u8]) -> Result<(), Error> {
    fs::write(path, bytes).map_err(|err| Error(format!("{}: {err}", path.display())))
}

fn hex0x(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}
