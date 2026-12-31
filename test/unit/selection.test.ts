// The selection client's claim against a node that runs a call's estimate at the number of the
// block at the tip, as Hoodi's do: the epoch's first claim is refused while the block mining
// opened in is the tip, and goes again once the chain is past it. The calls never reach a node.
// And the word the client works out for an entry, which it matches the contract's words against, the
// ranking it reads once the contract has let go of those words, and the seed it hands a miner. The
// reveals and the logs here are made up.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, numberToHex, parseAbi, type Abi, type Address, type Hex, type Log } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { hexToBytes } from '../../src/bytes.ts';
import { sendCall, type Evm } from '../../src/evm.ts';
import { seedFor, targetFor } from '../../src/miner.ts';
import { prefixOf, rankingOf, SelectionClient, shiftsFor, whileKept, wordOf, type EpochShifts, type RankedEntry } from '../../src/selection.ts';
import { address, CEREMONY, logOf, SELECTION, word } from './chain-stand-in.ts';

vi.mock('../../src/evm.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/evm.ts')>()), sendCall: vi.fn() }));

const SEED_BLOCK = 100n;
const CLAIM_BLOCK = 102n;
const miner = mnemonicToAccount('test test test test test test test test test test test junk');
const payout = miner.address;

/** The error viem throws when a call's estimate reverts with the contract's error `signature`. */
function reverted(signature: string, args: readonly unknown[]): ContractFunctionExecutionError {
  const abi = parseAbi([signature]) as Abi;
  const data = encodeErrorResult({ abi, errorName: signature.slice(6, signature.indexOf('(')), args });
  return new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi, data, functionName: 'claim' }), {
    abi,
    args: [],
    functionName: 'claim',
  });
}

/** A node whose tip is the seed block for the first read of the chain's height, and past it after. */
function nodeAtSeedBlock(): { evm: Evm; heights: bigint[] } {
  const heights: bigint[] = [];
  let height = SEED_BLOCK;
  const publicClient = {
    pollingInterval: 1,
    getBlockNumber: vi.fn(async () => {
      heights.push(height);
      return height++;
    }),
    readContract: vi.fn(async () => ({ seedBlock: SEED_BLOCK })),
    waitForTransactionReceipt: vi.fn(async () => ({ blockNumber: CLAIM_BLOCK, logs: [] })),
  };
  return { evm: { publicClient } as unknown as Evm, heights };
}

describe("the selection client's claim", () => {
  beforeEach(() => vi.mocked(sendCall).mockReset());

  it('goes again once the chain is past the seed block when the estimate finds the seed not ready', async () => {
    vi.mocked(sendCall)
      .mockRejectedValueOnce(reverted('error Selection__SeedNotReady(uint64 seedBlock)', [SEED_BLOCK]))
      .mockResolvedValueOnce('0x01');
    const { evm, heights } = nodeAtSeedBlock();
    const selection = SelectionClient.attach(evm, miner.address, miner.address);
    await expect(selection.claim(miner, 1n, [{ nonce: 7n, payout }])).resolves.toBe(CLAIM_BLOCK);
    expect(sendCall).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendCall).mock.calls[1]![2]).toEqual(vi.mocked(sendCall).mock.calls[0]![2]);
    // It read the height until the chain was past the seed block, and only then sent again.
    expect(heights.at(-1)).toBeGreaterThan(SEED_BLOCK);
  });

  it('gives up on any other refusal without sending again', async () => {
    vi.mocked(sendCall).mockRejectedValueOnce(reverted('error Selection__MiningClosed(uint64 epoch)', [1n]));
    const { evm, heights } = nodeAtSeedBlock();
    const selection = SelectionClient.attach(evm, miner.address, miner.address);
    await expect(selection.claim(miner, 1n, [{ nonce: 7n, payout }])).rejects.toThrow(/Selection__MiningClosed/);
    expect(sendCall).toHaveBeenCalledTimes(1);
    expect(heights).toEqual([]);
  });
});

