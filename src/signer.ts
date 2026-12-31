// Signer client, step 1 subset: MuSig2 nonce and partial-signature rounds, using the
// BIP-327 implementation in @scure/btc-signer (not hand-rolled).
//
// Nonces come first (SPEC.md rule 4, section 6 steps 5 and 6): seats and standbys post
// nonces before the committee is fixed. The message is not known then either, because
// it depends on the committee (committee -> key -> deposit address -> deposit txid ->
// payout). So a nonce is tied to a session id only. BIP-327 allows this.
//
// Nonce safety (rule 6): each session id gets exactly one nonce, ever, and that nonce
// signs at most once. The secret nonce lives in one place, is removed before signing,
// and is zeroed after. Signing on a worker thread (src/musigPool.ts) moves a copy there,
// which is wiped as it signs. A signer that has been on a committee takes new session ids for
// the next round, which forces fresh nonces. A nonce that never signed stays usable
// under its own session id, and discardNonces wipes the ones that will not be used.
//
// Key deletion (rule 9): deleteKey() zeroes this object's copy of the key. JavaScript
// cannot guarantee no other copy exists in memory; that is a known limit of a TypeScript client.
//
// The key signed under: a partial signature is for one of the committee's two keys, which its
// session names (`SigningKey` in src/musigWork.ts). Nothing here picks one for a caller.
import * as musig2 from '@scure/btc-signer/musig2.js';
import { randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { bytesToHex, equalBytes } from './bytes.ts';
import type { Committee } from './committee.ts';
import { MusigPool } from './musigPool.ts';
import { keysUnder, sessionFor, type SigningKey } from './musigWork.ts';
import { postDigest, type ChannelMessage, type UnsignedPost } from './relay.ts';

/** What a partial signature is made for. Fixed only in the signature phase. */
export type SigningSession = {
  /** Unique per round and per message, for example "round-1/payout/op-0". Never reused. */
  id: string;
  committee: Committee;
  /** 32-byte message to sign: a BIP-341 sighash, a heartbeat, or the committee's word for a batch. */
  msg: Uint8Array;
  /**
   * Which of the committee's keys the signature is under. Every message a committee signs is under
   * its output key but one: its word for a batch, which is under its internal key.
   */
  under: SigningKey;
};

export class Signer {
  readonly publicKey: Uint8Array;
  #secretKey: Uint8Array | null;
  /** Unused secret nonces by session id. */
  readonly #pending = new Map<string, Uint8Array>();
  readonly #everUsed = new Set<string>();

  constructor(secretKey: Uint8Array = randomPrivateKeyBytes()) {
    this.#secretKey = Uint8Array.from(secretKey);
    this.publicKey = musig2.IndividualPubkey(this.#secretKey);
  }

  get hasKey(): boolean {
    return this.#secretKey !== null;
  }

  /**
   * Round 1: a fresh nonce for one session. The committee and the message do not need
   * to be known yet. Throws if this session id ever had a nonce.
   */
  createNonce(sessionId: string): Uint8Array {
    const secretKey = this.#requireKey();
    if (sessionId.length === 0) throw new Error('Session id must not be empty');
    if (this.#everUsed.has(sessionId)) {
      throw new Error(`Session ${sessionId} already had a nonce; reruns must use a new session id`);
    }
    this.#everUsed.add(sessionId);
    // The session id goes in as extra input, so nonces for different sessions are derived apart.
    const nonces = musig2.nonceGen(this.publicKey, secretKey, undefined, undefined, utf8ToBytes(sessionId));
    this.#pending.set(sessionId, nonces.secret);
    return nonces.public;
  }

  /**
   * Round 2: partial signature for a committee this signer belongs to. Consumes the
   * session's nonce, so it works once per session whatever the outcome.
   */
  sign(session: SigningSession, aggNonce: Uint8Array): Uint8Array {
    const secretKey = this.#requireKey();
    this.#requireMember(session.committee);
    if (session.msg.length !== 32) throw new Error('Sessions sign 32-byte sighashes');
    // Worked out before the nonce is taken: a session that names no key costs no nonce.
    const keys = keysUnder(session.committee, session.under);
    const secretNonce = this.#pending.get(session.id);
    if (!secretNonce) throw new Error(`No unused nonce for session ${session.id}`);
    this.#pending.delete(session.id);
    try {
      return sessionFor(keys, aggNonce, session.msg).sign(secretNonce, secretKey);
    } finally {
      secretNonce.fill(0);
    }
  }

  /**
   * Round 2 for many sessions of one committee at once, all under one of its keys, spread over the
   * pool's threads. Takes every session's nonce before any signing starts, so each works once whatever
   * the outcome. Throws, and takes no nonce, when any session has none.
   */
  async signMany(sessions: SigningSession[], aggNonces: Uint8Array[], pool: MusigPool = MusigPool.shared()): Promise<Uint8Array[]> {
    const secretKey = this.#requireKey();
    if (aggNonces.length !== sessions.length) throw new Error('Each session needs its aggregate nonce');
    const first = sessions[0];
    if (!first) return [];
    const { committee, under } = first;
    this.#requireMember(committee);
    if (sessions.some((session) => !equalBytes(session.committee.outputKey, committee.outputKey))) {
      throw new Error('Sessions signed together must share a committee');
    }
    if (sessions.some((session) => session.under !== under)) throw new Error('Sessions signed together must sign under one key');
    const keys = keysUnder(committee, under);
    if (sessions.some((session) => session.msg.length !== 32)) throw new Error('Sessions sign 32-byte sighashes');
    if (new Set(sessions.map((session) => session.id)).size !== sessions.length) throw new Error('A session id appears twice');
    const missing = sessions.find((session) => !this.#pending.has(session.id));
    if (missing) throw new Error(`No unused nonce for session ${missing.id}`);
    const secretNonces = sessions.map((session) => {
      const secretNonce = this.#pending.get(session.id)!;
      this.#pending.delete(session.id);
      return secretNonce;
    });
    try {
      return await pool.sign(
        keys,
        secretKey,
        sessions.map((session, j) => ({ msg: session.msg, aggNonce: aggNonces[j]!, secretNonce: secretNonces[j]! })),
      );
    } finally {
      for (const secretNonce of secretNonces) secretNonce.fill(0);
    }
  }

  /** Whether an unused nonce is held for a session. */
  hasNonce(sessionId: string): boolean {
    return this.#pending.has(sessionId);
  }

  /**
   * Wipes every unused nonce whose session id starts with `prefix`. Used when a signing
   * attempt is given up, so its nonces can never sign anything later.
   */
  discardNonces(prefix: string): void {
    for (const [id, secretNonce] of this.#pending) {
      if (!id.startsWith(prefix)) continue;
      secretNonce.fill(0);
      this.#pending.delete(id);
    }
  }

  /**
   * Signs a post to the relay with this signer's key (`postDigest` in src/relay.ts), and returns the
   * post with its signature. The key stays in here. The post must go under a name that ends in this
   * key: under any other name the signature would hold for nobody. It is a plain BIP-340 signature
   * with a nonce of its own, and takes none of the nonces made for a session.
   */
  signPost(post: UnsignedPost): ChannelMessage {
    const secretKey = this.#requireKey();
    if (!post.sender.endsWith(bytesToHex(this.publicKey))) throw new Error("A signer signs a post under its own key's name alone");
    return { topic: post.topic, sender: post.sender, payload: post.payload, signature: bytesToHex(schnorr.sign(postDigest(post), secretKey)) };
  }

  /** Deletes the signing key and any unused nonces. The signer cannot sign again. */
  deleteKey(): void {
    this.#secretKey?.fill(0);
    this.#secretKey = null;
    for (const secretNonce of this.#pending.values()) secretNonce.fill(0);
    this.#pending.clear();
  }

  #requireKey(): Uint8Array {
    if (!this.#secretKey) throw new Error('Signing key has been deleted');
    return this.#secretKey;
  }

  #requireMember(committee: Committee): void {
    if (!committee.members.some((m) => equalBytes(m, this.publicKey))) {
      throw new Error('This signer is not a member of the committee');
    }
  }
}
