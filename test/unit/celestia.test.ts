// Checks of the Celestia layout the clients use (src/celestia.ts) against what Celestia's own Go
// libraries make (test/vectors/celestia), of how the client of a Celestia node reads a blob's place
// (src/celestiaLightNode.ts), of the ranges the Blobstream relayer posts
// (src/clients/blobstreamRelayer.ts), and of the stand-in node (src/celestiaStandIn.ts) when
// CELESTIA_STAND_IN names its program.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAbiParameters, type Hex } from 'viem';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from '../../src/bytes.ts';
import {
  BLOB_PLACE_BYTES,
  blobLengths,
  blobOf,
  blobShares,
  BLOBS,
  CelestiaStandInClient,
  CONTINUATION_SHARE_DATA,
  dataRootTuple,
  decodeReport,
  encodeReport,
  FIRST_SHARE_DATA,
  merklePath,
  merkleRoot,
  namespaceOf,
  NAMESPACE_SIZE,
  SHARE_SIZE,
  shareCount,
  tableBlobs,
  takesBlobs,
  type BlobPlace,
} from '../../src/celestia.ts';
import { CelestiaLightNode, findShares, MAX_LAG, originalIndex } from '../../src/celestiaLightNode.ts';
import { CelestiaStandIn, standInProgram } from '../../src/celestiaStandIn.ts';
import { MAX_RANGE_BLOCKS, rangeEnd } from '../../src/clients/blobstreamRelayer.ts';
import { TABLES_BYTES } from '../../src/circuitProgram.ts';

type Case = { name: string; namespace: Hex; text?: string; offset: number; length: number; shares: number; sharesSha256: Hex; commitment: Hex };
const vectors = JSON.parse(readFileSync(new URL('../vectors/celestia/commitments.json', import.meta.url), 'utf8')) as {
  tablesBytes: number;
  blobs: number;
  cases: Case[];
};
const block = JSON.parse(readFileSync(new URL('../../contracts/test/fixtures/celestia-block.json', import.meta.url), 'utf8')) as {
  dataRoot: Hex;
  firstBlock: number;
  endBlock: number;
  height: number;
  tupleRoot: Hex;
  tupleKey: number;
  tupleLeaves: number;
  tupleSideNodes: Hex[];
};

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
const bytes = (h: string): Uint8Array => hexToBytes(h.slice(2));
const sha = (b: Uint8Array): Uint8Array => new Uint8Array(createHash('sha256').update(b).digest());
const u64 = (n: number): Uint8Array => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n));
  return out;
};

/** The vectors' test file: chunk j is SHA-256 of j as eight bytes, most significant first, and the file is the chunks in order, cut to `tablesBytes`. */
let testFile: Uint8Array | undefined;
function testFileBytes(): Uint8Array {
  if (testFile) return testFile;
  const out = new Uint8Array(vectors.tablesBytes);
  for (let j = 0; j * 32 < out.length; j++) out.set(sha(u64(j)).subarray(0, Math.min(32, out.length - j * 32)), j * 32);
  return (testFile = out);
}

const dataOf = (c: Case): Uint8Array => (c.text !== undefined ? new TextEncoder().encode(c.text) : testFileBytes().subarray(c.offset, c.offset + c.length));
const caseNamed = (name: string): Case => vectors.cases.find((c) => c.name === name)!;

// The two addresses the vectors' namespaces are made from.
const OPERATOR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER_USER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