describe('the word of an entry', () => {
  // The digest's low 184 bits are those of keccak256(abi.encode(uint64 7, entry)) as Foundry's cast
  // encodes and hashes it. The solution hash's first 40 bits are zero and its next 40 are
  // 0xabcdef0123. A word starts with the hash's prefix: one bit for the target the hash is under, and
  // the 39 bits of the hash after that target's shift. After a shift of 40 those are 0xabcdef0123
  // without its last bit, which is 0x55e6f78091. The claim number follows in 32 bits, as
  // Selection._word lays the word out.
  const entry = {
    solutionHash: '0x0000000000abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    miner: '0x1111111111111111111111111111111111111111',
    keyRoot: '0x3333333333333333333333333333333333333333333333333333333333333333',
    claimNumber: 42n,
  } as const;
  /** Signers at a difficulty of 2^40, whose target the hash is under, and operators at 2^36. */
  const UNDER: EpochShifts = { difficulty: 1n << 40n, signerShift: 40, operatorShift: 36 };
  /** Signers at a difficulty of 2^48, whose target the hash is over, and operators at 2^40. */
  const OVER: EpochShifts = { difficulty: 1n << 48n, signerShift: 48, operatorShift: 40 };

  it("starts with a zero bit and the bits after the signers' shift for a hash under the signers' target", () => {
    expect(wordOf(7n, UNDER, entry)).toBe('0x55e6f780910000002aa33b705495dabb8f519a1796fedfba983824e347f54e20');
  });

  it("starts with a one bit and the bits after the operators' shift for a hash that is not under it", () => {
    expect(wordOf(7n, OVER, entry)).toBe('0xd5e6f780910000002aa33b705495dabb8f519a1796fedfba983824e347f54e20');
  });

  it('changes with the epoch and with every field', () => {
    const own = wordOf(7n, UNDER, entry);
    expect(wordOf(8n, UNDER, entry)).not.toBe(own);
    expect(wordOf(7n, UNDER, { ...entry, keyRoot: `0x${'34'.repeat(32)}` })).not.toBe(own);
    expect(wordOf(7n, UNDER, { ...entry, miner: '0x1111111111111111111111111111111111111112' })).not.toBe(own);
  });
});

/** Signers at a difficulty of 2^16, and operators at 2^8: a hash under the signers' target starts with 16 zero bits. */
const SHIFTS: EpochShifts = { difficulty: 1n << 16n, signerShift: 16, operatorShift: 8 };
/** A hash under the signers' target of SHIFTS whose prefix is `prefix`, with `rest` in the bits below those the prefix keeps. */
const hashOf = (prefix: bigint, rest = 0n): Hex => numberToHex((prefix << 201n) | rest, { size: 32 });

describe('the prefix of a solution hash', () => {
  it("is the signers' for a hash under their target, and not for one at the target", () => {
    // The target is 2^240 - 1. The hash below it keeps 39 one bits after the signers' shift, and the
    // target itself keeps the 39 bits after the operators' shift, under a one bit.
    const target = targetFor(SHIFTS.difficulty);
    expect(prefixOf(SHIFTS, numberToHex(target - 1n, { size: 32 }))).toBe(0x7fffffffffn);
    expect(prefixOf(SHIFTS, numberToHex(target, { size: 32 }))).toBe(0x807fffffffn);
  });

  it("tells a hash under the signers' target from one over it that keeps the same bits", () => {
    // The same 39 bits after 16 zero bits, and after 8.
    const bits = 0x2aaaaaaaaan;
    expect(prefixOf(SHIFTS, hashOf(bits))).toBe(bits);
    expect(prefixOf(SHIFTS, numberToHex(bits << 209n, { size: 32 }))).toBe(0xaaaaaaaaaan);
  });

  it('is cut with the shifts that the two difficulties of an opening give', () => {
    expect(shiftsFor(40_000n, 20_000n)).toEqual({ difficulty: 40_000n, signerShift: 15, operatorShift: 14 });
    expect(shiftsFor(1n << 40n, 1n)).toEqual({ difficulty: 1n << 40n, signerShift: 40, operatorShift: 0 });
    // With no operator list both are the signers'.
    expect(shiftsFor((1n << 41n) - 1n)).toEqual({ difficulty: (1n << 41n) - 1n, signerShift: 40, operatorShift: 40 });
  });
});

