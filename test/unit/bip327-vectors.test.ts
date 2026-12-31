// Checks the MuSig2 library we depend on (@scure/btc-signer/musig2.js) against the
// official BIP-327 test vectors from github.com/bitcoin/bips (bip-0327/vectors).
// SPEC.md section 5.4 requires an existing BIP-327 library; this test is how we trust it.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as musig2 from '@scure/btc-signer/musig2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { keyAggProductHints, sortedKeyOrder } from '../../src/hints.ts';

type Json = any;

const vectors = (name: string): Json =>
  JSON.parse(readFileSync(new URL(`../vectors/bip327/${name}.json`, import.meta.url), 'utf8'));

const h = (s: string): Uint8Array => hexToBytes(s);
const opt = (s: string | null | undefined): Uint8Array | undefined =>
  s === null || s === undefined ? undefined : hexToBytes(s);
const hex = (b: Uint8Array): string => bytesToHex(b).toUpperCase();
const pick = (all: string[], idx: number[]): Uint8Array[] => idx.map((i) => h(all[i]!));

/** A rejection is either a thrown error or a `false` verification result. */
const rejects = (fn: () => unknown): boolean => {
  try {
    return fn() === false;
  } catch {
    return true;
  }
};

describe('BIP-327 key sort', () => {
  const v = vectors('key_sort_vectors');
  it('sorts keys lexicographically', () => {
    expect(musig2.sortKeys(v.pubkeys.map(h)).map(hex)).toEqual(v.sorted_pubkeys);
  });
  it('keeps both copies of the key its list holds twice, here and in the order the contract takes', () => {
    expect(new Set(v.sorted_pubkeys).size).toBe(v.sorted_pubkeys.length - 1);
    const keys: Uint8Array[] = v.pubkeys.map(h);
    expect(sortedKeyOrder(keys).map((i) => hex(keys[i]!))).toEqual(v.sorted_pubkeys);
  });
});

describe('BIP-327 key aggregation', () => {
  const v = vectors('key_agg_vectors');
  it.each<[string, Json]>(v.valid_test_cases.map((c: Json, i: number): [string, Json] => [String(i), c]))('valid case %s', (_i, c: Json) => {
    expect(hex(musig2.keyAggExport(musig2.keyAggregate(pick(v.pubkeys, c.key_indices))))).toBe(c.expected);
  });
  it.each<[string, Json]>(v.valid_test_cases.map((c: Json, i: number): [string, Json] => [String(i), c]))('valid case %s, by the products the contract takes', (_i, c: Json) => {
    expect(hex(keyAggProductHints(pick(v.pubkeys, c.key_indices)).internalKey)).toBe(c.expected);
  });
  it('covers a list of one key three times, and one of two keys twice each', () => {
    const repeated = v.valid_test_cases.map((c: Json): number[] => c.key_indices).filter((held: number[]) => new Set(held).size < held.length);
    expect(repeated).toEqual([
      [0, 0, 0],
      [0, 0, 1, 1],
    ]);
  });
  it.each<[string, Json]>(v.error_test_cases.map((c: Json): [string, Json] => [c.comment, c]))('rejects: %s', (_name, c: Json) => {
    expect(() =>
      musig2.keyAggregate(pick(v.pubkeys, c.key_indices), pick(v.tweaks, c.tweak_indices), c.is_xonly),
    ).toThrow();
  });
});

describe('BIP-327 nonce generation', () => {
  const v = vectors('nonce_gen_vectors');
  it.each<[string, Json]>(v.test_cases.map((c: Json, i: number): [string, Json] => [String(i), c]))('case %s', (_i, c: Json) => {
    const n = musig2.nonceGen(h(c.pk), opt(c.sk), opt(c.aggpk), opt(c.msg), opt(c.extra_in), h(c.rand_));
    expect(hex(n.secret)).toBe(c.expected_secnonce);
    expect(hex(n.public)).toBe(c.expected_pubnonce);
  });
});

describe('BIP-327 nonce aggregation', () => {
  const v = vectors('nonce_agg_vectors');
  it.each<[string, Json]>(v.valid_test_cases.map((c: Json, i: number): [string, Json] => [String(i), c]))('valid case %s', (_i, c: Json) => {
    expect(hex(musig2.nonceAggregate(pick(v.pnonces, c.pnonce_indices)))).toBe(c.expected);
  });
  it.each<[string, Json]>(v.error_test_cases.map((c: Json): [string, Json] => [c.comment, c]))('rejects: %s', (_name, c: Json) => {
    expect(() => musig2.nonceAggregate(pick(v.pnonces, c.pnonce_indices))).toThrow();
  });
});

