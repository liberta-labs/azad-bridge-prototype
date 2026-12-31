import { describe, expect, it } from 'vitest';
import * as musig2 from '@scure/btc-signer/musig2.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { batchMessage } from '../../src/batchRecords.ts';
import { bytesToHex } from '../../src/bytes.ts';
import {
  SignerFaults,
  findBadNonces,
  findBadPartials,
  orderSigners,
  postNonces,
  runCeremony,
  runSignaturePhase,
  sessionId,
  type CeremonyMessage,
} from '../../src/ceremony.ts';
import { isValidPartial } from '../../src/ceremonyParts.ts';
import { buildCommittee, type Committee } from '../../src/committee.ts';
import { combineMessages, keysUnder, type SigningKey } from '../../src/musigWork.ts';
import type { Signer } from '../../src/signer.ts';
import { buildTransactionSet } from '../../src/txset.ts';
import { REQUEST_ID, makeSigners, params, request } from './fixtures.ts';

/** The messages of a transaction set, three per operator, as the committee signs them. */
function payoutMessages(committee: Committee): CeremonyMessage[] {
  return buildTransactionSet(committee, request(), REQUEST_ID, params).messages.map((msg, i) => ({ label: `message-${i}`, msg }));
}

function setup(n: number) {
  const signers = makeSigners(n);
  const committee = buildCommittee(signers.map((s) => s.publicKey));
  const messages = payoutMessages(committee);
  return { signers, committee, messages, msg: messages[0]!.msg };
}

/** Both rounds for one session by hand, under one of the committee's keys, so a test can tamper with what was posted. */
function manualRound(ordered: Signer[], committee: Committee, id: string, msg: Uint8Array, under: SigningKey = 'output') {
  const nonces = ordered.map((s) => s.createNonce(id));
  const aggNonce = musig2.nonceAggregate(nonces);
  const partials = ordered.map((s) => s.sign({ id, committee, msg, under }, aggNonce));
  return { nonces, aggNonce, partials };
}

describe('signing ceremony', () => {
  it.each([5, 20])('signs every message of the transaction set with %i signers', (n) => {
    const { signers, committee, messages } = setup(n);
    const records = runCeremony(signers, committee, 'round-1', messages);
    // Three messages for each of the three operators.
    expect(records).toHaveLength(9);
    for (const [i, record] of records.entries()) {
      expect(record.partialSigs).toHaveLength(n);
      expect(schnorr.verify(record.signature, messages[i]!.msg, committee.outputKey)).toBe(true);
    }
    // A signature for one message is not valid for another.
    expect(schnorr.verify(records[0]!.signature, messages[1]!.msg, committee.outputKey)).toBe(false);
    // One process does the work of all 20 signers here, so allow more than the default 5 seconds.
  }, 180_000);

  it('gives a signature from N-1 signers that is not valid for the deposit key', () => {
    const { signers, committee, messages, msg } = setup(5);
    const four = signers.slice(0, 4);
    const [record] = runCeremony(four, buildCommittee(four.map((s) => s.publicKey)), 'attempt', [messages[0]!]);
    expect(schnorr.verify(record!.signature, msg, committee.outputKey)).toBe(false);
  });

  it('signs with nonces posted before the committee was known', () => {
    // Five seats and two standbys all post nonces first. No committee, no messages yet.
    const ranked = makeSigners(7);
    const roundId = 'epoch-1/attempt-1';
    const ids = Array.from({ length: 9 }, (_, i) => sessionId(roundId, `message-${i}`));
    const board = postNonces(ranked, ids);

    // Only now is the committee fixed, which fixes the deposit address and the messages.
    const members = [ranked[0]!, ranked[1]!, ranked[2]!, ranked[4]!, ranked[6]!];
    const committee = buildCommittee(members.map((s) => s.publicKey));
    const messages = payoutMessages(committee);
    const records = runSignaturePhase(members, committee, roundId, messages, board);

    expect(records).toHaveLength(9);
    for (const [i, record] of records.entries()) {
      expect(schnorr.verify(record.signature, messages[i]!.msg, committee.outputKey)).toBe(true);
    }
  }, 60_000);

  it('signs with two members that hold one key, each with a nonce of its own', () => {
    // The second signer of the first key is a place of its own, as it is where one party holds both.
    const signers = [...makeSigners(4), makeSigners(1)[0]!];
    const committee = buildCommittee(signers.map((s) => s.publicKey));
    const ordered = orderSigners(signers, committee);
    expect(new Set(ordered).size).toBe(5);
    const messages = payoutMessages(committee).slice(0, 2);
    const records = runCeremony(signers, committee, 'round-1', messages);
    for (const [i, record] of records.entries()) {
      expect(new Set(record.publicNonces.map(bytesToHex)).size).toBe(5);
      expect(new Set(record.partialSigs.map(bytesToHex)).size).toBe(5);
      expect(schnorr.verify(record.signature, messages[i]!.msg, committee.outputKey)).toBe(true);
    }
  }, 60_000);
});

