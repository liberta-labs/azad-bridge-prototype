// The places of an epoch that has just opened, as a client reads them once for the whole epoch
// (src/selection.ts), and the credits its faults will cancel (src/ceremonyClient.ts). The opening takes
// out the pick of every credit it cancels, and the places after it move up, while a public endpoint can
// answer one call from a node that has seen the opening and the next from one that has not. The nodes
// here are made up.
import { getAddress, numberToHex, type Address, type Log } from 'viem';
import { describe, expect, it } from 'vitest';
import { CeremonyClient } from '../../src/ceremonyClient.ts';
import { creditOf, picksOf } from '../../src/draw.ts';
import type { Evm } from '../../src/evm.ts';
import type { SelectionClient } from '../../src/selection.ts';
import { address, CEREMONY, expired, logOf, SELECTION, word } from './chain-stand-in.ts';

const EPOCH = 7n;
/** The block the epoch opened in. */
const OPENING = 800n;
const RULES = { CREDIT_WINDOW: 3, RANKED_PLACES: 8, SIGNER_PICKS: 40 };
const drawOf = (epoch: bigint): bigint[] => [
  ...new Set(picksOf(word(`c${epoch}`), epoch, { creditWindow: RULES.CREDIT_WINDOW, rankedPlaces: RULES.RANKED_PLACES, signerPicks: RULES.SIGNER_PICKS })),
];
const [a, b, c, d, e] = drawOf(EPOCH) as [bigint, bigint, bigint, bigint, bigint];
const [x, y, z] = drawOf(EPOCH - 1n) as [bigint, bigint, bigint];
/** The places of epoch 7 in a block before its opening, and after the opening cancelled the credit behind the second. */
const BEFORE = [a, b, c, d];
const AFTER = [a, c, d, e];

const minerOf = (credit: bigint): Address => getAddress(numberToHex(0x100000000n + credit, { size: 20 }));
const LOGS: Log[] = [
  // Each ranking's storage has gone, so it is made again from the log: the opening of its mining, which
  // names its difficulty, and its reveals, each with a hash whose leading bits are its own.
  ...[3n, 4n, 5n, 6n].flatMap((epoch) => [
    logOf('MiningOpened', { epoch, seedBlock: epoch * 100n, difficulty: 1n, seats: 3, standbys: 1 }, epoch * 100n, SELECTION),
    ...Array.from({ length: RULES.RANKED_PLACES }, (_, place) =>
      logOf(
        'SolutionRanked',
        {
          epoch,
          miner: minerOf(creditOf(epoch, place)),
          payout: address('55'),
          nonce: BigInt(place),
          solutionHash: numberToHex((epoch * 100n + BigInt(place)) << 240n, { size: 32 }),
          keyRoot: word('ee'),
          claimNumber: BigInt(place + 1),
          rank: BigInt(place),
        },
        epoch * 100n,
        SELECTION,
      ),
    ),
  ]),
  ...[
    ...[x, y, z].map((credit) => ({ epoch: EPOCH - 1n, credit })),
    ...[a, b, c, d, e].map((credit) => ({ epoch: EPOCH, credit })),
  ].map(({ epoch, credit }) => logOf('CheckedIn', { epoch, owner: minerOf(credit), credit, keyPrefix: 2, keyX: word('dd'), keyProof: [] }, epoch * 100n, SELECTION)),
];

type Call = { functionName: string; args?: readonly unknown[]; blockNumber?: bigint };

/**
 * A client of an endpoint with two nodes, one that has seen the opening and one a block behind.
 * `answers` says for each call in turn whether the node behind takes it, and the last one for the rest.
 * `removed` is each epoch's places removed for a fault.
 */
async function clientOf(answers: boolean[], removed: Record<string, bigint> = {}): Promise<CeremonyClient> {
  let calls = 0;
  const head = (): bigint => ((answers[calls++] ?? answers.at(-1)) ? OPENING - 1n : OPENING);
  const views: Record<string, Address> = { SELECTION, EMITTER: address('33'), TRANSACTIONS: address('44') };
  const publicClient = {
    getBlockNumber: async () => head(),
    readContract: async ({ functionName, args, blockNumber }: Call) => {
      if (views[functionName]) return views[functionName];
      if (functionName in RULES) return RULES[functionName as keyof typeof RULES];
      if (functionName === 'stateOf') return { removed: removed[String(args![0])] ?? 0n };
      // The rankings' storage has gone to later epochs, so their entries come from the log.
      if (functionName === 'wordsOf') throw expired(functionName, args![0] as bigint);
      const latest = head();
      const at = blockNumber ?? latest;
      if (at > latest) throw new Error('header not found');
      if (functionName === 'miningEpoch') return at < OPENING ? EPOCH : EPOCH + 1n;
      if (functionName === 'drawnCredits') return args![0] === EPOCH - 1n ? [x, y, z] : at < OPENING ? BEFORE : AFTER;
      throw new Error(`Nothing here answers ${functionName}`);
    },
  };
  const blobs = { blob: () => Promise.reject(new Error('No test here reads a blob')) };
  return CeremonyClient.attach({ publicClient, logs: async (of: Address) => (of === SELECTION ? LOGS : []), blobs } as unknown as Evm, CEREMONY);
}

const credits = async (places: ReturnType<SelectionClient['drawn']>): Promise<bigint[]> => (await places).map((place) => place.credit);

describe('the places of an epoch that has just opened', () => {
  it('are those its opening left, each with its miner', async () => {
    const { selection } = await clientOf([false]);
    const places = await selection.openedPlaces(EPOCH);
    expect(places.map((place) => place.credit)).toEqual(AFTER);
    expect(places.map((place) => place.miner)).toEqual(AFTER.map(minerOf));
  });

  it('are never those of the block before, whichever node answers each call', async () => {
    let read = 0;
    for (let mix = 0; mix < 8; mix++) {
      const { selection } = await clientOf([0, 1, 2].map((call) => ((mix >> call) & 1) === 1));
      const places = await credits(selection.openedPlaces(EPOCH)).catch((err: Error) => err.message);
      if (typeof places === 'string') expect(places).toMatch(/has not opened by block 799|header not found/);
      else expect(places).toEqual(AFTER);
      if (typeof places !== 'string') read++;
    }
    // Only a reader whose three calls all reach the node ahead gets them.
    expect(read).toBe(1);
    // Asked for with no such care, the node behind gives places that the opening moved.
    expect(await credits((await clientOf([true])).selection.drawn(EPOCH))).toEqual(BEFORE);
  });

  it('are asked for again by a client that could not read them', async () => {
    const ceremony = await clientOf([true, true, false]);
    await expect(ceremony.signersOf(EPOCH)).rejects.toThrow(/has not opened/);
    expect(await credits(ceremony.signersOf(EPOCH))).toEqual(AFTER);
  });
});

describe('the credits the next opening will cancel', () => {
  it('are those behind the places removed in the latest epoch and in the one before it', async () => {
    // Places past those a credit held count as removed from the start.
    const ceremony = await clientOf([false], { 7: 0b1111110010n, 6: 0b1000n | 0b001n });
    expect(await ceremony.faultedCredits(EPOCH)).toEqual([c, x]);
  });

  it('are none while nobody is at fault, nor before the first epoch', async () => {
    expect(await (await clientOf([false])).faultedCredits(EPOCH)).toEqual([]);
    expect(await (await clientOf([false])).faultedCredits(1n)).toEqual([]);
    expect(await (await clientOf([false])).faultedCredits(0n)).toEqual([]);
  });
});
