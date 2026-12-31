//! Celestia's formats, as far as the bridge relies on them (SPEC.md section 8, settled): how a blob
//! is cut into shares, where Celestia's rules let a blob start in a block, the namespaced Merkle
//! trees over a block's rows, the binary Merkle tree of RFC 6962 over a block's row and column
//! roots, and the commitment that names a blob. The code follows Celestia's own Go libraries,
//! go-square and nmt, and `test/vectors/celestia` holds values those libraries made, which the
//! tests check this code against.
//!
//! It depends on SHA-256 alone, so the program that rebuilds a circuit inside the prover works out
//! a copy's commitments with the code an operator's machine runs.

use sha2::{Digest, Sha256};

/// A share's size in bytes.
pub const SHARE_SIZE: usize = 512;

/// A namespace's size in bytes: its version, then its ID.
pub const NAMESPACE_SIZE: usize = 29;

/// The data bytes of a blob's first share, after its namespace, its info byte and the blob's
/// length in four bytes.
pub const FIRST_SHARE_DATA: usize = SHARE_SIZE - NAMESPACE_SIZE - 1 - 4;

/// The data bytes of each later share of a blob, after its namespace and its info byte.
pub const CONTINUATION_SHARE_DATA: usize = SHARE_SIZE - NAMESPACE_SIZE - 1;

/// celestia-app's `SubtreeRootThreshold`. A commitment is made of about this many subtree roots at
/// most, which sets how wide its subtrees are.
pub const SUBTREE_ROOT_THRESHOLD: usize = 64;

/// A node of a namespaced Merkle tree: the least namespace under it, the greatest, and its digest.
pub const NODE_SIZE: usize = 2 * NAMESPACE_SIZE + 32;

pub type Share = [u8; SHARE_SIZE];
pub type Node = [u8; NODE_SIZE];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Namespace(pub [u8; NAMESPACE_SIZE]);

impl Namespace {
    /// The namespace of the shares that the erasure code adds to a block, the greatest there is.
    pub const PARITY: Namespace = Namespace([0xff; NAMESPACE_SIZE]);

    /// The namespace of the shares that fill a block's square after its last blob.
    pub const TAIL_PADDING: Namespace = {
        let mut bytes = [0xff; NAMESPACE_SIZE];
        bytes[NAMESPACE_SIZE - 1] = 0xfe;
        Namespace(bytes)
    };

    /// The namespace of version 0 whose ID is eighteen zero bytes and then `sub_id`.
    pub fn v0(sub_id: [u8; 10]) -> Namespace {
        let mut bytes = [0u8; NAMESPACE_SIZE];
        bytes[NAMESPACE_SIZE - 10..].copy_from_slice(&sub_id);
        Namespace(bytes)
    }

    /// Whether a blob may be published under the namespace: it is of version 0, its ID starts with
    /// eighteen zero bytes, and it is not one that Celestia keeps for itself, whose ID is zeros up
    /// to its last byte.
    pub fn takes_blobs(&self) -> bool {
        self.0[0] == 0 && self.0[1..19].iter().all(|&b| b == 0) && self.0[19..NAMESPACE_SIZE - 1].iter().any(|&b| b != 0)
    }
}

/// The number of shares a blob of `len` bytes takes. A blob holds at least one byte.
pub fn share_count(len: usize) -> usize {
    assert!(len > 0, "a blob holds at least one byte");
    1 + len.saturating_sub(FIRST_SHARE_DATA).div_ceil(CONTINUATION_SHARE_DATA)
}

