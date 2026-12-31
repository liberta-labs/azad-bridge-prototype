// A client of a node of a Celestia network, through the node's JSON-RPC: what the bridge's clients
// use on Mocha, Celestia's public testnet (SPEC.md section 12, "Stage 2 build order", step 7). Any
// node that serves the blob, header, share and blobstream APIs will do; the project runs a light
// node of its own (the compose service celestia-light).
//
// The key the node signs with pays for every blob submitted through it.
//
// Shares are read a row at a time. The node's reads of a range of shares serve only ranges that lie
// in one namespace, and a place a challenger reads can run across several: a false place, for one.
// The node fetches what it is asked for from its peers, and a peer that sends a whole square slowly
// runs past the time the node allows, so a read of many rows is many small requests, and a request
// that fails is made again.
//
// A place is proven from its block's original square and the row and column roots in the block's
// header. The program built from rust/celestia-stand-in (its `prove` command) extends the square,
// checks that it extends to exactly those roots, and works out the paths.
//
// Blobstream's roots and paths come from the node, which works them out from the headers it holds.
// A range can start no earlier than the node's first header and end no later than just after its
// latest.
import { sha256 } from '@noble/hashes/sha2.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from './bytes.ts';
import {
  blobShares,
  CelestiaStandInClient,
  dataRootTuple,
  merkleRoot,
  placeProofOf,
  SHARE_SIZE,
  shareCount,
  type CelestiaNode,
  type Included,
  type PlaceProof,
  type TupleProof,
} from './celestia.ts';
import { runStandIn, standInProgram } from './celestiaStandIn.ts';
import { programPath, type CircuitProgram } from './circuitProgram.ts';

/** The gas price blobs are paid at unless another is given, in utia a unit of gas. */
export const DEFAULT_GAS_PRICE = 0.004;
/** The rows of a square read at once. */
const ROWS_AT_ONCE = 8;
/** The reads of one row before its failure is given up on. */
const ROW_ATTEMPTS = 3;
/** The blocks the node may be behind the network and still send blobs: a minute or two of Mocha. */
export const MAX_LAG = 30n;

export type LightNodeOptions = {
  /** The gas price blobs are paid at, in utia a unit of gas. */
  gasPrice?: number;
  /** Where the squares that places are proven from are written, each in a folder named by its block's height. Only place proofs need it. */
  folder?: string;
  /** The program built from rust/celestia-stand-in, which makes place proofs. By default the one CELESTIA_STAND_IN names. */
  program?: CircuitProgram;
  /** The file the blobs paid for and not read back yet are kept in, so a client started again reads them back instead of paying again. */
  sentFile?: string;
};

/** The parts of a block's header the client reads. Hashes are hex, and the roots base64. */
type Header = { header: { height: string; data_hash: string }; dah: { row_roots: string[]; column_roots: string[] } };

/** A blob as the node gives it. `index` is its first share's index in the extended square. */
type NodeBlob = { data: string; commitment: string; index: number };

/**
 * The index in the original square of the share at `index` in the extended square, for a square
 * `squareSize` wide. The extended square's rows are twice as wide, and its first rows begin with
 * the original square's.
 */
export function originalIndex(index: number, squareSize: number): number {
  const width = 2 * squareSize;
  const [row, column] = [Math.floor(index / width), index % width];
  if (row >= squareSize || column >= squareSize) throw new Error(`Share ${index} of a square ${squareSize} wide lies outside the original square`);
  return row * squareSize + column;
}

export class CelestiaLightNode implements CelestiaNode {
  readonly #options: LightNodeOptions;
  #id = 0;
  /**
   * The heights of blobs this client paid for and has not read back yet, by namespace and data
   * hash. A blob is paid for once a block holds it, before the read back, so a submit that failed
   * in the read back reads the same blob back from there the next time instead of paying again.
   */
  readonly #sent: Map<string, number>;

