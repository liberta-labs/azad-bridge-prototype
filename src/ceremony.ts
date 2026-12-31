// Signing ceremony in one process, as build steps 1 and 2 run it, with no contract
// coordinating it. epochCeremony.ts runs it against the ceremony contract and uses the
// checks and the aggregation from here.
//
// The two phases follow SPEC.md section 6. Signers post nonces first, before the
// committee or the messages are known (rule 4), and partial signatures second.
// Every fault names the member responsible. The ceremony contract judges faults itself
// (rule 14), with the same per-signer check that findBadPartials runs here.
import * as musig2 from '@scure/btc-signer/musig2.js';
import { bytesToHex, equalBytes } from './bytes.ts';
import type { Committee } from './committee.ts';
import { sortedKeyOrder } from './hints.ts';
import { checkMessages, combineMessages, keysUnder } from './musigWork.ts';
import type { Signer, SigningSession } from './signer.ts';

export type CeremonyMessage = { label: string; msg: Uint8Array };

/** Everything posted for one message. Arrays are in committee.members order. */
export type CeremonyRecord = {
  sessionId: string;
  label: string;
  msg: Uint8Array;
  publicNonces: Uint8Array[];
  aggNonce: Uint8Array;
  partialSigs: Uint8Array[];
  signature: Uint8Array;
};

/** An attributable fault: which member posted something missing or invalid, and where. */
export type Fault = {
  memberIndex: number;
  memberKey: string;
  sessionId: string;
  reason: 'missing nonce' | 'invalid nonce' | 'invalid partial signature';
};

/** Thrown with every fault found, so all faulty members can be replaced at once. */
export class SignerFaults extends Error {
  constructor(readonly faults: Fault[]) {
    super(`Faulty committee members: ${faults.map((f) => `member ${f.memberIndex} (${f.reason}, ${f.sessionId})`).join('; ')}`);
    this.name = 'SignerFaults';
  }

  /** The distinct faulty members, by their positions in the committee. */
  get memberIndexes(): number[] {
    return [...new Set(this.faults.map((f) => f.memberIndex))];
  }
}

/** Public nonces posted so far: session id -> the signer that posted -> its public nonce. */
export type NonceBoard = Map<string, Map<Signer, Uint8Array>>;

export function sessionId(roundId: string, label: string): string {
  return `${roundId}/${label}`;
}

/**
 * Nonce phase. Every signer posts one fresh nonce per session. This needs no committee
 * and no message, so seats and standbys can all post before the committee is fixed.
 */
export function postNonces(signers: Signer[], sessionIds: string[]): NonceBoard {
  return new Map(sessionIds.map((id) => [id, new Map(signers.map((signer) => [signer, signer.createNonce(id)]))]));
}

/** Puts the signers in committee.members order, checking that they are its members. Two of them may hold one key. */
export function orderSigners(signers: Signer[], committee: Committee): Signer[] {
  if (signers.length !== committee.members.length) throw new Error('Need exactly one signer per committee member');
  const ordered = sortedKeyOrder(signers.map((s) => s.publicKey)).map((i) => signers[i]!);
  if (!ordered.every((s, i) => equalBytes(s.publicKey, committee.members[i]!))) throw new Error('The signers are not the members of the committee');
  return ordered;
}

/** Members whose nonce for a session is missing or is not a valid BIP-327 public nonce. `nonces` is in committee.members order. */
export function findBadNonces(committee: Committee, id: string, nonces: (Uint8Array | undefined)[]): Fault[] {
  const faults: Fault[] = [];
  committee.members.forEach((member, memberIndex) => {
    const memberKey = bytesToHex(member);
    const nonce = nonces[memberIndex];
    if (!nonce) {
      faults.push({ memberIndex, memberKey, sessionId: id, reason: 'missing nonce' });
      return;
    }
    try {
      // Aggregating a nonce on its own parses and validates both of its points.
      musig2.nonceAggregate([nonce]);
    } catch {
      faults.push({ memberIndex, memberKey, sessionId: id, reason: 'invalid nonce' });
    }
  });
  return faults;
}

/**
 * Members whose partial signature does not verify (BIP-327 PartialSigVerify). Checks
 * every member, not just the first failure. `publicNonces` must already be valid.
 */
export function findBadPartials(
  committee: Committee,
  id: string,
  msg: Uint8Array,
  publicNonces: Uint8Array[],
  partialSigs: (Uint8Array | undefined)[],
): Fault[] {
  const [verdicts] = checkMessages(keysUnder(committee, 'output'), [{ msg, publicNonces, partials: partialSigs }]);
  return committee.members.flatMap((member, memberIndex): Fault[] =>
    verdicts![memberIndex] ? [] : [{ memberIndex, memberKey: bytesToHex(member), sessionId: id, reason: 'invalid partial signature' }],
  );
}

/** Combines verified partial signatures and checks the result against the committee output key. */
export function aggregate(committee: Committee, msg: Uint8Array, aggNonce: Uint8Array, partialSigs: Uint8Array[]): Uint8Array {
  return combineMessages(keysUnder(committee, 'output'), [{ msg, aggNonce, partials: partialSigs }])[0]!;
}

/**
 * Signature phase, for a committee that is now fixed. Uses the nonces its members
 * posted earlier; nonces from signers who are not on the committee are ignored.
 * Throws SignerFaults listing every member with a missing or invalid contribution.
 */
export function runSignaturePhase(
  signers: Signer[],
  committee: Committee,
  roundId: string,
  messages: CeremonyMessage[],
  board: NonceBoard,
): CeremonyRecord[] {
  const ordered = orderSigners(signers, committee);
  const ids = messages.map((m) => sessionId(roundId, m.label));
  const noncesFor = (id: string): (Uint8Array | undefined)[] => ordered.map((signer) => board.get(id)?.get(signer));

  const nonceFaults = ids.flatMap((id) => findBadNonces(committee, id, noncesFor(id)));
  if (nonceFaults.length > 0) throw new SignerFaults(nonceFaults);

  const unsigned = messages.map((m, j) => {
    const id = ids[j]!;
    const publicNonces = noncesFor(id) as Uint8Array[];
    const aggNonce = musig2.nonceAggregate(publicNonces);
    const session: SigningSession = { id, committee, msg: m.msg, under: 'output' };
    const partialSigs = ordered.map((signer) => signer.sign(session, aggNonce));
    return { sessionId: id, label: m.label, msg: m.msg, publicNonces, aggNonce, partialSigs };
  });

  const sigFaults = unsigned.flatMap((r) => findBadPartials(committee, r.sessionId, r.msg, r.publicNonces, r.partialSigs));
  if (sigFaults.length > 0) throw new SignerFaults(sigFaults);

  return unsigned.map((r) => ({ ...r, signature: aggregate(committee, r.msg, r.aggNonce, r.partialSigs) }));
}

/**
 * Runs both phases for every message with exactly the committee's signers.
 * `roundId` must be new for every run, so a rerun always uses fresh nonces.
 */
export function runCeremony(
  signers: Signer[],
  committee: Committee,
  roundId: string,
  messages: CeremonyMessage[],
): CeremonyRecord[] {
  orderSigners(signers, committee);
  const board = postNonces(
    signers,
    messages.map((m) => sessionId(roundId, m.label)),
  );
  return runSignaturePhase(signers, committee, roundId, messages, board);
}
