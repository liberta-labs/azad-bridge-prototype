// The store a client reads the chain's blobs through (src/blobStore.ts): its folder on the disk, and
// beacon nodes that are asked in turn, against stand-ins for the nodes. The commitment of a blob is
// made up here, from a hash of the blob, so no KZG library is loaded: what the store asks of a prover
// is that a blob has one commitment.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import type { Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beaconBlobSources, BLOB_BYTES, blobSourcesInTurn, encodeBlob, G1_SIZE, versionedHash, type BlobProver, type BlobSource } from '../../src/blobs.ts';
import { blobFolder, blobStore } from '../../src/blobStore.ts';
import { bytesToHex } from '../../src/bytes.ts';
import { connectEvm } from '../../src/evm.ts';

const hex = (bytes: Uint8Array): Hex => `0x${bytesToHex(bytes)}`;
const madeUp = (size: number, step: number): Uint8Array => new Uint8Array(size).map((_, i) => (i * step + 3) & 0xff);

const prover: BlobProver = {
  commitment: (blob) => {
    const commitment = new Uint8Array(G1_SIZE);
    commitment.set(sha256(blob));
    return commitment;
  },
  blobProof: () => new Uint8Array(G1_SIZE),
  cellProofs: () => [],
  pointProof: () => {
    throw new Error('No test here opens an element');
  },
};
const hashOf = (blob: Uint8Array): Hex => hex(versionedHash(prover.commitment(blob)));

const blob = encodeBlob(madeUp(100, 7));
const other = encodeBlob(madeUp(100, 3));
const hash = hashOf(blob);

/** A stand-in for a beacon node: the blobs it serves, by versioned hash, or 'down' while it is out of reach. `asked` counts the blobs it was asked for. */
type Beacon = { serves: Map<Hex, Uint8Array> | 'down'; asked: number };
const beacon = (serves: Beacon['serves']): Beacon => ({ serves, asked: 0 });

/** The stand-ins behind `fetch`, by host. Their chain began at time 1,000 with slots of 12 seconds, and every blob is in slot 500. */
const beacons = (nodes: Record<string, Beacon>) => async (input: string | URL | Request): Promise<Response> => {
  const { host, pathname, searchParams } = new URL(String(input));
  const node = nodes[host]!;
  if (node.serves === 'down') throw new Error(`connect ECONNREFUSED ${host}`);
  if (pathname.endsWith('/eth/v1/beacon/genesis')) return Response.json({ data: { genesis_time: '1000' } });
  if (pathname.endsWith('/eth/v1/config/spec')) return Response.json({ data: { SECONDS_PER_SLOT: '12' } });
  if (pathname.endsWith('/eth/v1/beacon/blobs/500')) {
    node.asked += 1;
    const served = node.serves.get(searchParams.get('versioned_hashes') as Hex);
    return Response.json({ data: served ? [hex(served)] : [] });
  }
  return new Response('', { status: 404 });
};
/** The chain as the beacon sources ask it: the time of a block, which is that of slot 500. */
const publicClient = { getBlock: async () => ({ timestamp: 1000n + 12n * 500n }) } as never;
const sourceOf = (...urls: string[]): BlobSource => blobSourcesInTurn(beaconBlobSources(publicClient, urls));

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'azad-blobs-'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(folder, { recursive: true, force: true });
});

