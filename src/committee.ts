// Committee key: the MuSig2 (BIP-327) aggregate of the member keys, tweaked for a
// Taproot key-path-only output (BIP-341, no script path, so no depositor refund).
import * as musig2 from '@scure/btc-signer/musig2.js';
import { p2tr } from '@scure/btc-signer';
import { tapTweak, taprootTweakPubkey } from '@scure/btc-signer/utils.js';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { equalBytes, numberToBytesBE } from './bytes.ts';

export type Committee = {
  /** Member keys (33-byte compressed), in BIP-327 sorted order. Seat order does not matter. A key two members hold is listed twice. */
  members: Uint8Array[];
  /** Untweaked MuSig2 aggregate key, x-only (32 bytes). The Taproot internal key. */
  internalKey: Uint8Array;
  /** BIP-341 tweak for a key-path-only output: hashTapTweak(internalKey). */
  tweak: Uint8Array;
  /** Tweaked x-only key that appears in the deposit output. Final signatures verify against it. */
  outputKey: Uint8Array;
};

/**
 * Builds the committee key from the member keys. Deterministic: any order of the same keys gives the same
 * result. Two members may hold one key, which then counts twice (BIP-327).
 */
export function buildCommittee(memberKeys: Uint8Array[]): Committee {
  if (memberKeys.length < 2) throw new Error('A committee needs at least 2 members');
  for (const k of memberKeys) {
    if (k.length !== 33) throw new Error('Committee member keys must be 33-byte compressed public keys');
  }
  const members = musig2.sortKeys(memberKeys);
  const internalKey = musig2.keyAggExport(musig2.keyAggregate(members));
  const tweak = numberToBytesBE(tapTweak(internalKey, new Uint8Array(0)), 32);
  const outputKey = musig2.keyAggExport(musig2.keyAggregate(members, [tweak], [true]));

  // Cross-check the MuSig2 tweak against the library's own Taproot tweak.
  const [expected] = taprootTweakPubkey(internalKey, new Uint8Array(0));
  if (!equalBytes(outputKey, expected)) throw new Error('MuSig2 tweaked key does not match the BIP-341 output key');

  return { members, internalKey, tweak, outputKey };
}

/** The deposit output: Taproot, key path only, locked to the committee key. */
export function depositOutput(committee: Committee, network: BTC_NETWORK): { script: Uint8Array; address: string } {
  const pay = p2tr(committee.internalKey, undefined, network);
  if (!equalBytes(pay.tweakedPubkey, committee.outputKey)) {
    throw new Error('Deposit output key does not match the committee output key');
  }
  return { script: pay.script, address: pay.address! };
}