describe('attributable faults', () => {
  it('names every member who posts a bad partial signature', () => {
    const { signers, committee, msg } = setup(5);
    const ordered = orderSigners(signers, committee);
    const id = 'round-1/payout/op-0';
    const { nonces, partials } = manualRound(ordered, committee, id, msg);
    expect(findBadPartials(committee, id, msg, nonces, partials)).toEqual([]);

    const tampered: (Uint8Array | undefined)[] = [...partials];
    tampered[1] = partials[0]!; // member 1 posts someone else's partial signature
    tampered[3] = new Uint8Array(32); // member 3 posts zeros
    const faults = findBadPartials(committee, id, msg, nonces, tampered);
    expect(faults.map((f) => f.memberIndex)).toEqual([1, 3]);
    expect(faults.map((f) => f.memberKey)).toEqual([bytesToHex(committee.members[1]!), bytesToHex(committee.members[3]!)]);
    expect(faults.every((f) => f.reason === 'invalid partial signature' && f.sessionId === id)).toBe(true);
  });

  it('names a member whose partial signature is missing', () => {
    const { signers, committee, msg } = setup(5);
    const ordered = orderSigners(signers, committee);
    const id = 'round-1/payout/op-0';
    const { nonces, partials } = manualRound(ordered, committee, id, msg);
    const withGap: (Uint8Array | undefined)[] = [...partials];
    withGap[2] = undefined;
    expect(findBadPartials(committee, id, msg, nonces, withGap).map((f) => f.memberIndex)).toEqual([2]);
  });

  it('names members whose nonce is missing or malformed, before anyone signs', () => {
    const { signers, committee, messages } = setup(5);
    const roundId = 'round-1';
    const id = sessionId(roundId, messages[0]!.label);
    const board = postNonces(
      signers,
      messages.map((m) => sessionId(roundId, m.label)),
    );
    const posts = board.get(id)!;
    const ordered = orderSigners(signers, committee);
    const nonces = () => ordered.map((signer) => posts.get(signer));
    expect(findBadNonces(committee, id, nonces())).toEqual([]);

    posts.set(ordered[0]!, new Uint8Array(66)); // not valid curve points
    posts.delete(ordered[4]!);
    const faults = findBadNonces(committee, id, nonces());
    expect(faults.map((f) => [f.memberIndex, f.reason])).toEqual([
      [0, 'invalid nonce'],
      [4, 'missing nonce'],
    ]);

    try {
      runSignaturePhase(signers, committee, roundId, messages, board);
      expect.unreachable('bad nonces were accepted');
    } catch (err) {
      expect(err).toBeInstanceOf(SignerFaults);
      expect((err as SignerFaults).memberIndexes).toEqual([0, 4]);
    }
  });
});

