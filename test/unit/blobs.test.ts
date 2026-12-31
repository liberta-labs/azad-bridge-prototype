// How what a ceremony posts sits in a blob, how an item is opened from one, and where a blob is read
// from (src/blobs.ts), checked against the KZG library the clients use (src/blobKzg.ts).
import { fromRlp, parseTransaction, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KZG } from 'micro-eth-signer/kzg.js';
import { trustedSetup } from '@paulmillr/trusted-setups/fast-kzg.js';
import { trustedSetup as cellSetup } from '@paulmillr/trusted-setups/fast-peerdas.js';
import {
  beaconBlobSource,
  beaconUrlsOf,
  BLOB_BYTES,
  BLOB_DATA_BYTES,
  BLS_MODULUS,
  blobData,
  blobOpening,
  CELLS_PER_BLOB,
  checkedBlobSource,
  elementPoint,
  elementsHolding,
  encodeBlob,
  G1_SIZE,
  versionedHash,
  viemKzg,
  withCellProofs,
} from '../../src/blobs.ts';
import { blobProver, loadCellProofs } from '../../src/blobKzg.ts';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { ANVIL_MNEMONIC } from '../../src/evm.ts';
import { nonceAccusation } from '../../src/ceremonyParts.ts';

const madeUp = (size: number, step = 7): Uint8Array => new Uint8Array(size).map((_, i) => (i * step + 3) & 0xff);
const hex = (b: Uint8Array): string => `0x${bytesToHex(b)}`;

describe('blob layout', () => {
  it('carries 31 data bytes in each element, below a top byte that is not data', () => {
    const data = madeUp(1000);
    const blob = encodeBlob(data);
    expect(blob.length).toBe(BLOB_BYTES);
    for (let k = 0; k < 4096; k++) expect(blob[k * 32]).toBe(0);
    expect(blob.subarray(1, 32)).toEqual(data.subarray(0, 31));
    expect(blob.subarray(33, 64)).toEqual(data.subarray(31, 62));
    const read = blobData(blob);
    expect(read.length).toBe(BLOB_DATA_BYTES);
    expect(read.subarray(0, 1000)).toEqual(data);
    expect(read.subarray(1000).every((b) => b === 0)).toBe(true);

    // A top byte that is not zero is not read.
    blob[32 * 7] = 0x42;
    expect(blobData(blob)).toEqual(read);
  });

  it('refuses data that does not fit and blobs of the wrong size', () => {
    expect(encodeBlob(madeUp(BLOB_DATA_BYTES)).length).toBe(BLOB_BYTES);
    expect(() => encodeBlob(madeUp(BLOB_DATA_BYTES + 1))).toThrow();
    expect(() => blobData(new Uint8Array(BLOB_BYTES - 1))).toThrow();
  });

  it('finds the elements that hold a run of bytes', () => {
    expect(elementsHolding(0, 66)).toEqual({ first: 0, count: 3 });
    expect(elementsHolding(59, 66)).toEqual({ first: 1, count: 4 });
    expect(elementsHolding(13 * 66, 66)).toEqual({ first: 27, count: 3 });
    expect(elementsHolding(BLOB_DATA_BYTES - 32, 32)).toEqual({ first: 4094, count: 2 });
    expect(() => elementsHolding(BLOB_DATA_BYTES - 31, 32)).toThrow();
    expect(() => elementsHolding(0, 0)).toThrow();
  });

  it('puts element i at the root of unity to the power of i bit-reversed', () => {
    expect(elementPoint(0)).toBe(1n);
    // Element 1 sits at the root to the power 2048, which is minus one.
    expect(elementPoint(1)).toBe(BLS_MODULUS - 1n);
    const pow = (b: bigint, e: number): bigint => {
      let r = 1n;
      for (let i = 0; i < e; i++) r = (r * b) % BLS_MODULUS;
      return r;
    };
    // Element 2048 sits at the root itself, of order 4096.
    const root = elementPoint(2048);
    expect(pow(root, 2048)).toBe(BLS_MODULUS - 1n);
    expect(new Set(Array.from({ length: 64 }, (_, i) => elementPoint(i))).size).toBe(64);
    expect(() => elementPoint(4096)).toThrow();
  });
});