describe('BIP-327 partial sign and verify', () => {
  const v = vectors('sign_verify_vectors');
  const sk = h(v.sk);

  it.each<[string, Json]>(v.valid_test_cases.map((c: Json, i: number): [string, Json] => [String(i), c]))('valid case %s', (_i, c: Json) => {
    const keys = pick(v.pubkeys, c.key_indices);
    const pnonces = pick(v.pnonces, c.nonce_indices);
    const aggnonce = h(v.aggnonces[c.aggnonce_index]);
    expect(hex(musig2.nonceAggregate(pnonces))).toBe(hex(aggnonce));
    const msg = h(v.msgs[c.msg_index]);
    // sign() zeroes the nonce buffer it is given, so pass a fresh copy.
    const psig = new musig2.Session(aggnonce, keys, msg).sign(h(v.secnonces[0]), sk);
    expect(hex(psig)).toBe(c.expected);
    expect(new musig2.Session(aggnonce, keys, msg).partialSigVerify(psig, pnonces, c.signer_index)).toBe(true);
  });

  it.each<[string, Json]>(v.sign_error_test_cases.map((c: Json): [string, Json] => [c.comment.slice(0, 70), c]))('sign rejects: %s', (_n, c: Json) => {
    const secnonce = h(v.secnonces[c.secnonce_index ?? 0]);
    expect(() =>
      new musig2.Session(h(v.aggnonces[c.aggnonce_index]), pick(v.pubkeys, c.key_indices), h(v.msgs[c.msg_index])).sign(
        secnonce,
        sk,
      ),
    ).toThrow();
  });

  it.each<[string, Json]>(v.verify_fail_test_cases.map((c: Json): [string, Json] => [c.comment, c]))('verify rejects: %s', (_n, c: Json) => {
    const pnonces = pick(v.pnonces, c.nonce_indices);
    expect(
      rejects(() => {
        const session = new musig2.Session(
          musig2.nonceAggregate(pnonces),
          pick(v.pubkeys, c.key_indices),
          h(v.msgs[c.msg_index]),
        );
        return session.partialSigVerify(h(c.sig), pnonces, c.signer_index);
      }),
    ).toBe(true);
  });

  it.each<[string, Json]>(v.verify_error_test_cases.map((c: Json): [string, Json] => [c.comment, c]))('verify errors: %s', (_n, c: Json) => {
    const pnonces = pick(v.pnonces, c.nonce_indices);
    expect(
      rejects(() => {
        const session = new musig2.Session(
          musig2.nonceAggregate(pnonces),
          pick(v.pubkeys, c.key_indices),
          h(v.msgs[c.msg_index]),
        );
        return session.partialSigVerify(h(c.sig), pnonces, c.signer_index);
      }),
    ).toBe(true);
  });
});

describe('BIP-327 tweaks', () => {
  const v = vectors('tweak_vectors');
  const sk = h(v.sk);
  it.each<[string, Json]>(v.valid_test_cases.map((c: Json): [string, Json] => [c.comment, c]))('valid: %s', (_n, c: Json) => {
    const keys = pick(v.pubkeys, c.key_indices);
    const pnonces = pick(v.pnonces, c.nonce_indices);
    const tweaks = pick(v.tweaks, c.tweak_indices);
    const session = () => new musig2.Session(h(v.aggnonce), keys, h(v.msg), tweaks, c.is_xonly);
    const psig = session().sign(h(v.secnonce), sk);
    expect(hex(psig)).toBe(c.expected);
    expect(session().partialSigVerify(psig, pnonces, c.signer_index)).toBe(true);
  });
  it.each<[string, Json]>(v.error_test_cases.map((c: Json): [string, Json] => [c.comment, c]))('rejects: %s', (_n, c: Json) => {
    expect(() =>
      new musig2.Session(
        h(v.aggnonce),
        pick(v.pubkeys, c.key_indices),
        h(v.msg),
        pick(v.tweaks, c.tweak_indices),
        c.is_xonly,
      ).sign(h(v.secnonce), sk),
    ).toThrow();
  });
});

describe('BIP-327 deterministic signing', () => {
  const v = vectors('det_sign_vectors');
  const sk = h(v.sk);
  it.each<[string, Json]>(v.valid_test_cases.map((c: Json, i: number): [string, Json] => [String(i), c]))('valid case %s', (_i, c: Json) => {
    const out = musig2.deterministicSign(
      sk,
      h(c.aggothernonce),
      pick(v.pubkeys, c.key_indices),
      h(v.msgs[c.msg_index]),
      c.tweaks.map(h),
      c.is_xonly,
      opt(c.rand),
    );
    expect([hex(out.publicNonce), hex(out.partialSig)]).toEqual(c.expected);
  });
  it.each<[string, Json]>(v.error_test_cases.map((c: Json): [string, Json] => [c.comment, c]))('rejects: %s', (_n, c: Json) => {
    expect(() =>
      musig2.deterministicSign(
        sk,
        h(c.aggothernonce),
        pick(v.pubkeys, c.key_indices),
        h(v.msgs[c.msg_index]),
        c.tweaks.map(h),
        c.is_xonly,
        opt(c.rand),
      ),
    ).toThrow();
  });
});

describe('BIP-327 signature aggregation', () => {
  const v = vectors('sig_agg_vectors');
  it.each<[string, Json]>(v.valid_test_cases.map((c: Json, i: number): [string, Json] => [String(i), c]))('valid case %s', (_i, c: Json) => {
    const session = new musig2.Session(
      h(c.aggnonce),
      pick(v.pubkeys, c.key_indices),
      h(v.msg),
      pick(v.tweaks, c.tweak_indices),
      c.is_xonly,
    );
    expect(hex(session.partialSigAgg(pick(v.psigs, c.psig_indices)))).toBe(c.expected);
  });
  it.each<[string, Json]>(v.error_test_cases.map((c: Json): [string, Json] => [c.comment, c]))('rejects: %s', (_n, c: Json) => {
    expect(() =>
      new musig2.Session(
        h(c.aggnonce),
        pick(v.pubkeys, c.key_indices),
        h(v.msg),
        pick(v.tweaks, c.tweak_indices),
        c.is_xonly,
      ).partialSigAgg(pick(v.psigs, c.psig_indices)),
    ).toThrow();
  });
});