describe('blob shares', () => {
  it('fixes the space a share gives a blob', () => {
    expect(FIRST_SHARE_DATA).toBe(478);
    expect(CONTINUATION_SHARE_DATA).toBe(482);
  });

  it.each(vectors.cases.map((c) => [c.name, c] as const))('lays out "%s" as Celestia does', (_, c) => {
    const data = dataOf(c);
    expect(data.length).toBe(c.length);
    expect(shareCount(c.length)).toBe(c.shares);
    const namespace = bytes(c.namespace);
    const shares = blobShares(namespace, data);
    expect(shares.length).toBe(c.shares * SHARE_SIZE);
    expect(hex(sha(shares))).toBe(c.sharesSha256);
    const back = blobOf(shares, namespace, c.length);
    expect(back && equalBytes(back, data)).toBe(true);
  }, 300_000);

  it('reads a blob only from exactly its shares', () => {
    const c = caseNamed('second share begins');
    const namespace = bytes(c.namespace);
    const data = dataOf(c);
    const shares = blobShares(namespace, data);
    const flipped = (at: number): Uint8Array => {
      const out = shares.slice();
      out[at]! ^= 1;
      return out;
    };
    expect(blobOf(shares, namespace, c.length)).toBeDefined();
    // Another namespace, on the first share or a later one.
    expect(blobOf(shares, bytes(caseNamed('short text in another namespace').namespace), c.length)).toBeUndefined();
    expect(blobOf(flipped(SHARE_SIZE + NAMESPACE_SIZE - 1), namespace, c.length)).toBeUndefined();
    // A first share not marked as one, and a later share marked as a first.
    expect(blobOf(flipped(NAMESPACE_SIZE), namespace, c.length)).toBeUndefined();
    expect(blobOf(flipped(SHARE_SIZE + NAMESPACE_SIZE), namespace, c.length)).toBeUndefined();
    // Another length, in the shares or asked for.
    expect(blobOf(flipped(NAMESPACE_SIZE + 4), namespace, c.length)).toBeUndefined();
    expect(blobOf(shares, namespace, c.length + 1)).toBeUndefined();
    // Bytes after the blob's end, and a share too few or too many.
    expect(blobOf(flipped(shares.length - 1), namespace, c.length)).toBeUndefined();
    expect(blobOf(shares.subarray(0, SHARE_SIZE), namespace, c.length)).toBeUndefined();
    expect(blobOf(concatBytes(shares, new Uint8Array(SHARE_SIZE)), namespace, c.length)).toBeUndefined();
  });
});

describe('namespaces', () => {
  it("names an operator's namespace by the first ten bytes of its address", () => {
    expect(hex(namespaceOf(OPERATOR))).toBe(caseNamed('short text').namespace);
    expect(hex(namespaceOf(OTHER_USER))).toBe(caseNamed('short text in another namespace').namespace);
  });

  it('takes blobs only under a namespace of version 0 that Celestia does not keep for itself', () => {
    const namespace = (set: Record<number, number>): Uint8Array => {
      const out = new Uint8Array(NAMESPACE_SIZE);
      for (const [at, value] of Object.entries(set)) out[Number(at)] = value;
      return out;
    };
    expect(takesBlobs(namespaceOf(OPERATOR))).toBe(true);
    expect(takesBlobs(namespace({ 19: 1 }))).toBe(true);
    // The lowest ID Celestia does not keep for itself, and two it keeps: the one that pays for
    // blobs and the highest of version 0.
    expect(takesBlobs(namespace({ 27: 1 }))).toBe(true);
    expect(takesBlobs(namespace({ 28: 4 }))).toBe(false);
    expect(takesBlobs(namespace({ 28: 0xff }))).toBe(false);
    // Another version, an ID that does not start with eighteen zero bytes, every byte set, the wrong length.
    expect(takesBlobs(namespace({ 0: 1, 27: 1 }))).toBe(false);
    expect(takesBlobs(namespace({ 18: 1, 27: 1 }))).toBe(false);
    expect(takesBlobs(new Uint8Array(NAMESPACE_SIZE).fill(0xff))).toBe(false);
    expect(takesBlobs(namespaceOf(OPERATOR).subarray(1))).toBe(false);
  });
});

