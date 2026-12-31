// Celestia as the bridge's clients see it (SPEC.md section 8, settled): the shares a blob is
// published as, how a copy's encrypted tables are cut into blobs, the report that names where each
// kept copy's blobs are and the commitment of each, the Merkle tree of RFC 6962 over a range of
// blocks' data roots, and what the clients need of a Celestia node: submitting a blob, a block's
// shares from one index on, the paths that prove what a place holds, and Blobstream's root of a
// range of data roots with the path of one block's. The Rust code in `rust/celestia` works out
// commitments; this file only lays out and reads shares.
//
// Two clients give what the clients need of a node: `CelestiaLightNode` (src/celestiaLightNode.ts)
// talks to a node of a Celestia network, and `CelestiaStandInClient` here, a STUB, to the stand-in
// for Celestia on one machine (src/celestiaStandIn.ts).
import { sha256 } from '@noble/hashes/sha2.js';
import type { Address, Hex } from 'viem';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from './bytes.ts';

export const SHARE_SIZE = 512;
export const NAMESPACE_SIZE = 29;
/** The data bytes of a blob's first share, after its namespace, its info byte and the blob's length. */
export const FIRST_SHARE_DATA = SHARE_SIZE - NAMESPACE_SIZE - 1 - 4;
/** The data bytes of each later share of a blob, after its namespace and its info byte. */
export const CONTINUATION_SHARE_DATA = SHARE_SIZE - NAMESPACE_SIZE - 1;
/** The blobs a copy's encrypted tables are cut into (CircuitCheck.BLOBS). */
export const BLOBS = 3;
/** A blob as a report gives it (CircuitCheck.PLACE_BYTES): its block's height, its first share and its commitment. */
export const BLOB_PLACE_BYTES = 44;

/** The namespace an operator publishes under: version 0, with the first ten bytes of its EVM address as the part a user picks. */
export function namespaceOf(operator: Address): Uint8Array {
  const namespace = new Uint8Array(NAMESPACE_SIZE);
  namespace.set(hexToBytes(operator.slice(2)).subarray(0, 10), NAMESPACE_SIZE - 10);
  return namespace;
}

/**
 * Whether a blob may be published under `namespace`: it is of version 0, its ID starts with
 * eighteen zero bytes, and it is not one Celestia keeps for itself, whose ID is zeros up to its
 * last byte.
 */
export function takesBlobs(namespace: Uint8Array): boolean {
  return (
    namespace.length === NAMESPACE_SIZE &&
    namespace[0] === 0 &&
    namespace.subarray(1, 19).every((b) => b === 0) &&
    namespace.subarray(19, NAMESPACE_SIZE - 1).some((b) => b !== 0)
  );
}

/** The number of shares a blob of `length` bytes takes. */
export function shareCount(length: number): number {
  if (length <= 0) throw new Error('A blob holds at least one byte');
  return 1 + Math.ceil(Math.max(0, length - FIRST_SHARE_DATA) / CONTINUATION_SHARE_DATA);
}

/**
 * The shares of a blob of share version 0, one after another. Each starts with the namespace and
 * an info byte, which is 1 on the first share and 0 on the others. The first share then holds the
 * blob's length in four bytes, most significant first. The data follows, and zeros fill the last
 * share.
 */
export function blobShares(namespace: Uint8Array, data: Uint8Array): Uint8Array {
  const count = shareCount(data.length);
  const out = new Uint8Array(count * SHARE_SIZE);
  let at = 0;
  for (let i = 0; i < count; i++) {
    const share = out.subarray(i * SHARE_SIZE, (i + 1) * SHARE_SIZE);
    share.set(namespace);
    let offset = NAMESPACE_SIZE + 1;
    if (i === 0) {
      share[NAMESPACE_SIZE] = 1;
      new DataView(share.buffer, share.byteOffset).setUint32(offset, data.length);
      offset += 4;
    }
    const piece = data.subarray(at, at + SHARE_SIZE - offset);
    share.set(piece, offset);
    at += piece.length;
  }
  return out;
}

/**
 * The data of a blob of `length` bytes under `namespace`, if `shares` are exactly its shares, and
 * undefined otherwise. Shares that are not exactly the blob's make another commitment than the
 * blob's, so a place whose shares this refuses does not hold the blob.
 */
export function blobOf(shares: Uint8Array, namespace: Uint8Array, length: number): Uint8Array | undefined {
  if (shares.length !== shareCount(length) * SHARE_SIZE) return undefined;
  const data = new Uint8Array(length);
  let at = 0;
  for (let offset = 0; offset < shares.length && at < length; offset += SHARE_SIZE) {
    const start = offset + NAMESPACE_SIZE + 1 + (offset === 0 ? 4 : 0);
    const piece = shares.subarray(start, Math.min(offset + SHARE_SIZE, start + length - at));
    data.set(piece, at);
    at += piece.length;
  }
  return equalBytes(blobShares(namespace, data), shares) ? data : undefined;
}

