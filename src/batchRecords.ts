// What a committee gives its word for when a stage 2 epoch ends (SPEC.md section 8, settled): the
// root of a tree of its batch's records, and a blob that holds every final signature. One signature
// by the whole committee over the two completes the epoch (Ceremony.completeBatch), and a mint then
// proves its request's record against the root (ChallengePortal.mint).
//
// The contracts check that signature and nothing under it. So each member works the records and the
// blob out itself, from signatures it has checked, before it signs for them, and a depositor works
// its own record out again before it pays.
//
// The blob's data is the r and s of every final signature, in the order of the batch's messages, and
// after them the hash of each request's record as a leaf of the tree, in the order of the requests.
import { concatHex, encodeAbiParameters, hexToBytes as viemHexToBytes, keccak256, numberToHex, type Address, type Hex } from 'viem';
import { schnorr } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { blobData, encodeBlob, versionedHash, type BlobProver } from './blobs.ts';
import { bytesToHex, concatBytes, equalBytes, numberToBytesBE } from './bytes.ts';
import type { ChallengeSet } from './challengeSet.ts';
import { merkleProof, merkleRoot } from './merkle.ts';

/** A final signature: its r and s. */
export const SIGNATURE_SIZE = 64;
/** A record's leaf hash in a blob. */
export const LEAF_SIZE = 32;

/** What a mint needs to know of a request and its deposit (ChallengePortal.Record). */
export type DepositRecord = {
  /** The request's claim value, as a 32-byte word. */
  claim: Hex;
  isPrivate: boolean;
  /** The deposit transaction's ID, in the byte order Bitcoin hashes it in. */
  depositTxid: Hex;
  /** The request's operators by position in the transaction set's register, four bytes each, in the request's order. */
  operators: Hex;
  /** The hash of the deposit's claims' and proof transactions' IDs (ChallengePortal.Transactions). */
  transactions: Hex;
  /** The hash of the committee's signatures over the request's messages, r and s of each, in the order of the messages. */
  signatures: Hex;
};

/** A request's record and the committee's signatures it names, r and s of each, back to back. */
export type SignedRecord = { id: bigint; record: DepositRecord; signatures: Uint8Array };

/** What the portal's record gives its operators: seven at most, four bytes each. */
const RECORD_OPERATOR_BYTES = 28;
const OPERATOR_BYTES = 4;

const RECORD_ABI = [
  { type: 'uint256' },
  {
    type: 'tuple',
    components: [
      { name: 'claim', type: 'bytes32' },
      { name: 'isPrivate', type: 'bool' },
      { name: 'depositTxid', type: 'bytes32' },
      { name: 'operators', type: 'bytes28' },
      { name: 'transactions', type: 'bytes32' },
      { name: 'signatures', type: 'bytes32' },
    ],
  },
] as const;

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

/** A transaction ID as Bitcoin shows it, in the byte order it takes inside an input. */
const inputOrder = (txidShown: string): Hex => hex(viemHexToBytes(`0x${txidShown}`).reverse());

/**
 * The record of a request whose transactions are `set`, as the portal works one out
 * (ChallengePortal.check).
 * @param operators The request's operators, by position in the transaction set's register
 * @param signatures The committee's signature for each of the set's messages, in their order
 */
export function recordOf(
  request: { claim: string; isPrivate?: boolean },
  set: Pick<ChallengeSet, 'requestId' | 'depositTxid' | 'operators' | 'messages'>,
  operators: number[],
  signatures: Uint8Array[],
): SignedRecord {
  if (signatures.length !== set.messages.length) throw new Error('A record names one signature for each message of its request');
  const named = concatBytes(...operators.map((operator) => numberToBytesBE(BigInt(operator), OPERATOR_BYTES)));
  if (named.length > RECORD_OPERATOR_BYTES) throw new Error('A record names at most seven operators');
  const places = new Uint8Array(RECORD_OPERATOR_BYTES);
  places.set(named);
  const transactions = encodeAbiParameters(
    [{ type: 'bytes32[]' }, { type: 'bytes32[]' }],
    [set.operators.map((o) => inputOrder(o.claim.txid)), set.operators.map((o) => inputOrder(o.proof.txid))],
  );
  const all = concatBytes(...signatures);
  return {
    id: set.requestId,
    record: {
      claim: `0x${request.claim.replace(/^0x/, '').toLowerCase()}`,
      isPrivate: request.isPrivate ?? false,
      depositTxid: inputOrder(set.depositTxid),
      operators: hex(places),
      transactions: keccak256(transactions),
      signatures: keccak256(hex(all)),
    },
    signatures: all,
  };
}

/** A record as an item of its batch's tree: `abi.encode(id, record)`. */
export function recordItem(id: bigint, record: DepositRecord): Uint8Array {
  return viemHexToBytes(encodeAbiParameters(RECORD_ABI, [id, record]));
}

/** A record's leaf in its batch's tree, and what the portal keeps of one it worked out (`checkedRecord`). */
export function recordLeaf(id: bigint, record: DepositRecord): Uint8Array {
  return keccak_256(recordItem(id, record));
}

