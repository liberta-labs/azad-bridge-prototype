import { describe, expect, it } from 'vitest';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { bytesToHex } from '../../src/bytes.ts';
import { CLAIM_HASH_MASK, claimHashOf, mine, puzzleHash, puzzleInput, seedFor, targetFor } from '../../src/miner.ts';

const SEED = keccak_256(utf8ToBytes('seed'));
const PAYOUT = '0x00000000000000000000000000000000000A11CE';
const MINER = '0x0000000000000000000000000000000000000B0B';
const BLOCK_HASH = keccak_256(utf8ToBytes('block'));
const SELECTION = '0x00000000000000000000000000000000005E1EC7';

describe('seed', () => {
  it('matches the contract: keccak256 of abi.encode(seedBlockHash, epoch, selection)', () => {
    // Produced with Foundry's cast, from the same inputs PuzzleLib.seed takes.
    expect(bytesToHex(seedFor(BLOCK_HASH, 7n, SELECTION))).toBe('0d781e15c215aea2cb12e685a6cac67ec12819879f3f10cbbc73e56b1d4103df');
  });

  it('changes with every input', () => {
    const base = bytesToHex(seedFor(BLOCK_HASH, 7n, SELECTION));
    expect(bytesToHex(seedFor(keccak_256(utf8ToBytes('other')), 7n, SELECTION))).not.toBe(base);
    expect(bytesToHex(seedFor(BLOCK_HASH, 8n, SELECTION))).not.toBe(base);
    expect(bytesToHex(seedFor(BLOCK_HASH, 7n, '0x00000000000000000000000000000000005E1EC8'))).not.toBe(base);
  });

  it('rejects malformed inputs', () => {
    expect(() => seedFor(new Uint8Array(31), 7n, SELECTION)).toThrow(/32 bytes/);
    expect(() => seedFor(BLOCK_HASH, 7n, '0x1234')).toThrow(/20-byte/);
    expect(() => seedFor(BLOCK_HASH, 1n << 64n, SELECTION)).toThrow(/64 bits/);
  });
});

describe('puzzle hash', () => {
  it('matches the contract: keccak256 of abi.encode(seed, epoch, payout, nonce)', () => {
    // Both values below were produced with Foundry's cast, from the same inputs PuzzleLib takes.
    expect(bytesToHex(puzzleInput(SEED, 7n, PAYOUT, 42n))).toBe(
      '66a80b61b29ec044d14c4c8c613e762ba1fb8eeb0c454d1ee00ed6dedaa5b5c5' +
        '0000000000000000000000000000000000000000000000000000000000000007' +
        '00000000000000000000000000000000000000000000000000000000000a11ce' +
        '000000000000000000000000000000000000000000000000000000000000002a',
    );
    expect(puzzleHash(SEED, 7n, PAYOUT, 42n)).toBe(0xe540c4c987e7ee7764f0c6a0f82f3127c112422982f003b907a457fd31e0a91fn);
  });

  it('changes with every input', () => {
    const base = puzzleHash(SEED, 7n, PAYOUT, 42n);
    expect(puzzleHash(keccak_256(utf8ToBytes('other')), 7n, PAYOUT, 42n)).not.toBe(base);
    expect(puzzleHash(SEED, 8n, PAYOUT, 42n)).not.toBe(base);
    expect(puzzleHash(SEED, 7n, MINER, 42n)).not.toBe(base);
    expect(puzzleHash(SEED, 7n, PAYOUT, 43n)).not.toBe(base);
  });

  it('rejects malformed inputs', () => {
    expect(() => puzzleInput(new Uint8Array(31), 7n, PAYOUT, 0n)).toThrow(/32 bytes/);
    expect(() => puzzleInput(SEED, 7n, '0x1234', 0n)).toThrow(/20-byte/);
    expect(() => puzzleInput(SEED, 1n << 64n, PAYOUT, 0n)).toThrow(/64 bits/);
  });
});

describe('claim hash', () => {
  it('matches the contract: keccak256 of abi.encode(epoch, nonce, payout, miner)', () => {
    // Produced with Foundry's cast, from the same inputs PuzzleLib.claimHash takes.
    expect(claimHashOf(7n, 42n, PAYOUT, MINER)).toBe('0x87d21a01a4d98ab26d40b861de6d1e96cfa633a57eef9d11c2d95a95c7d5ff58');
  });

  it('changes with every input, the miner included', () => {
    const base = claimHashOf(7n, 42n, PAYOUT, MINER);
    expect(claimHashOf(8n, 42n, PAYOUT, MINER)).not.toBe(base);
    expect(claimHashOf(7n, 43n, PAYOUT, MINER)).not.toBe(base);
    expect(claimHashOf(7n, 42n, MINER, MINER)).not.toBe(base);
    expect(claimHashOf(7n, 42n, PAYOUT, PAYOUT)).not.toBe(base);
  });

  it('is compared by its low 168 bits, which are what the contract keeps of it', () => {
    expect(CLAIM_HASH_MASK.toString(2)).toBe('1'.repeat(168));
    // Of the hash above, the last 42 hex digits.
    expect(BigInt(claimHashOf(7n, 42n, PAYOUT, MINER)) & CLAIM_HASH_MASK).toBe(0x61de6d1e96cfa633a57eef9d11c2d95a95c7d5ff58n);
  });

  it('rejects malformed inputs', () => {
    expect(() => claimHashOf(7n, 42n, '0x1234', MINER)).toThrow(/payout must be a 20-byte address/);
    expect(() => claimHashOf(7n, 42n, PAYOUT, '0x1234')).toThrow(/miner must be a 20-byte address/);
    expect(() => claimHashOf(1n << 64n, 42n, PAYOUT, MINER)).toThrow(/64 bits/);
    expect(() => claimHashOf(7n, 1n << 256n, PAYOUT, MINER)).toThrow(/256 bits/);
  });
});

describe('mining', () => {
  it('finds the first nonce whose hash is below the target', () => {
    const target = targetFor(500n);
    const solution = mine({ seed: SEED, epoch: 1n, payout: PAYOUT, target });
    expect(solution.hash).toBeLessThan(target);
    expect(puzzleHash(SEED, 1n, PAYOUT, solution.nonce)).toBe(solution.hash);
    for (let n = 0n; n < solution.nonce; n++) {
      expect(puzzleHash(SEED, 1n, PAYOUT, n)).toBeGreaterThanOrEqual(target);
    }
  });

  it('continues from a given nonce, so one miner can find several solutions', () => {
    const target = targetFor(200n);
    const first = mine({ seed: SEED, epoch: 1n, payout: PAYOUT, target });
    const second = mine({ seed: SEED, epoch: 1n, payout: PAYOUT, target, fromNonce: first.nonce + 1n });
    expect(second.nonce).toBeGreaterThan(first.nonce);
    expect(second.hash).not.toBe(first.hash);
  });

  it('gives up after maxTries instead of hanging', () => {
    expect(() => mine({ seed: SEED, epoch: 1n, payout: PAYOUT, target: 1n, maxTries: 1000 })).toThrow(/No solution/);
  });

  it('halves the target when the difficulty doubles', () => {
    expect(targetFor(1n)).toBe((1n << 256n) - 1n);
    expect(targetFor(2n)).toBe(((1n << 256n) - 1n) / 2n);
    expect(() => targetFor(0n)).toThrow(/at least 1/);
  });
});