describe('a ranking whose words the contract no longer keeps', () => {
  const entry = (solutionHash: Hex, miner: number, claimNumber: bigint): RankedEntry => ({
    solutionHash,
    miner: `0x${miner.toString(16).padStart(40, '0')}`,
    keyRoot: `0x${miner.toString(16).padStart(64, '0')}`,
    claimNumber,
  });
  // Two solutions that share a prefix, the second under the earlier claim, and three others.
  const first = entry(hashOf(0x100n, 1n), 1, 3n);
  const second = entry(hashOf(0x100n, 2n), 2, 2n);
  const [low, high, last] = [entry(hashOf(0x80n), 3, 4n), entry(hashOf(0x200n), 4, 1n), entry(hashOf(0x300n), 5, 5n)];

  it('is what the reveals make in the order of the log: the lowest hashes, each held by its earliest claim', () => {
    const copied = entry(hashOf(0x20n), 2, 5n);
    const found = entry(hashOf(0x20n), 1, 3n);
    const pushedOut = entry(hashOf(0x50n), 3, 1n);
    const [lowest, middle] = [entry(hashOf(0x10n), 4, 4n), entry(hashOf(0x30n), 5, 2n)];
    expect(rankingOf([pushedOut, copied, middle, found, lowest], 3, SHIFTS)).toEqual([lowest, found, middle]);
    expect(rankingOf([copied, found], 3, SHIFTS)).toEqual([found]);
    expect(rankingOf([], 3, SHIFTS)).toEqual([]);
  });

  it('gives one place to two solutions that share a prefix, as the contract does, to the one under the earlier claim', () => {
    // By their whole hashes the two would hold two places, and push the highest hash out.
    expect(rankingOf([high, first, low, second], 3, SHIFTS)).toEqual([low, second, high]);
  });

  it('refuses a log the contract cannot have written', () => {
    // A reveal under a later claim, or under the same one, where an entry holds its prefix.
    expect(() => rankingOf([second, first], 3, SHIFTS)).toThrow(/which the contract refuses/);
    expect(() => rankingOf([first, first], 3, SHIFTS)).toThrow(/which the contract refuses/);
    // A solution that a full ranking has no place for, which the contract passes over with no event.
    expect(() => rankingOf([low, second, high, last], 3, SHIFTS)).toThrow(/below the last place of a full ranking/);
  });

  it("is replayed from the event log with the shifts of its opening's difficulties, once its storage has gone", async () => {
    const EPOCH = 2n;
    const [a, b, c, d, e] = ['a1', 'b2', 'c3', 'd4', 'e5'].map(address) as [Address, Address, Address, Address, Address];
    const ranked = (miner: Address, solutionHash: Hex, claimNumber: bigint, rank: bigint, blockNumber: bigint): Log =>
      logOf('SolutionRanked', { epoch: EPOCH, miner, payout: miner, nonce: 0n, solutionHash, keyRoot: word('ee'), claimNumber, rank }, blockNumber, SELECTION);
    const logs = [
      logOf('MiningOpened', { epoch: EPOCH, seedBlock: 200n, difficulty: SHIFTS.difficulty, seats: 2, standbys: 1 }, 200n, SELECTION),
      logOf('OperatorMiningOpened', { epoch: EPOCH, difficulty: 1n << 8n, places: 5 }, 200n, SELECTION),
      ranked(a, hashOf(0x300n), 1n, 0n, 210n),
      ranked(b, hashOf(0x100n, 1n), 3n, 0n, 220n),
      ranked(c, hashOf(0x200n), 4n, 1n, 230n),
      // Another solution with the prefix of the one in the first place, under an earlier claim, takes that place.
      logOf('SolutionDisplaced', { epoch: EPOCH, solutionHash: hashOf(0x100n, 2n), claimNumber: 3n }, 240n, SELECTION),
      ranked(d, hashOf(0x100n, 2n), 2n, 0n, 240n),
      ranked(e, hashOf(0x80n), 5n, 0n, 250n),
    ];
    const publicClient = {
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        if (functionName === 'RANKED_PLACES') return 3;
        throw reverted('error Selection__Expired(uint64)', [EPOCH]);
      }),
    };
    const selection = SelectionClient.attach({ publicClient, logs: async () => logs } as unknown as Evm, CEREMONY, SELECTION);
    expect(await selection.minedEpoch(EPOCH)).toMatchObject({ difficulty: SHIFTS.difficulty, operatorDifficulty: 1n << 8n });
    expect((await selection.ranking(EPOCH)).map((place) => place.miner)).toEqual([e, d, c]);
    // The entry that lost the place is found by its claim: the event names the hash of the reveal that took it.
    expect(await selection.displacements(EPOCH)).toEqual([{ miner: b, solutionHash: hashOf(0x100n, 2n), claimNumber: 3n }]);
  });

  it('is read from the contract until a later epoch takes its storage, and from the log after', async () => {
    const publicClient = {
      readContract: vi.fn(async ({ args }: { args: [bigint, boolean] }) => {
        // Epoch 7 took the storage of epoch 2, and epoch 3's is the oldest still there.
        if (args[0] === 2n) throw reverted('error Selection__Expired(uint64)', [2n]);
        return ['0x01'];
      }),
    };
    const selection = SelectionClient.attach({ publicClient } as unknown as Evm, miner.address, miner.address);
    await expect(whileKept(() => selection.words(2n))).resolves.toBeUndefined();
    await expect(whileKept(() => selection.words(3n))).resolves.toEqual(['0x01']);
    // Anything else that goes wrong is not taken for that.
    await expect(whileKept(() => Promise.reject(new Error('no answer')))).rejects.toThrow('no answer');
  });
});