/** The length of each blob a copy's encrypted tables of `tablesBytes` bytes are cut into: pieces of a third, rounded up, and the last takes what is left. */
export function blobLengths(tablesBytes: number): number[] {
  const piece = Math.ceil(tablesBytes / BLOBS);
  const lengths = Array.from({ length: BLOBS }, (_, i) => Math.max(0, Math.min(piece, tablesBytes - i * piece)));
  if (lengths.some((n) => n === 0)) throw new Error(`${tablesBytes} bytes of tables cannot be cut into ${BLOBS} blobs`);
  return lengths;
}

/** The blobs a copy's encrypted tables are cut into, in order. */
export function tableBlobs(tables: Uint8Array): Uint8Array[] {
  let at = 0;
  return blobLengths(tables.length).map((n) => tables.subarray(at, (at += n)));
}

/** A blob as a report gives it: the height of its block, the index of its first share in the block's original square, and Celestia's commitment to it. */
export type BlobPlace = { height: bigint; start: number; commitment: Uint8Array };

/** A report's bytes (`CircuitCheck.reportPlaces`): each place in `BLOB_PLACE_BYTES`, the numbers most significant byte first. */
export function encodeReport(places: BlobPlace[]): Uint8Array {
  const out = new Uint8Array(places.length * BLOB_PLACE_BYTES);
  const view = new DataView(out.buffer);
  places.forEach((p, i) => {
    if (p.commitment.length !== 32) throw new Error(`A commitment is 32 bytes, not ${p.commitment.length}`);
    view.setBigUint64(i * BLOB_PLACE_BYTES, p.height);
    view.setUint32(i * BLOB_PLACE_BYTES + 8, p.start);
    out.set(p.commitment, i * BLOB_PLACE_BYTES + 12);
  });
  return out;
}

export function decodeReport(bytes: Uint8Array): BlobPlace[] {
  if (bytes.length % BLOB_PLACE_BYTES !== 0) throw new Error(`A report is whole places of ${BLOB_PLACE_BYTES} bytes, not ${bytes.length} bytes`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / BLOB_PLACE_BYTES }, (_, i) => ({
    height: view.getBigUint64(i * BLOB_PLACE_BYTES),
    start: view.getUint32(i * BLOB_PLACE_BYTES + 8),
    commitment: bytes.slice(i * BLOB_PLACE_BYTES + 12, (i + 1) * BLOB_PLACE_BYTES),
  }));
}

/** The hash of a copy's commitments that its entry holds as its third word: SHA-256 over the three, in order. */
export function commitmentsHash(commitments: Uint8Array[]): Uint8Array {
  return sha256(concatBytes(...commitments));
}

// -------------------- RFC 6962 --------------------

/** The largest power of two below `n`, where a tree of `n` leaves splits. */
function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

const leafHash = (item: Uint8Array): Uint8Array => sha256(concatBytes(new Uint8Array([0]), item));
const innerHash = (left: Uint8Array, right: Uint8Array): Uint8Array => sha256(concatBytes(new Uint8Array([1]), left, right));

/** The RFC 6962 root of `items`, the tree Blobstream's ranges are rooted in. */
export function merkleRoot(items: Uint8Array[]): Uint8Array {
  if (items.length === 0) return sha256(new Uint8Array(0));
  if (items.length === 1) return leafHash(items[0]!);
  const k = splitPoint(items.length);
  return innerHash(merkleRoot(items.slice(0, k)), merkleRoot(items.slice(k)));
}

/** The path of `items[index]` to the RFC 6962 root of `items`, from the bottom up. */
export function merklePath(items: Uint8Array[], index: number): Uint8Array[] {
  if (index < 0 || index >= items.length) throw new Error(`No item ${index} among ${items.length}`);
  if (items.length === 1) return [];
  const k = splitPoint(items.length);
  return index < k
    ? [...merklePath(items.slice(0, k), index), merkleRoot(items.slice(k))]
    : [...merklePath(items.slice(k), index - k), merkleRoot(items.slice(0, k))];
}

/** Blobstream's data root tuple: the height in 32 bytes, then the data root, as Solidity's standard encoding of `DataRootTuple`. */
export function dataRootTuple(height: bigint, dataRoot: Uint8Array): Uint8Array {
  const out = new Uint8Array(64);
  new DataView(out.buffer).setBigUint64(24, height);
  out.set(dataRoot, 32);
  return out;
}

// -------------------- A node --------------------

/** What a block holds at a place, with its paths to the data root, as `CelestiaLib.PlaceProof` takes it. */
export type PlaceProof = { squareSize: bigint; rowRoots: Hex; rowSideNodes: Hex[]; subtreeRoots: Hex; subtreeSideNodes: Hex };

/** The path of a block's data root tuple to the root of a range, as `BinaryMerkleProof` takes it. */
export type TupleProof = { sideNodes: Hex[]; key: bigint; numLeaves: bigint };

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
const joined = (nodes: string[]): Hex => hex(concatBytes(...nodes.map((n) => hexToBytes(n.slice(2)))));

