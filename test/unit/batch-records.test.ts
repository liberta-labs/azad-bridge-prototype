// What a stage 2 committee gives its word for (src/batchRecords.ts) and the check of it afterwards
// (src/secondCheck.ts), on a batch of made-up circuits signed with real keys. The contract tests hold
// the same records and messages against the contracts, from the fixtures in contracts/test/fixtures.
import { readFileSync } from 'node:fs';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';
import {
  batchMessage,
  batchWord,
  proofOfLeaf,
  proveRecord,
  readBatchBlob,
  recordItem,
  recordLeaf,
  recordOf,
  recordProof,
  rootOfLeaves,
  SIGNATURE_SIZE,
  type SignedRecord,
} from '../../src/batchRecords.ts';
import type { BatchSource } from '../../src/batchSource.ts';
import { encodeBlob, versionedHash, type BlobProver } from '../../src/blobs.ts';
import { bytesToHex, concatBytes, hexToBytes } from '../../src/bytes.ts';
import type { CeremonyState, SignedBatch } from '../../src/ceremonyClient.ts';
import type { ChallengeSet } from '../../src/challengeSet.ts';
import type { Committee } from '../../src/committee.ts';
import { FINAL_ITEM_SIZE } from '../../src/hints.ts';
import { merkleRoot, splitItems } from '../../src/merkle.ts';
import { wrongRecords } from '../../src/secondCheck.ts';

/** A stand-in for the KZG library: a blob's commitment is its first bytes after the signatures' start, enough to tell blobs apart here. */
const prover: BlobProver = {
  commitment: (blob) => blob.slice(0, 48),
  blobProof: () => new Uint8Array(48),
  cellProofs: () => [],
  pointProof: () => {
    throw new Error('No opening is made here');
  },
};

const PER_REQUEST = 3;
const FIRST = 7n;
const secret = new Uint8Array(32).fill(0x11);
/** One key in the place of a committee's: the records hang on its signatures alone. */
const committee = { outputKey: pubSchnorr(secret) } as Committee;
const txid = (fill: number): string => fill.toString(16).padStart(2, '0').repeat(32);

/** A request's transactions, as far as a record names them. */
const setOf = (i: number): ChallengeSet =>
  ({
    requestId: FIRST + BigInt(i),
    depositTxid: txid(0x20 + i),
    operators: [0, 1, 2].map((k) => ({ claim: { txid: txid(0x40 + 3 * i + k) }, proof: { txid: txid(0x80 + 3 * i + k) } })),
    messages: Array.from({ length: PER_REQUEST }, (_, j) => new Uint8Array(32).fill(16 * i + j + 1)),
  }) as unknown as ChallengeSet;

/** A batch of `count` requests: their transactions, and records signed with `secret`. */
function batchOf(count: number): { sets: ChallengeSet[]; records: SignedRecord[] } {
  const sets = Array.from({ length: count }, (_, i) => setOf(i));
  const records = sets.map((set, i) =>
    recordOf({ claim: txid(i + 1), isPrivate: i % 2 === 1 }, set, [4, 300, 70_000], set.messages.map((msg) => schnorr.sign(msg, secret))),
  );
  return { sets, records };
}

