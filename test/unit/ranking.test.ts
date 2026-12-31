// The independent check of a mined ranking (src/ranking.ts), over claims and reveals made up as the
// contract's event log holds them. A solution's puzzle hash is its nonce here, so each made-up reveal
// has the hash its case needs, and nothing is mined.
import { numberToHex, type Address } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { claimHashOf, seedFor, targetFor } from '../../src/miner.ts';
import { verifyRanking } from '../../src/ranking.ts';
import { wordOf, type ClaimRecord, type EpochShifts, type RankedReveal, type SelectionClient } from '../../src/selection.ts';
import { address, expired, SELECTION, word } from './chain-stand-in.ts';

vi.mock('../../src/miner.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/miner.ts')>()),
  puzzleHash: (_seed: Uint8Array, _epoch: bigint, _payout: string, nonce: bigint): bigint => nonce,
}));

const EPOCH = 7n;
const SEED_BLOCK = 600n;
const PLACES = 3;
/** Signers at a difficulty of 2^16, and operators at 2^8: a hash under the signers' target starts with 16 zero bits. */
const SHIFTS: EpochShifts = { difficulty: 1n << 16n, signerShift: 16, operatorShift: 8 };
const OPERATOR_DIFFICULTY = 1n << 8n;
const TARGET = targetFor(SHIFTS.difficulty);
const BLOCK_HASH = hexToBytes(word('ab').slice(2));
const [ALICE, BOB, CAROL, DAN, ERIN] = ['a1', 'b2', 'c3', 'd4', 'e5'].map(address) as [Address, Address, Address, Address, Address];

/** A hash under the signers' target whose prefix is `prefix`, with `rest` in the bits below those the prefix keeps. */
const under = (prefix: bigint, rest = 0n): bigint => (prefix << 201n) | rest;

/** A reveal of the solution with puzzle hash `hash`, which `miner` mined for its own address. */
const reveal = (miner: Address, hash: bigint, claimNumber: bigint, blockNumber: bigint): RankedReveal => ({
  solutionHash: numberToHex(hash, { size: 32 }),
  miner,
  keyRoot: word('ee'),
  claimNumber,
  payout: miner,
  nonce: hash,
  blockNumber,
});

/** The claim a reveal names, made in block `blockNumber`. */
const claimOf = (of: RankedReveal, blockNumber: bigint): ClaimRecord => ({
  claimHash: claimHashOf(EPOCH, of.nonce, of.payout, of.miner),
  number: of.claimNumber,
  blockNumber,
});

type MadeUpLog = { claims: ClaimRecord[]; reveals: RankedReveal[]; operatorReveals?: RankedReveal[] };

/**
 * A selection client over a made-up event log of a finalized epoch. `kept` is the ranking the contract
 * holds, and with none the contract's storage for the epoch has gone to a later one.
 */
function selectionOver(log: MadeUpLog, kept?: RankedReveal[]): SelectionClient {
  const stored =
    <T>(value: T) =>
    async (): Promise<T> => {
      if (!kept) throw expired('epochInfo', EPOCH);
      return value;
    };
  return {
    selection: SELECTION,
    minedEpoch: async () => ({
      seedBlock: SEED_BLOCK,
      seed: `0x${bytesToHex(seedFor(BLOCK_HASH, EPOCH, SELECTION))}`,
      difficulty: SHIFTS.difficulty,
      operatorDifficulty: OPERATOR_DIFFICULTY,
      seats: 2,
      standbys: 1,
      finalized: true,
    }),
    rankedPlaces: async () => PLACES,
    seedBlockRecords: async () => [{ seedBlock: SEED_BLOCK, namedInBlock: SEED_BLOCK }],
    blockHash: async () => BLOCK_HASH,
    claims: async () => log.claims,
    reveals: async () => log.reveals,
    operatorReveals: async () => log.operatorReveals ?? [],
    epochInfo: stored(SHIFTS),
    target: stored(TARGET),
    words: stored((kept ?? []).map((entry) => wordOf(EPOCH, SHIFTS, entry))),
  } as unknown as SelectionClient;
}