  constructor(
    readonly url: string,
    options: LightNodeOptions = {},
  ) {
    this.#options = options;
    const file = options.sentFile;
    this.#sent = new Map(file && existsSync(file) ? Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>) : []);
  }

  #setSent(key: string, height: number | undefined): void {
    if (height === undefined) this.#sent.delete(key);
    else this.#sent.set(key, height);
    if (this.#options.sentFile) writeFileSync(this.#options.sentFile, JSON.stringify(Object.fromEntries(this.#sent), null, 2));
  }

  async submit(namespace: Uint8Array, data: Uint8Array, commitment?: Uint8Array): Promise<Included> {
    const namespace64 = base64(namespace);
    const blob = { namespace: namespace64, data: base64(data), share_version: 0, index: -1 };
    const gas = { gas_price: this.#options.gasPrice ?? DEFAULT_GAS_PRICE, is_gas_price_set: true };
    const key = `${bytesToHex(namespace)}/${bytesToHex(sha256(data))}`;
    let height = this.#sent.get(key);
    if (height === undefined) {
      // The read back waits until the node holds the header of the blob's block. A node far behind
      // the network keeps it waiting past the request's time limit, so nothing is sent while the
      // node is behind.
      const behind = (await this.networkHead()) - (await this.head());
      if (behind > MAX_LAG) throw new Error(`The Celestia node is ${behind} blocks behind the network, and sends no blob until it catches up`);
      // The node answers once a block holds the transaction, with that block's height.
      height = await this.#call<number>('blob.Submit', [blob], gas);
      this.#setSent(key, height);
    }
    const header = await this.#call<Header>('header.WaitForHeight', height);
    const k = squareSize(header);
    // The node reads a block's blobs from its peers, and a slow peer runs past the time it allows.
    // A block's rows come in small requests that rarely fail, so a caller that knows the blob's
    // commitment has the blob found from the rows instead.
    let blobs: NodeBlob[] | undefined;
    for (let attempt = 1; blobs === undefined; attempt++) {
      try {
        blobs = (await this.#call<NodeBlob[] | null>('blob.GetAll', height, [namespace64])) ?? [];
      } catch (err) {
        if (attempt === ROW_ATTEMPTS && !commitment) throw err;
        if (attempt === ROW_ATTEMPTS) break;
        await new Promise((resolve) => setTimeout(resolve, 5_000 * attempt));
      }
    }
    let placed: { start: number; commitment: Uint8Array } | undefined;
    if (blobs) {
      const found = blobs.find((b) => equalBytes(fromBase64(b.data), data));
      if (found) placed = { start: originalIndex(found.index, k), commitment: fromBase64(found.commitment) };
    } else {
      const start = findShares(await this.#range(BigInt(height), k, 0, k * k), blobShares(namespace, data));
      if (start !== undefined) placed = { start, commitment: commitment! };
    }
    // The block is read, so the blob is either found there or, if the node named a block without
    // it, sent again by the next submit.
    this.#setSent(key, undefined);
    if (!placed) throw new Error(`Block ${height} holds no blob of the data submitted under its namespace`);
    return { height: BigInt(height), start: placed.start, shares: shareCount(data.length), commitment: placed.commitment };
  }

  async head(): Promise<bigint> {
    return BigInt((await this.#call<Header>('header.LocalHead')).header.height);
  }

  /** The height of the network's latest block, as the node's peers report it. */
  async networkHead(): Promise<bigint> {
    return BigInt((await this.#call<Header>('header.NetworkHead')).header.height);
  }

  /** The utia the node's key holds: the key that pays for blobs. */
  async balance(): Promise<bigint> {
    return BigInt((await this.#call<{ amount: string }>('state.Balance')).amount);
  }

  /** The address of the node's key, the key that pays for blobs. */
  address(): Promise<string> {
    return this.#call<string>('state.AccountAddress');
  }

  async block(height: bigint): Promise<{ squareSize: number; dataRoot: Uint8Array }> {
    const header = await this.#header(height);
    return { squareSize: squareSize(header), dataRoot: hexToBytes(header.header.data_hash) };
  }

  async shares(height: bigint, start: number, count: number): Promise<Uint8Array> {
    const k = squareSize(await this.#header(height));
    const end = Math.min(start + count, k * k);
    return start < end ? this.#range(height, k, start, end) : new Uint8Array(0);
  }

  async placeProof(height: bigint, start: number, shares: number): Promise<PlaceProof> {
    if (!this.#options.folder) throw new Error('A place proof needs a folder to write its block in');
    const program = this.#options.program ?? standInProgram();
    const folder = join(this.#options.folder, String(height));
    // block.json is written last, so a folder that holds it holds the whole square.
    if (!existsSync(join(folder, 'block.json'))) {
      const header = await this.#header(height);
      const k = squareSize(header);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'square.bin'), await this.#range(height, k, 0, k * k));
      const roots = (list: string[]): string[] => list.map((root) => `0x${bytesToHex(fromBase64(root))}`);
      writeFileSync(join(folder, 'block.json'), JSON.stringify({ rowRoots: roots(header.dah.row_roots), columnRoots: roots(header.dah.column_roots) }));
    }
    return placeProofOf(JSON.parse(await runStandIn(program, ['prove', programPath(program, folder), String(start), String(shares)])));
  }

  // The node refuses a range of one block. In that range's tree the block's tuple is the only leaf,
  // so the root is the leaf's hash and the path is empty.

  async tupleRoot(start: bigint, end: bigint): Promise<Uint8Array> {
    if (end - start === 1n) return merkleRoot([dataRootTuple(start, (await this.block(start)).dataRoot)]);
    return hexToBytes(await this.#call<string>('blobstream.GetDataRootTupleRoot', asHeight(start), asHeight(end)));
  }

  async tupleProof(height: bigint, start: bigint, end: bigint): Promise<{ dataRoot: Uint8Array; proof: TupleProof }> {
    const { dataRoot } = await this.block(height);
    if (end - start === 1n && height === start) return { dataRoot, proof: { sideNodes: [], key: 0n, numLeaves: 1n } };
    const path = await this.#call<{ total: number; index: number; leaf_hash: string; aunts: string[] }>(
      'blobstream.GetDataRootTupleInclusionProof',
      asHeight(height),
      asHeight(start),
      asHeight(end),
    );
    // The node's path runs from the leaf up, as the light client takes it. Its leaf has to be this
    // block's tuple, at the block's place in a tree of the range's size, or the light client
    // refuses it.
    const leaf = merkleRoot([dataRootTuple(height, dataRoot)]);
    if (!equalBytes(fromBase64(path.leaf_hash), leaf) || BigInt(path.index) !== height - start || BigInt(path.total) !== end - start) {
      throw new Error(`The Celestia node's path of block ${height} does not fit its header or the range from ${start} up to ${end}`);
    }
    const sideNodes = path.aunts.map((node) => `0x${bytesToHex(fromBase64(node))}` as const);
    return { dataRoot, proof: { sideNodes, key: BigInt(path.index), numLeaves: BigInt(path.total) } };
  }

  #header(height: bigint): Promise<Header> {
    return this.#call<Header>('header.GetByHeight', asHeight(height));
  }

  /** The shares of the original square, `k` wide, of block `height`, from index `start` up to, not including, `end`. */
  async #range(height: bigint, k: number, start: number, end: number): Promise<Uint8Array> {
    const [first, last] = [Math.floor(start / k), Math.floor((end - 1) / k)];
    const rows: Uint8Array[] = [];
    for (let at = first; at <= last; at += ROWS_AT_ONCE) {
      const count = Math.min(ROWS_AT_ONCE, last + 1 - at);
      rows.push(...(await Promise.all(Array.from({ length: count }, (_, i) => this.#row(height, k, at + i)))));
    }
    return concatBytes(...rows).slice((start - first * k) * SHARE_SIZE, (end - first * k) * SHARE_SIZE);
  }

  /** Row `row` of the original square, `k` wide, of block `height`. */
  async #row(height: bigint, k: number, row: number): Promise<Uint8Array> {
    for (let attempt = 1; ; attempt++) {
      try {
        const out = await this.#call<{ shares: string[]; side: string }>('share.GetRow', asHeight(height), row);
        // A whole row, or its left half alone, begins with the original square's shares; its right half does not.
        if ((out.side !== 'BOTH' && out.side !== 'LEFT') || out.shares.length < k) {
          throw new Error(`The Celestia node gave the ${out.side} side of row ${row} of block ${height}, not the original square's shares`);
        }
        return concatBytes(...out.shares.slice(0, k).map(fromBase64));
      } catch (err) {
        if (attempt === ROW_ATTEMPTS) throw err;
        await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
      }
    }
  }

  async #call<T>(method: string, ...params: unknown[]): Promise<T> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#id, method, params }),
    });
    if (!response.ok) throw new Error(`The Celestia node answered ${method} with ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const out = (await response.json()) as { result?: T; error?: { message?: string } };
    if (out.error) throw new Error(`The Celestia node refused ${method}: ${out.error.message ?? JSON.stringify(out.error)}`);
    return out.result as T;
  }
}

/**
 * The Celestia node the environment names: AZAD_CELESTIA_RPC, the JSON-RPC URL of a node of a
 * Celestia network, or AZAD_CELESTIA_URL, the URL of the stand-in for Celestia (STUB). Naming both
 * is refused, so a setting left over from one run cannot send another's clients to the wrong
 * Celestia. AZAD_BLOB_GAS_PRICE is the gas price a node's blobs are paid at, `folder` where its
 * place proofs are made, and `sentFile` where a node keeps the blobs it paid for and has not read
 * back yet (LightNodeOptions.sentFile).
 */
export function celestiaNodeFromEnv(folder?: string, sentFile?: string): CelestiaNode {
  const rpc = process.env.AZAD_CELESTIA_RPC;
  const standIn = process.env.AZAD_CELESTIA_URL;
  if (rpc && standIn) throw new Error('Set AZAD_CELESTIA_RPC or AZAD_CELESTIA_URL, not both');
  if (standIn) return new CelestiaStandInClient(standIn);
  if (!rpc) throw new Error("Set AZAD_CELESTIA_RPC to a Celestia node's JSON-RPC URL, or AZAD_CELESTIA_URL to the stand-in's");
  const gasPrice = Number(process.env.AZAD_BLOB_GAS_PRICE ?? DEFAULT_GAS_PRICE);
  if (!(gasPrice > 0)) throw new Error('Set AZAD_BLOB_GAS_PRICE to a gas price in utia above zero');
  return new CelestiaLightNode(rpc, { gasPrice, folder, sentFile });
}

/** A height as the node takes it, a JSON number. */
function asHeight(height: bigint): number {
  if (height < 1n || height > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`There is no block ${height}`);
  return Number(height);
}

/** The width of a block's original square: half the extended square's rows. */
const squareSize = (header: Header): number => header.dah.row_roots.length / 2;

/** The index of the first share of `square` from which `wanted`, whole shares one after another, runs on, if any. */
export function findShares(square: Uint8Array, wanted: Uint8Array): number | undefined {
  const count = wanted.length / SHARE_SIZE;
  const first = wanted.subarray(0, SHARE_SIZE);
  for (let index = 0; (index + count) * SHARE_SIZE <= square.length; index++) {
    const at = index * SHARE_SIZE;
    if (!equalBytes(square.subarray(at, at + SHARE_SIZE), first)) continue;
    if (equalBytes(square.subarray(at, at + wanted.length), wanted)) return index;
  }
  return undefined;
}
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const fromBase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64'));
