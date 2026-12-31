//! STUB: a stand-in for a Celestia network on one machine (SPEC.md section 12, "Stage 2 build
//! order", step 6a). It is no network: one process makes every block, and nothing is signed or
//! agreed on. What it makes is what Celestia makes: a block's square of shares laid out by
//! Celestia's rules, the square extended with Celestia's erasure code, the namespaced Merkle trees
//! over its rows and columns, its data root, and the paths that tie a place's subtrees to that
//! root. `test/vectors/celestia/stand-in-block.json` holds a block that Celestia's own Go
//! libraries made, which the tests check this code against.
//!
//! A block holds blobs alone. A Celestia block starts with its transactions and their payments
//! for blobs, so none of its blobs starts at share 0, but the rules that place each blob and size
//! the square are the same.

use celestia::{
    leaf, merkle_path, merkle_root, min_square_size, next_share_index, nmt_path, nmt_root, padding, share_count, shares,
    subtree_width, tree_sizes, Namespace, Node, Share, NAMESPACE_SIZE, SHARE_SIZE,
};
use std::fmt;

/// The widest original square the stand-in lays out: the width the vectors' real block was built
/// under (`test/vectors/celestia/go`). One blob of a circuit's tables fills most of it.
pub const MAX_SQUARE_SIZE: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

/// A blob as a block takes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Blob {
    pub namespace: Namespace,
    pub data: Vec<u8>,
}

/// A block's original square.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Square {
    /// The square's width in shares, a power of two.
    pub size: usize,
    /// The shares, row by row.
    pub shares: Vec<Share>,
    /// Each blob's first share, in the order the blobs were given.
    pub starts: Vec<usize>,
}

/// Where each of `blobs` starts and where the last one ends, by [`layout`]'s rules. The blobs
/// are in order of namespace, and those of one namespace in the order given.
fn places(blobs: &[Blob]) -> Result<(Vec<usize>, Vec<usize>, usize), Error> {
    if blobs.is_empty() {
        return Err(Error("a block holds at least one blob".into()));
    }
    let mut order: Vec<usize> = (0..blobs.len()).collect();
    order.sort_by_key(|&i| blobs[i].namespace);
    let mut starts = vec![0; blobs.len()];
    let mut end = 0;
    for &i in &order {
        let blob = &blobs[i];
        if !blob.namespace.takes_blobs() {
            return Err(Error(format!("blob {i} is under a namespace that takes no blobs")));
        }
        if blob.data.is_empty() {
            return Err(Error(format!("blob {i} holds no data")));
        }
        starts[i] = next_share_index(end, share_count(blob.data.len()));
        end = starts[i] + share_count(blob.data.len());
    }
    Ok((order, starts, end))
}

/// Whether one block holds all of `blobs`.
pub fn fits(blobs: &[Blob]) -> bool {
    places(blobs).is_ok_and(|(_, _, end)| min_square_size(end) <= MAX_SQUARE_SIZE)
}

/// Lays out a block of `blobs` the way go-square's `WriteSquare` lays out a block with no
/// transactions: the blobs in order of namespace, and those of one namespace in the order given;
/// each at the first share at or after the end of the one before where Celestia's rules let it
/// start; padding between them under the namespace of the blob before; tail padding after the
/// last; and the smallest square that holds them all.
pub fn layout(blobs: &[Blob]) -> Result<Square, Error> {
    let (order, starts, end) = places(blobs)?;
    let size = min_square_size(end);
    if size > MAX_SQUARE_SIZE {
        return Err(Error(format!("the blobs take a square {size} wide, wider than {MAX_SQUARE_SIZE}")));
    }
    let mut out: Vec<Share> = Vec::with_capacity(size * size);
    for (n, &i) in order.iter().enumerate() {
        if n > 0 {
            let before = blobs[order[n - 1]].namespace;
            out.resize(starts[i], padding(&before));
        }
        out.extend(shares(&blobs[i].namespace, &blobs[i].data));
    }
    out.resize(size * size, padding(&Namespace::TAIL_PADDING));
    Ok(Square { size, shares: out, starts })
}

impl Square {
    /// A square read back from its shares, row by row. Its blobs' starts are not known. The width
    /// is not bounded by [`MAX_SQUARE_SIZE`], which bounds only the squares the stand-in lays out:
    /// a square read from a Celestia node can be as wide as the network allows.
    pub fn from_shares(shares: Vec<Share>) -> Result<Square, Error> {
        let size = shares.len().isqrt();
        if size == 0 || size * size != shares.len() || !size.is_power_of_two() {
            return Err(Error(format!("{} shares make no square", shares.len())));
        }
        Ok(Square { size, shares, starts: Vec::new() })
    }

    fn row(&self, row: usize) -> &[Share] {
        &self.shares[row * self.size..(row + 1) * self.size]
    }

    /// The leaves of the namespaced Merkle tree over row `row` of the extended square, for a row
    /// of the original square, which its own erasure code extends.
    pub fn row_leaves(&self, row: usize) -> Vec<Node> {
        let row_shares = self.row(row);
        let parity = encode(row_shares);
        axis_leaves(self.size, row, row_shares.iter().chain(&parity))
    }
}

/// A block's extended square: the original square, extended with Celestia's Reed-Solomon code to
/// twice its width and twice its height.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtendedSquare {
    /// The original square's width.
    pub size: usize,
    /// The extended square's shares, row by row: `2 * size` rows of `2 * size`.
    pub shares: Vec<Share>,
}