// Each KZG proof takes the pure JavaScript library a second or more.
describe('blob openings', { timeout: 60_000 }, () => {
  const prover = blobProver();
  const kzg = new KZG(trustedSetup);
  const data = madeUp(5000, 13);
  const blob = encodeBlob(data);

  it('open each element an item touches, against the blob commitment', () => {
    const commitment = prover.commitment(blob);
    expect(commitment.length).toBe(G1_SIZE);
    expect(versionedHash(commitment)[0]).toBe(1);
    const opening = blobOpening(prover, blob, 59, 66);
    expect(opening.length).toBe(G1_SIZE + 4 * 80);
    expect(opening.subarray(0, G1_SIZE)).toEqual(commitment);
    for (let k = 0; k < 4; k++) {
      const at = G1_SIZE + k * 80;
      const value = opening.subarray(at, at + 32);
      expect(value).toEqual(blob.subarray((1 + k) * 32, (2 + k) * 32));
      expect(kzg.verifyProof(hex(commitment), elementPoint(1 + k), hex(value), hex(opening.subarray(at + 32, at + 80)))).toBe(true);
    }
  });

  it('give viem the sidecar it sends with a blob', () => {
    const adapter = viemKzg(prover);
    const commitment = adapter.blobToKzgCommitment(blob);
    // Worked out again by a library instance of its own, with no cache in between.
    expect(hex(commitment)).toBe(kzg.blobToKzgCommitment(hex(blob)));
    expect(kzg.verifyBlobProof(hex(blob), hex(commitment), hex(adapter.computeBlobKzgProof(blob, commitment)))).toBe(true);
  });

  it('read only the blob a versioned hash names, from a checked source', async () => {
    const hash = hex(versionedHash(prover.commitment(blob))) as `0x${string}`;
    const other = encodeBlob(madeUp(64, 5));
    let served = blob;
    let fetched = 0;
    const source = checkedBlobSource({ blob: async () => (fetched++, served) }, prover);
    expect(await source.blob(hash, 1n)).toBe(blob);
    // A checked blob is not fetched again.
    expect(await source.blob(hash, 1n)).toBe(blob);
    expect(fetched).toBe(1);
    // A source that serves another blob for a hash is refused, and the hash is asked again later.
    const otherHash = `0x01${'00'.repeat(31)}` as `0x${string}`;
    served = other;
    await expect(source.blob(otherHash, 1n)).rejects.toThrow(/versioned hash/);
    served = blob;
    await expect(source.blob(otherHash, 1n)).rejects.toThrow(/versioned hash/);
    expect(fetched).toBe(3);
  });

  it('show a nonce where its signer\'s blob has it', () => {
    const { nonce, opening, rank, index } = nonceAccusation(7, 2, { data: data.subarray(0, 4 * 66), blob }, prover);
    expect([rank, index]).toEqual([7, 2]);
    expect(nonce).toEqual(data.subarray(2 * 66, 3 * 66));
    // Nonce 2 starts at byte 132, in elements 4 to 6.
    expect(opening.length).toBe(G1_SIZE + 3 * 80);
    expect(opening.subarray(G1_SIZE, G1_SIZE + 32)).toEqual(blob.subarray(4 * 32, 5 * 32));
  });
});

