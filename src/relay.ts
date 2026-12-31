// The off-chain channel the seats sign over (SPEC.md section 5.4).
//
// The prototype's channel is one relay server: a message board the seats post nonces and
// partial signatures to and read them back from. Signers reach it through the Channel
// interface, so a peer-to-peer network can take its place later.
//
// The relay is not trusted. Whoever runs it can drop or delay messages, which only makes
// an epoch fall back to the on-chain round. It cannot forge anything: every signer checks
// every partial signature it reads, and the contract checks the final signatures.
//
// A post is signed by the place it is posted for (`postDigest`). Every reader keeps the first post
// under a place's name, so without a signature anyone who reaches the relay could post under a seat's
// name before the seat does, and so push every epoch into the on-chain round. The relay refuses a post
// whose signature does not hold, and a reader passes one over, whatever relay served it.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { concatBytes, hexToBytes, numberToBytesBE } from './bytes.ts';

export type ChannelMessage = {
  /** What the message is about, for example "epoch-3/nonces". */
  topic: string;
  /** The name the sender posts under, hex: a place's is `placeLabel`'s (ceremonyParts.ts), its rank and then its signing key. */
  sender: string;
  /** The message body, hex. */
  payload: string;
  /** The sender's BIP-340 signature of `postDigest`, hex, under the key in `sender`. */
  signature: string;
};

/** A post before its sender has signed it. */
export type UnsignedPost = Pick<ChannelMessage, 'topic' | 'sender' | 'payload'>;

/** Keeps a post's signature apart from every other signature its key makes. */
const POST_TAG = 'azad-btc/relay-post/v1';
/** The bytes of a place's name: two of its rank, then its 33-byte compressed signing key. */
const LABEL_SIZE = 35;
/** A BIP-340 signature: r and s. */
const POST_SIGNATURE_SIZE = 64;

/**
 * What a place signs to post to the relay: a tagged hash, under a tag of its own, of the topic with its
 * length before it, the whole name the post goes under, and the SHA-256 of the payload.
 *
 * A client's topic names the chain, the contract, the epoch and the kind of post (ceremonyParts.ts), so a
 * signature is good for no other of them. The name holds the place's rank beside its key: two places may
 * sign with one key, and a signature over the payload alone would let anyone copy one place's post under
 * the other's name before that place has posted.
 *
 * The key that signs is the place's MuSig2 key. That is safe because the tag is this post's alone: a
 * BIP-340 signature made here has a nonce of its own and a challenge over this hash and the one key,
 * where a partial signature's challenge is over a committee's aggregate.
 */
export function postDigest(post: UnsignedPost): Uint8Array {
  const topic = utf8ToBytes(post.topic);
  return schnorr.utils.taggedHash(POST_TAG, concatBytes(numberToBytesBE(topic.length, 4), topic, hexToBytes(post.sender), sha256(hexToBytes(post.payload))));
}

/**
 * Whether a post carries the signature of the place it is posted for: one that verifies under the key in
 * its own name. It takes no view of the chain, so the relay can check it too. Whether the name is that of
 * a place of the epoch is for the reader, which looks only under the names of the places it knows.
 */
export function isSignedPost(message: ChannelMessage): boolean {
  try {
    const sender = hexToBytes(message.sender);
    const signature = hexToBytes(message.signature);
    if (sender.length !== LABEL_SIZE || signature.length !== POST_SIGNATURE_SIZE) return false;
    // BIP-340 verifies under a key's x coordinate, which is all of the key but its first byte.
    return schnorr.verify(signature, postDigest(message), sender.subarray(LABEL_SIZE - 32));
  } catch {
    // Not hex, or not a key.
    return false;
  }
}

/** A place the seats can post messages to and read each other's messages from. */
export interface Channel {
  post(message: ChannelMessage): Promise<void>;
  /** Every message posted under a topic, oldest first. */
  read(topic: string): Promise<ChannelMessage[]>;
}

/** Messages larger than this are refused, so nobody can fill the relay's memory with one post. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** A relay server. Keeps everything in memory. */
export class RelayServer {
  readonly #messages = new Map<string, ChannelMessage[]>();
  readonly #server: Server;
  /** Fault injection: when set, a message is dropped if this returns true for it. */
  drop: ((message: ChannelMessage) => boolean) | undefined;

