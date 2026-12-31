// The list of signing keys a ranked solution registers at its reveal (SPEC.md rule 9): one key for
// each draw its credit counts in, the first for the draw after its ranking. The reveal registers
// the root of a Merkle tree over the list, and each use of a key shows the key with its path to
// that root (contracts/src/libraries/KeyListLib.sol). Each leaf names the miner the list belongs
// to, so a root another miner copies shows no key for it.
//
// The secret keys come from a chain of seeds that only runs forward: each seed makes its position's
// key and the next seed, and a passed seed cannot be made again from a later one. The list keeps the
// seed of its first position not yet passed, and every public key, which its paths are made from.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { encodeAbiParameters, keccak256, type Address, type Hex } from 'viem';
import { bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import type { ShownKey } from './selection.ts';

const KEY_TAG = utf8ToBytes('azad-btc/key-list/key');
const NEXT_TAG = utf8ToBytes('azad-btc/key-list/next');
const ZERO: Hex = `0x${'0'.repeat(64)}`;

const LEAF = [{ type: 'address' }, { type: 'uint256' }, { type: 'uint8' }, { type: 'bytes32' }] as const;

/**
 * The leaf of the key at `position` of `miner`'s list: keccak256(abi.encode(miner, position,
 * prefix, x)). Matches KeyListLib.leaf.
 */
export function keyLeaf(miner: Address, position: number, key: Uint8Array): Hex {
  if (key.length !== 33) throw new Error('A key in a list is a 33-byte compressed public key');
  return keccak256(encodeAbiParameters(LEAF, [miner, BigInt(position), key[0]!, `0x${bytesToHex(key.subarray(1))}`]));
}

/** The levels of a tree that holds `length` leaves. Matches KeyListLib.depthOf. */
export function keyDepth(length: number): number {
  let depth = 0;
  while (1 << depth < length) depth++;
  return depth;
}

/** Every level of the tree over `miner`'s `keys`, leaves first, padded with the zero leaf. */
function levels(miner: Address, keys: Uint8Array[]): Hex[][] {
  const depth = keyDepth(keys.length);
  let level: Hex[] = Array.from({ length: 1 << depth }, (_, i) => (i < keys.length ? keyLeaf(miner, i, keys[i]!) : ZERO));
  const all = [level];
  for (let d = 0; d < depth; d++) {
    const next: Hex[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(keccak256(concatHex(level[i]!, level[i + 1]!)));
    level = next;
    all.push(level);
  }
  return all;
}

const concatHex = (a: Hex, b: Hex): Hex => `0x${a.slice(2)}${b.slice(2)}`;

/** The root of `miner`'s list of keys. */
export function keyRoot(miner: Address, keys: Uint8Array[]): Hex {
  return levels(miner, keys).at(-1)![0]!;
}

/** The path of the key at `position` of `miner`'s list to the list's root, its leaf's sibling first. */
export function keyProof(miner: Address, keys: Uint8Array[], position: number): Hex[] {
  return levels(miner, keys)
    .slice(0, -1)
    .map((level, d) => level[(position >> d) ^ 1]!);
}

/**
 * Whether `shown` is the key at `position` of the list an entry's miner registered, one of `length`
 * keys. Matches KeyListLib.verify, with the list as long as the credit window.
 */
export function isKeyOf(entry: { miner: Address; keyRoot: Hex }, length: number, position: number, shown: ShownKey): boolean {
  const depth = keyDepth(length);
  if (shown.proof.length !== depth || position < 0 || position >> depth !== 0) return false;
  let node = keyLeaf(entry.miner, position, concatBytes(Uint8Array.of(shown.prefix), hexToBytes(shown.x.slice(2))));
  for (let d = 0; d < depth; d++) {
    node = keccak256((position >> d) & 1 ? concatHex(shown.proof[d]!, node) : concatHex(node, shown.proof[d]!));
  }
  return node === entry.keyRoot;
}

/** The secret key a seed makes: a hash of it taken as a scalar, again while it is not one. */
function secretOf(seed: Uint8Array): Uint8Array {
  for (let counter = 0; ; counter++) {
    const candidate = sha256(concatBytes(KEY_TAG, seed, new Uint8Array([counter])));
    const n = BigInt(`0x${bytesToHex(candidate)}`);
    if (n !== 0n && n < secp256k1.Point.Fn.ORDER) return candidate;
  }
}

/** The seed after `seed` in the chain. */
function nextSeed(seed: Uint8Array): Uint8Array {
  return sha256(concatBytes(NEXT_TAG, seed));
}

/** A fresh list of `length` keys: its first seed, and every public key. */
export function makeKeyList(length: number): { seed: Uint8Array; publicKeys: Uint8Array[] } {
  const first: Uint8Array = randomPrivateKeyBytes();
  const publicKeys: Uint8Array[] = [];
  let seed: Uint8Array = first;
  for (let i = 0; i < length; i++) {
    publicKeys.push(secp256k1.getPublicKey(secretOf(seed), true));
    seed = nextSeed(seed);
  }
  return { seed: first, publicKeys };
}

/** The secret key at `position` from the seed of position `from`, which may be no later. */
export function secretAt(seed: Uint8Array, from: number, position: number): Uint8Array {
  if (position < from) throw new Error('A passed key cannot be made again');
  let at: Uint8Array = seed;
  for (let i = from; i < position; i++) at = nextSeed(at);
  return secretOf(at);
}

/** The seed of position `to`, from the seed of position `from`, which may be no later. */
export function seedAt(seed: Uint8Array, from: number, to: number): Uint8Array {
  if (to < from) throw new Error('A passed seed cannot be made again');
  let at: Uint8Array = seed;
  for (let i = from; i < to; i++) at = nextSeed(at);
  return at;
}

/**
 * A list of keys whose secret halves only run forward: it holds the seed of its first position not
 * yet passed, and every public half. `secret` makes a position's secret key from it; `pass` moves
 * past a position, after which its key, and every key before it, cannot be made again.
 */
export class KeyList {
  #seed: Uint8Array;
  #next: number;

  constructor(
    /** The address that registers the list at its reveal, and signs with its keys. */
    readonly miner: Address,
    /** Every public half, by position. */
    readonly publicKeys: Uint8Array[],
    seed: Uint8Array,
    /** The first position not yet passed, whose seed `seed` is. */
    next = 0,
  ) {
    this.#seed = seed;
    this.#next = next;
  }

  /** A fresh list of `length` keys for `miner`. */
  static create(miner: Address, length: number): KeyList {
    const { seed, publicKeys } = makeKeyList(length);
    return new KeyList(miner, publicKeys, seed);
  }

  get root(): Hex {
    return keyRoot(this.miner, this.publicKeys);
  }

  /** The first position not yet passed. */
  get next(): number {
    return this.#next;
  }

  /** The seed of the first position not yet passed, which is what a key file keeps. */
  get seed(): Uint8Array {
    return this.#seed;
  }

  /** The key at `position` with its path, as a check-in and the ceremony take it. */
  key(position: number): ShownKey {
    const key = this.publicKeys[position];
    if (!key) throw new Error(`The list has no key at position ${position}`);
    return { prefix: key[0]!, x: `0x${bytesToHex(key.subarray(1))}`, proof: keyProof(this.miner, this.publicKeys, position) };
  }

  /** The secret key at `position`, while it has not been passed. */
  secret(position: number): Uint8Array {
    return secretAt(this.#seed, this.#next, position);
  }

  /** Moves past `position` and every position before it. */
  pass(position: number): void {
    if (position < this.#next) return;
    const next = seedAt(this.#seed, this.#next, position + 1);
    this.#seed.fill(0);
    this.#seed = next;
    this.#next = position + 1;
  }
}