// The other library takes several seconds over the proofs of one blob.
describe('a blob transaction with cell proofs', { timeout: 120_000 }, () => {
  const prover = blobProver();
  const blob = encodeBlob(madeUp(990));
  const commitment = prover.commitment(blob);
  const hashOf = (c: Uint8Array): Hex => hex(versionedHash(c)) as Hex;
  const account = mnemonicToAccount(ANVIL_MNEMONIC);
  /** A signed blob transaction with nothing beside its fields. */
  const signedFor = (hashes: Hex[]): Promise<Hex> =>
    account.signTransaction({
      type: 'eip4844',
      chainId: 31337,
      nonce: 5,
      to: account.address,
      data: '0x1234',
      gas: 100_000n,
      maxFeePerGas: 10n ** 9n,
      maxPriorityFeePerGas: 10n ** 9n,
      maxFeePerBlobGas: 3n,
      blobVersionedHashes: hashes,
    });

  it('has a proof for each of the 128 cells of the blob and its extension, which another library makes too and checks against the commitment', () => {
    const kzg = new KZG(cellSetup);
    const largest = new Uint8Array(BLOB_BYTES);
    for (let k = 0; k < 4096; k++) largest.set(hexToBytes((BLS_MODULUS - 1n).toString(16).padStart(64, '0')), k * 32);
    let cells: string[] = [];
    let again: string[] = [];
    for (const each of [new Uint8Array(BLOB_BYTES), largest, blob]) {
      const proofs = prover.cellProofs(each);
      expect(proofs).toHaveLength(CELLS_PER_BLOB);
      expect(proofs.every((proof) => proof.length === G1_SIZE)).toBe(true);
      const made = loadCellProofs().computeCellsAndKzgProofs(each);
      [cells, again] = kzg.computeCellsAndProofs(hex(each));
      expect(proofs.map(hex)).toEqual(again);
      expect(made.cells.map(hex)).toEqual(cells);
      expect(hex(loadCellProofs().blobToKzgCommitment(each))).toBe(hex(prover.commitment(each)));
    }
    const picked = [0, 1, 63, 64, 127];
    const check = (shown: string[]): boolean => kzg.verifyCellKzgProofBatch(picked.map(() => hex(commitment)), picked, picked.map((i) => cells[i]!), shown);
    expect(check(picked.map((i) => again[i]!))).toBe(true);
    expect(check(picked.map((i) => again[i === 0 ? 1 : i]!))).toBe(false);
    // The first half of the cells is the blob itself.
    expect(cells.slice(0, CELLS_PER_BLOB / 2).join('').replaceAll('0x', '')).toBe(bytesToHex(blob));
  });

  it("goes to a node as its fields, a version, the blobs, their commitments and every blob's cell proofs", async () => {
    const other = encodeBlob(madeUp(300, 11));
    const carried = [blob, other].map((each) => ({ blob: each, commitment: prover.commitment(each), cellProofs: prover.cellProofs(each) }));
    const signed = await signedFor(carried.map((c) => hashOf(c.commitment)));
    const sent = withCellProofs(signed, carried);
    expect(sent.slice(0, 4)).toBe('0x03');
    const [fields, version, blobs, commitments, proofs] = fromRlp(`0x${sent.slice(4)}`, 'hex') as [Hex[], Hex, Hex[], Hex[], Hex[]];
    // The fields are the signed transaction's own, so the transaction keeps its hash and its sender.
    expect(fields).toEqual(fromRlp(`0x${signed.slice(4)}`, 'hex'));
    expect(parseTransaction(signed).blobVersionedHashes).toEqual(carried.map((c) => hashOf(c.commitment)));
    expect(version).toBe('0x01');
    expect(blobs).toEqual(carried.map((c) => hex(c.blob)));
    expect(commitments).toEqual(carried.map((c) => hex(c.commitment)));
    expect(proofs).toHaveLength(2 * CELLS_PER_BLOB);
    expect(proofs).toEqual(carried.flatMap((c) => c.cellProofs.map(hex)));
  });

  it('is refused for anything but a signed blob transaction with whole blobs and all their proofs', async () => {
    const cellProofs = prover.cellProofs(blob);
    const whole = { blob, commitment, cellProofs };
    const signed = await signedFor([hashOf(commitment)]);
    expect(() => withCellProofs(signed, [])).toThrow(/a blob at least/);
    expect(() => withCellProofs(signed, [{ ...whole, cellProofs: cellProofs.slice(1) }])).toThrow(/each of its 128 cells/);
    expect(() => withCellProofs(signed, [{ ...whole, blob: blob.subarray(1) }])).toThrow(/whole blobs/);
    // A transaction of another type, and one that already has blobs beside its fields.
    const plain = await account.signTransaction({ type: 'eip1559', chainId: 31337, nonce: 5, to: account.address, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
    expect(() => withCellProofs(plain, [whole])).toThrow(/signed blob transaction/);
    expect(() => withCellProofs(withCellProofs(signed, [whole]), [whole])).toThrow(/signed blob transaction/);
  });
});

describe('the beacon node a public chain\'s blobs are read from', () => {
  const blob = encodeBlob(madeUp(100));
  const hash = `0x01${'ab'.repeat(31)}` as `0x${string}`;
  /** A stand-in for a beacon node whose chain began at time 1,000 with slots of 12 seconds. It serves one blob, in slot 500. */
  const node = (asked: string[]) => async (input: string | URL | Request): Promise<Response> => {
    const { pathname, searchParams } = new URL(String(input));
    asked.push(pathname);
    if (pathname.endsWith('/eth/v1/beacon/genesis')) return Response.json({ data: { genesis_time: '1000' } });
    if (pathname.endsWith('/eth/v1/config/spec')) return Response.json({ data: { SECONDS_PER_SLOT: '12' } });
    if (pathname.endsWith('/eth/v1/beacon/blobs/500')) return Response.json({ data: searchParams.get('versioned_hashes') === hash ? [hex(blob)] : [] });
    return new Response('', { status: 404 });
  };
  const publicClient = { getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: 1000n + 12n * 500n + 12n * (blockNumber - 77n) }) } as never;
  const otherHash = `0x01${'ef'.repeat(31)}` as `0x${string}`;
  const other = encodeBlob(madeUp(100, 3));

  afterEach(() => vi.unstubAllGlobals());

  it('finds a blob by the slot of its block', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn(node(asked)));
    const source = beaconBlobSource(publicClient, 'https://beacon.example/some-key/');
    expect(await source.blob(hash, 77n)).toEqual(blob);
    expect(await source.blob(hash, 77n)).toEqual(blob);
    // The chain's genesis and slots are read once.
    expect(asked.filter((path) => path.endsWith('genesis'))).toHaveLength(1);
    expect(asked.every((path) => path.startsWith('/some-key/eth/v1/'))).toBe(true);
  });

  it("finds it among a block's blobs when the node serves them all, by the order the block's transactions carry them in", async () => {
    // A node that does not know the query for one blob. The block's second transaction carries two blobs.
    const all = async (input: string | URL | Request): Promise<Response> => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith('/eth/v1/beacon/blobs/500')) return Response.json({ data: [hex(other), hex(other), hex(blob)] });
      return node([])(input);
    };
    vi.stubGlobal('fetch', vi.fn(all));
    const transactions = [{ blobVersionedHashes: [otherHash] }, {}, { blobVersionedHashes: [otherHash, hash] }];
    const withBlock = { getBlock: async () => ({ timestamp: 1000n + 12n * 500n, transactions }) } as never;
    expect(await beaconBlobSource(withBlock, 'https://beacon.example').blob(hash, 77n)).toEqual(blob);
    // Blobs that are not the block's own number say nothing of which is which.
    const fewer = { getBlock: async () => ({ timestamp: 1000n + 12n * 500n, transactions: transactions.slice(0, 2) }) } as never;
    await expect(beaconBlobSource(fewer, 'https://beacon.example').blob(hash, 77n)).rejects.toThrow(/holds no blob/);
  });

  it('says what the node did not serve, with no part of its URL', async () => {
    const source = beaconBlobSource(publicClient, 'https://beacon.example/some-key');
    const failureOf = (wanted: `0x${string}`, block: bigint): Promise<string> => source.blob(wanted, block).then(() => 'served', (err: Error) => err.message);
    vi.stubGlobal('fetch', vi.fn(node([])));
    const failures = [await failureOf(hash, 78n), await failureOf(`0x01${'cd'.repeat(31)}`, 77n)];
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED beacon.example'))));
    failures.push(await failureOf(hash, 77n));
    expect(failures[0]).toContain('did not serve /eth/v1/beacon/blobs/501 (HTTP 404)');
    expect(failures[1]).toContain('holds no blob');
    expect(failures[2]).toContain('did not serve');
    for (const failure of failures) expect(failure).not.toMatch(/some-key|beacon\.example/);
  });

  it('gives up on a node that holds a request open once the request has taken its time', async () => {
    const asked: string[] = [];
    // A node that takes each request and never answers it, though it lets one go once its sender gives up on it.
    const stalls = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      asked.push(new URL(String(input)).pathname);
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    };
    vi.stubGlobal('fetch', vi.fn(stalls));
    const source = beaconBlobSource(publicClient, 'https://beacon.example/some-key', 'The stalled node', 20);
    await expect(source.blob(hash, 77n)).rejects.toThrow(/^The stalled node did not serve \/eth\/v1\/(beacon\/genesis|config\/spec)$/);
    expect(asked.length).toBeGreaterThan(0);
  });

  it('is one of several where the setting names several, apart by commas or white space', () => {
    expect(beaconUrlsOf(undefined)).toEqual([]);
    expect(beaconUrlsOf('  ')).toEqual([]);
    expect(beaconUrlsOf('https://beacon.example/some-key')).toEqual(['https://beacon.example/some-key']);
    expect(beaconUrlsOf(' https://one.example/a?b=c ,https://two.example\n\thttps://three.example, ')).toEqual([
      'https://one.example/a?b=c',
      'https://two.example',
      'https://three.example',
    ]);
  });
});
