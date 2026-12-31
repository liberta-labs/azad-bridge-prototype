// Seat mining (SPEC.md rule 2 and sections 4 and 8): grind the puzzle for one payout address.
//
// The puzzle hash is keccak256 over four ABI-encoded 32-byte words: the epoch's seed, the
// epoch number, the payout address, and a nonce. This must match PuzzleLib.sol exactly. The
// payout address is the address the solution is mined for: the miner's own, or a pool's. The
// signing key is not part of the puzzle; the miner attaches one when it reveals.
//
// A miner first claims a solution with its claim hash, which names the epoch, the nonce, the
// payout address and the miner, and so shows nothing of the solution. It reveals the solution
// in a later block, from the address the claim names.
//
// The seed is made from the hash of the block mining for the epoch opened in. A miner reads
// that hash from the chain and computes the seed itself, so it can start the moment the block
// exists, before the contract has stored the seed.
import { keccak_256 } from '@noble/hashes/sha3.js';
import type { Hex } from 'viem';
import { bytesToHex, hexToBytes } from './bytes.ts';

export type Solution = { nonce: bigint; hash: bigint };

const MAX_UINT256 = (1n << 256n) - 1n;

/** The value a hash must be below at this difficulty. Matches DifficultyLib.target. */
export function targetFor(difficulty: bigint): bigint {
  if (difficulty < 1n) throw new Error('difficulty must be at least 1');
  return MAX_UINT256 / difficulty;
}

/**
 * An epoch's seed: keccak256 of abi.encode(bytes32 seedBlockHash, uint64 epoch, address selection).
 * Matches PuzzleLib.seed.
 */
export function seedFor(seedBlockHash: Uint8Array, epoch: bigint, selection: string): Uint8Array {
  if (seedBlockHash.length !== 32) throw new Error('block hash must be 32 bytes');
  const address = addressBytes(selection, 'selection');
  checkEpoch(epoch);
  const input = new Uint8Array(96);
  input.set(seedBlockHash, 0);
  writeUint256(input, 32, epoch);
  input.set(address, 64 + 12);
  return keccak_256(input);
}

/** The 128 bytes that get hashed: abi.encode(bytes32 seed, uint64 epoch, address payout, uint256 nonce). */
export function puzzleInput(seed: Uint8Array, epoch: bigint, payout: string, nonce: bigint): Uint8Array {
  if (seed.length !== 32) throw new Error('seed must be 32 bytes');
  const address = addressBytes(payout, 'payout');
  checkEpoch(epoch);
  checkNonce(nonce);
  const input = new Uint8Array(128);
  input.set(seed, 0);
  writeUint256(input, 32, epoch);
  input.set(address, 64 + 12);
  writeUint256(input, 96, nonce);
  return input;
}

export function puzzleHash(seed: Uint8Array, epoch: bigint, payout: string, nonce: bigint): bigint {
  return toBigInt(keccak_256(puzzleInput(seed, epoch, payout, nonce)));
}

/**
 * The hash `miner` claims a solution mined for `payout` with: keccak256 of
 * abi.encode(uint64 epoch, uint256 nonce, address payout, address miner). Matches
 * PuzzleLib.claimHash.
 */
export function claimHashOf(epoch: bigint, nonce: bigint, payout: string, miner: string): Hex {
  const payoutBytes = addressBytes(payout, 'payout');
  const minerBytes = addressBytes(miner, 'miner');
  checkEpoch(epoch);
  checkNonce(nonce);
  const input = new Uint8Array(128);
  writeUint256(input, 0, epoch);
  writeUint256(input, 32, nonce);
  input.set(payoutBytes, 64 + 12);
  input.set(minerBytes, 96 + 12);
  return `0x${bytesToHex(keccak_256(input))}`;
}

/**
 * The bits of a claim hash the contract keeps and compares, its low 168. A reveal names a claim of its
 * solution when the two hashes agree in these bits, whatever the other bits of the hash that was
 * posted. Matches Selection.CLAIM_HASH_MASK.
 */
export const CLAIM_HASH_MASK = (1n << 168n) - 1n;

/**
 * Tries nonces from `fromNonce` upward and returns the first whose hash is below the target.
 * Throws after `maxTries` so a difficulty that is far too high cannot hang the caller.
 */
export function mine(params: {
  seed: Uint8Array;
  epoch: bigint;
  payout: string;
  target: bigint;
  fromNonce?: bigint;
  maxTries?: number;
}): Solution {
  const from = params.fromNonce ?? 0n;
  const maxTries = params.maxTries ?? 50_000_000;
  const input = puzzleInput(params.seed, params.epoch, params.payout, from);
  for (let i = 0; i < maxTries; i++) {
    const nonce = from + BigInt(i);
    writeUint256(input, 96, nonce);
    const hash = toBigInt(keccak_256(input));
    if (hash < params.target) return { nonce, hash };
  }
  throw new Error(`No solution in ${maxTries} tries from nonce ${from}`);
}

/**
 * Tries `tries` nonces from `fromNonce` upward and stops at the first whose hash is below the
 * target. Returns the solution, if there is one, and the nonce to carry on from. A client
 * that also signs calls this in short turns, so mining never holds it past a deadline.
 */
export function grind(params: { seed: Uint8Array; epoch: bigint; payout: string; target: bigint; fromNonce: bigint; tries: number }): {
  solution?: Solution;
  next: bigint;
} {
  const input = puzzleInput(params.seed, params.epoch, params.payout, params.fromNonce);
  for (let i = 0; i < params.tries; i++) {
    const nonce = params.fromNonce + BigInt(i);
    writeUint256(input, 96, nonce);
    const hash = toBigInt(keccak_256(input));
    if (hash < params.target) return { solution: { nonce, hash }, next: nonce + 1n };
  }
  return { next: params.fromNonce + BigInt(params.tries) };
}

function addressBytes(address: string, name: string): Uint8Array {
  const bytes = hexToBytes(address.replace(/^0x/, ''));
  if (bytes.length !== 20) throw new Error(`${name} must be a 20-byte address`);
  return bytes;
}

function checkEpoch(epoch: bigint): void {
  if (epoch < 0n || epoch >= 1n << 64n) throw new Error('epoch must fit in 64 bits');
}

function checkNonce(nonce: bigint): void {
  if (nonce < 0n || nonce > MAX_UINT256) throw new Error('nonce must fit in 256 bits');
}

function writeUint256(out: Uint8Array, offset: number, value: bigint): void {
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

function toBigInt(bytes: Uint8Array): bigint {
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}
