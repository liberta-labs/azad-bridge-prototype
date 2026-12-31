import { describe, expect, it } from 'vitest';
import { bytesToHex, concatBytes, hexToBytes } from '../../src/bytes.ts';
import { blockHash, doubleSha256, fromShown, headerMerkleRoot, merkleInclusion, toShown } from '../../src/bitcoinProof.ts';

// Block 100000 of Bitcoin's main chain, the same block the contract tests use.
const HEADER = hexToBytes(
  '0100000050120119172a610421a6c3011dd330d9df07b63616c2cc1f1cd00200000000006657a9252aacd5c0b2940996ecff952228c3067cc38d4885efb5a4ac4247e9f337221b4d4c86041b0f2b5710',
);
const HASH_SHOWN = '000000000003ba27aa200b1cecaad478d2b00432346c3f1f3986da1afd33e506';
const ROOT_SHOWN = 'f3e94742aca4b5ef85488dc37c06c3282295ffec960994b2c0d5ac2a25a95766';
const TXIDS_SHOWN = [
  '8c14f0db3df150123e6f3dbbf30f8b955a8249b62ac1d1ff16284aefa3d06d87',
  'fff2525b8931402dd09222c50775608f75787bd2b87e56995a7bdd30f79702c4',
  '6359f0868171b1d194cbee1af2f16ea598ae8fad666d9b012c8ed2b79a236ec4',
  'e9a66845e05d5abc0ad04ec80f774a7e585c6e8db975962d069a522137b80c1d',
];

/** Walks a proof up from a transaction the way the contract does. */
function rootFrom(txid: Uint8Array, index: number, proof: Uint8Array[]): Uint8Array {
  let node = txid;
  for (const sibling of proof) {
    node = doubleSha256((index & 1) === 0 ? concatBytes(node, sibling) : concatBytes(sibling, node));
    index >>= 1;
  }
  return node;
}

describe('Bitcoin inclusion proofs', () => {
  it('reads the hash and the Merkle root of a real header', () => {
    expect(toShown(blockHash(HEADER))).toBe(HASH_SHOWN);
    expect(toShown(headerMerkleRoot(HEADER))).toBe(ROOT_SHOWN);
    expect(bytesToHex(fromShown(HASH_SHOWN))).toBe(bytesToHex(blockHash(HEADER)));
    expect(() => blockHash(HEADER.subarray(1))).toThrow(/80 bytes/);
  });

  it('rebuilds the Merkle root of a real block and proves each of its transactions', () => {
    const txids = TXIDS_SHOWN.map(fromShown);
    for (let index = 0; index < txids.length; index++) {
      const { root, proof } = merkleInclusion(txids, index);
      expect(toShown(root)).toBe(ROOT_SHOWN);
      expect(proof).toHaveLength(2);
      expect(bytesToHex(rootFrom(txids[index]!, index, proof))).toBe(bytesToHex(root));
    }
  });

  it('pairs the last node of an odd level with itself', () => {
    const txids = TXIDS_SHOWN.slice(0, 3).map(fromShown);
    const { root, proof } = merkleInclusion(txids, 2);
    const left = doubleSha256(concatBytes(txids[0]!, txids[1]!));
    const right = doubleSha256(concatBytes(txids[2]!, txids[2]!));
    expect(bytesToHex(root)).toBe(bytesToHex(doubleSha256(concatBytes(left, right))));
    expect(bytesToHex(proof[0]!)).toBe(bytesToHex(txids[2]!));
    expect(bytesToHex(rootFrom(txids[2]!, 2, proof))).toBe(bytesToHex(root));
  });

  it('handles a block with one transaction, and refuses a position outside the block', () => {
    const only = fromShown(TXIDS_SHOWN[0]!);
    expect(merkleInclusion([only], 0)).toEqual({ root: only, proof: [] });
    expect(() => merkleInclusion([only], 1)).toThrow(/no transaction 1/);
    expect(() => merkleInclusion([], 0)).toThrow(/at least one/);
  });
});