/// The shares of a blob of share version 0, in order. Each starts with the namespace and an info
/// byte, which is the share version shifted left by one with the lowest bit set on the first share
/// alone. The first share then holds the blob's length in four bytes, most significant first. The
/// data follows, and zeros fill the last share.
pub fn shares<'a>(namespace: &'a Namespace, data: &'a [u8]) -> impl Iterator<Item = Share> + 'a {
    assert!(!data.is_empty(), "a blob holds at least one byte");
    let len = u32::try_from(data.len()).expect("a blob is shorter than 4 GiB");
    let (first, rest) = data.split_at(data.len().min(FIRST_SHARE_DATA));
    let mut head = [0u8; SHARE_SIZE];
    head[..NAMESPACE_SIZE].copy_from_slice(&namespace.0);
    head[NAMESPACE_SIZE] = 1;
    head[NAMESPACE_SIZE + 1..NAMESPACE_SIZE + 5].copy_from_slice(&len.to_be_bytes());
    head[NAMESPACE_SIZE + 5..NAMESPACE_SIZE + 5 + first.len()].copy_from_slice(first);
    std::iter::once(head).chain(rest.chunks(CONTINUATION_SHARE_DATA).map(move |chunk| {
        let mut share = [0u8; SHARE_SIZE];
        share[..NAMESPACE_SIZE].copy_from_slice(&namespace.0);
        share[NAMESPACE_SIZE + 1..NAMESPACE_SIZE + 1 + chunk.len()].copy_from_slice(chunk);
        share
    }))
}

/// A share that pads a block after a blob, so that the next blob starts where Celestia's rules
/// allow: the namespace of the blob before it, a sequence of no bytes, and zeros. With
/// [`Namespace::TAIL_PADDING`] it fills the square after the last blob.
pub fn padding(namespace: &Namespace) -> Share {
    let mut share = [0u8; SHARE_SIZE];
    share[..NAMESPACE_SIZE].copy_from_slice(&namespace.0);
    share[NAMESPACE_SIZE] = 1;
    share
}

/// The least power of two at or above `n`.
fn round_up_power_of_two(n: usize) -> usize {
    n.max(1).next_power_of_two()
}

/// The width of the smallest square that holds `shares` shares, which is a power of two.
pub fn min_square_size(shares: usize) -> usize {
    let mut root = (shares as f64).sqrt() as usize;
    while root * root < shares {
        root += 1;
    }
    while root > 0 && (root - 1) * (root - 1) >= shares {
        root -= 1;
    }
    round_up_power_of_two(root)
}

/// The width of the widest subtree in the commitment of a blob of `shares` shares: the power of two
/// at or above the share count over [`SUBTREE_ROOT_THRESHOLD`], but no wider than the smallest
/// square that holds the blob.
pub fn subtree_width(shares: usize) -> usize {
    round_up_power_of_two(shares.div_ceil(SUBTREE_ROOT_THRESHOLD)).min(min_square_size(shares))
}

/// The sizes of the subtrees a commitment of `shares` shares is made of, from the blob's first
/// share on: as many of `width` as fit, then the largest power of two that fits in what is left,
/// until nothing is.
pub fn tree_sizes(shares: usize, width: usize) -> Vec<usize> {
    let mut sizes = Vec::new();
    let mut left = shares;
    while left > 0 {
        let size = if left >= width { width } else { 1 << (usize::BITS - 1 - left.leading_zeros()) };
        sizes.push(size);
        left -= size;
    }
    sizes
}

/// The first share index at or after `cursor` where Celestia's rules let a blob of `shares` shares
/// start: a multiple of its subtree width, so that each subtree of its commitment is a subtree of
/// its block's row.
pub fn next_share_index(cursor: usize, shares: usize) -> usize {
    cursor.next_multiple_of(subtree_width(shares))
}

/// The leaf of a share in a namespaced Merkle tree, under `namespace`: the share's own namespace in
/// the first quarter of a block's extended square, and [`Namespace::PARITY`] elsewhere.
pub fn leaf(namespace: &Namespace, share: &Share) -> Node {
    let digest = Sha256::new().chain_update([0u8]).chain_update(namespace.0).chain_update(share).finalize();
    let mut node = [0u8; NODE_SIZE];
    node[..NAMESPACE_SIZE].copy_from_slice(&namespace.0);
    node[NAMESPACE_SIZE..2 * NAMESPACE_SIZE].copy_from_slice(&namespace.0);
    node[2 * NAMESPACE_SIZE..].copy_from_slice(&digest);
    node
}

