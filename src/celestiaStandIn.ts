// STUB: a stand-in for a Celestia network on one machine (SPEC.md section 12, "Stage 2 build
// order", step 6a), as a server the clients reach over HTTP. It is no network: it makes every block
// itself, and nothing is signed or agreed on. What it makes is what Celestia makes: its program,
// built from `rust/celestia-stand-in`, lays out each block's square by Celestia's rules, extends it
// with Celestia's erasure code, works out its data root, and gives the paths a challenge of a place
// takes. So every place, commitment and path in a run is a real one.
//
// A blob is submitted alone, as one payment for blobs carries it, and the answer waits until a
// block takes it, as a node's submit waits for its transaction to be included. While blobs wait, a
// block is made every `blockMs`: it takes them in the order they came, as many as one block holds,
// after a small blob of its own that stands in for the block's transactions, so that no blob starts
// at share 0, as in a Celestia block. No block is made while nothing waits.
//
// It answers for Blobstream too: the root over a range of blocks' data root tuples, which the
// relayer posts to the light client, and the path of one block's tuple to it, which a challenge of
// a place takes.
//
// CELESTIA_STAND_IN names the program, the way CIRCUIT_PROGRAM names the circuit program
// (src/circuitProgram.ts).
import { execFile } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import { dataRootTuple, merklePath, merkleRoot, NAMESPACE_SIZE, SHARE_SIZE, takesBlobs } from './celestia.ts';
import { programFrom, programPath, type CircuitProgram } from './circuitProgram.ts';

/** The program CELESTIA_STAND_IN names. */
export function standInProgram(spec = process.env.CELESTIA_STAND_IN): CircuitProgram {
  return programFrom(spec, 'Set CELESTIA_STAND_IN to the program built from rust/celestia-stand-in, or to "wsl -e <its path in WSL>"');
}

/** The most data one submission carries: a payment for blobs holds at most 8 MiB (CIP-38). */
const MAX_BLOB_BYTES = 8 * 1024 * 1024;

/** The namespace of the blob each block starts with: version 0, with the lowest ID that Celestia does not keep for itself. */
const FILLER_NAMESPACE = (() => {
  const namespace = new Uint8Array(NAMESPACE_SIZE);
  namespace[NAMESPACE_SIZE - 2] = 1;
  return namespace;
})();
const FILLER = new TextEncoder().encode("A stand-in for the block's transactions.");

export type StandInOptions = {
  program: CircuitProgram;
  /** Where each block's square and roots are written, in a folder of its own named by its height. */
  folder: string;
  /** The time between blocks while blobs wait, in milliseconds. */
  blockMs: number;
  /** Told of each block made. */
  onBlock?: (block: { height: bigint; squareSize: number; blobs: number; dataRoot: string }) => void;
};

/** Where a block put a blob, as the answer to its submission gives it. */
type Placed = { height: string; start: number; shares: number; commitment: string };

type Waiting = { namespace: Uint8Array; data: Uint8Array; placed: (p: Placed) => void; refused: (err: Error) => void };