describe('nonce safety', () => {
  it('never makes a second nonce for the same session', () => {
    const { signers } = setup(5);
    signers[0]!.createNonce('round-1/payout/op-0');
    expect(() => signers[0]!.createNonce('round-1/payout/op-0')).toThrow(/already had a nonce/);
  });

  it('signs at most once per nonce', () => {
    const { signers, committee, msg } = setup(5);
    const ordered = orderSigners(signers, committee);
    const id = 'round-1/payout/op-0';
    const aggNonce = musig2.nonceAggregate(ordered.map((s) => s.createNonce(id)));
    ordered[0]!.sign({ id, committee, msg, under: 'output' }, aggNonce);
    expect(() => ordered[0]!.sign({ id, committee, msg, under: 'output' }, aggNonce)).toThrow(/No unused nonce/);
    // A different message under the same session id cannot get a second signature either.
    expect(() => ordered[0]!.sign({ id, committee, msg: new Uint8Array(32).fill(7), under: 'output' }, aggNonce)).toThrow(/No unused nonce/);
    // Nor can the same message under the committee's other key.
    expect(() => ordered[0]!.sign({ id, committee, msg, under: 'internal' }, aggNonce)).toThrow(/No unused nonce/);
  });

  it('uses fresh nonces when a ceremony is rerun under a new round id', () => {
    const { signers, committee, messages } = setup(5);
    const [first] = runCeremony(signers, committee, 'round-1', messages);
    const [second] = runCeremony(signers, committee, 'round-2', messages);
    expect(second!.publicNonces.map(bytesToHex)).not.toEqual(first!.publicNonces.map(bytesToHex));
    expect(() => runCeremony(signers, committee, 'round-1', messages)).toThrow(/already had a nonce/);
  }, 60_000);

  it('cannot make a nonce or sign after deleting its key', () => {
    const { signers, committee, msg } = setup(5);
    const ordered = orderSigners(signers, committee);
    const id = 'round-1/payout/op-0';
    const aggNonce = musig2.nonceAggregate(ordered.map((s) => s.createNonce(id)));
    ordered[0]!.deleteKey();
    expect(ordered[0]!.hasKey).toBe(false);
    expect(() => ordered[0]!.sign({ id, committee, msg, under: 'output' }, aggNonce)).toThrow(/deleted/);
    expect(() => ordered[0]!.createNonce('round-2/payout/op-0')).toThrow(/deleted/);
  });

  it('puts exactly the members in order, and refuses a signer that is not one', () => {
    const { signers, committee } = setup(5);
    expect(orderSigners([...signers].reverse(), committee).map((s) => bytesToHex(s.publicKey))).toEqual(committee.members.map(bytesToHex));
    expect(() => orderSigners([...signers.slice(0, 4), makeSigners(1, 'standby')[0]!], committee)).toThrow(/not the members/);
    expect(() => orderSigners(signers.slice(0, 4), committee)).toThrow(/exactly one signer/);
  });

  it('makes another nonce for the same session with another signer of the same key', () => {
    const [one, other] = [makeSigners(1)[0]!, makeSigners(1)[0]!];
    expect(bytesToHex(one.publicKey)).toBe(bytesToHex(other.publicKey));
    expect(bytesToHex(one.createNonce('round-1/m0'))).not.toBe(bytesToHex(other.createNonce('round-1/m0')));
  });

  it('refuses to sign for a committee it is not a member of', () => {
    const { signers, committee, msg } = setup(5);
    const ordered = orderSigners(signers, committee);
    const id = 'round-1/payout/op-0';
    const aggNonce = musig2.nonceAggregate(ordered.map((s) => s.createNonce(id)));
    // A standby may post a nonce, but it only signs if it ends up on the committee.
    const standby = makeSigners(1, 'standby')[0]!;
    standby.createNonce(id);
    expect(() => standby.sign({ id, committee, msg, under: 'output' }, aggNonce)).toThrow(/not a member/);
  });
});

