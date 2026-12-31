// Merkle roots and proofs as the contracts' MerkleLib makes and checks them: over a batch's records and
// its assignment, and over a commit's entries and seeds.
//
// A leaf is the keccak256 hash of one item. A parent is the hash of its two children. A
// level with an odd number of nodes passes its last node up unchanged.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { concatBytes } from './bytes.ts';

/** Cuts data into the items it holds back to back. */
export function splitItems(data: Uint8Array, itemSize: number): Uint8Array[] {
  if (itemSize <= 0 || data.length === 0 || data.length % itemSize !== 0) {
    throw new Error(`Post of ${data.length} bytes is not a whole number of ${itemSize}-byte items`);
  }
  return Array.from({ length: data.length / itemSize }, (_, i) => data.subarray(i * itemSize, (i + 1) * itemSize));
}

function levels(items: Uint8Array[]): Uint8Array[][] {
  if (items.length === 0) throw new Error('A Merkle tree needs at least one item');
  const all: Uint8Array[][] = [items.map((item) => keccak_256(item))];
  while (all[all.length - 1]!.length > 1) {
    const below = all[all.length - 1]!;
    const level: Uint8Array[] = [];
    for (let i = 0; i < below.length; i += 2) {
      level.push(i + 1 < below.length ? keccak_256(concatBytes(below[i]!, below[i + 1]!)) : below[i]!);
    }
    all.push(level);
  }
  return all;
}

export function merkleRoot(items: Uint8Array[]): Uint8Array {
  const all = levels(items);
  return all[all.length - 1]![0]!;
}

/** The sibling hashes from the leaf up, leaving out the levels where the node has no sibling. */
export function merkleProof(items: Uint8Array[], index: number): Uint8Array[] {
  if (index < 0 || index >= items.length) throw new Error(`No item ${index} in a list of ${items.length}`);
  const all = levels(items);
  const proof: Uint8Array[] = [];
  let at = index;
  for (let d = 0; d + 1 < all.length; d++) {
    const sibling = at ^ 1;
    if (sibling < all[d]!.length) proof.push(all[d]![sibling]!);
    at >>= 1;
  }
  return proof;
}
