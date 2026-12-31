import { describe, expect, it } from 'vitest';
import { p2tr } from '@scure/btc-signer';
import { bytesToHex } from '../../src/bytes.ts';
import { buildCommittee, depositOutput } from '../../src/committee.ts';
import { REGTEST } from '../../src/config.ts';
import { makeSigners } from './fixtures.ts';

const keys = makeSigners(5).map((s) => s.publicKey);

describe('committee key', () => {
  it('does not depend on the order of member keys', () => {
    const a = buildCommittee(keys);
    const b = buildCommittee([...keys].reverse());
    const c = buildCommittee([keys[2]!, keys[0]!, keys[4]!, keys[1]!, keys[3]!]);
    for (const other of [b, c]) {
      expect(bytesToHex(other.outputKey)).toBe(bytesToHex(a.outputKey));
      expect(depositOutput(other, REGTEST).address).toBe(depositOutput(a, REGTEST).address);
    }
  });

  it('puts the tweaked MuSig2 key in a key-path-only Taproot output', () => {
    const committee = buildCommittee(keys);
    const pay = p2tr(committee.internalKey, undefined, REGTEST);
    expect(bytesToHex(pay.tweakedPubkey)).toBe(bytesToHex(committee.outputKey));
    expect(depositOutput(committee, REGTEST).address).toMatch(/^bcrt1p/);
  });

  it('changes when any member changes', () => {
    const swapped = [...keys.slice(0, 4), makeSigners(1, 'other')[0]!.publicKey];
    expect(bytesToHex(buildCommittee(swapped).outputKey)).not.toBe(bytesToHex(buildCommittee(keys).outputKey));
  });

  it('counts a key that two members hold twice, in whatever order the keys come', () => {
    const twice = buildCommittee([...keys, keys[0]!]);
    expect(twice.members).toHaveLength(6);
    expect(twice.members.filter((member) => bytesToHex(member) === bytesToHex(keys[0]!))).toHaveLength(2);
    expect(bytesToHex(buildCommittee([keys[0]!, ...[...keys].reverse()]).outputKey)).toBe(bytesToHex(twice.outputKey));
    // It is another committee than the one that holds each key once, and than one that holds another key twice.
    expect(bytesToHex(twice.outputKey)).not.toBe(bytesToHex(buildCommittee(keys).outputKey));
    expect(bytesToHex(twice.outputKey)).not.toBe(bytesToHex(buildCommittee([...keys, keys[1]!]).outputKey));
  });

  it('takes one key held by every member', () => {
    const alone = buildCommittee([keys[0]!, keys[0]!, keys[0]!]);
    expect(alone.members).toHaveLength(3);
    expect(depositOutput(alone, REGTEST).address).toMatch(/^bcrt1p/);
  });

  it('rejects committees smaller than 2', () => {
    expect(() => buildCommittee([keys[0]!])).toThrow(/at least 2/);
  });

  it('works at 20 members', () => {
    expect(buildCommittee(makeSigners(20).map((s) => s.publicKey)).members).toHaveLength(20);
  });
});