describe("the key a committee's signature is under", () => {
  /** Five signers in their committee's order, and the message that committee signs to give its word for a batch. */
  function committeeAndWord() {
    const signers = makeSigners(5, 'word');
    const committee = buildCommittee(signers.map((s) => s.publicKey));
    const word = batchMessage(31337n, '0x00000000000000000000000000000000000CE4E0', 7n, `0x${'11'.repeat(32)}`, `0x01${'22'.repeat(31)}`);
    return { ordered: orderSigners(signers, committee), committee, word };
  }

  it("is the internal key for the committee's word, which then fails under the output key", () => {
    const { ordered, committee, word } = committeeAndWord();
    const { nonces, aggNonce, partials } = manualRound(ordered, committee, 'epoch-7/word/0', word, 'internal');
    const [signature] = combineMessages(keysUnder(committee, 'internal'), [{ msg: word, aggNonce, partials }]);
    expect(schnorr.verify(signature!, word, committee.internalKey)).toBe(true);
    // The contract takes a batch's final signatures by the output key alone, so the word is none of them.
    expect(schnorr.verify(signature!, word, committee.outputKey)).toBe(false);
    partials.forEach((partial, memberIndex) => {
      expect(isValidPartial(committee, 'internal', word, aggNonce, nonces, memberIndex, partial)).toBe(true);
      expect(isValidPartial(committee, 'output', word, aggNonce, nonces, memberIndex, partial)).toBe(false);
    });
    // Added up the way a batch's signatures are, the word's parts make no signature of the output key.
    expect(() => combineMessages(keysUnder(committee, 'output'), [{ msg: word, aggNonce, partials }])).toThrow('Aggregate signature does not verify');
  });

  it('is the output key for every other message, which then fails under the internal key', () => {
    const { ordered, committee, word: msg } = committeeAndWord();
    const { nonces, aggNonce, partials } = manualRound(ordered, committee, 'epoch-7/onchain/0/1/0', msg, 'output');
    const [signature] = combineMessages(keysUnder(committee, 'output'), [{ msg, aggNonce, partials }]);
    expect(schnorr.verify(signature!, msg, committee.outputKey)).toBe(true);
    expect(schnorr.verify(signature!, msg, committee.internalKey)).toBe(false);
    partials.forEach((partial, memberIndex) => {
      expect(isValidPartial(committee, 'output', msg, aggNonce, nonces, memberIndex, partial)).toBe(true);
      expect(isValidPartial(committee, 'internal', msg, aggNonce, nonces, memberIndex, partial)).toBe(false);
    });
    expect(() => combineMessages(keysUnder(committee, 'internal'), [{ msg, aggNonce, partials }])).toThrow('Aggregate signature does not verify');
  });

  it('names the two keys of a committee apart', () => {
    const { committee } = committeeAndWord();
    expect(bytesToHex(keysUnder(committee, 'output').key)).toBe(bytesToHex(committee.outputKey));
    expect(keysUnder(committee, 'output').tweaks.map(bytesToHex)).toEqual([bytesToHex(committee.tweak)]);
    expect(bytesToHex(keysUnder(committee, 'internal').key)).toBe(bytesToHex(committee.internalKey));
    expect(keysUnder(committee, 'internal').tweaks).toEqual([]);
    expect(bytesToHex(committee.internalKey)).not.toBe(bytesToHex(committee.outputKey));
  });

  it('must be named: a session that names neither key signs nothing and costs no nonce', () => {
    const { ordered, committee, word } = committeeAndWord();
    const id = 'epoch-7/word/1';
    const aggNonce = musig2.nonceAggregate(ordered.map((s) => s.createNonce(id)));
    expect(() => ordered[0]!.sign({ id, committee, msg: word, under: 'neither' as SigningKey }, aggNonce)).toThrow(/the output key or the internal key/);
    expect(ordered[0]!.hasNonce(id)).toBe(true);
  });

  it('is one key for all the sessions a member signs together, or none is signed and no nonce is taken', async () => {
    const { ordered, committee, word } = committeeAndWord();
    const sessions = [
      { id: 'epoch-7/mixed/0', committee, msg: word, under: 'output' as const },
      { id: 'epoch-7/mixed/1', committee, msg: word, under: 'internal' as const },
    ];
    const aggNonces = sessions.map((session) => musig2.nonceAggregate(ordered.map((s) => s.createNonce(session.id))));
    await expect(ordered[0]!.signMany(sessions, aggNonces)).rejects.toThrow('must sign under one key');
    expect(sessions.every((session) => ordered[0]!.hasNonce(session.id))).toBe(true);
  });
});