type Block = { squareSize: number; dataRoot: Uint8Array; folder: string };

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class CelestiaStandIn {
  readonly #o: StandInOptions;
  readonly #server: Server;
  readonly #waiting: Waiting[] = [];
  /** The blocks made, the one at index i being at height i + 1. */
  readonly #blocks: Block[] = [];
  #timer?: NodeJS.Timeout;
  #making?: Promise<void>;

  private constructor(options: StandInOptions) {
    this.#o = options;
    this.#server = createServer((req, res) => void this.#handle(req, res));
  }

  /** Starts the stand-in on this machine: on the given port, or on a free one. */
  static async start(options: StandInOptions, port = 0): Promise<CelestiaStandIn> {
    mkdirSync(options.folder, { recursive: true });
    const node = new CelestiaStandIn(options);
    await new Promise<void>((resolve, reject) => {
      node.#server.once('error', reject);
      node.#server.listen(port, '127.0.0.1', resolve);
    });
    node.#timer = setInterval(() => node.#tick(), options.blockMs);
    return node;
  }

  get url(): string {
    const { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer);
    await this.#making;
    for (const w of this.#waiting.splice(0)) w.refused(new Refusal(503, 'The stand-in stopped'));
    await new Promise<void>((resolve, reject) => {
      this.#server.close((err) => (err ? reject(err) : resolve()));
      this.#server.closeAllConnections();
    });
  }

  // -------------------- Blocks --------------------

  #tick(): void {
    if (this.#making || this.#waiting.length === 0) return;
    this.#making = this.#make()
      .catch((err: unknown) => {
        // A block the program could not make leaves its blobs waiting for the next tick, except
        // the first: if it alone is why, it would stop every block after it.
        const first = this.#waiting.shift();
        first?.refused(new Refusal(500, `No block could be made with this blob: ${err instanceof Error ? err.message : String(err)}`));
      })
      .finally(() => (this.#making = undefined));
  }

  async #make(): Promise<void> {
    const { program, folder: root } = this.#o;
    const height = this.#blocks.length + 1;
    const folder = join(root, String(height));
    const blobsFile = join(root, 'waiting.bin');
    const head = (namespace: Uint8Array, length: number): Uint8Array => {
      const out = new Uint8Array(NAMESPACE_SIZE + 4);
      out.set(namespace);
      new DataView(out.buffer).setUint32(NAMESPACE_SIZE, length);
      return out;
    };
    const waiting = [...this.#waiting];
    writeFileSync(blobsFile, concatBytes(head(FILLER_NAMESPACE, FILLER.length), FILLER, ...waiting.flatMap((w) => [head(w.namespace, w.data.length), w.data])));
    const made = JSON.parse(await runStandIn(program, ['block', programPath(program, blobsFile), programPath(program, folder)])) as { taken: number };
    const taken = made.taken - 1;
    if (taken === 0) {
      this.#waiting.shift()!.refused(new Refusal(413, `A blob of ${waiting[0]!.data.length} bytes does not fit in a block`));
      return;
    }
    const block = JSON.parse(readFileSync(join(folder, 'block.json'), 'utf8')) as {
      squareSize: number;
      dataRoot: string;
      blobs: { start: number; shares: number; commitment: string }[];
    };
    this.#blocks.push({ squareSize: block.squareSize, dataRoot: hexToBytes(block.dataRoot.slice(2)), folder });
    for (const [i, w] of this.#waiting.splice(0, taken).entries()) {
      const { start, shares, commitment } = block.blobs[i + 1]!;
      w.placed({ height: String(height), start, shares, commitment });
    }
    this.#o.onBlock?.({ height: BigInt(height), squareSize: block.squareSize, blobs: taken, dataRoot: block.dataRoot });
  }

  // -------------------- Requests --------------------

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://celestia');
      const path = url.pathname;
      if (req.method === 'POST' && path === '/blob') return reply(res, 200, await this.#submit(req));
      if (req.method !== 'GET') throw new Refusal(405, 'method not allowed');
      if (path === '/head') return reply(res, 200, { height: String(this.#blocks.length) });
      const at = /^\/blocks\/(\d+)(\/shares|\/proof)?$/.exec(path);
      if (at) {
        const height = Number(at[1]);
        const block = this.#block(height);
        if (!at[2]) return reply(res, 200, { height: String(height), squareSize: block.squareSize, dataRoot: hex(block.dataRoot) });
        const start = whole(url, 'start');
        if (at[2] === '/shares') return replyBytes(res, this.#shares(block, start, whole(url, 'count')));
        const shares = whole(url, 'shares');
        const program = this.#o.program;
        return replyJson(res, await runStandIn(program, ['prove', programPath(program, block.folder), String(start), String(shares)]));
      }
      if (path === '/blobstream/root') {
        const [start, end] = [whole(url, 'start'), whole(url, 'end')];
        return reply(res, 200, { root: hex(merkleRoot(this.#tuples(start, end))) });
      }
      if (path === '/blobstream/proof') {
        const [height, start, end] = [whole(url, 'height'), whole(url, 'start'), whole(url, 'end')];
        const tuples = this.#tuples(start, end);
        if (height < start || height >= end) throw new Refusal(400, `Block ${height} is not in the range from ${start} up to ${end}`);
        return reply(res, 200, {
          dataRoot: hex(this.#block(height).dataRoot),
          sideNodes: merklePath(tuples, height - start).map(hex),
          key: height - start,
          numLeaves: end - start,
        });
      }
      throw new Refusal(404, 'not found');
    } catch (err) {
      const status = err instanceof Refusal ? err.status : 500;
      reply(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Takes a blob in and answers once a block holds it. */
  async #submit(req: IncomingMessage): Promise<Placed> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > NAMESPACE_SIZE + MAX_BLOB_BYTES) throw new Refusal(413, 'blob too large');
      chunks.push(chunk as Buffer);
    }
    const body = new Uint8Array(Buffer.concat(chunks));
    const namespace = body.slice(0, NAMESPACE_SIZE);
    const data = body.slice(NAMESPACE_SIZE);
    if (body.length <= NAMESPACE_SIZE || !takesBlobs(namespace)) throw new Refusal(400, 'A blob is a namespace that takes blobs, then at least one byte');
    return new Promise((placed, refused) => this.#waiting.push({ namespace, data, placed, refused }));
  }

  #block(height: number): Block {
    const block = this.#blocks[height - 1];
    if (!Number.isSafeInteger(height) || height < 1 || !block) throw new Refusal(404, `There is no block ${height}`);
    return block;
  }

  /** Up to `count` shares of a block's original square from index `start` on. */
  #shares(block: Block, start: number, count: number): Uint8Array {
    const total = block.squareSize * block.squareSize;
    const n = Math.max(0, Math.min(count, total - start));
    const out = new Uint8Array(n * SHARE_SIZE);
    if (n === 0) return out;
    const file = openSync(join(block.folder, 'square.bin'), 'r');
    try {
      readSync(file, out, 0, out.length, start * SHARE_SIZE);
    } finally {
      closeSync(file);
    }
    return out;
  }

  /** The data root tuples of the blocks from `start` up to, not including, `end`. */
  #tuples(start: number, end: number): Uint8Array[] {
    if (start < 1 || end <= start || end > this.#blocks.length + 1) throw new Refusal(400, `No range from ${start} up to ${end} among ${this.#blocks.length} blocks`);
    return this.#blocks.slice(start - 1, end - 1).map((b, i) => dataRootTuple(BigInt(start + i), b.dataRoot));
  }
}

const hex = (b: Uint8Array): string => `0x${bytesToHex(b)}`;

/** A whole number from the query, which must be there. */
function whole(url: URL, name: string): number {
  const text = url.searchParams.get(name) ?? '';
  if (!/^\d{1,15}$/.test(text)) throw new Refusal(400, `Give ${name} as a whole number`);
  return Number(text);
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  replyJson(res, JSON.stringify(body), status);
}

function replyJson(res: ServerResponse, json: string, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(json);
}

function replyBytes(res: ServerResponse, bytes: Uint8Array): void {
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
  res.end(bytes);
}

/** Runs `program`, the program built from rust/celestia-stand-in, with `args`, and gives what it prints. */
export function runStandIn(program: CircuitProgram, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(program.command, [...program.args, ...args], { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(`celestia-stand-in ${args[0]}: ${stderr.trim() || err.message}`));
      else resolve(stdout);
    });
  });
}