describe('table blobs', () => {
  it("cuts a circuit's tables into the vectors' three blobs", () => {
    expect(vectors.tablesBytes).toBe(TABLES_BYTES);
    expect(vectors.blobs).toBe(BLOBS);
    const lengths = blobLengths(TABLES_BYTES);
    expect(lengths).toEqual([6_015_053, 6_015_053, 6_015_053]);
    const blobs = tableBlobs(testFileBytes());
    for (const [i, blob] of blobs.entries()) {
      const c = caseNamed(`table blob ${i}`);
      expect([blob.byteOffset, blob.length]).toEqual([c.offset, c.length]);
    }
  }, 300_000);

  it('leaves the last blob what is left, and refuses tables too short for three', () => {
    expect(blobLengths(7)).toEqual([3, 3, 1]);
    expect(blobLengths(3)).toEqual([1, 1, 1]);
    expect(() => blobLengths(4)).toThrow(/cannot be cut/);
    expect(() => blobLengths(2)).toThrow(/cannot be cut/);
  });
});

describe('reports', () => {
  const places: BlobPlace[] = [
    { height: 2n ** 64n - 1n, start: 2 ** 32 - 1, commitment: bytes(caseNamed('table blob 0').commitment) },
    { height: 1002n, start: 128, commitment: bytes(caseNamed('table blob 1').commitment) },
  ];

  it('writes each place as its height, its first share and its commitment, most significant byte first', () => {
    const report = encodeReport(places);
    expect(report.length).toBe(2 * BLOB_PLACE_BYTES);
    expect(bytesToHex(report.subarray(BLOB_PLACE_BYTES, BLOB_PLACE_BYTES + 12))).toBe('00000000000003ea00000080');
    expect(equalBytes(report.subarray(BLOB_PLACE_BYTES + 12), places[1]!.commitment)).toBe(true);
    expect(decodeReport(report)).toEqual(places);
    expect(decodeReport(report.subarray(BLOB_PLACE_BYTES))).toEqual([places[1]]);
  });

  it('refuses a commitment of another length and a report of part of a place', () => {
    expect(() => encodeReport([{ ...places[0]!, commitment: new Uint8Array(31) }])).toThrow(/32 bytes/);
    expect(() => decodeReport(encodeReport(places).subarray(1))).toThrow(/whole places/);
  });
});

/** RFC 9162's check of an inclusion path, which runs from the bottom of the tree up: whether `path` leads leaf `index` of `size` to `root`. */
function included(index: number, size: number, leaf: Uint8Array, path: Uint8Array[], root: Uint8Array): boolean {
  if (index >= size) return false;
  const node = (left: Uint8Array, right: Uint8Array): Uint8Array => sha(concatBytes(new Uint8Array([1]), left, right));
  let [fn, sn, r] = [index, size - 1, sha(concatBytes(new Uint8Array([0]), leaf))];
  for (const p of path) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = node(p, r);
      while (fn % 2 === 0 && fn !== 0) [fn, sn] = [fn >> 1, sn >> 1];
    } else {
      r = node(r, p);
    }
    [fn, sn] = [fn >> 1, sn >> 1];
  }
  return sn === 0 && equalBytes(r, root);
}

