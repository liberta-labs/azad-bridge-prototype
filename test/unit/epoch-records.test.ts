// What the clients know of an epoch once the contracts' own records of it have gone to a later one: its
// batch, who signed it and what for (src/ceremonyClient.ts), and its draw (src/selection.ts), from the
// contracts' event logs. The logs here are made up, and every view of an epoch is refused, as the
// contracts refuse one they have let go.
import { keccak256, numberToHex, zeroHash, type Address, type Log } from 'viem';
import { describe, expect, it } from 'vitest';
import { CeremonyClient, KEPT_QUEUE, ranksOf } from '../../src/ceremonyClient.ts';
import { picksOf } from '../../src/draw.ts';
import type { Evm } from '../../src/evm.ts';
import { SelectionClient } from '../../src/selection.ts';
import { signingEpochOf, signingEpochOfQueued } from '../../src/signedSet.ts';
import { address, CEREMONY, expired, logOf, SELECTION, word } from './chain-stand-in.ts';

type Batch = { batchStart: bigint; batchCount: bigint; keptFirst: bigint; keptCount: bigint; openFirst: bigint };
const opened = (epoch: bigint, batch: Batch): Log => logOf('EpochOpened', { epoch, ...batch }, epoch * 100n);

/** A batch of three: the kept queue's request 4, and then the open queue's 8 and 9. */
const BATCH: Batch = { batchStart: 20n, batchCount: 3n, keptFirst: 4n, keptCount: 1n, openFirst: 8n };
const EMPTY: Batch = { batchStart: 23n, batchCount: 0n, keptFirst: 5n, keptCount: 0n, openFirst: 10n };

const LOGS: Log[] = [
  opened(5n, BATCH),
  logOf('CeremonyFailed', { epoch: 5n, round: 1, epochEnd: 550n }, 600n),
  // The failed epoch's batch goes whole to the next, which completes on its committee's word.
  opened(6n, BATCH),
  logOf('BatchSigned', { epoch: 6n, root: word('aa'), blobHash: word('01') }, 650n),
  logOf('CeremonyCompleted', { epoch: 6n, round: 2, members: 0b101101n, outputKeyX: word('bb'), epochEnd: 660n }, 650n),
  // An epoch with no deposits completes on its miners' signatures.
  opened(7n, EMPTY),
  logOf('CeremonyCompleted', { epoch: 7n, round: 0, members: 0b11111n, outputKeyX: zeroHash, epochEnd: 760n }, 750n),
  // The one that runs.
  opened(8n, { ...EMPTY, batchCount: 2n }),
];

async function client(): Promise<CeremonyClient> {
  const views: Record<string, Address> = { SELECTION, EMITTER: address('33'), TRANSACTIONS: address('44') };
  const evm = {
    publicClient: {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (!views[functionName]) throw new Error(`Nothing may be asked of the contract here, and ${functionName} was`);
        return views[functionName];
      },
    },
    logs: async (of: Address) => (of === CEREMONY ? LOGS : []),
    blobs: { blob: () => Promise.reject(new Error('No blob is read here')) },
  } as unknown as Evm;
  return CeremonyClient.attach(evm, CEREMONY);
}

describe("an epoch after the contract's records of it are gone", () => {
  it('is known by its batch, its committee and what it signed', async () => {
    const ceremony = await client();
    const record = await ceremony.epochRecord(6n);
    expect(record).toEqual({
      epoch: 6n,
      batchStart: 20,
      batchCount: 3,
      keptFirst: 4,
      keptCount: 1,
      openFirst: 8,
      completed: { round: 2, members: 0b101101n, end: 660n, outputKeyX: word('bb'), root: word('aa'), blobHash: word('01') },
    });
    expect(ranksOf(record!.completed!.members)).toEqual([0, 2, 3, 5]);
    expect((await ceremony.epochRecords()).map((r) => r.epoch)).toEqual([5n, 6n, 7n, 8n]);
  });

  it('shows no signatures of one that failed or still runs, and no root of one with no deposits', async () => {
    const ceremony = await client();
    expect((await ceremony.epochRecord(5n))!.completed).toBeUndefined();
    expect((await ceremony.epochRecord(8n))!.completed).toBeUndefined();
    expect((await ceremony.epochRecord(7n))!.completed).toMatchObject({ outputKeyX: zeroHash, root: zeroHash, blobHash: zeroHash });
    expect(await ceremony.epochRecord(9n)).toBeUndefined();
  });

  it("is found by a request of its batch, and is the epoch that completed with it", async () => {
    const ceremony = await client();
    for (const id of [20n, 21n, 22n]) expect(await signingEpochOf(ceremony, id)).toBe(6n);
    for (const id of [19n, 23n, 24n]) expect(await signingEpochOf(ceremony, id)).toBeUndefined();
    expect(await signingEpochOf(ceremony, 20n, 6n)).toBeUndefined();
  });

  it('is found by the place a request had in its queue', async () => {
    const ceremony = await client();
    expect(await signingEpochOfQueued(ceremony, KEPT_QUEUE | 4n)).toEqual({ epoch: 6n, id: 20n });
    expect(await signingEpochOfQueued(ceremony, 8n)).toEqual({ epoch: 6n, id: 21n });
    expect(await signingEpochOfQueued(ceremony, 9n)).toEqual({ epoch: 6n, id: 22n });
    // In the batch of the epoch that runs.
    expect(await signingEpochOfQueued(ceremony, 10n)).toBeUndefined();
    expect(await signingEpochOfQueued(ceremony, KEPT_QUEUE | 5n)).toBeUndefined();
  });
});