/// Extends `square` the way rsmt2d does with Leopard codes: each row of the original square to
/// twice its width, each column of the original square to twice its height, and then each of
/// the new rows to twice its width.
pub fn extend(square: &Square) -> ExtendedSquare {
    let k = square.size;
    let width = 2 * k;
    let mut out = vec![[0u8; SHARE_SIZE]; width * width];
    for row in 0..k {
        out[row * width..row * width + k].copy_from_slice(square.row(row));
        let parity = encode(square.row(row));
        out[row * width + k..(row + 1) * width].copy_from_slice(&parity);
    }
    for column in 0..k {
        let original: Vec<Share> = (0..k).map(|row| out[row * width + column]).collect();
        for (i, share) in encode(&original).into_iter().enumerate() {
            out[(k + i) * width + column] = share;
        }
    }
    for row in k..width {
        let parity = encode(&out[row * width..row * width + k]);
        out[row * width + k..(row + 1) * width].copy_from_slice(&parity);
    }
    ExtendedSquare { size: k, shares: out }
}

impl ExtendedSquare {
    fn width(&self) -> usize {
        2 * self.size
    }

    /// The roots of the namespaced Merkle trees over the extended square's rows, in order.
    pub fn row_roots(&self) -> Vec<Node> {
        let width = self.width();
        (0..width)
            .map(|row| nmt_root(&axis_leaves(self.size, row, self.shares[row * width..(row + 1) * width].iter())))
            .collect()
    }

    /// The roots of the namespaced Merkle trees over the extended square's columns, in order.
    pub fn column_roots(&self) -> Vec<Node> {
        let width = self.width();
        (0..width)
            .map(|column| nmt_root(&axis_leaves(self.size, column, (0..width).map(|row| &self.shares[row * width + column]))))
            .collect()
    }
}

/// The parity shares Leopard's code gives for `data`, as many as there are data shares.
fn encode(data: &[Share]) -> Vec<Share> {
    let mut shards = data.to_vec();
    shards.resize(2 * data.len(), [0u8; SHARE_SIZE]);
    leopard_codec::encode(&mut shards, data.len()).expect("a square's row or column has a power of two of shares");
    shards.split_off(data.len())
}

/// The leaves of the namespaced Merkle tree over one row or column of an extended square, as
/// celestia-app's erasured tree pushes them: a share of the original square under its own
/// namespace, and every other share under [`Namespace::PARITY`].
fn axis_leaves<'a>(size: usize, axis: usize, shares: impl Iterator<Item = &'a Share>) -> Vec<Node> {
    shares
        .enumerate()
        .map(|(i, share)| {
            let namespace = if i < size && axis < size {
                Namespace(share[..NAMESPACE_SIZE].try_into().expect("a share starts with its namespace"))
            } else {
                Namespace::PARITY
            };
            leaf(&namespace, share)
        })
        .collect()
}

/// A block's data root: the RFC 6962 root of its row roots and then its column roots.
pub fn data_root(row_roots: &[Node], column_roots: &[Node]) -> [u8; 32] {
    let roots: Vec<&Node> = row_roots.iter().chain(column_roots).collect();
    merkle_root(&roots)
}

/// What a block holds at a place, with the paths that tie it to the block's data root: what a
/// challenge of the place takes (`CelestiaLib.PlaceProof` in the contracts).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PlaceProof {
    /// The rows the place's subtrees lie in, in order; or row 0 alone, for a place past the
    /// square's end.
    pub rows: Vec<usize>,
    pub row_roots: Vec<Node>,
    /// Each row root's path to the data root from the bottom up, one row after another.
    pub row_side_nodes: Vec<[u8; 32]>,
    /// The roots of the subtrees that would make up the commitment of a blob at the place.
    pub subtree_roots: Vec<Node>,
    /// Each subtree root's path to its row's root from the bottom up, one subtree after another.
    pub subtree_side_nodes: Vec<Node>,
    /// The number of side nodes in each subtree's path.
    pub subtree_side_counts: Vec<usize>,
}

/// The proof of what the block of `square` holds where a blob of `shares` shares would start at
/// `start`. `roots` are the block's row roots and then its column roots. A place where the blob
/// would run past the original square's end is proven by row 0's root and its path alone, which
/// fix the square's size. Every reported place starts at a multiple of its blob's subtree width,
/// and so must `start`.
pub fn prove_place(square: &Square, roots: &[Node], start: usize, shares: usize) -> Result<PlaceProof, Error> {
    let k = square.size;
    if roots.len() != 4 * k {
        return Err(Error(format!("a square {k} wide has {} row and column roots, not {}", 4 * k, roots.len())));
    }
    if shares == 0 {
        return Err(Error("a blob takes at least one share".into()));
    }
    let width = subtree_width(shares);
    if start % width != 0 {
        return Err(Error(format!("a blob of {shares} shares starts at a multiple of {width}, not at {start}")));
    }
    let mut proof = PlaceProof::default();
    if start + shares > k * k {
        proof.rows.push(0);
        proof.row_roots.push(roots[0]);
        proof.row_side_nodes.extend(merkle_path(roots, 0));
        return Ok(proof);
    }
    let mut index = start;
    let mut leaves = Vec::new();
    for size in tree_sizes(shares, width) {
        let (row, column) = (index / k, index % k);
        if proof.rows.last() != Some(&row) {
            proof.rows.push(row);
            proof.row_roots.push(roots[row]);
            proof.row_side_nodes.extend(merkle_path(roots, row));
            leaves = square.row_leaves(row);
        }
        proof.subtree_roots.push(nmt_root(&leaves[column..column + size]));
        let path = nmt_path(&leaves, column, size);
        proof.subtree_side_counts.push(path.len());
        proof.subtree_side_nodes.extend(path);
        index += size;
    }
    Ok(proof)
}
