// Small byte helpers shared by the clients.
export { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
export { equalBytes, numberToBytesBE } from '@noble/curves/utils.js';

/** Lexicographic comparison of two byte strings. */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = a[i]! - b[i]!;
    if (d !== 0) return d;
  }
  return a.length - b.length;
}