describe('a record of a request', () => {
  it('names its transactions in the byte order of an input, and its operators four bytes each', () => {
    const { records } = batchOf(2);
    const { record } = records[1]!;
    expect(record.claim).toBe(`0x${txid(2)}`);
    expect(record.isPrivate).toBe(true);
    expect(record.depositTxid).toBe(`0x${bytesToHex(hexToBytes(txid(0x21)).reverse())}`);
    expect(record.operators).toBe(`0x000000040000012c00011170${'00'.repeat(16)}`);
    // Its item in the tree is the request's ID and the six fields, a word each.
    expect(recordItem(8n, record)).toHaveLength(7 * 32);
    expect(BigInt(`0x${bytesToHex(recordItem(8n, record).subarray(0, 32))}`)).toBe(8n);
    expect(bytesToHex(recordLeaf(8n, record))).not.toBe(bytesToHex(recordLeaf(9n, record)));
  });

  it('is the one the contract tests hold against the portal', () => {
    const fixture = JSON.parse(readFileSync(new URL('../../contracts/test/fixtures/challengeset.json', import.meta.url), 'utf8'));
    const shown = (word: string): string => bytesToHex(hexToBytes(word.slice(2)).reverse());
    const set = {
      requestId: BigInt(fixture.id),
      depositTxid: shown(fixture.depositTxid),
      operators: fixture.claimTxids.map((claim: string, k: number) => ({ claim: { txid: shown(claim) }, proof: { txid: shown(fixture.proofTxids[k]) } })),
      messages: fixture.messages.map((m: string) => hexToBytes(m.slice(2))),
    } as ChallengeSet;
    const signatures = splitItems(hexToBytes(fixture.finalSignatures.slice(2)), FINAL_ITEM_SIZE).map((item) => item.slice(32, 96));
    const { id, record } = recordOf({ claim: fixture.claim }, set, [0, 1, 2], signatures);
    expect(`0x${bytesToHex(recordLeaf(id, record))}`).toBe(fixture.recordLeaf);
  });

  it('takes one signature for each message, and at most seven operators', () => {
    const set = setOf(0);
    const signatures = set.messages.map((msg) => schnorr.sign(msg, secret));
    expect(() => recordOf({ claim: txid(1) }, set, [0, 1, 2], signatures.slice(1))).toThrow(/one signature for each message/);
    expect(() => recordOf({ claim: txid(1) }, set, [0, 1, 2, 3, 4, 5, 6, 7], signatures)).toThrow(/at most seven/);
  });
});

describe("a committee's word for a batch", () => {
  it('is the root of its records and a blob with their signatures and leaves', () => {
    for (const count of [1, 2, 3, 5]) {
      const { records } = batchOf(count);
      const word = batchWord(records, prover);
      const items = records.map((r) => recordItem(r.id, r.record));
      expect(word.root).toBe(`0x${bytesToHex(merkleRoot(items))}`);
      expect(word.blobHash).toBe(`0x${bytesToHex(versionedHash(prover.commitment(word.blob)))}`);
      const shown = readBatchBlob(word.blob, count, PER_REQUEST);
      expect(shown.signatures.map(bytesToHex)).toEqual(records.map((r) => bytesToHex(r.signatures)));
      expect(shown.leaves.map(bytesToHex)).toEqual(records.map((r) => bytesToHex(recordLeaf(r.id, r.record))));
      expect(`0x${bytesToHex(rootOfLeaves(shown.leaves))}`).toBe(word.root);
      for (let i = 0; i < count; i++) {
        const proven = proveRecord(records[i]!, i, shown, word.root);
        expect(proven?.proof).toEqual(recordProof(records, i));
        expect(proofOfLeaf(shown.leaves, i)).toEqual(recordProof(records, i));
      }
    }
  });

  it('shows no other record at a place, and none when its blob has other leaves than its root', () => {
    const { records } = batchOf(3);
    const word = batchWord(records, prover);
    const shown = readBatchBlob(word.blob, 3, PER_REQUEST);
    expect(proveRecord(records[1]!, 2, shown, word.root)).toBeUndefined();
    const other = { ...records[1]!, record: { ...records[1]!.record, claim: `0x${txid(9)}` as const } };
    expect(proveRecord(other, 1, shown, word.root)).toBeUndefined();
    expect(proveRecord(records[1]!, 1, shown, `0x${txid(9)}`)).toBeUndefined();
  });

  it('is only for a batch in the order of its requests', () => {
    const { records } = batchOf(3);
    expect(() => batchWord([], prover)).toThrow(/at least one/);
    expect(() => batchWord([records[0]!, records[2]!], prover)).toThrow(/consecutive/);
    expect(() => readBatchBlob(encodeBlob(new Uint8Array(0)), 200, 20)).toThrow(/does not hold/);
  });

  it('names its chain, contract, epoch, root and blob in the message the committee signs', () => {
    const fixture = JSON.parse(readFileSync(new URL('../../contracts/test/fixtures/ceremony.json', import.meta.url), 'utf8'));
    const { word, epoch } = fixture.rounds.batch;
    const args = [BigInt(fixture.chainId), fixture.ceremony, BigInt(epoch), word.root, word.blobHash] as const;
    expect(`0x${bytesToHex(batchMessage(...args))}`).toBe(word.message);
    const others = [
      batchMessage(args[0] + 1n, args[1], args[2], args[3], args[4]),
      batchMessage(args[0], '0x0000000000000000000000000000000000000001', args[2], args[3], args[4]),
      batchMessage(args[0], args[1], args[2] + 1n, args[3], args[4]),
      batchMessage(args[0], args[1], args[2], args[4], args[4]),
      batchMessage(args[0], args[1], args[2], args[3], args[3]),
    ];
    expect(new Set([word.message, ...others.map((m) => `0x${bytesToHex(m)}`)]).size).toBe(6);
  });
});