describe('the seed a miner works on', () => {
  const EPOCH = 1n;
  const BLOCK_HASH = word('ab');
  const fromSeedBlock = seedFor(hexToBytes(BLOCK_HASH.slice(2)), EPOCH, SELECTION);
  /**
   * A client of a node at height `tip`, on a chain with or without the contract that serves the hashes
   * of blocks more than 256 back. The epoch's seed block is SEED_BLOCK, and `stored` is the seed the
   * contract holds for it, zero for none.
   */
  const clientAt = (tip: bigint, history: boolean, stored: Hex = word('00')): SelectionClient => {
    const publicClient = {
      readContract: async () => ({ seed: stored, seedBlock: SEED_BLOCK }),
      getBlockNumber: async () => tip,
      getCode: async () => (history ? '0x60' : undefined),
      getBlock: async () => ({ hash: BLOCK_HASH }),
    };
    return SelectionClient.attach({ publicClient } as unknown as Evm, CEREMONY, SELECTION);
  };

  it("is made from the hash of the seed block while that hash is in the contract's reach", async () => {
    expect(await clientAt(SEED_BLOCK, false).seed(EPOCH)).toEqual(fromSeedBlock);
    // The call that stores the seed lands a block after the tip at the earliest.
    expect(await clientAt(SEED_BLOCK + 255n, false).seed(EPOCH)).toEqual(fromSeedBlock);
    expect(await clientAt(SEED_BLOCK + 8190n, true).seed(EPOCH)).toEqual(fromSeedBlock);
  });

  it("is refused while the contract has not stored it and the seed block's hash is out of its reach", async () => {
    await expect(clientAt(SEED_BLOCK + 256n, false).seed(EPOCH)).rejects.toThrow(/out of the contract's reach/);
    await expect(clientAt(SEED_BLOCK + 8191n, true).seed(EPOCH)).rejects.toThrow(/out of the contract's reach/);
  });

  it('is the one the contract stored, however far back its seed block is', async () => {
    expect(await clientAt(SEED_BLOCK + 100_000n, false, word('cd')).seed(EPOCH)).toEqual(hexToBytes('cd'.repeat(32)));
  });
});