describe("a draw after the contract's storage for it is gone", () => {
  const EPOCH = 7n;
  const SEED = word('cc');
  const PLACES = 4;
  /** The block of the epoch's opening, which handed the faults of the one before over. */
  const OPENING = 800n;
  const RULES = { CREDIT_WINDOW: 3, RANKED_PLACES: 8, SIGNER_PICKS: 40 };
  const checkedIn = (credit: bigint): Log => logOf('CheckedIn', { epoch: EPOCH, owner: address('55'), credit, keyPrefix: 2, keyX: word('dd'), keyProof: [] }, 700n, SELECTION);
  const cancelled = (credit: bigint, blockNumber: bigint): Log => logOf('CreditCancelled', { epoch: credit >> 16n, place: Number(credit & 0xffffn) }, blockNumber, SELECTION);

  /** A selection contract whose storage of every epoch has gone to a later one, and whose settings can still be read. */
  const selectionWith = (steps: Log[]): SelectionClient => {
    const publicClient = {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName in RULES) return RULES[functionName as keyof typeof RULES];
        throw expired(functionName, EPOCH);
      },
    };
    const logs = [
      logOf('MiningOpened', { epoch: EPOCH, seedBlock: 600n, difficulty: 8n, seats: 3, standbys: PLACES - 3 }, 600n, SELECTION),
      logOf('DrawSeeded', { epoch: EPOCH, seed: SEED }, 690n, SELECTION),
      ...steps,
      logOf('DrawOpened', { epoch: EPOCH + 1n, seedBlock: OPENING + 5n }, OPENING, SELECTION),
    ];
    return SelectionClient.attach({ publicClient, logs: async () => logs } as unknown as Evm, CEREMONY, SELECTION);
  };
  /** The credits the draw's picks land on, each once, in the order of the picks. */
  const credits = [...new Set(picksOf(SEED, EPOCH, { creditWindow: RULES.CREDIT_WINDOW, rankedPlaces: RULES.RANKED_PLACES, signerPicks: RULES.SIGNER_PICKS }))];

  it('gives its places to the first picks checked in for, in whatever order they came', async () => {
    for (let run = 0; run < 20; run++) {
      const some = credits.filter((credit) => keccak256(numberToHex(credit + BigInt(run) * 1000n, { size: 32 })) < word('b0'));
      const order = [...some].sort((a, b) => (keccak256(numberToHex(a * 7n + BigInt(run), { size: 32 })) < keccak256(numberToHex(b * 7n + BigInt(run), { size: 32 })) ? -1 : 1));
      expect(some.length).toBeGreaterThan(PLACES);
      expect(await selectionWith(order.map(checkedIn)).drawnCredits(EPOCH)).toEqual(some.slice(0, PLACES));
    }
  });

  it('gives the place of a credit cancelled before the epoch opened, or by its opening, to the next pick', async () => {
    const [a, b, c, d, e, f] = credits as [bigint, bigint, bigint, bigint, bigint, bigint];
    const all = [f, d, b, a, c, e].map(checkedIn);
    // One credit cancelled before the epoch opened, and one by the opening, in the block that names the next seed block.
    const selection = selectionWith([...all, cancelled(b, 710n), cancelled(c, OPENING)]);
    expect(await selection.keptCredits(EPOCH)).toBeUndefined();
    expect(await selection.drawnCredits(EPOCH)).toEqual([a, d, e, f]);
    // What cancelled a credit later took nothing from this draw.
    expect(await selectionWith([...all, cancelled(b, OPENING + 1n)]).drawnCredits(EPOCH)).toEqual([a, b, c, d]);
  });

  it('has no places where nobody stored its seed', async () => {
    expect(await selectionWith([]).drawnCredits(EPOCH + 1n)).toEqual([]);
  });
});
