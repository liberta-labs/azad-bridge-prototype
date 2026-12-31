import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import * as musig2 from '@scure/btc-signer/musig2.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '../../src/bytes.ts';
import { buildCommittee } from '../../src/committee.ts';
import { MusigPool } from '../../src/musigPool.ts';
import { keysUnder, type SigningKey } from '../../src/musigWork.ts';
import type { Signer } from '../../src/signer.ts';
import { makeSigners } from './fixtures.ts';

// Two threads and runs of two messages, so a batch of a few messages is already split.
const threads = new MusigPool({ threads: 2, minRun: 2 });
const here = new MusigPool({ threads: 1 });
afterAll(() => threads.close());

/** A committee with a nonce from every member for each of `count` random messages, which it signs under the key `under` names. */
function batch(n: number, count: number, under: SigningKey = 'output') {
  const signers = makeSigners(n);
  const committee = buildCommittee(signers.map((s) => s.publicKey));
  const ordered = committee.members.map((member) => signers.find((s) => bytesToHex(s.publicKey) === bytesToHex(member))!);
  const messages = Array.from({ length: count }, () => Uint8Array.from(randomBytes(32)));
  const id = (j: number): string => `batch/${j}`;
  const publicNonces = messages.map((_, j) => ordered.map((s) => s.createNonce(id(j))));
  const aggNonces = publicNonces.map((list) => musig2.nonceAggregate(list));
  const sessions = messages.map((msg, j) => ({ id: id(j), committee, msg, under }));
  return { ordered, committee, keys: keysUnder(committee, under), messages, publicNonces, aggNonces, sessions };
}

/** Every member's partial signatures, by member in the committee's order, then by message. */
async function signAll(ordered: Signer[], b: ReturnType<typeof batch>, pool: MusigPool): Promise<Uint8Array[][]> {
  const byMember: Uint8Array[][] = [];
  for (const s of ordered) byMember.push(await s.signMany(b.sessions, b.aggNonces, pool));
  return byMember;
}

describe('MuSig2 pool', () => {
  it('signs, checks and combines a batch split over threads, each message in its place', async () => {
    const b = batch(5, 9);
    const byMember = await signAll(b.ordered, b, threads);
    const checks = b.messages.map((msg, j) => ({ msg, publicNonces: b.publicNonces[j]!, partials: byMember.map((row) => row[j]!) }));
    const verdicts = await threads.check(b.keys, checks);
    expect(verdicts).toEqual(b.messages.map(() => b.ordered.map(() => true)));
    expect(await here.check(b.keys, checks)).toEqual(verdicts);

    const signatures = await threads.combine(
      b.keys,
      b.messages.map((msg, j) => ({ msg, aggNonce: b.aggNonces[j]!, partials: byMember.map((row) => row[j]!) })),
    );
    for (const [j, signature] of signatures.entries()) {
      expect(schnorr.verify(signature, b.messages[j]!, b.committee.outputKey)).toBe(true);
    }
  }, 60_000);

  it('signs, checks and combines under the internal key on its threads as in the calling thread, and under no other', async () => {
    const b = batch(3, 6, 'internal');
    const byMember = await signAll(b.ordered, b, threads);
    const checks = b.messages.map((msg, j) => ({ msg, publicNonces: b.publicNonces[j]!, partials: byMember.map((row) => row[j]!) }));
    const combines = b.messages.map((msg, j) => ({ msg, aggNonce: b.aggNonces[j]!, partials: byMember.map((row) => row[j]!) }));
    const passes = b.messages.map(() => b.ordered.map(() => true));
    expect(await threads.check(b.keys, checks)).toEqual(passes);
    expect(await here.check(b.keys, checks)).toEqual(passes);
    for (const pool of [threads, here]) {
      const signatures = await pool.combine(b.keys, combines);
      for (const [j, signature] of signatures.entries()) {
        expect(schnorr.verify(signature, b.messages[j]!, b.committee.internalKey)).toBe(true);
        expect(schnorr.verify(signature, b.messages[j]!, b.committee.outputKey)).toBe(false);
      }
    }
    // What was signed under the internal key is nothing under the output key, on a thread or off one.
    const underOutput = keysUnder(b.committee, 'output');
    const fails = b.messages.map(() => b.ordered.map(() => false));
    expect(await threads.check(underOutput, checks)).toEqual(fails);
    expect(await here.check(underOutput, checks)).toEqual(fails);
    await expect(threads.combine(underOutput, combines)).rejects.toThrow('Aggregate signature does not verify');
  }, 60_000);

  it('finds a bad partial signature in whichever thread checks its message', async () => {
    const b = batch(4, 8);
    const byMember = await signAll(b.ordered, b, threads);
    byMember[2]![6]![31]! ^= 1;
    const verdicts = await threads.check(
      b.keys,
      b.messages.map((msg, j) => ({ msg, publicNonces: b.publicNonces[j]!, partials: byMember.map((row) => row[j]!) })),
    );
    const failing = verdicts.flatMap((row, j) => row.flatMap((ok, i) => (ok ? [] : [[j, i]])));
    expect(failing).toEqual([[6, 2]]);
    // A missing partial signature fails too.
    const [gap] = await here.check(b.keys, [{ msg: b.messages[0]!, publicNonces: b.publicNonces[0]!, partials: [undefined, ...byMember.slice(1).map((row) => row[0]!)] }]);
    expect(gap).toEqual([false, true, true, true]);
    await expect(
      threads.combine(
        b.keys,
        b.messages.map((msg, j) => ({ msg, aggNonce: b.aggNonces[j]!, partials: byMember.map((row) => row[j]!) })),
      ),
    ).rejects.toThrow('Aggregate signature does not verify');
  }, 60_000);

  it('takes every nonce of a batch before signing, so none signs twice', async () => {
    const b = batch(3, 6);
    const signer = b.ordered[0]!;
    await signer.signMany(b.sessions, b.aggNonces, threads);
    expect(b.sessions.some((session) => signer.hasNonce(session.id))).toBe(false);
    await expect(signer.signMany(b.sessions, b.aggNonces, threads)).rejects.toThrow('No unused nonce');
    // The other key of the committee gets nothing from a nonce that has signed either.
    await expect(
      signer.signMany(
        b.sessions.map((session) => ({ ...session, under: 'internal' as const })),
        b.aggNonces,
        threads,
      ),
    ).rejects.toThrow('No unused nonce');

    // A batch with one session that has no nonce is refused whole, and takes no nonce.
    const other = b.ordered[1]!;
    const withStranger = [...b.sessions, { ...b.sessions[0]!, id: 'batch/never' }];
    await expect(other.signMany(withStranger, [...b.aggNonces, b.aggNonces[0]!], threads)).rejects.toThrow('No unused nonce for session batch/never');
    expect(b.sessions.every((session) => other.hasNonce(session.id))).toBe(true);
    await expect(other.signMany([b.sessions[0]!, b.sessions[0]!], [b.aggNonces[0]!, b.aggNonces[0]!], threads)).rejects.toThrow('appears twice');
    expect(other.hasNonce(b.sessions[0]!.id)).toBe(true);
  }, 60_000);

  it('refuses work once closed', async () => {
    const pool = new MusigPool({ threads: 2, minRun: 1 });
    await pool.close();
    const b = batch(2, 2);
    await expect(pool.check(b.keys, b.messages.map((msg, j) => ({ msg, publicNonces: b.publicNonces[j]!, partials: [] })))).rejects.toThrow('closed');
  });
});