/** A request's record and the proof of it under its batch's root, which a mint carries. */
export type ProvenRecord = SignedRecord & { proof: Hex[] };

/** What a committee gives its word for at the end of an epoch with deposits. */
export type BatchWord = {
  root: Hex;
  /** The blob of the batch's signatures, and its versioned hash. */
  blob: Uint8Array;
  blobHash: Hex;
};

/** The root over a batch's records, in the order of the requests, and the blob of their signatures. */
export function batchWord(records: SignedRecord[], prover: BlobProver): BatchWord {
  if (records.length === 0) throw new Error('A batch has at least one request');
  if (records.some((r, i) => r.id !== records[0]!.id + BigInt(i))) throw new Error("A batch's requests have consecutive IDs");
  const items = records.map((r) => recordItem(r.id, r.record));
  const blob = encodeBlob(concatBytes(...records.map((r) => r.signatures), ...items.map((item) => keccak_256(item))));
  return { root: hex(merkleRoot(items)), blob, blobHash: hex(versionedHash(prover.commitment(blob))) };
}

/** The proof of one of a batch's records under the batch's root. */
export function recordProof(records: SignedRecord[], index: number): Hex[] {
  return merkleProof(records.map((r) => recordItem(r.id, r.record)), index).map(hex);
}

/** What the blob of a batch holds: each request's signatures, and the leaves of the records' tree. */
export type BatchBlob = {
  /** The signatures of each request's messages, r and s of each, back to back. */
  signatures: Uint8Array[];
  leaves: Uint8Array[];
};

/** Reads the blob a committee gave its word for, for a batch of `requests` with `perRequest` messages each. */
export function readBatchBlob(blob: Uint8Array, requests: number, perRequest: number): BatchBlob {
  const data = blobData(blob);
  const size = perRequest * SIGNATURE_SIZE;
  const leavesAt = requests * size;
  if (leavesAt + requests * LEAF_SIZE > data.length) throw new Error(`A blob does not hold a batch of ${requests} requests with ${perRequest} messages each`);
  return {
    signatures: Array.from({ length: requests }, (_, i) => data.slice(i * size, (i + 1) * size)),
    leaves: Array.from({ length: requests }, (_, i) => data.slice(leavesAt + i * LEAF_SIZE, leavesAt + (i + 1) * LEAF_SIZE)),
  };
}

/** The root of a tree given by its leaves' hashes, as MerkleLib builds one. */
export function rootOfLeaves(leaves: Uint8Array[]): Uint8Array {
  return treeOf(leaves).at(-1)![0]!;
}

/** The proof of the leaf at `index` of a tree given by its leaves' hashes. */
export function proofOfLeaf(leaves: Uint8Array[], index: number): Hex[] {
  if (index < 0 || index >= leaves.length) throw new Error(`No leaf ${index} in a tree of ${leaves.length}`);
  const proof: Hex[] = [];
  let at = index;
  for (const level of treeOf(leaves).slice(0, -1)) {
    const sibling = level[at ^ 1];
    if (sibling) proof.push(hex(sibling));
    at >>= 1;
  }
  return proof;
}

function treeOf(leaves: Uint8Array[]): Uint8Array[][] {
  if (leaves.length === 0) throw new Error('A Merkle tree needs at least one leaf');
  const levels = [leaves];
  while (levels.at(-1)!.length > 1) {
    const below = levels.at(-1)!;
    const level: Uint8Array[] = [];
    for (let i = 0; i < below.length; i += 2) level.push(i + 1 < below.length ? keccak_256(concatBytes(below[i]!, below[i + 1]!)) : below[i]!);
    levels.push(level);
  }
  return levels;
}

/**
 * The proof of a request's record under the root its epoch ended on, worked out from the epoch's
 * blob. Undefined when the blob and the root do not show the record at its place: the committee gave
 * its word for something else.
 */
export function proveRecord(signed: SignedRecord, index: number, blob: BatchBlob, root: Hex): ProvenRecord | undefined {
  const leaf = blob.leaves[index];
  if (!leaf || !equalBytes(leaf, recordLeaf(signed.id, signed.record))) return undefined;
  if (hex(rootOfLeaves(blob.leaves)) !== root.toLowerCase()) return undefined;
  return { ...signed, proof: proofOfLeaf(blob.leaves, index) };
}

/**
 * The message a committee signs to give its word for a batch (Ceremony.batchMessage): a tagged hash
 * under a tag of its own, so the signature can never be valid for a Bitcoin transaction or a heartbeat.
 */
export function batchMessage(chainId: bigint, ceremony: Address, epoch: bigint, root: Hex, blobHash: Hex): Uint8Array {
  return schnorr.utils.taggedHash(
    'azad-btc/batch/v1',
    viemHexToBytes(concatHex([numberToHex(chainId, { size: 32 }), ceremony, numberToHex(epoch, { size: 8 }), root, blobHash])),
  );
}