// Five reveals in the order they entered a ranking of three places. The second and the fourth are two
// solutions that share a prefix, and the fourth is under the earlier claim, so it takes the second's
// place. The fifth pushes the first out.
const first = reveal(ALICE, under(0x300n), 1n, 620n);
const second = reveal(BOB, under(0x100n, 1n), 3n, 630n);
const third = reveal(CAROL, under(0x200n), 4n, 640n);
const fourth = reveal(DAN, under(0x100n, 2n), 2n, 650n);
const fifth = reveal(ERIN, under(0x80n), 5n, 660n);
const LOG: MadeUpLog = {
  claims: [first, fourth, second, third, fifth].map((each) => claimOf(each, 610n)),
  reveals: [first, second, third, fourth, fifth],
};
const RANKING = [fifth, fourth, third];

describe('the check of a mined ranking', () => {
  it("replays the reveals by the contract's rule, where two solutions that share a prefix are one", async () => {
    const verified = await verifyRanking(selectionOver(LOG, RANKING), EPOCH);
    expect(verified.entries.map((entry) => entry.miner)).toEqual([ERIN, DAN, CAROL]);
    expect(verified.hashes).toEqual([under(0x80n), under(0x100n, 2n), under(0x200n)]);
    expect(verified.keyRoots).toEqual([word('ee'), word('ee'), word('ee')]);
    // By their whole hashes the second and the fourth would hold two places, which the contract's words refuse.
    await expect(verifyRanking(selectionOver(LOG, [fifth, second, fourth]), EPOCH)).rejects.toThrow(/differs from the recomputed one at place 1/);
  });

  it("gives the same ranking from the log alone, with the shifts of the opening's difficulties, once the contract has let go of the epoch", async () => {
    const verified = await verifyRanking(selectionOver(LOG), EPOCH);
    expect(verified.entries.map((entry) => entry.miner)).toEqual([ERIN, DAN, CAROL]);
  });

  it('takes a claim by the bits of its hash that the contract keeps', async () => {
    const posted = (changed: bigint): MadeUpLog => ({
      ...LOG,
      claims: LOG.claims.map((claim) => (claim.number === 2n ? { ...claim, claimHash: numberToHex(BigInt(claim.claimHash) ^ changed, { size: 32 }) } : claim)),
    });
    // The hash as it was posted differs from the miner's own in every one of its upper 88 bits.
    const upper = ((1n << 88n) - 1n) << 168n;
    const verified = await verifyRanking(selectionOver(posted(upper), RANKING), EPOCH);
    expect(verified.entries.map((entry) => entry.miner)).toEqual([ERIN, DAN, CAROL]);
    // The highest of the bits the contract keeps.
    await expect(verifyRanking(selectionOver(posted(1n << 167n), RANKING), EPOCH)).rejects.toThrow(/does not name a claim of its own/);
  });

  it('reads nothing of the operator list, where a solution that left it comes back under a later claim', async () => {
    // An operator's solution over the signers' target entered the list with no claim, was pushed
    // out, and entered it again under a claim made after that.
    const standing = { ...reveal(ERIN, TARGET + 5n, 0n, 625n), keyRoot: word('00') };
    const again = { ...standing, claimNumber: 6n, blockNumber: 670n };
    const log = { ...LOG, claims: [...LOG.claims, claimOf(again, 665n)], operatorReveals: [standing, again] };
    const verified = await verifyRanking(selectionOver(log, RANKING), EPOCH);
    expect(verified.entries.map((entry) => entry.miner)).toEqual([ERIN, DAN, CAROL]);
  });

  it('refuses a log the contract cannot have written', async () => {
    // The reveal under the later claim after the one under the earlier claim, which the contract refuses.
    const swapped = { ...LOG, reveals: [first, { ...fourth, blockNumber: 630n }, third, { ...second, blockNumber: 650n }, fifth] };
    await expect(verifyRanking(selectionOver(swapped), EPOCH)).rejects.toThrow(/which the contract refuses/);
    // A solution that a full ranking has no place for, which the contract passes over with no event.
    const late = reveal(ALICE, under(0x400n), 6n, 680n);
    const below = { claims: [...LOG.claims, claimOf(late, 610n)], reveals: [...LOG.reveals, late] };
    await expect(verifyRanking(selectionOver(below), EPOCH)).rejects.toThrow(/below the last place of a full ranking/);
    // A ranked solution that names no claim.
    const unclaimed = { ...LOG, reveals: [...LOG.reveals, reveal(BOB, under(0x90n), 0n, 680n)] };
    await expect(verifyRanking(selectionOver(unclaimed), EPOCH)).rejects.toThrow(/does not name a claim of its own/);
  });
});
