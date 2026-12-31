// What a client reads of the contracts at one block of its choosing (src/ceremonyClient.ts,
// src/selection.ts, src/ceremonyParts.ts): a public endpoint can answer one call from a node behind the
// one that answered another, and a client that put two such answers together would act on a state the
// chain never had. Also what a check-in shows the contract, what it learns when the contract refuses one,
// and where a batch's blob is kept. The nodes here are made up.
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  numberToHex,
  parseAbi,
  zeroHash,
  type Abi,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedBlobProver } from '../../src/blobKzg.ts';
import { encodeBlob, versionedHash } from '../../src/blobs.ts';
import { bytesToHex } from '../../src/bytes.ts';
import { CeremonyClient, requireBeaconNode } from '../../src/ceremonyClient.ts';
import { firstNonceRanks, heldNoncePosts } from '../../src/ceremonyParts.ts';
import { creditOf } from '../../src/draw.ts';
import { ANVIL_CHAIN_ID, ANVIL_MNEMONIC, NotSentError, revertedWith, sendCall, type Evm } from '../../src/evm.ts';
import { checkInRefusal, SelectionClient, shiftsFor, wordOf, type RankedEntry } from '../../src/selection.ts';
import { address, CEREMONY, expired, logOf, SELECTION, word } from './chain-stand-in.ts';
import { makeSigners } from './fixtures.ts';

vi.mock('../../src/evm.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/evm.ts')>()), sendCall: vi.fn() }));

/** A view as a node is asked for it. */
type Call = { functionName: string; args?: readonly unknown[]; blockNumber?: bigint };
const asked = ({ functionName, args, blockNumber }: Call): Call => ({ functionName, args, blockNumber });

/** The error viem throws when a call's estimate reverts with the contract's error `signature`. */
function reverted(signature: string, args: readonly unknown[]): ContractFunctionExecutionError {
  const abi = parseAbi([signature]) as Abi;
  const data = encodeErrorResult({ abi, errorName: signature.slice(6, signature.indexOf('(')), args });
  return new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi, data, functionName: 'checkIn' }), { abi, args: [], functionName: 'checkIn' });
}

/**
 * A ceremony client of a made-up node that answers each view with `answer`, and the views it was asked
 * for. `evm` is what the connection has besides: its logs, its blobs, its folder of blobs.
 */
async function ceremonyOn(answer: (call: Call) => unknown, evm: Record<string, unknown> = {}): Promise<{ ceremony: CeremonyClient; calls: Call[] }> {
  const calls: Call[] = [];
  const built: Record<string, Address> = { SELECTION, EMITTER: address('33'), TRANSACTIONS: address('44') };
  const publicClient = {
    readContract: async (call: Call) => {
      if (built[call.functionName]) return built[call.functionName];
      calls.push(asked(call));
      return answer(call);
    },
    getChainId: async () => ANVIL_CHAIN_ID,
  };
  const blobs = { blob: () => Promise.reject(new Error('No node serves a blob here')) };
  const connection = { publicClient, logs: async () => [], blobs, ...evm } as unknown as Evm;
  return { ceremony: await CeremonyClient.attach(connection, CEREMONY), calls };
}