describe('the second check', () => {
  const COUNT = 4;
  const { sets, records } = batchOf(COUNT);
  const state = {} as CeremonyState;
  const context = `0x${'ab'.repeat(40)}`;
  const batches = {
    ceremony: { protocol: async () => ({ signaturesPerRequest: PER_REQUEST }) },
    requests: async () =>
      sets.map((set, i) => ({ set, operators: [4, 300, 70_000], context, queued: { id: set.requestId, depositor: '0x00000000000000000000000000000000000000d1', claim: `0x${txid(i + 1)}`, data: Uint8Array.of(i) } })),
    records: async (_epoch: bigint, _state: CeremonyState, _committee: Committee, signatures: Uint8Array[]) =>
      sets.map((set, i) => recordOf({ claim: txid(i + 1), isPrivate: i % 2 === 1 }, set, [4, 300, 70_000], signatures.slice(i * PER_REQUEST, (i + 1) * PER_REQUEST))),
  } as unknown as BatchSource;
  const check = (given: SignedRecord[], leaves = given): ReturnType<typeof wrongRecords> => {
    const { root } = batchWord(given, prover);
    const signed = { first: FIRST, count: COUNT, root } as SignedBatch;
    return wrongRecords(batches, 5n, state, committee, signed, batchWord(leaves, prover).blob);
  };
  /** The batch's records with one of them changed. */
  const withOne = (i: number, change: (r: SignedRecord) => SignedRecord): SignedRecord[] => records.map((r, k) => (k === i ? change(r) : r));
  /** A record whose blob holds message `j`'s signature with one byte flipped. */
  const spoiled = (r: SignedRecord, j: number, byte: number): SignedRecord => {
    const signatures = Uint8Array.from(r.signatures);
    signatures[j * SIGNATURE_SIZE + byte]! ^= 1;
    return { ...r, signatures };
  };

  it('finds nothing wrong with records worked out from the batch', async () => {
    expect(await check(records)).toEqual([]);
  });

  it('finds a record that mints to somebody else, with the signatures the portal works the right one out from', async () => {
    const found = await check(withOne(2, (r) => ({ ...r, record: { ...r.record, claim: `0x${txid(0xee)}` } })));
    expect(found).toHaveLength(1);
    const [{ request, context: shown, bad }] = found as [(typeof found)[number]];
    expect(request.id).toBe(FIRST + 2n);
    expect(request.epoch).toBe(5n);
    expect(request.data).toEqual(Uint8Array.of(2));
    expect(bytesToHex(shown)).toBe(context.slice(2));
    expect(bad).toBeUndefined();
    // Each signature with its message before it, as the portal checks one.
    const items = splitItems(request.signatures, FINAL_ITEM_SIZE);
    expect(items.map((item) => bytesToHex(item.subarray(0, 32)))).toEqual(sets[2]!.messages.map(bytesToHex));
    expect(bytesToHex(concatBytes(...items.map((item) => item.subarray(32, 96))))).toBe(bytesToHex(records[2]!.signatures));
  });

  it('finds a signature that does not hold, and where the blob has it', async () => {
    for (const byte of [3, 40]) {
      const found = await check(withOne(1, (r) => spoiled(r, 2, byte)));
      expect(found).toHaveLength(1);
      expect(found[0]!.request.id).toBe(FIRST + 1n);
      expect(found[0]!.bad).toMatchObject({ index: 2, at: (PER_REQUEST + 2) * SIGNATURE_SIZE });
      expect(bytesToHex(found[0]!.bad!.signature)).toBe(bytesToHex(spoiled(records[1]!, 2, byte).signatures.subarray(2 * SIGNATURE_SIZE)));
    }
  });

  it('takes no record for right when the blob holds other leaves than the root', async () => {
    const lies = withOne(0, (r) => ({ ...r, record: { ...r.record, claim: `0x${txid(0xee)}` } }));
    // The root holds a false record, and the blob the leaves of the right ones.
    const found = await check(lies, records);
    expect(found.map((w) => w.request.id)).toEqual(records.map((r) => r.id));
    expect(found.every((w) => w.bad === undefined)).toBe(true);
  });
});