/** A place proof as the stand-in's program prints it, in the form the contract takes. */
export function placeProofOf(json: { squareSize: number; rowRoots: string[]; rowSideNodes: string[]; subtreeRoots: string[]; subtreeSideNodes: string[] }): PlaceProof {
  return {
    squareSize: BigInt(json.squareSize),
    rowRoots: joined(json.rowRoots),
    rowSideNodes: json.rowSideNodes as Hex[],
    subtreeRoots: joined(json.subtreeRoots),
    subtreeSideNodes: joined(json.subtreeSideNodes),
  };
}

/** A blob as a block took it. */
export type Included = { height: bigint; start: number; shares: number; commitment: Uint8Array };

/** A client of a Celestia node. Share indices are in the block's original square, row by row. */
export interface CelestiaNode {
  /**
   * Publishes one blob, as one payment for blobs carries it, and returns where the block that took
   * it placed it. `commitment` is the blob's own, when the caller has worked it out: a client that
   * finds the blob's place from its shares alone names the blob by it.
   */
  submit(namespace: Uint8Array, data: Uint8Array, commitment?: Uint8Array): Promise<Included>;
  /** The height of the latest block, or 0 before the first. */
  head(): Promise<bigint>;
  /** A block's original square's width and its data root. */
  block(height: bigint): Promise<{ squareSize: number; dataRoot: Uint8Array }>;
  /** Up to `count` shares of a block from index `start` on, fewer where the square ends first. */
  shares(height: bigint, start: number, count: number): Promise<Uint8Array>;
  /** What a block holds where a blob of `shares` shares would start at `start`, with its paths to the data root. */
  placeProof(height: bigint, start: number, shares: number): Promise<PlaceProof>;
  /** Blobstream's root of the data root tuples of the blocks from `start` up to, not including, `end`. */
  tupleRoot(start: bigint, end: bigint): Promise<Uint8Array>;
  /** The data root of block `height`, with the path of its tuple to the root of the range from `start` up to `end`. */
  tupleProof(height: bigint, start: bigint, end: bigint): Promise<{ dataRoot: Uint8Array; proof: TupleProof }>;
}

/** STUB: a client of the stand-in for a Celestia node (src/celestiaStandIn.ts). */
export class CelestiaStandInClient implements CelestiaNode {
  constructor(readonly url: string) {}

  async submit(namespace: Uint8Array, data: Uint8Array): Promise<Included> {
    const response = await this.#fetch('/blob', { method: 'POST', body: concatBytes(namespace, data), headers: { 'content-type': 'application/octet-stream' } });
    const out = (await response.json()) as { height: string; start: number; shares: number; commitment: string };
    return { height: BigInt(out.height), start: out.start, shares: out.shares, commitment: hexToBytes(out.commitment.slice(2)) };
  }

  async head(): Promise<bigint> {
    return BigInt(((await (await this.#fetch('/head')).json()) as { height: string }).height);
  }

  async block(height: bigint): Promise<{ squareSize: number; dataRoot: Uint8Array }> {
    const out = (await (await this.#fetch(`/blocks/${height}`)).json()) as { squareSize: number; dataRoot: string };
    return { squareSize: out.squareSize, dataRoot: hexToBytes(out.dataRoot.slice(2)) };
  }

  async shares(height: bigint, start: number, count: number): Promise<Uint8Array> {
    return new Uint8Array(await (await this.#fetch(`/blocks/${height}/shares?start=${start}&count=${count}`)).arrayBuffer());
  }

  async placeProof(height: bigint, start: number, shares: number): Promise<PlaceProof> {
    return placeProofOf((await (await this.#fetch(`/blocks/${height}/proof?start=${start}&shares=${shares}`)).json()) as Parameters<typeof placeProofOf>[0]);
  }

  async tupleRoot(start: bigint, end: bigint): Promise<Uint8Array> {
    const out = (await (await this.#fetch(`/blobstream/root?start=${start}&end=${end}`)).json()) as { root: string };
    return hexToBytes(out.root.slice(2));
  }

  async tupleProof(height: bigint, start: bigint, end: bigint): Promise<{ dataRoot: Uint8Array; proof: TupleProof }> {
    const out = (await (await this.#fetch(`/blobstream/proof?height=${height}&start=${start}&end=${end}`)).json()) as {
      dataRoot: string;
      sideNodes: Hex[];
      key: number;
      numLeaves: number;
    };
    return { dataRoot: hexToBytes(out.dataRoot.slice(2)), proof: { sideNodes: out.sideNodes, key: BigInt(out.key), numLeaves: BigInt(out.numLeaves) } };
  }

  async #fetch(path: string, init?: RequestInit): Promise<Response> {
    const response = await fetch(`${this.url}${path}`, init);
    if (!response.ok) throw new Error(`The Celestia node answered ${path.split('?')[0]} with ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response;
  }
}