describe('the ceremony client', () => {
  it('reads the state and a nonce blob at the block its caller names, and at the latest with none', async () => {
    const { ceremony, calls } = await ceremonyOn(({ functionName }) => (functionName === 'stateOf' ? { status: 3 } : word('ab')));
    expect(await ceremony.stateOf(7n, 812n)).toEqual({ status: 3 });
    expect(await ceremony.nonceBlob(7n, 2, 812n)).toBe(word('ab'));
    await ceremony.stateOf(7n);
    await ceremony.nonceBlob(7n, 2);
    expect(calls).toEqual([
      { functionName: 'stateOf', args: [7n], blockNumber: 812n },
      { functionName: 'nonceBlob', args: [7n, 2n], blockNumber: 812n },
      { functionName: 'stateOf', args: [7n], blockNumber: undefined },
      { functionName: 'nonceBlob', args: [7n, 2n], blockNumber: undefined },
    ]);
  });

  it("reads each of the contract's settings once, and again after a read that failed", async () => {
    let down = true;
    const { ceremony, calls } = await ceremonyOn(({ functionName }) => {
      if (functionName === 'NONCE_TIME' && down) throw new Error('no answer');
      return functionName === 'READY_POOL' ? 2 : functionName === 'WORD_FIRST' ? true : 120n;
    });
    await expect(ceremony.nonceTime()).rejects.toThrow('no answer');
    down = false;
    expect(await ceremony.nonceTime()).toBe(120n);
    expect(await ceremony.nonceTime()).toBe(120n);
    expect(await ceremony.readyPool()).toBe(2);
    expect(await ceremony.readyPool()).toBe(2);
    expect(await ceremony.wordFirst()).toBe(true);
    expect(calls.map((call) => call.functionName)).toEqual(['NONCE_TIME', 'NONCE_TIME', 'READY_POOL', 'WORD_FIRST']);
  });

  it("reads the protocol, the off-chain attempt's length and a finish window's again after a first read that failed, and once each since", async () => {
    const down = new Set(['OPERATORS_PER_REQUEST', 'OFFCHAIN_TIME', 'FINISH_TIME']);
    // A stage 2 transaction set answers OPERATORS_PER_REQUEST, and every other figure here is 3.
    const { ceremony, calls } = await ceremonyOn(({ functionName }) => {
      if (down.has(functionName)) throw new Error('no answer');
      return 3n;
    });
    await expect(ceremony.protocol()).rejects.toThrow('no answer');
    await expect(ceremony.offchainTime()).rejects.toThrow('no answer');
    await expect(ceremony.finishTime()).rejects.toThrow('no answer');
    down.clear();
    expect(await ceremony.protocol()).toMatchObject({ stage: 2, seats: 3, standbys: 3, signaturesPerRequest: 3, ticketsPerDeposit: 3 });
    expect(await ceremony.offchainTime()).toBe(3n);
    expect(await ceremony.finishTime()).toBe(3n);
    const before = calls.length;
    await ceremony.protocol();
    await ceremony.offchainTime();
    await ceremony.finishTime();
    expect(calls).toHaveLength(before);
    expect(calls.filter((call) => call.functionName === 'FINISH_TIME')).toHaveLength(2);
  });

  it("keeps a batch's blob in its folder and reads it from there with no node to serve it, and keeps no round's post", async () => {
    const folder = mkdtempSync(join(tmpdir(), 'azad-batch-blobs-'));
    try {
      const hashOf = (blob: Uint8Array): Hex => `0x${bytesToHex(versionedHash(sharedBlobProver().commitment(blob)))}`;
      const [batch, post] = [encodeBlob(new Uint8Array([1, 2, 3])), encodeBlob(new Uint8Array([4, 5, 6]))];
      const logs = async (): Promise<Log[]> => [logOf('BatchSigned', { epoch: 7n, root: word('11'), blobHash: hashOf(batch) }, 500n)];
      const served: Hex[] = [];
      const blobs = {
        blob: async (hash: Hex) => {
          served.push(hash);
          return hash === hashOf(batch) ? batch : post;
        },
      };
      const { ceremony } = await ceremonyOn(() => undefined, { logs, blobs, blobFolder: folder });
      expect(await ceremony.batchBlob(7n)).toEqual(batch);
      expect(new Uint8Array(readFileSync(join(folder, `${hashOf(batch)}.blob`)))).toEqual(batch);
      // A round's post is checked the same way, and kept in memory alone.
      expect(await ceremony.blobs.blob(hashOf(post), 499n)).toEqual(post);
      expect(existsSync(join(folder, `${hashOf(post)}.blob`))).toBe(false);
      expect(served).toEqual([hashOf(batch), hashOf(post)]);

      // A client that starts again while no node serves the blob finds it in the folder.
      const again = await ceremonyOn(() => undefined, { logs, blobFolder: folder });
      expect(await again.ceremony.batchBlob(7n)).toEqual(batch);
      // One with no folder has nowhere to turn.
      const bare = await ceremonyOn(() => undefined, { logs });
      await expect(bare.ceremony.batchBlob(7n)).rejects.toThrow('No node serves a blob here');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 60_000);

  it('refuses a chain that is not a local one when it is given no beacon node to read blobs from', () => {
    const sepolia = { chain: { id: 11155111, name: 'Sepolia' } } as unknown as Evm;
    const local = { chain: { id: ANVIL_CHAIN_ID, name: 'Anvil' } } as unknown as Evm;
    for (const setting of [undefined, '', '  ', ',']) {
      expect(() => requireBeaconNode(sepolia, setting)).toThrow('Reading a blob on Sepolia takes a beacon node: set AZAD_BEACON_URL, and check the node with "npm run testnet:beacon"');
      expect(() => requireBeaconNode(local, setting)).not.toThrow();
    }
    expect(() => requireBeaconNode(sepolia, 'https://beacon.example')).not.toThrow();
    expect(() => requireBeaconNode(sepolia, 'https://one.example, https://two.example')).not.toThrow();
  });
});

describe('the nonce posts the contract holds at a block', () => {
  const post = (rank: number, fill: string): { rank: number; blobHash: Hex } => ({ rank, blobHash: `0x01${fill.repeat(31)}` });
  // Rank 1 posted twice: its first post in an earlier round, and another once that round was voided.
  const [rank0, rank1First, rank1Second] = [post(0, '11'), post(1, '33'), post(1, '22')];
  const logged = [rank0, rank1First, rank1Second];
  /** The contract as it stood at block 812, when it held rank 1's first post, and as it stands at the latest. */
  const reads: (bigint | undefined)[] = [];
  const ceremony = {
    nonceBlob: async (_epoch: bigint, rank: number, block?: bigint) => {
      reads.push(block);
      const held = block === 812n ? [rank0, rank1First] : [rank0, rank1Second];
      return held.find((each) => each.rank === rank)?.blobHash ?? zeroHash;
    },
  };
  beforeEach(() => reads.splice(0));

  it("are picked out of the log by the contract's hashes at that block, not by being a rank's latest", async () => {
    expect(await heldNoncePosts(ceremony, 7n, logged, [0, 1], 812n)).toEqual(
      new Map([
        [0, rank0],
        [1, rank1First],
      ]),
    );
    // Every hash was read at the one block.
    expect(reads).toEqual([812n, 812n]);
    expect(await heldNoncePosts(ceremony, 7n, logged, [0, 1], 813n)).toEqual(
      new Map([
        [0, rank0],
        [1, rank1Second],
      ]),
    );
    // Only the ranks asked about count.
    expect(await heldNoncePosts(ceremony, 7n, logged, [1], 812n)).toEqual(new Map([[1, rank1First]]));
  });

  it('are none while the log does not show one of them, or the contract holds none for a rank', async () => {
    // The log is behind: rank 1's second post is not in it yet.
    expect(await heldNoncePosts(ceremony, 7n, [rank0, rank1First], [0, 1], 813n)).toBeUndefined();
    // Rank 2 holds no nonce that has never signed, so the contract shows no blob for it.
    expect(await heldNoncePosts(ceremony, 7n, logged, [0, 2], 812n)).toBeUndefined();
  });

  it('are not worked out while a hash cannot be read at the block', async () => {
    const behind = { nonceBlob: async () => Promise.reject(new Error('header not found')) };
    await expect(heldNoncePosts(behind, 7n, logged, [0, 1], 900n)).rejects.toThrow('header not found');
  });
});

describe('the ranks an epoch\'s first nonce phase asks', () => {
  /** What Ceremony._callNext picks where the off-chain attempt ends: the best `wanted` of the places not called. */
  const called = (places: number, absent: bigint, wanted: number): number[] => {
    const picked: number[] = [];
    let left = ((1n << BigInt(places)) - 1n) & ~absent;
    for (let rank = 0; left !== 0n && picked.length < wanted; rank++, left >>= 1n) {
      if ((left & 1n) === 1n) picked.push(rank);
    }
    return picked;
  };

  it('are the seats and the ready pool where every place may sign', () => {
    expect(firstNonceRanks({ called: 0n }, 10, 7)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(firstNonceRanks({ called: 0n }, 10, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('pass over a place that may not sign, and are no more than there are places', () => {
    // Ranks 0, 2 and 5 hold no credit that checked in: the opening counted them as called.
    expect(firstNonceRanks({ called: 0b100101n }, 10, 7)).toEqual([1, 3, 4, 6, 7, 8, 9]);
    expect(firstNonceRanks({ called: 0b100101n }, 8, 7)).toEqual([1, 3, 4, 6, 7]);
    expect(firstNonceRanks({ called: 0b11n }, 2, 2)).toEqual([]);
    expect(firstNonceRanks({ called: 0n }, 5, 0)).toEqual([]);
  });

  it('are those the contract calls, whatever places are absent', () => {
    for (const places of [2, 5, 10, 30]) {
      for (const wanted of [1, 3, places, places + 4]) {
        for (let seed = 0n; seed < 40n; seed++) {
          const absent = (seed * 0x9e3779b97f4a7c15n) & ((1n << BigInt(places)) - 1n);
          expect(firstNonceRanks({ called: absent }, places, wanted)).toEqual(called(places, absent, wanted));
        }
      }
    }
  });
});

describe("the selection client's ranking at a block", () => {
  const EPOCH = 5n;
  const shifts = shiftsFor(1n);
  const entry = (n: number): RankedEntry => ({
    solutionHash: numberToHex(BigInt(n) << 240n, { size: 32 }),
    miner: address(`a${n}`),
    keyRoot: word('ee'),
    claimNumber: BigInt(n),
  });
  // The second-best solution is revealed first, in block 100. The best one's reveal lands in block 101,
  // the last block the epoch's reveals are taken in.
  const [best, second] = [entry(1), entry(2)];
  const logs: Log[] = [second, best].map((revealed, i) =>
    logOf(
      'SolutionRanked',
      { epoch: EPOCH, miner: revealed.miner, payout: address('55'), nonce: BigInt(i), solutionHash: revealed.solutionHash, keyRoot: revealed.keyRoot, claimNumber: revealed.claimNumber, rank: 0n },
      100n + BigInt(i),
      SELECTION,
    ),
  );

  it('is the contract\'s at that block, with every view of it read there', async () => {
    const calls: Call[] = [];
    const publicClient = {
      readContract: async (call: Call) => {
        calls.push(asked(call));
        const at = call.blockNumber ?? 102n;
        if (call.functionName === 'miningEpoch') return at < 102n ? EPOCH : EPOCH + 1n;
        if (call.functionName === 'epochInfo') return shifts;
        if (call.functionName === 'wordsOf') return (at < 101n ? [second] : [best, second]).map((each) => wordOf(EPOCH, shifts, each));
        throw new Error(`Nothing here answers ${call.functionName}`);
      },
    };
    const selection = SelectionClient.attach({ publicClient, logs: async () => logs } as unknown as Evm, CEREMONY, SELECTION);
    // A node a block behind the last reveal shows the ranking without it.
    expect(await selection.ranking(EPOCH, 100n)).toEqual([second]);
    expect(await selection.ranking(EPOCH, 102n)).toEqual([best, second]);
    expect(await selection.miningEpoch(100n)).toBe(EPOCH);
    expect(await selection.miningEpoch(102n)).toBe(EPOCH + 1n);
    expect(calls).toEqual([
      { functionName: 'wordsOf', args: [EPOCH, false], blockNumber: 100n },
      { functionName: 'epochInfo', args: [EPOCH], blockNumber: 100n },
      { functionName: 'wordsOf', args: [EPOCH, false], blockNumber: 102n },
      { functionName: 'epochInfo', args: [EPOCH], blockNumber: 102n },
      { functionName: 'miningEpoch', args: [], blockNumber: 100n },
      { functionName: 'miningEpoch', args: [], blockNumber: 102n },
    ]);
  });
});

describe('a check-in', () => {
  const owner = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 4 });
  const signer = makeSigners(1, 'check-in')[0]!;
  const key = { prefix: signer.publicKey[0]!, x: `0x${bytesToHex(signer.publicKey.subarray(1))}` as Hex, proof: [] as Hex[] };
  const given: RankedEntry = { solutionHash: word('01'), miner: owner.address, keyRoot: word('ee'), claimNumber: 4n };
  beforeEach(() => vi.mocked(sendCall).mockReset());

  it('shows the contract the entry its caller gives, and reads none of its own', async () => {
    vi.mocked(sendCall).mockResolvedValue('0x01');
    const readContract = vi.fn(async () => Promise.reject(new Error('A check-in that is given its entries reads no view')));
    const logs = vi.fn(async () => Promise.reject(new Error('A check-in that is given its entries reads no log')));
    const selection = SelectionClient.attach({ publicClient: { readContract }, logs } as unknown as Evm, CEREMONY, SELECTION);
    await selection.checkIn(owner, 7n, [{ pick: 3, credit: creditOf(5n, 2), key, entry: given }]);
    expect(readContract).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
    const [, from, call] = vi.mocked(sendCall).mock.calls[0]!;
    expect(from).toBe(owner);
    expect(call).toMatchObject({ address: SELECTION, functionName: 'checkIn', args: [7n, [{ pick: 3, entry: given, key }]] });
  });

  it('rebuilds from the chain the entry its caller does not give, each for its own pick', async () => {
    vi.mocked(sendCall).mockResolvedValue('0x01');
    // Epoch 5's storage has gone to a later epoch, so its ranking is made again from the log.
    const ranked = (place: number): RankedEntry => ({
      solutionHash: numberToHex(BigInt(place + 1) << 240n, { size: 32 }),
      miner: address(`b${place}`),
      keyRoot: word('dd'),
      claimNumber: BigInt(place + 1),
    });
    const logs: Log[] = [
      logOf('MiningOpened', { epoch: 5n, seedBlock: 500n, difficulty: 1n, seats: 2, standbys: 1 }, 500n, SELECTION),
      ...[0, 1, 2].map((place) => {
        const { solutionHash, miner, keyRoot, claimNumber } = ranked(place);
        return logOf('SolutionRanked', { epoch: 5n, miner, payout: address('55'), nonce: BigInt(place), solutionHash, keyRoot, claimNumber, rank: BigInt(place) }, 501n, SELECTION);
      }),
    ];
    const publicClient = {
      readContract: async ({ functionName }: Call) => {
        if (functionName === 'RANKED_PLACES') return 3;
        throw expired(functionName, 5n);
      },
    };
    const selection = SelectionClient.attach({ publicClient, logs: async () => logs } as unknown as Evm, CEREMONY, SELECTION);
    await selection.checkIn(owner, 7n, [
      { pick: 0, credit: creditOf(5n, 2), key },
      { pick: 1, credit: creditOf(5n, 0), key, entry: given },
      { pick: 4, credit: creditOf(5n, 1), key },
    ]);
    const [, , call] = vi.mocked(sendCall).mock.calls[0]!;
    expect(call).toMatchObject({ args: [7n, [{ pick: 0, entry: ranked(2) }, { pick: 1, entry: given }, { pick: 4, entry: ranked(1) }]] });
  });

  it('that the contract refuses says which credit, and why, when it names one', () => {
    const credit = creditOf(5n, 2);
    for (const error of ['Selection__NotLive', 'Selection__NotOwner', 'Selection__WrongEntry'] as const) {
      const refusal = reverted(`error ${error}(uint64 credit)`, [credit]);
      // The estimate refuses a check-in before anything is sent, and a call that reverts in its block is refused the same way.
      expect(checkInRefusal(new NotSentError('checkIn', refusal))).toEqual({ error, credit });
      expect(checkInRefusal(refusal)).toEqual({ error, credit });
    }
    expect(checkInRefusal(new NotSentError('checkIn', reverted('error Selection__CheckInsClosed(uint64 epoch)', [7n])))).toBeUndefined();
    expect(checkInRefusal(new NotSentError('checkIn', new Error('fetch failed')))).toBeUndefined();
    expect(checkInRefusal(new Error('Selection__NotLive'))).toBeUndefined();
    expect(checkInRefusal(undefined)).toBeUndefined();
  });
});

describe('a call that was refused before it was sent', () => {
  it('still says which of the contract\'s errors refused it', () => {
    const refusal = reverted('error Selection__SeedNotReady(uint64 seedBlock)', [100n]);
    expect(revertedWith(refusal, 'Selection__SeedNotReady')).toBe(true);
    expect(revertedWith(new NotSentError('claim', refusal), 'Selection__SeedNotReady')).toBe(true);
    expect(revertedWith(new NotSentError('claim', refusal), 'Selection__MiningClosed')).toBe(false);
    expect(revertedWith(new NotSentError('claim', new Error('fetch failed')), 'Selection__SeedNotReady')).toBe(false);
  });

  it('keeps what failed as its cause and in its message, with no URL beyond its origin', () => {
    const cause = new Error('The request to https://node.example/v2/SECRET-KEY failed\nDetails: Selection__MiningClosed(7)');
    const err = new NotSentError('claim', cause);
    expect(err.cause).toBe(cause);
    expect(err.functionName).toBe('claim');
    expect(err.message).toMatch(/^claim was not sent: /);
    expect(err.message).toContain('Selection__MiningClosed(7)');
    expect(err.message).not.toContain('SECRET-KEY');
  });
});