describe('Blobstream', () => {
  it("writes a data root tuple as Solidity's standard encoding of a height and a root", () => {
    const root = bytes(block.dataRoot);
    expect(hex(dataRootTuple(1002n, root))).toBe(encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes32' }], [1002n, block.dataRoot]));
  });

  it("makes the fixture's root of a range and the path of its block's tuple", () => {
    const tuples = Array.from({ length: block.endBlock - block.firstBlock }, (_, i) => {
      const height = block.firstBlock + i;
      return dataRootTuple(BigInt(height), height === block.height ? bytes(block.dataRoot) : sha(u64(height)));
    });
    expect(tuples.length).toBe(block.tupleLeaves);
    expect(hex(merkleRoot(tuples))).toBe(block.tupleRoot);
    expect(block.tupleKey).toBe(block.height - block.firstBlock);
    expect(merklePath(tuples, block.tupleKey).map(hex)).toEqual(block.tupleSideNodes);
  });

  it('gives every leaf of a tree of up to 17 leaves a path to the root', () => {
    for (let size = 1; size <= 17; size++) {
      const items = Array.from({ length: size }, (_, i) => sha(u64(i)));
      const root = merkleRoot(items);
      for (let i = 0; i < size; i++) expect(included(i, size, items[i]!, merklePath(items, i), root), `leaf ${i} of ${size}`).toBe(true);
      expect(included(0, size, sha(u64(size)), merklePath(items, 0), root)).toBe(false);
    }
    expect(merkleRoot([])).toEqual(sha(new Uint8Array(0)));
  });
});

describe('the client of a Celestia node', () => {
  it("turns a share's index in the extended square into its index in the original square", () => {
    for (const k of [1, 2, 32, 128]) {
      for (let i = 0; i < k * k; i++) expect(originalIndex(Math.floor(i / k) * 2 * k + (i % k), k)).toBe(i);
      // The right half of the first k rows, and every row below them, hold parity shares.
      expect(() => originalIndex(k, k)).toThrow(/outside the original square/);
      expect(() => originalIndex(2 * k * k, k)).toThrow(/outside the original square/);
    }
  });

  it("finds a blob's shares in a square, past a share that only begins like them", () => {
    const wanted = blobShares(namespaceOf(OPERATOR), new Uint8Array(700).fill(7));
    const square = new Uint8Array(16 * SHARE_SIZE).fill(0xee);
    square.set(wanted, 9 * SHARE_SIZE);
    expect(findShares(square, wanted)).toBe(9);
    square.set(wanted.subarray(0, SHARE_SIZE), 2 * SHARE_SIZE);
    expect(findShares(square, wanted)).toBe(9);
    expect(findShares(new Uint8Array(16 * SHARE_SIZE), wanted)).toBeUndefined();
  });

  describe('sending a blob', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    const namespace = namespaceOf(OPERATOR);
    const data = new Uint8Array(700).fill(7);
    const commitment = new Uint8Array(32).fill(3);

    it('sends nothing while the node is more than MAX_LAG blocks behind the network', async () => {
      const node = fakeNode({ namespace, data, behind: Number(MAX_LAG) + 1 });
      await expect(new CelestiaLightNode('http://node', {}).submit(namespace, data)).rejects.toThrow(/31 blocks behind the network/);
      expect(node.calls).not.toContain('blob.Submit');
      node.behind = Number(MAX_LAG);
      expect((await new CelestiaLightNode('http://node', {}).submit(namespace, data)).start).toBe(BLOB_AT);
    });

    it('reads a paid blob back from its block after a failed read, from a client started again, without paying again', async () => {
      const folder = mkdtempSync(join(tmpdir(), 'celestia-sent-'));
      const sentFile = join(folder, 'sent.json');
      try {
        const node = fakeNode({ namespace, data, getAllFails: true });
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        await expect(withTime(new CelestiaLightNode('http://node', { sentFile }).submit(namespace, data))).rejects.toThrow(/RowNamespaceData/);
        expect(Object.values(JSON.parse(readFileSync(sentFile, 'utf8')))).toEqual([HEIGHT]);
        node.getAllFails = false;
        const at = await new CelestiaLightNode('http://node', { sentFile }).submit(namespace, data);
        expect([at.height, at.start, at.shares, hex(at.commitment)]).toEqual([BigInt(HEIGHT), BLOB_AT, 2, hex(NODE_COMMITMENT)]);
        expect(node.calls.filter((m) => m === 'blob.Submit')).toHaveLength(1);
        expect(JSON.parse(readFileSync(sentFile, 'utf8'))).toEqual({});
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    });

    it("finds the blob in its block's rows when the node cannot read the blob, under the commitment the caller gave", async () => {
      const node = fakeNode({ namespace, data, getAllFails: true });
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      const at = await withTime(new CelestiaLightNode('http://node', {}).submit(namespace, data, commitment));
      expect([at.height, at.start, at.shares, hex(at.commitment)]).toEqual([BigInt(HEIGHT), BLOB_AT, 2, hex(commitment)]);
      expect(node.calls.filter((m) => m === 'blob.GetAll')).toHaveLength(3);
      expect(node.calls.filter((m) => m === 'blob.Submit')).toHaveLength(1);
    });
  });
});

/** The block the fake node puts every blob in, the width of its original square, and the share its blob starts at. */
const HEIGHT = 77;
const K = 4;
const BLOB_AT = 5;
/** The commitment the fake node gives a blob it reads. */
const NODE_COMMITMENT = new Uint8Array(32).fill(9);

/**
 * A Celestia node's JSON-RPC in memory, put in the place of `fetch`: it holds one block, whose
 * original square has `data`'s shares from BLOB_AT on, and is `behind` blocks behind the network.
 * Its blob read can fail as a light node's does when a peer is slow. It records the methods called.
 */
function fakeNode(o: { namespace: Uint8Array; data: Uint8Array; behind?: number; getAllFails?: boolean }) {
  const square = new Uint8Array(K * K * SHARE_SIZE).fill(0xee);
  square.set(blobShares(o.namespace, o.data), BLOB_AT * SHARE_SIZE);
  const base64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');
  const headerAt = (height: number) => ({
    header: { height: String(height), data_hash: '00'.repeat(32) },
    dah: { row_roots: Array<string>(2 * K).fill(''), column_roots: Array<string>(2 * K).fill('') },
  });
  const node = { calls: [] as string[], behind: o.behind ?? 0, getAllFails: o.getAllFails ?? false };
  const answer = (method: string, params: unknown[]): { result?: unknown; error?: { message: string } } => {
    switch (method) {
      case 'header.LocalHead':
        return { result: headerAt(HEIGHT) };
      case 'header.NetworkHead':
        return { result: headerAt(HEIGHT + node.behind) };
      case 'blob.Submit':
      case 'header.WaitForHeight':
        return { result: method === 'blob.Submit' ? HEIGHT : headerAt(HEIGHT) };
      case 'blob.GetAll':
        if (node.getAllFails) return { error: { message: 'all getters failed: reading RowNamespaceData: i/o deadline reached' } };
        // The node gives a blob's index in the extended square, whose rows are twice as wide.
        return { result: [{ data: base64(o.data), commitment: base64(NODE_COMMITMENT), index: Math.floor(BLOB_AT / K) * 2 * K + (BLOB_AT % K) }] };
      case 'share.GetRow': {
        const row = params[1] as number;
        const shares = Array.from({ length: 2 * K }, (_, i) => (i < K ? square.subarray((row * K + i) * SHARE_SIZE, (row * K + i + 1) * SHARE_SIZE) : new Uint8Array(SHARE_SIZE)));
        return { result: { side: 'BOTH', shares: shares.map(base64) } };
      }
      default:
        return { error: { message: `no method ${method}` } };
    }
  };
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    node.calls.push(method);
    const body = { jsonrpc: '2.0', id, ...answer(method, params) };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  });
  return node;
}