/// The parent of two nodes. Its least namespace is the left child's, and its greatest is the right
/// child's, unless the right child is of parity shares alone, in which case it is the left child's.
pub fn parent(left: &Node, right: &Node) -> Node {
    let digest = Sha256::new().chain_update([1u8]).chain_update(left).chain_update(right).finalize();
    let max = if right[..NAMESPACE_SIZE] == Namespace::PARITY.0 { left } else { right };
    let mut node = [0u8; NODE_SIZE];
    node[..NAMESPACE_SIZE].copy_from_slice(&left[..NAMESPACE_SIZE]);
    node[NAMESPACE_SIZE..2 * NAMESPACE_SIZE].copy_from_slice(&max[NAMESPACE_SIZE..2 * NAMESPACE_SIZE]);
    node[2 * NAMESPACE_SIZE..].copy_from_slice(&digest);
    node
}

/// The largest power of two below `n`, where a tree of `n` leaves splits.
fn split_point(n: usize) -> usize {
    let k = 1 << (usize::BITS - 1 - n.leading_zeros());
    if k == n {
        k >> 1
    } else {
        k
    }
}

/// The root of a namespaced Merkle tree over `leaves`, which are in order of namespace.
pub fn nmt_root(leaves: &[Node]) -> Node {
    match leaves {
        [] => panic!("a namespaced Merkle tree here has at least one leaf"),
        [leaf] => *leaf,
        _ => {
            let k = split_point(leaves.len());
            parent(&nmt_root(&leaves[..k]), &nmt_root(&leaves[k..]))
        }
    }
}

/// The path of the node over `leaves[start..start + width]` to the root of a tree over `leaves`,
/// from the bottom up. The tree has a power of two of leaves, and the node is one of its subtrees:
/// `width` is a power of two and `start` a multiple of it.
pub fn nmt_path(leaves: &[Node], start: usize, width: usize) -> Vec<Node> {
    assert!(leaves.len().is_power_of_two() && width.is_power_of_two() && start % width == 0 && start + width <= leaves.len());
    let mut path = Vec::new();
    let mut size = width;
    while size < leaves.len() {
        let base = start / size * size;
        let sibling = base ^ size;
        path.push(nmt_root(&leaves[sibling..sibling + size]));
        size *= 2;
    }
    path
}

/// The roots of the subtrees a blob's commitment is made of, in order.
pub fn subtree_roots(namespace: &Namespace, data: &[u8]) -> Vec<Node> {
    let count = share_count(data.len());
    let mut shares = shares(namespace, data);
    tree_sizes(count, subtree_width(count))
        .into_iter()
        .map(|size| {
            let leaves: Vec<Node> = shares.by_ref().take(size).map(|share| leaf(namespace, &share)).collect();
            nmt_root(&leaves)
        })
        .collect()
}

/// The commitment that names a blob of share version 0: the RFC 6962 root of its subtree roots.
pub fn commitment(namespace: &Namespace, data: &[u8]) -> [u8; 32] {
    merkle_root(&subtree_roots(namespace, data))
}

/// The RFC 6962 root of `items`, the tree CometBFT's `merkle.HashFromByteSlices` makes: a leaf is
/// SHA-256 of a zero byte and the item, a parent SHA-256 of a one byte and its children, and a tree
/// splits at the largest power of two below its size. No items give SHA-256 of nothing.
pub fn merkle_root<T: AsRef<[u8]>>(items: &[T]) -> [u8; 32] {
    match items {
        [] => Sha256::digest([]).into(),
        [item] => Sha256::new().chain_update([0u8]).chain_update(item).finalize().into(),
        _ => {
            let k = split_point(items.len());
            merkle_parent(&merkle_root(&items[..k]), &merkle_root(&items[k..]))
        }
    }
}

/// The path of `items[index]` to the RFC 6962 root of `items`, from the bottom up.
pub fn merkle_path<T: AsRef<[u8]>>(items: &[T], index: usize) -> Vec<[u8; 32]> {
    assert!(index < items.len());
    if items.len() == 1 {
        return Vec::new();
    }
    let k = split_point(items.len());
    let (mut path, other) = if index < k {
        (merkle_path(&items[..k], index), merkle_root(&items[k..]))
    } else {
        (merkle_path(&items[k..], index - k), merkle_root(&items[..k]))
    };
    path.push(other);
    path
}

fn merkle_parent(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    Sha256::new().chain_update([1u8]).chain_update(left).chain_update(right).finalize().into()
}
