// The MuSig2 work of a batch, one message at a time, through the BIP-327 code in
// @scure/btc-signer. Every function takes and returns plain bytes, so the pool's worker
// threads (src/musigPool.ts) run the same code as the calling thread.
//
// Making a message's session aggregates the committee's keys again, which costs far more than
// the signature or check that follows. So one session for each message serves every member's
// check of that message.
import * as musig2 from '@scure/btc-signer/musig2.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import type { Committee } from './committee.ts';

/**
 * Which of a committee's two keys a session signs under.
 *
 * `output` is the key in the deposit output: the members' aggregate with its Taproot tweak. Every
 * signature of a Bitcoin transaction is under it, and so is a heartbeat's.
 *
 * `internal` is the aggregate with no tweak. No script names it, so a signature under it spends nothing.
 * A committee signs one thing under it: its word for a batch (batchRecords.ts). A BIP-340 signature's
 * challenge hashes the key it is under, so one under the internal key never verifies under the output
 * key. The word can therefore never pass for a signature of the batch it vouches for, which the ceremony
 * contract takes by the output key alone.
 */
export type SigningKey = 'output' | 'internal';

/**
 * What a session takes of a committee: its sorted member keys, which of its keys the session signs under,
 * and that key with the tweaks that lead to it from the members' aggregate. `keysUnder` makes one, so
 * every caller names the key.
 */
export type CommitteeKeys = {
  members: Uint8Array[];
  under: SigningKey;
  /** The tweaks of the aggregate, each as BIP-341 applies one to an x-only key: the Taproot tweak for the output key, none for the internal key. */
  tweaks: Uint8Array[];
  /** The x-only key the sessions' final signatures verify against. */
  key: Uint8Array;
};

/** A committee's keys for sessions that sign under the key `under` names. */
export function keysUnder(committee: Pick<Committee, 'members' | 'tweak' | 'outputKey' | 'internalKey'>, under: SigningKey): CommitteeKeys {
  if (under === 'output') return { members: committee.members, under, tweaks: [committee.tweak], key: committee.outputKey };
  if (under === 'internal') return { members: committee.members, under, tweaks: [], key: committee.internalKey };
  throw new Error(`A session signs under the output key or the internal key, not "${String(under)}"`);
}

/** One message for one member to sign, with the secret nonce the member made for it. */
export type SignJob = { msg: Uint8Array; aggNonce: Uint8Array; secretNonce: Uint8Array };

/** One message to check: every member's public nonce and partial signature, in the order of the committee's keys. */
export type CheckJob = { msg: Uint8Array; publicNonces: Uint8Array[]; partials: (Uint8Array | undefined)[] };

/** One message to combine: the aggregate nonce and every member's partial signature, in the order of the committee's keys. */
export type CombineJob = { msg: Uint8Array; aggNonce: Uint8Array; partials: Uint8Array[] };

export type MusigTask =
  | { kind: 'sign'; keys: CommitteeKeys; secretKey: Uint8Array; jobs: SignJob[] }
  | { kind: 'check'; keys: CommitteeKeys; jobs: CheckJob[] }
  | { kind: 'combine'; keys: CommitteeKeys; jobs: CombineJob[] };

/**
 * The BIP-327 session of one message under the key `keys` names. Every session of the clients is made
 * here, so none signs or checks under a key its caller did not name.
 */
export function sessionFor(keys: CommitteeKeys, aggNonce: Uint8Array, msg: Uint8Array): musig2.Session {
  return new musig2.Session(aggNonce, keys.members, msg, keys.tweaks, keys.tweaks.map(() => true));
}

/**
 * One member's partial signatures. Every secret nonce is wiped once this returns or throws,
 * so none of them can sign again.
 */
export function signMessages(keys: CommitteeKeys, secretKey: Uint8Array, jobs: SignJob[]): Uint8Array[] {
  try {
    return jobs.map((job) => sessionFor(keys, job.aggNonce, job.msg).sign(job.secretNonce, secretKey));
  } finally {
    for (const job of jobs) job.secretNonce.fill(0);
  }
}

/**
 * For each message, whether each member's partial signature passes BIP-327's check, in the order
 * of the committee's keys. A missing partial signature fails, and so does every one of a message
 * whose nonces do not aggregate.
 */
export function checkMessages(keys: CommitteeKeys, jobs: CheckJob[]): boolean[][] {
  return jobs.map((job) => {
    let session: musig2.Session;
    try {
      session = sessionFor(keys, musig2.nonceAggregate(job.publicNonces), job.msg);
    } catch {
      return job.partials.map(() => false);
    }
    return job.partials.map((partial, memberIndex) => {
      try {
        return partial !== undefined && session.partialSigVerify(partial, job.publicNonces, memberIndex);
      } catch {
        return false;
      }
    });
  });
}

/** The final signatures, each checked against the key the sessions sign under. Throws if one fails. */
export function combineMessages(keys: CommitteeKeys, jobs: CombineJob[]): Uint8Array[] {
  return jobs.map((job) => {
    const signature = sessionFor(keys, job.aggNonce, job.msg).partialSigAgg(job.partials);
    if (!schnorr.verify(signature, job.msg, keys.key)) throw new Error('Aggregate signature does not verify');
    return signature;
  });
}

/** Runs one task, as a worker thread or the calling thread does. */
export function runTask(task: MusigTask): Uint8Array[] | boolean[][] {
  switch (task.kind) {
    case 'sign':
      return signMessages(task.keys, task.secretKey, task.jobs);
    case 'check':
      return checkMessages(task.keys, task.jobs);
    case 'combine':
      return combineMessages(task.keys, task.jobs);
  }
}
