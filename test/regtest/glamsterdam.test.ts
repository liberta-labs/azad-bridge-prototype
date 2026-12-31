// What a transaction did on a local chain, as the price tool reads it (src/glamsterdam.ts). One that
// posts many bytes pays the least they cost, and its receipt then hides what its call used. The tool runs
// the call again to find it. What a modular exponentiation costs follows the rules the chain runs, and
// the tool brings it to Ethereum's price on either. Start the nodes first (npm run regtest:up).
import { concat, createWalletClient, http, keccak256, numberToHex, type Hex } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig } from '../../src/config.ts';
import { connectAnvil, type Evm } from '../../src/evm.ts';
import { modexpRise, transactionWork, type TransactionWork } from '../../src/glamsterdam.ts';

/**
 * A program that writes one to the two storage words its data's first two words name, clears the one the
 * third names, and hashes all of its data.
 */
const PROGRAM = '60015f35556001602035555f60403555365f5f37365f205000';
/** A program that hands its data to the precompile of modular exponentiations and drops the answer. */
const MODEXP_PROGRAM = '365f5f375f5f365f60055afa00';
/** What that program's own steps cost for six words of data, the call to the precompile included. */
const MODEXP_PROGRAM_STEPS = 158n;
const deployCode = (program: string): Hex => {
  const size = (program.length / 2).toString(16).padStart(2, '0');
  return `0x60${size}600a5f3960${size}5ff3${program}`;
};

describe('what a transaction used', () => {
  let evm: Evm;
  let program: Hex;
  let modexpProgram: Hex;
  const sender = () => createWalletClient({ account: evm.account(0), chain: evm.chain, transport: http(evm.url) });

  beforeAll(async () => {
    evm = await connectAnvil(makeConfig().evm);
    const deploy = async (code: string): Promise<Hex> => {
      const hash = await sender().deployContract({ abi: [], bytecode: deployCode(code) });
      return (await evm.publicClient.waitForTransactionReceipt({ hash })).contractAddress!;
    };
    program = await deploy(PROGRAM);
    modexpProgram = await deploy(MODEXP_PROGRAM);
  });

  /** Sends a program some data, and reads what it did and paid. */
  const call = async (to: Hex, data: Hex): Promise<{ paid: bigint; work: TransactionWork }> => {
    const hash = await sender().sendTransaction({ to, data });
    const receipt = await evm.publicClient.waitForTransactionReceipt({ hash });
    return { paid: receipt.gasUsed, work: await transactionWork(evm, await evm.publicClient.getTransaction({ hash }), receipt) };
  };
  /** Sends the first program three words and `more` made-up ones. */
  const send = (words: number[], more = 0): Promise<{ paid: bigint; work: TransactionWork }> => {
    const madeUp = Array.from({ length: more }, (_, i) => keccak256(numberToHex(i, { size: 32 })));
    return call(program, concat([...words.map((n) => numberToHex(n, { size: 32 })), ...madeUp]));
  };
  /** What a transaction used past its start and what its bytes cost. */
  const executed = ({ gasUsed, zeroBytes, otherBytes }: TransactionWork): bigint => gasUsed - 21_000n - BigInt(4 * zeroBytes + 16 * otherBytes);

  it('is what it paid, where that is more than the least its bytes cost', async () => {
    const { paid, work } = await send([1, 2, 3]);
    expect(work).toMatchObject({ gasUsed: paid, fresh: 2, writtenOver: 0, cleared: 0 });
  });

  it('is read from its call run again, where it paid the least', async () => {
    const short = await send([4, 5, 1]);
    const long = await send([6, 7, 2], 350);
    for (const { work } of [short, long]) expect(work).toMatchObject({ fresh: 2, writtenOver: 0, cleared: 1 });
    expect(short.work.gasUsed).toBe(short.paid);
    expect(long.paid).toBe(21_000n + BigInt(10 * long.work.zeroBytes + 40 * long.work.otherBytes));
    // The two did the same but for the 350 words more: 3 gas for the copy of each and 6 for its hash, and
    // the memory they take.
    const memory = (words: bigint): bigint => 3n * words + (words * words) / 512n;
    expect(executed(long.work) - executed(short.work)).toBe(350n * 9n + memory(353n) - memory(3n));
  });

  it("brings a modular exponentiation to Ethereum's price, whichever rules the chain runs", async () => {
    const p = 2n ** 256n - 2n ** 32n - 977n;
    const data = concat([32n, 32n, 32n, 3n, p - 2n, p].map((n) => numberToHex(n, { size: 32 })));
    const { work } = await call(modexpProgram, data);
    expect(work.modexp).toBe(evm.fusaka ? 0n : modexpRise(data));
    // Since Fusaka it costs 16 for each bit of the exponent past its first.
    expect(executed(work) + work.modexp).toBe(MODEXP_PROGRAM_STEPS + 16n * 255n);
  });
});