  private constructor() {
    this.#server = createServer((req, res) => void this.#handle(req, res));
  }

  /** Starts a relay on this machine: on the given port, or on a free one. */
  static async start(port = 0): Promise<RelayServer> {
    const relay = new RelayServer();
    await new Promise<void>((resolve, reject) => {
      relay.#server.once('error', reject);
      relay.#server.listen(port, '127.0.0.1', resolve);
    });
    return relay;
  }

  get url(): string {
    const { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve, reject) => this.#server.close((err) => (err ? reject(err) : resolve())));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://relay');
    if (url.pathname !== '/messages') return this.#reply(res, 404, { error: 'not found' });
    if (req.method === 'GET') {
      return this.#reply(res, 200, this.#messages.get(url.searchParams.get('topic') ?? '') ?? []);
    }
    if (req.method !== 'POST') return this.#reply(res, 405, { error: 'method not allowed' });

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return this.#reply(res, 413, { error: 'message too large' });
      chunks.push(chunk as Buffer);
    }
    let message: ChannelMessage;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChannelMessage;
    } catch {
      return this.#reply(res, 400, { error: 'not JSON' });
    }
    const isHex = (s: unknown): boolean => typeof s === 'string' && /^([0-9a-f]{2})*$/.test(s);
    if (typeof message.topic !== 'string' || message.topic.length === 0 || !isHex(message.sender) || !isHex(message.payload) || !isHex(message.signature)) {
      return this.#reply(res, 400, { error: 'a message needs a topic, a hex sender, a hex payload and a hex signature' });
    }
    const kept: ChannelMessage = { topic: message.topic, sender: message.sender, payload: message.payload, signature: message.signature };
    // Only the holder of the key in a name posts under it, so nobody takes a place's name before it does.
    if (!isSignedPost(kept)) return this.#reply(res, 403, { error: 'a message needs the signature of the key in its sender' });
    if (!this.drop?.(kept)) {
      const list = this.#messages.get(kept.topic) ?? [];
      list.push(kept);
      this.#messages.set(kept.topic, list);
    }
    // A dropped message is acknowledged like any other: the sender cannot tell.
    return this.#reply(res, 200, { ok: true });
  }

  #reply(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }
}

/**
 * How long a client waits for the relay to answer one request, its answer's body included, in
 * milliseconds, where it is not told. A relay that is down, or that holds a request open, then costs a
 * request this long at the most.
 */
export const RELAY_TIMEOUT_MS = 5_000;

/** A signer's connection to a relay server. */
export class RelayChannel implements Channel {
  /**
   * @param url The relay's address
   * @param timeoutMs How long one request may take, its answer's body included, in milliseconds
   */
  constructor(
    readonly url: string,
    readonly timeoutMs: number = RELAY_TIMEOUT_MS,
  ) {}

  async post(message: ChannelMessage): Promise<void> {
    const res = await fetchTwice(
      `${this.url}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(message),
      },
      this.timeoutMs,
    );
    if (!res.ok) throw new Error(`The relay refused a message: ${res.status}`);
  }

  async read(topic: string): Promise<ChannelMessage[]> {
    const res = await fetchTwice(`${this.url}/messages?topic=${encodeURIComponent(topic)}`, {}, this.timeoutMs);
    if (!res.ok) throw new Error(`The relay could not be read: ${res.status}`);
    return (await res.json()) as ChannelMessage[];
  }
}

/**
 * A request, sent once more if its connection fails before any answer. A server may close an idle
 * connection just as the next request reuses it, and a second try opens a new one. Every reader
 * keeps one message for each sender, so a post that landed before the failure and is sent again
 * changes nothing.
 *
 * Each try ends `timeoutMs` after it starts, its answer's body included, and one that ran out of time
 * is not made again: a relay that holds a request open is down or slow, and a second wait would only
 * double what it costs the client's turn.
 */
async function fetchTwice(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const once = (): Promise<Response> => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  try {
    return await once();
  } catch (err) {
    if ((err as { name?: unknown } | undefined)?.name === 'TimeoutError') throw err;
    return once();
  }
}
