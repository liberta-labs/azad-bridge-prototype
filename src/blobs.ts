// What a ceremony posts in blobs (EIP-4844): a signer's nonces or partial signatures in a round,
// and the batch's final signatures when a committee gives its word for them (batchRecords.ts). How
// the items sit in a blob, where a client reads one from, and what shows a contract one of its items
// (SPEC.md section 8, the blob item).
//
// A blob is 4096 field elements of 32 bytes. Its data, as the contracts' SignatureChecks reads
// it, is the low 31 bytes of each element in element order: the top byte is not data, so it is
// zero in a blob made here and ignored in one read here. A post's items start at the beginning
// of the data, back to back, and whatever follows them is not part of the post.
//
// A node is handed a blob transaction with proof that its blobs are the ones it commits to. Since
// Ethereum's Fusaka upgrade that is a proof for each of the 128 cells a blob and its extension are cut
// into (EIP-7594). Before it, it was one proof for the whole blob. A client sends the form its chain's
// nodes take (Evm.fusaka).
//
// KZG commitments and proofs come from a library (src/blobKzg.ts), which this module takes as a
// `BlobProver`.
import { sha256 } from '@noble/hashes/sha2.js';
import { fromRlp, toRlp, type Hex, type Kzg } from 'viem';
import { bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import type { Evm } from './evm.ts';

export const BLOB_ELEMENTS = 4096;
export const ELEMENT_BYTES = 32;
export const ELEMENT_DATA_BYTES = 31;
/** A blob's size, which is what a blob transaction pays for whatever it carries. */
export const BLOB_BYTES = BLOB_ELEMENTS * ELEMENT_BYTES;
/** The data one blob carries. */
export const BLOB_DATA_BYTES = BLOB_ELEMENTS * ELEMENT_DATA_BYTES;
/** The order of the BLS12-381 scalar field, which every field element is below. */
export const BLS_MODULUS = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;
/** A root of unity of order 4096: 7 to the power (BLS_MODULUS - 1) / 4096 (EIP-4844). */
const ROOT_OF_UNITY = 0x564c0a11a0f704f4fc3e8acfe0f8245f0ad1347b378fbf96e206da11a5d36306n;
/** BLOB_ELEMENTS is 2 to this power. */
const ELEMENT_INDEX_BITS = 12;
/** A KZG commitment or proof: one compressed BLS12-381 G1 point. */
export const G1_SIZE = 48;
const VERSIONED_HASH_VERSION_KZG = 0x01;
/** How many cells a blob and its extension are cut into, each with a proof of its own (EIP-7594). */
export const CELLS_PER_BLOB = 128;
/** The type byte of a blob transaction (EIP-4844), and how many fields a signed one has. */
const BLOB_TRANSACTION_TYPE = '03';
const BLOB_TRANSACTION_FIELDS = 14;
/** What a blob transaction names, after its fields, when it comes with cell proofs (EIP-7594). */
const CELL_PROOF_VERSION: Hex = '0x01';

/** Makes the KZG commitments and proofs blob posts and their accusations need. */
export interface BlobProver {
  /** The blob's KZG commitment. */
  commitment(blob: Uint8Array): Uint8Array;
  /** The proof a blob transaction carries for the blob as a whole (EIP-4844's blob proof). */
  blobProof(blob: Uint8Array, commitment: Uint8Array): Uint8Array;
  /** The proofs a blob transaction carries for the blob's cells (EIP-7594): one for each cell of the blob and of its extension, in order. */
  cellProofs(blob: Uint8Array): Uint8Array[];
  /** The proof of the blob's polynomial at `point`, and its value there. */
  pointProof(blob: Uint8Array, point: bigint): { proof: Uint8Array; value: Uint8Array };
}

/** Where a client reads a blob: by its versioned hash, and the block whose transaction carried it. */
export interface BlobSource {
  blob(versionedHash: Hex, blockNumber: bigint): Promise<Uint8Array>;
  /**
   * The sources this one asks in turn, where it is made of several (`blobSourcesInTurn`). A reader that
   * checks what it is served asks each of them itself, so a wrong blob from one does not keep it from
   * the next.
   */
  readonly parts?: readonly BlobSource[];
}

/**
 * Where a client keeps the blobs it has checked for longer than it runs, each under its versioned hash
 * (`blobFolder` in src/blobStore.ts).
 */
export interface KeptBlobs {
  /** What is kept under a versioned hash, or undefined when nothing is. It is not checked, and it never throws. */
  read(versionedHash: Hex): Promise<Uint8Array | undefined>;
  /** Keeps a blob under its versioned hash. Once it returns, the copy is whole on the disk. */
  write(versionedHash: Hex, blob: Uint8Array): Promise<void>;
}

function asBlob(hash: Hex, served: Hex): Uint8Array {
  const blob = hexToBytes(served.slice(2));
  if (blob.length !== BLOB_BYTES) throw new Error(`The blob served for ${hash} is ${blob.length} bytes`);
  return blob;
}

/** A local Anvil chain's blobs, which it keeps and serves by versioned hash. */
export function anvilBlobSource(publicClient: Pick<Evm['publicClient'], 'request'>): BlobSource {
  return {
    async blob(hash) {
      const found = (await publicClient.request({ method: 'anvil_getBlobByHash' as never, params: [hash] as never })) as Hex | null;
      if (!found) throw new Error(`The chain holds no blob with versioned hash ${hash}`);
      return asBlob(hash, found);
    },
  };
}

/** What a beacon node answers when a client asks it for one blob of a block: that blob alone, or every blob of the block. */
export type BeaconNode = { served(versionedHash: Hex, blockNumber: bigint): Promise<Hex[]> };

/** What an error calls a beacon node when the setting names one. */
const ONE_BEACON_NODE = 'The beacon node of AZAD_BEACON_URL';

/**
 * How long a client waits for a beacon node to answer one request, its answer's body included, in
 * milliseconds, where it is not told. A node that has the blob serves it in far less, and one that holds
 * a request open is down or stalled: every step of a client's turn after the read would wait on it.
 */
export const BEACON_TIMEOUT_MS = 10_000;

/**
 * The beacon URLs a setting holds: one, or several apart by commas or white space, in the order they are
 * asked. AZAD_BEACON_URL is such a setting.
 */
export function beaconUrlsOf(setting: string | undefined): string[] {
  return (setting ?? '').split(/[\s,]+/).filter((url) => url !== '');
}

/**
 * A beacon node's HTTP API at `url`, asked for one blob by its versioned hash and the slot of its block.
 * The slot follows from the block's time: slots have one length and run from the chain's genesis. No
 * part of the URL is in an error, since a provider's can carry its key anywhere: an error calls the
 * node `name`. A request fails once it has taken `timeoutMs`, its answer's body included.
 */
export function beaconNode(
  publicClient: Pick<Evm['publicClient'], 'getBlock'>,
  url: string,
  name: string = ONE_BEACON_NODE,
  timeoutMs: number = BEACON_TIMEOUT_MS,
): BeaconNode {
  const get = async (path: string): Promise<any> => {
    const answer = await fetch(`${url.replace(/\/+$/, '')}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
    if (!answer?.ok) throw new Error(`${name} did not serve ${path.split('?')[0]}${answer ? ` (HTTP ${answer.status})` : ''}`);
    return ((await answer.json()) as { data: unknown }).data;
  };
  let slots: Promise<{ genesis: bigint; length: bigint }> | undefined;
  const slotOf = async (blockNumber: bigint): Promise<bigint> => {
    slots ??= (async () => {
      const [genesis, spec] = await Promise.all([get('/eth/v1/beacon/genesis'), get('/eth/v1/config/spec')]);
      return { genesis: BigInt(genesis.genesis_time), length: BigInt(spec.SECONDS_PER_SLOT) };
    })();
    slots.catch(() => (slots = undefined));
    const [{ genesis, length }, { timestamp }] = await Promise.all([slots, publicClient.getBlock({ blockNumber })]);
    return (timestamp - genesis) / length;
  };
  return {
    served: async (hash, blockNumber) => (await get(`/eth/v1/beacon/blobs/${await slotOf(blockNumber)}?versioned_hashes=${hash}`)) as Hex[],
  };
}

/**
 * A chain's blobs, from a beacon node's HTTP API at `url`. A beacon node keeps a blob for about 18
 * days, and serves one only if it keeps every column of each block's blobs.
 *
 * A node that does not know the query for one blob serves every blob of the block, in the order the
 * block's transactions carry them, and the blob is then found by its place in that order. An error
 * calls the node `name`, and a request to it fails once it has taken `timeoutMs`.
 */
export function beaconBlobSource(
  publicClient: Pick<Evm['publicClient'], 'getBlock'>,
  url: string,
  name: string = ONE_BEACON_NODE,
  timeoutMs: number = BEACON_TIMEOUT_MS,
): BlobSource {
  const node = beaconNode(publicClient, url, name, timeoutMs);
  return {
    async blob(hash, blockNumber) {
      const served = await node.served(hash, blockNumber);
      let found = served.length === 1 ? served[0] : undefined;
      if (served.length > 1) {
        const { transactions } = await publicClient.getBlock({ blockNumber, includeTransactions: true });
        const carried = transactions.flatMap((tx) => tx.blobVersionedHashes ?? []);
        if (carried.length === served.length) found = served[carried.findIndex((other) => other.toLowerCase() === hash.toLowerCase())];
      }
      if (!found) throw new Error(`${name} holds no blob ${hash} of block ${blockNumber}`);
      return asBlob(hash, found);
    },
  };
}

/**
 * The beacon nodes at `urls` as blob sources, in the order they are asked. Where there are several, an
 * error says which of them it is about by its place in that order.
 */
export function beaconBlobSources(publicClient: Pick<Evm['publicClient'], 'getBlock'>, urls: readonly string[]): BlobSource[] {
  if (urls.length === 1) return [beaconBlobSource(publicClient, urls[0]!)];
  return urls.map((url, i) => beaconBlobSource(publicClient, url, `Beacon node ${i + 1} of the ${urls.length} of AZAD_BEACON_URL`));
}

/**
 * Asks each source in turn for a blob, and gives the first one `accept` does not throw for. Where one
 * source is all there is, its own error is thrown. Where there are several, the error holds each
 * one's reason.
 */
async function firstFrom(sources: readonly BlobSource[], hash: Hex, blockNumber: bigint, accept: (blob: Uint8Array) => void): Promise<Uint8Array> {
  const reasons: string[] = [];
  for (const source of sources) {
    try {
      const blob = await source.blob(hash, blockNumber);
      accept(blob);
      return blob;
    } catch (err) {
      if (sources.length === 1) throw err;
      reasons.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (sources.length === 0) throw new Error(`There is no source to read the blob ${hash} from`);
  throw new Error(`No source served the blob ${hash}: ${reasons.join('; ')}`);
}

/**
 * Several blob sources as one, which asks each in turn until one serves the blob, so one that is out
 * of reach does not keep a client from a blob another holds. What they serve is not checked here
 * (`checkedBlobSource`). With no source at all, every read is refused.
 */
export function blobSourcesInTurn(sources: readonly BlobSource[]): BlobSource {
  if (sources.length === 1) return sources[0]!;
  return { parts: sources, blob: (hash, blockNumber) => firstFrom(sources, hash, blockNumber, () => undefined) };
}

/** How many checked blobs a source keeps in memory: more than the posts of two rounds of the design's 30 places. */
const KEPT_BLOBS = 128;

/**
 * A blob source whose every blob is checked against the versioned hash it was asked for, so a
 * source that serves another blob cannot make a client sign over nonces nobody posted. The last
 * few blobs are kept in memory, so a client that looks at a round again fetches and checks each once.
 *
 * A source made of several is asked part by part, and the first blob that passes the check is the one
 * served. With `kept`, a blob is looked for there before any source is asked, and checked like any
 * other. One a source served is written there before it is given out, and the read fails when the
 * write does: a caller that has a blob can count on its copy.
 */
export function checkedBlobSource(source: BlobSource, prover: BlobProver, kept?: KeptBlobs): BlobSource {
  const checked = new Map<string, Promise<Uint8Array>>();
  const sources = source.parts ?? [source];
  return {
    blob(hash, blockNumber) {
      const key = hash.toLowerCase() as Hex;
      let found = checked.get(key);
      if (!found) {
        found = (async () => {
          const check = (blob: Uint8Array): void => {
            const made = `0x${bytesToHex(versionedHash(prover.commitment(blob)))}`;
            if (made !== key) throw new Error(`The blob served for ${hash} has versioned hash ${made}`);
          };
          const copy = await kept?.read(key);
          if (copy?.length === BLOB_BYTES) {
            try {
              check(copy);
              return copy;
            } catch {
              // A copy that is not the blob is passed over, and the write below puts the blob in its place.
            }
          }
          const blob = await firstFrom(sources, hash, blockNumber, check);
          await kept?.write(key, blob);
          return blob;
        })();
        found.catch(() => checked.delete(key));
        if (checked.size >= KEPT_BLOBS) checked.delete(checked.keys().next().value!);
        checked.set(key, found);
      }
      return found;
    },
  };
}

/** What viem needs to build the sidecar of a blob transaction that carries one proof a blob. */
export function viemKzg(prover: BlobProver): Kzg {
  return {
    blobToKzgCommitment: (blob) => prover.commitment(blob),
    computeBlobKzgProof: (blob, commitment) => prover.blobProof(blob, commitment),
  };
}

/** A blob as a transaction with cell proofs carries it. */
export type CellProvenBlob = { blob: Uint8Array; commitment: Uint8Array; cellProofs: Uint8Array[] };

/**
 * The form a node is handed a blob transaction in when its blobs come with cell proofs (EIP-7594): the
 * signed transaction's fields as a block holds them, then a version, the blobs, their commitments, and
 * every blob's cell proofs, one blob's after another's. `signed` is the signed transaction with
 * nothing beside its fields. Its signature covers none of what is added here, so its hash stays the
 * transaction's.
 */
export function withCellProofs(signed: Hex, carried: CellProvenBlob[]): Hex {
  const fields = signed.startsWith(`0x${BLOB_TRANSACTION_TYPE}`) ? fromRlp(`0x${signed.slice(4)}`, 'hex') : undefined;
  if (!Array.isArray(fields) || fields.length !== BLOB_TRANSACTION_FIELDS) throw new Error('Cell proofs go with a signed blob transaction and its fields alone');
  if (carried.length === 0) throw new Error('A blob transaction carries a blob at least');
  for (const { blob, commitment, cellProofs } of carried) {
    if (blob.length !== BLOB_BYTES || commitment.length !== G1_SIZE) throw new Error('A blob transaction carries whole blobs, each with its commitment');
    if (cellProofs.length !== CELLS_PER_BLOB || cellProofs.some((proof) => proof.length !== G1_SIZE)) {
      throw new Error(`A blob comes with a proof for each of its ${CELLS_PER_BLOB} cells`);
    }
  }
  const hex = (bytes: Uint8Array): Hex => `0x${bytesToHex(bytes)}`;
  const wrapped = toRlp([
    fields,
    CELL_PROOF_VERSION,
    carried.map((c) => hex(c.blob)),
    carried.map((c) => hex(c.commitment)),
    carried.flatMap((c) => c.cellProofs.map(hex)),
  ]);
  return `0x${BLOB_TRANSACTION_TYPE}${wrapped.slice(2)}`;
}

/** A blob whose data starts with `data`, and is zero after it. */
export function encodeBlob(data: Uint8Array): Uint8Array {
  if (data.length > BLOB_DATA_BYTES) throw new Error(`${data.length} bytes do not fit in one blob's ${BLOB_DATA_BYTES}`);
  const blob = new Uint8Array(BLOB_BYTES);
  for (let k = 0; k * ELEMENT_DATA_BYTES < data.length; k++) {
    blob.set(data.subarray(k * ELEMENT_DATA_BYTES, (k + 1) * ELEMENT_DATA_BYTES), k * ELEMENT_BYTES + 1);
  }
  return blob;
}

/** The data a blob carries: the low 31 bytes of each element, whatever its top byte holds. */
export function blobData(blob: Uint8Array): Uint8Array {
  if (blob.length !== BLOB_BYTES) throw new Error(`A blob is ${BLOB_BYTES} bytes, not ${blob.length}`);
  const data = new Uint8Array(BLOB_DATA_BYTES);
  for (let k = 0; k < BLOB_ELEMENTS; k++) {
    data.set(blob.subarray(k * ELEMENT_BYTES + 1, (k + 1) * ELEMENT_BYTES), k * ELEMENT_DATA_BYTES);
  }
  return data;
}

/** The versioned hash of a blob with this commitment, which BLOBHASH gives a contract. */
export function versionedHash(commitment: Uint8Array): Uint8Array {
  const hash = sha256(commitment);
  hash[0] = VERSIONED_HASH_VERSION_KZG;
  return hash;
}

/** The point element `index` of a blob is the blob's polynomial at: the root of unity to the power of the index's 12 bits reversed. */
export function elementPoint(index: number): bigint {
  if (!Number.isInteger(index) || index < 0 || index >= BLOB_ELEMENTS) throw new Error(`No element ${index} in a blob`);
  let exponent = 0n;
  for (let bit = 0; bit < ELEMENT_INDEX_BITS; bit++) {
    if ((index >> bit) & 1) exponent |= 1n << BigInt(ELEMENT_INDEX_BITS - 1 - bit);
  }
  let point = 1n;
  for (let base = ROOT_OF_UNITY; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) point = (point * base) % BLS_MODULUS;
    base = (base * base) % BLS_MODULUS;
  }
  return point;
}

/** The elements that hold the data bytes from `offset` to `offset + size - 1`: the first one, and how many. */
export function elementsHolding(offset: number, size: number): { first: number; count: number } {
  if (size <= 0 || offset < 0 || offset + size > BLOB_DATA_BYTES) throw new Error(`Bytes ${offset} to ${offset + size - 1} are not in a blob's data`);
  const first = Math.floor(offset / ELEMENT_DATA_BYTES);
  return { first, count: Math.floor((offset + size - 1) / ELEMENT_DATA_BYTES) - first + 1 };
}

/**
 * What shows the contracts that the `size` bytes at `offset` are in a blob: its commitment, then
 * for each element that holds them, the element's 32-byte value and the KZG proof of that value
 * (ISignatureChecks.isInBlob).
 */
export function blobOpening(prover: BlobProver, blob: Uint8Array, offset: number, size: number): Uint8Array {
  const { first, count } = elementsHolding(offset, size);
  const parts = [prover.commitment(blob)];
  for (let k = first; k < first + count; k++) {
    const { proof, value } = prover.pointProof(blob, elementPoint(k));
    const element = blob.subarray(k * ELEMENT_BYTES, (k + 1) * ELEMENT_BYTES);
    if (value.length !== ELEMENT_BYTES || value.some((b, i) => b !== element[i])) {
      throw new Error(`The KZG library's value for element ${k} is not the element`);
    }
    parts.push(element, proof);
  }
  return concatBytes(...parts);
}