/** Waits for `p` with fake timers, moving the clock on until it settles: the client waits between reads. */
async function withTime<T>(p: Promise<T>): Promise<T> {
  let done = false;
  const out = p.then((value) => ({ value }), (error: unknown) => ({ error })).finally(() => (done = true));
  while (!done) await vi.advanceTimersByTimeAsync(1_000);
  const r = await out;
  if ('error' in r) throw r.error;
  return r.value;
}

describe.skipIf(!process.env.CELESTIA_STAND_IN)('the stand-in node', () => {
  let stand: CelestiaStandIn;
  let folder: string;
  let celestia: CelestiaStandInClient;

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), 'celestia-stand-in-'));
    stand = await CelestiaStandIn.start({ program: standInProgram(), folder, blockMs: 100 });
    celestia = new CelestiaStandInClient(stand.url);
  }, 300_000);

  afterAll(async () => {
    await stand?.stop();
    if (folder) rmSync(folder, { recursive: true, force: true });
  });

  it('places a blob after its own, under the commitment Celestia gives it, and reads it back', async () => {
    const c = caseNamed('short text');
    const namespace = namespaceOf(OPERATOR);
    const data = dataOf(c);
    expect(await celestia.head()).toBe(0n);
    const at = await celestia.submit(namespace, data);
    expect(at.height).toBe(1n);
    expect(at.start).toBeGreaterThan(0);
    expect(at.shares).toBe(c.shares);
    expect(hex(at.commitment)).toBe(c.commitment);
    const back = blobOf(await celestia.shares(at.height, at.start, at.shares), namespace, data.length);
    expect(back && equalBytes(back, data)).toBe(true);
    expect(await celestia.head()).toBe(1n);
  }, 300_000);

  it('places a blob of many shares at the start of a subtree of its width', async () => {
    const c = caseNamed('1000 shares');
    const data = dataOf(c);
    const at = await celestia.submit(namespaceOf(OPERATOR), data);
    expect(hex(at.commitment)).toBe(c.commitment);
    expect(at.start % 16).toBe(0);
    const back = blobOf(await celestia.shares(at.height, at.start, at.shares), namespaceOf(OPERATOR), data.length);
    expect(back && equalBytes(back, data)).toBe(true);
  }, 300_000);

  it("gives Blobstream's root of a range and the path of each block's tuple", async () => {
    const head = await celestia.head();
    const tuples: Uint8Array[] = [];
    for (let h = 1n; h <= head; h++) tuples.push(dataRootTuple(h, (await celestia.block(h)).dataRoot));
    const root = await celestia.tupleRoot(1n, head + 1n);
    expect(equalBytes(root, merkleRoot(tuples))).toBe(true);
    for (let h = 1n; h <= head; h++) {
      const { dataRoot, proof } = await celestia.tupleProof(h, 1n, head + 1n);
      expect([proof.key, proof.numLeaves]).toEqual([h - 1n, head]);
      expect(included(Number(proof.key), Number(proof.numLeaves), dataRootTuple(h, dataRoot), proof.sideNodes.map(bytes), root)).toBe(true);
    }
  }, 300_000);

  it("proves a place by the rows it runs through and its blob's subtree roots", async () => {
    const at = await celestia.submit(namespaceOf(OPERATOR), dataOf(caseNamed('short text')));
    const { squareSize } = await celestia.block(at.height);
    const proof = await celestia.placeProof(at.height, at.start, at.shares);
    expect(proof.squareSize).toBe(BigInt(squareSize));
    // Namespace nodes are 90 bytes. A one-share blob lies in one row and is one subtree.
    expect(bytes(proof.rowRoots).length).toBe(90);
    expect(bytes(proof.subtreeRoots).length).toBe(90);
    // A row root's path to the data root runs through a tree of the extended square's row and column roots.
    expect(proof.rowSideNodes.length).toBe(Math.log2(4 * squareSize));
  }, 300_000);

  it('refuses a blob under a namespace Celestia keeps for itself', async () => {
    const reserved = new Uint8Array(NAMESPACE_SIZE);
    reserved[NAMESPACE_SIZE - 1] = 4;
    await expect(celestia.submit(reserved, new Uint8Array([1]))).rejects.toThrow(/answered \/blob with 400/);
  }, 300_000);
});

describe('the ranges the Blobstream relayer posts', () => {
  it("ends just past the node's latest block when that is close", () => {
    expect(rangeEnd(100n, 150n)).toBe(151n);
    expect(rangeEnd(100n, 100n)).toBe(101n);
  });

  it("covers the node's limit at most, so a relayer far behind catches up over several ranges", () => {
    const head = 100n + 3n * MAX_RANGE_BLOCKS;
    expect(rangeEnd(100n, head)).toBe(100n + MAX_RANGE_BLOCKS);
    expect(rangeEnd(100n, 100n + MAX_RANGE_BLOCKS - 1n)).toBe(100n + MAX_RANGE_BLOCKS);
    const ends: bigint[] = [];
    for (let start = 100n; start <= head; start = ends.at(-1)!) ends.push(rangeEnd(start, head));
    expect(ends).toEqual([1n, 2n, 3n].map((n) => 100n + n * MAX_RANGE_BLOCKS).concat([head + 1n]));
  });
});