describe('a blob store', () => {
  it('keeps a blob a beacon node served, and serves it with every beacon node out of reach', async () => {
    const [one, two] = [beacon(new Map([[hash, blob]])), beacon(new Map())];
    vi.stubGlobal('fetch', vi.fn(beacons({ 'one.example': one, 'two.example': two })));
    // A store made anew stands for a client that starts again: it remembers nothing.
    const store = (kept?: string): BlobSource => blobStore({ source: sourceOf('https://one.example/some-key', 'https://two.example'), folder: kept, prover });
    expect(await store(folder).blob(hash, 77n)).toEqual(blob);
    expect(readdirSync(folder)).toEqual([`${hash}.blob`]);
    expect(new Uint8Array(readFileSync(join(folder, `${hash}.blob`)))).toEqual(blob);

    one.serves = two.serves = 'down';
    expect(await store(folder).blob(hash, 77n)).toEqual(blob);
    // A folder alone serves what it holds, and a store without one has nowhere to turn.
    expect(await blobStore({ folder, prover }).blob(hash, 77n)).toEqual(blob);
    await expect(blobStore({ folder, prover }).blob(hashOf(other), 77n)).rejects.toThrow(/no source to read the blob/);
    const failure = await store().blob(hash, 77n).then(
      () => 'served',
      (err: Error) => err.message,
    );
    expect(failure).toMatch(/Beacon node 1 of the 2 of AZAD_BEACON_URL did not serve .*; Beacon node 2 of the 2 of AZAD_BEACON_URL did not serve /);
    expect(failure).not.toMatch(/example|some-key/);
  });

  it('refuses a blob that does not match its hash, keeps nothing of it, and asks the next beacon node', async () => {
    // The first node serves another blob under the hash. The second serves the blob.
    const [wrong, right] = [new Map<Hex, Uint8Array>([[hash, other]]), new Map<Hex, Uint8Array>([[hash, blob]])];
    const [one, two] = [beacon(wrong), beacon(right)];
    vi.stubGlobal('fetch', vi.fn(beacons({ 'one.example': one, 'two.example': two })));
    const store = (): BlobSource => blobStore({ source: sourceOf('https://one.example', 'https://two.example'), folder, prover });
    expect(await store().blob(hash, 77n)).toEqual(blob);
    expect([one.asked, two.asked]).toEqual([1, 1]);
    expect(new Uint8Array(readFileSync(join(folder, `${hash}.blob`)))).toEqual(blob);

    // Where no node serves the blob a hash names, the read fails and the folder gains nothing.
    const third = encodeBlob(madeUp(100, 11));
    wrong.set(hashOf(third), other);
    right.set(hashOf(third), blob);
    await expect(store().blob(hashOf(third), 77n)).rejects.toThrow(/has versioned hash .*has versioned hash /);
    expect(readdirSync(folder)).toEqual([`${hash}.blob`]);
  });

  it('asks the next beacon node when one is out of reach or does not hold the blob', async () => {
    const [one, two, three] = [beacon('down'), beacon(new Map()), beacon(new Map([[hash, blob]]))];
    vi.stubGlobal('fetch', vi.fn(beacons({ 'one.example': one, 'two.example': two, 'three.example': three })));
    const urls = ['https://one.example', 'https://two.example', 'https://three.example'];
    expect(await blobStore({ source: sourceOf(...urls), folder, prover }).blob(hash, 77n)).toEqual(blob);
    expect([one.asked, two.asked, three.asked]).toEqual([0, 1, 1]);
    expect(existsSync(join(folder, `${hash}.blob`))).toBe(true);
    // The sources as one, with nothing to check their blobs, do the same.
    expect(await sourceOf(...urls).blob(hash, 77n)).toEqual(blob);
  });

  it('never serves a file that was not written whole', async () => {
    const one = beacon('down');
    vi.stubGlobal('fetch', vi.fn(beacons({ 'one.example': one })));
    const store = (): BlobSource => blobStore({ source: sourceOf('https://one.example'), folder, prover });
    const file = join(folder, `${hash}.blob`);
    // What a crash in the middle of a write leaves behind: half the blob, under the name a write uses until it is whole.
    writeFileSync(`${file}.0a1b2c3d4e5f.partial`, blob.subarray(0, BLOB_BYTES / 2));
    await expect(store().blob(hash, 77n)).rejects.toThrow(/did not serve/);
    // Half a blob under the blob's own name is not served either, nor a whole file of other bytes.
    writeFileSync(file, blob.subarray(0, BLOB_BYTES / 2));
    await expect(store().blob(hash, 77n)).rejects.toThrow(/did not serve/);
    writeFileSync(file, other);
    await expect(store().blob(hash, 77n)).rejects.toThrow(/did not serve/);
    // The blob is fetched again as soon as a node serves it, and takes the file's place.
    one.serves = new Map([[hash, blob]]);
    expect(await store().blob(hash, 77n)).toEqual(blob);
    expect(new Uint8Array(readFileSync(file))).toEqual(blob);
    expect(readdirSync(folder).sort()).toEqual([`${hash}.blob`, `${hash}.blob.0a1b2c3d4e5f.partial`]);
  });

  it('does not give out a blob it could not keep', async () => {
    vi.stubGlobal('fetch', vi.fn(beacons({ 'one.example': beacon(new Map([[hash, blob]])) })));
    // A file where the folder should be.
    const taken = join(folder, 'taken');
    writeFileSync(taken, 'not a folder');
    await expect(blobStore({ source: sourceOf('https://one.example'), folder: taken, prover }).blob(hash, 77n)).rejects.toThrow();
  });

  it('keeps a blob under its versioned hash alone', async () => {
    const kept = blobFolder(join(folder, 'made', 'on', 'the', 'first', 'write'));
    expect(await kept.read(hash)).toBeUndefined();
    await kept.write(hash, blob);
    await kept.write(hash, blob);
    expect(await kept.read(hash.toUpperCase().replace('0X', '0x') as Hex)).toEqual(blob);
    // A name that is no versioned hash could be a path out of the folder.
    const outside = `0x/../../${'ab'.repeat(28)}` as Hex;
    await expect(kept.write(outside, blob)).rejects.toThrow(/not a versioned hash/);
    expect(await kept.read(outside)).toBeUndefined();
  });
});

describe('a connection\'s blob sources', () => {
  /** A stand-in for a local EVM node, which says it runs Fusaka and gives every block the time of slot 500. */
  const node = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
    const results: Record<string, unknown> = {
      eth_chainId: '0x7a69',
      anvil_nodeInfo: { hardFork: 'osaka' },
      eth_getBlockByNumber: { number: '0x4d', timestamp: `0x${(1000 + 12 * 500).toString(16)}`, transactions: [] },
    };
    return Response.json({ jsonrpc: '2.0', id, result: results[method] ?? null });
  };

  it('are several beacon nodes where the setting names several, or a list does, with the folder beside them', async () => {
    const [one, two, three] = [beacon('down'), beacon(new Map()), beacon(new Map([[hash, blob]]))];
    const served = beacons({ 'one.example': one, 'two.example': two, 'three.example': three });
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => (new URL(String(input)).host === 'node.test' ? node(input, init) : served(input))));
    const evm = await connectEvm({
      url: 'http://node.test',
      fromBlock: 0n,
      beaconUrl: 'https://one.example/some-key, https://two.example',
      beaconUrls: ['https://three.example'],
      blobFolder: folder,
    });
    expect(evm.blobs.parts).toHaveLength(3);
    expect(evm.blobFolder).toBe(folder);
    expect(await blobStore({ source: evm.blobs, folder: evm.blobFolder, prover }).blob(hash, 77n)).toEqual(blob);
    expect([two.asked, three.asked]).toEqual([1, 1]);
    expect(readdirSync(folder)).toEqual([`${hash}.blob`]);

    // One URL is one source, and no folder is none.
    const single = await connectEvm({ url: 'http://node.test', fromBlock: 0n, beaconUrl: 'https://three.example' });
    expect(single.blobs.parts).toBeUndefined();
    expect(single.blobFolder).toBeUndefined();
    expect(await single.blobs.blob(hash, 77n)).toEqual(blob);
  });
});
