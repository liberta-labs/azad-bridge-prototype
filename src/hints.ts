// Values the on-chain signature checks ask their caller to supply.
//
// The contracts confirm a point multiplication far more cheaply than they can compute
// one, so whoever calls them sends the products along. Everything here is public data
// computed from public keys and signatures. A wrong value is rejected on-chain, so
// nothing in this file is trusted.
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE } from '@noble/curves/utils.js';
import { compareBytes, concatBytes, equalBytes, numberToBytesBE } from './bytes.ts';

const Point = secp256k1.Point;
const ORDER = Point.Fn.ORDER;

/** A public nonce is two compressed points. */
export const NONCE_SIZE = 66;
/** A partial signature is one scalar. */
export const PARTIAL_SIG_SIZE = 32;
/** A final signature as the contract takes it: message, r, s, and the y coordinate of R. */
export const FINAL_ITEM_SIZE = 128;

export type KeyAggHints = {
  /** The member keys back to back, 33 bytes each, in the order given. */
  keys: Uint8Array;
  /** x and y of each key times its BIP-327 coefficient, then x and y of the tweak times G. */
  hints: bigint[];
  /** x-only aggregate before the tweak. */
  internalKey: Uint8Array;
  /** x-only aggregate after the Taproot tweak. Final signatures verify against it. */
  outputKey: Uint8Array;
};

/** The BIP-327 coefficient of each key in the list, in list order. */
export function keyAggCoefficients(keys: Uint8Array[]): bigint[] {
  if (keys.length === 0) throw new Error('Key list is empty');
  const listHash = schnorr.utils.taggedHash('KeyAgg list', concatBytes(...keys));
  const second = keys.find((k) => !equalBytes(k, keys[0]!));
  return keys.map((k) =>
    second !== undefined && equalBytes(k, second)
      ? 1n
      : bytesToNumberBE(schnorr.utils.taggedHash('KeyAgg coefficient', listHash, k)) % ORDER,
  );
}

/**
 * The hints `aggregateInternal` takes: each key times its coefficient. Keys are used
 * in the order given; the ceremony contract wants them in BIP-327 sorted order.
 */
export function keyAggProductHints(keys: Uint8Array[]): { hints: bigint[]; internalKey: Uint8Array; oddY: boolean } {
  const coefficients = keyAggCoefficients(keys);
  const hints: bigint[] = [];
  let sum = Point.ZERO;
  keys.forEach((key, i) => {
    const product = Point.fromBytes(key).multiply(coefficients[i]!);
    const { x, y } = product.toAffine();
    hints.push(x, y);
    sum = sum.add(product);
  });
  if (sum.equals(Point.ZERO)) throw new Error('Aggregate key is the point at infinity');
  const { x, y } = sum.toAffine();
  return { hints, internalKey: numberToBytesBE(x, 32), oddY: (y & 1n) === 1n };
}

/** x and y of `tweak` times the generator. */
export function tweakHint(tweak: bigint): [bigint, bigint] {
  if (tweak <= 0n || tweak >= ORDER) throw new Error('Tweak is out of range');
  const { x, y } = Point.BASE.multiply(tweak).toAffine();
  return [x, y];
}

/** Everything `aggregateKey` takes for a committee with a key-path-only Taproot output. */
export function keyAggHints(keys: Uint8Array[]): KeyAggHints {
  const { hints, internalKey } = keyAggProductHints(keys);
  const tweak = bytesToNumberBE(schnorr.utils.taggedHash('TapTweak', internalKey));
  const tweakPoint = tweakHint(tweak);
  // An x-only tweak is applied to the aggregate with an even y, which is what lift_x returns.
  const output = schnorr.utils.lift_x(bytesToNumberBE(internalKey)).add(Point.BASE.multiply(tweak));
  return {
    keys: concatBytes(...keys),
    hints: [...hints, ...tweakPoint],
    internalKey,
    outputKey: numberToBytesBE(output.toAffine().x, 32),
  };
}

/**
 * BIP-327 KeySort: the keys in lexicographic order. Returns the original positions in that order, where
 * equal keys keep the order they came in.
 */
export function sortedKeyOrder(keys: Uint8Array[]): number[] {
  return keys.map((_, i) => i).sort((a, b) => compareBytes(keys[a]!, keys[b]!));
}

/** The y coordinate of the point a compressed key names, which a check-in hands in with the key. */
export function keyY(key: Uint8Array): bigint {
  return Point.fromBytes(key).toAffine().y;
}

/**
 * An epoch's final signatures as the contract takes them: one item per message, in increasing
 * order of message. The contract does not know which request a signature is for, so it takes
 * one order only, and nobody can post the same signatures rearranged or one of them twice.
 */
export function finalSignatureItems(messages: Uint8Array[], signatures: Uint8Array[]): Uint8Array {
  if (messages.length !== signatures.length) throw new Error('There must be one signature per message');
  const items = messages.map((msg, j) => finalSignatureItem(msg, signatures[j]!));
  return concatBytes(...items.sort((a, b) => compareBytes(a.subarray(0, 32), b.subarray(0, 32))));
}

/** One final signature in the form the contract verifies: message, r, s, and the even y of R. */
export function finalSignatureItem(msg: Uint8Array, signature: Uint8Array): Uint8Array {
  if (msg.length !== 32) throw new Error('Messages are 32 bytes');
  if (signature.length !== 64) throw new Error('Signatures are 64 bytes');
  const r = signature.subarray(0, 32);
  const y = schnorr.utils.lift_x(bytesToNumberBE(r)).toAffine().y;
  return concatBytes(msg, signature, numberToBytesBE(y, 32));
}
