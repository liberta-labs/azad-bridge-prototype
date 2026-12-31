// What a local chain's transaction costs at the prices of the Glamsterdam upgrade (src/glamsterdam.ts).
// Each case is a made-up program that a local chain ran at the old prices, and that Sepolia, which runs
// the upgrade, charged for when it simulated the same call on the same storage.
import { describe, expect, it } from 'vitest';
import { glamsterdamCost, modexpRise, STATE_GAS_OF_A_WORD, type TransactionWork } from '../../src/glamsterdam.ts';

const nothing: TransactionWork = { gasUsed: 21_000n, zeroBytes: 0, otherBytes: 0, accounts: 0, fresh: 0, writtenOver: 0, cleared: 0, modexp: 0n };

describe('the cost of a transaction at the new prices', () => {
  it('starts lower for a call that does nothing', () => {
    expect(glamsterdamCost(nothing)).toEqual({ paid: 15_000n, execution: 15_000n, state: 0n });
  });

  it('agrees with Sepolia on words written over and fresh ones, with other contracts reached', () => {
    const tickets = { ...nothing, gasUsed: 275_499n, zeroBytes: 500, otherBytes: 400, accounts: 5, fresh: 2, writtenOver: 14 };
    expect(glamsterdamCost(tickets).paid).toBe(548_339n);
    const opening = { ...nothing, gasUsed: 4_908_994n, otherBytes: 4, accounts: 3, fresh: 120, writtenOver: 250 };
    expect(glamsterdamCost(opening)).toEqual({ paid: 17_266_594n, execution: 5_516_194n, state: 11_750_400n });
  });

  it('agrees with Sepolia on a large post, which pays the least its bytes cost', () => {
    const post = { ...nothing, gasUsed: 2_403_000n, zeroBytes: 600, otherBytes: 59_400, fresh: 1, writtenOver: 2 };
    // The word's state gas is inside what the post pays, and still counts towards a block's state gas.
    expect(glamsterdamCost(post)).toEqual({ paid: 3_855_000n, execution: 3_855_000n, state: STATE_GAS_OF_A_WORD });
  });

  it('is at most 100 gas over Sepolia for each word written without being read', () => {
    const claim = { ...nothing, gasUsed: 36_619n, zeroBytes: 60, otherBytes: 72, writtenOver: 2 };
    expect(glamsterdamCost(claim).paid - 44_919n).toBe(100n);
  });

  it('agrees with Sepolia on modular exponentiations, at the price Ethereum has charged since Osaka', () => {
    const word = (n: bigint): string => n.toString(16).padStart(64, '0');
    const p = 2n ** 256n - 2n ** 32n - 977n;
    const input = (exponent: bigint, length = 32n): `0x${string}` => `0x${[length, 32n, 32n, 3n, exponent, p].map(word).join('')}`;
    expect(modexpRise(input(p - 2n))).toBe(2_720n);
    // Both prices have a least.
    expect(modexpRise(input(3n))).toBe(300n);
    expect(() => modexpRise(input(p - 2n, 64n))).toThrow('no price here');
    const ten = { ...nothing, gasUsed: 35_862n, modexp: 10n * modexpRise(input(p - 2n)) };
    expect(glamsterdamCost(ten).paid).toBe(57_062n);
  });

  it('pays for what it did where that comes to more than the least its bytes cost', () => {
    // Two fresh words and 5,000 gas more behind 1,000 bytes. Its execution gas alone is under the least.
    const work = { ...nothing, gasUsed: 21_000n + 16_000n + 2n * 22_100n + 5_000n, otherBytes: 1_000, fresh: 2 };
    const executed = 16_000n + 2n * 12_200n + 5_000n;
    expect(glamsterdamCost(work)).toEqual({ paid: 15_000n + executed + 2n * STATE_GAS_OF_A_WORD, execution: 15_000n + 64_000n, state: 2n * STATE_GAS_OF_A_WORD });
  });

  it('refuses a transaction that used less than its bytes cost', () => {
    expect(() => glamsterdamCost({ ...nothing, gasUsed: 21_100n, otherBytes: 100 })).toThrow('less than its bytes cost');
  });
});
