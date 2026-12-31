// What a transaction of a local chain would cost at the gas prices of Ethereum's Glamsterdam upgrade.
// The local chain cannot run the upgrade, so its cost is worked out from what the transaction did
// there: each price the upgrade changes is put in the place of the old one, and every other price is
// the same on both lists. The changes, from the pages of the EIPs, which can still change:
//
//   - A transaction that calls a contract and sends no ether starts at 15,000 gas, from 21,000
//     (EIP-2780).
//   - Changing a storage word costs 10,000 beside the access to it, from 2,800. One that held nothing
//     before costs 97,920 more, counted apart as state gas (EIP-8038 and EIP-8037).
//   - The first touch of an account costs 3,000, from 2,600 (EIP-8038).
//   - A transaction pays at least its start and 64 gas for each byte it posts, from 10 for a zero byte
//     and 40 for another (EIP-7976).
//
// A modular exponentiation costs three times as much since the Fusaka upgrade (EIP-7883), on both lists.
// A local chain that runs an earlier fork still charges the old price, and what it left out is added.
//
// State gas is counted apart from the rest, the execution gas: a block is full when either count
// reaches the block's limit, and the limit of one transaction (EIP-7825) holds for its execution gas
// alone. Its sender pays for both.
import { concat, numberToHex, pad, type Address, type Hex, type Transaction, type TransactionReceipt } from 'viem';
import type { Evm } from './evm.ts';

/** The local chain's node, asked for its record of a transaction. */
type Node = Pick<Evm['publicClient'], 'request'>;
/** A local chain, with what its rules say of the price of a modular exponentiation. */
type LocalChain = { publicClient: Node } & Pick<Evm, 'fusaka'>;

/** What a transaction that calls a contract, and sends it no ether, starts at. */
const START = { old: 21_000n, new: 15_000n };
/** A posted byte's price: what it costs beside the execution, and the least it costs in all. */
const ZERO_BYTE = 4n;
const OTHER_BYTE = 16n;
const LEAST_ZERO_BYTE = { old: 10n, new: 64n };
const LEAST_OTHER_BYTE = { old: 40n, new: 64n };
/**
 * A change to a storage word the transaction has read before, as most are. A word changed without a
 * read costs 100 gas less than that on the new list, and 100 more where it held something.
 */
const FRESH_WORD = { old: 20_000n, new: 10_100n };
const WORD_WRITTEN_OVER = { old: 2_900n, new: 10_100n };
/** What clearing a word gives back, up to a fifth of what the transaction used. */
const CLEARED_WORD_REFUND = { old: 4_800n, new: 11_616n };
/** The first touch of an account. */
const ACCOUNT = { old: 2_600n, new: 3_000n };
/** The address of the precompile that raises a number to a power by a modulus. */
const MODEXP = 5n;
/** The state gas of a storage word that held nothing: 64 bytes, at 1,530 gas a byte. */
export const STATE_GAS_OF_A_WORD = 64n * 1_530n;
/** The most execution gas one transaction may use (EIP-7825). */
export const TRANSACTION_GAS_LIMIT = 1n << 24n;

/** The storage words a transaction left changed: ones that held nothing before it, ones it wrote over and ones it cleared. */
export type ChangedWords = { fresh: number; writtenOver: number; cleared: number };

/** What a transaction did on the local chain, as far as the upgrade prices it differently. */
export type TransactionWork = ChangedWords & {
  /** The gas it used there: what it paid, unless it paid the least its bytes cost, which can be more. */
  gasUsed: bigint;
  /** The bytes it posted: how many are zero, and how many are not. */
  zeroBytes: number;
  otherBytes: number;
  /** How many contracts it reached beside the one it calls. */
  accounts: number;
  /** What its modular exponentiations cost more on Ethereum than on the local chain: nothing where that runs Fusaka's rules. */
  modexp: bigint;
};

/** What a transaction costs on the new price list. */
export type GlamsterdamCost = {
  /** What its sender pays. */
  paid: bigint;
  /** What counts towards the limits of a transaction and of a block as execution gas, the least a posted byte costs included. */
  execution: bigint;
  /** What counts towards a block's limit as state gas. */
  state: bigint;
};

const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** The new cost of a transaction that calls a contract and sends no ether, from what it did and used at the old prices. */
export function glamsterdamCost(work: TransactionWork): GlamsterdamCost {
  const [zeros, others] = [BigInt(work.zeroBytes), BigInt(work.otherBytes)];
  const [fresh, over, cleared] = [BigInt(work.fresh), BigInt(work.writtenOver), BigInt(work.cleared)];
  const posted = ZERO_BYTE * zeros + OTHER_BYTE * others;
  const newLeast = LEAST_ZERO_BYTE.new * zeros + LEAST_OTHER_BYTE.new * others;
  // What it used past its start.
  const used = work.gasUsed - START.old;
  if (used < posted) throw new Error(`A transaction that posts ${zeros + others} bytes used ${work.gasUsed} gas, less than its bytes cost`);
  const execution =
    used +
    fresh * (FRESH_WORD.new - FRESH_WORD.old) +
    (over + cleared) * (WORD_WRITTEN_OVER.new - WORD_WRITTEN_OVER.old) -
    cleared * (CLEARED_WORD_REFUND.new - CLEARED_WORD_REFUND.old) +
    BigInt(work.accounts) * (ACCOUNT.new - ACCOUNT.old) +
    work.modexp;
  const state = fresh * STATE_GAS_OF_A_WORD;
  return { paid: START.new + larger(execution + state, newLeast), execution: START.new + larger(execution, newLeast), state };
}

type AccountState = { storage?: Record<Hex, Hex> };
type StateChange = { pre: Record<Address, AccountState>; post: Record<Address, AccountState> };
type CallFrame = { to?: Address; input?: Hex; calls?: CallFrame[] };

/** The addresses Ethereum's precompiles sit at, whose touch costs nothing more. */
const isPrecompile = (address: string): boolean => BigInt(address) < 0x200n;

/**
 * What a modular exponentiation costs more since the Fusaka upgrade, from the precompile's input: the
 * lengths of the base, the exponent and the modulus, then the three. Each is one word, as the
 * contracts' are.
 */
export function modexpRise(input: Hex): bigint {
  const words = input.slice(2).match(/.{64}/g) ?? [];
  if (words.length !== 6 || words.slice(0, 3).some((length) => BigInt(`0x${length}`) !== 32n)) {
    throw new Error(`A modular exponentiation of other than three words has no price here: ${input}`);
  }
  const steps = 16n * BigInt(Math.max(BigInt(`0x${words[4]}`).toString(2).length - 1, 1));
  return larger(500n, steps) - larger(200n, steps / 3n);
}

/** The storage words a mined transaction left changed, by the contract that holds them, from the local chain's record of the state before and after it. */
export async function changedWords(client: Node, hash: Hex): Promise<Map<string, ChangedWords>> {
  const { pre, post } = (await client.request({
    method: 'debug_traceTransaction',
    params: [hash, { tracer: 'prestateTracer', tracerConfig: { diffMode: true } }],
  } as never)) as StateChange;
  const holds = (value: Hex | undefined): boolean => value !== undefined && BigInt(value) !== 0n;
  const changed = new Map<string, ChangedWords>();
  for (const address of new Set([...Object.keys(pre), ...Object.keys(post)]) as Set<Address>) {
    const before = pre[address]?.storage ?? {};
    const after = post[address]?.storage ?? {};
    const words: ChangedWords = { fresh: 0, writtenOver: 0, cleared: 0 };
    for (const slot of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<Hex>) {
      if (!holds(before[slot]) && holds(after[slot])) words.fresh++;
      else if (holds(before[slot]) && !holds(after[slot])) words.cleared++;
      else if (before[slot] !== after[slot]) words.writtenOver++;
    }
    if (words.fresh + words.writtenOver + words.cleared > 0) changed.set(address.toLowerCase(), words);
  }
  return changed;
}

/**
 * The code of a stand-in for a transaction's sender, which says what the call used. It calls the address
 * in the first word of its data with the rest of the data, and returns the gas that took and whether it
 * succeeded. It touches the address before, as a transaction has the contract it calls.
 */
const METER: Hex = '0x5f35803b50602036038060205f375a5f5f835f5f875af15a9190602052035f5260405ff3';
/** What the stand-in's own steps between its two readings of the gas cost. */
const METER_STEPS = 118n;

/** What the call of a transaction that succeeded used, past its start and its bytes, with nothing given back: it runs again on the state before its block, from a stand-in for its sender. */
async function gasOfCall(client: Node, tx: Transaction): Promise<bigint> {
  if (tx.transactionIndex !== 0) throw new Error(`Transaction ${tx.hash} is not the first of its block, so the state it ran on is not there to run it on again`);
  const call = { from: tx.from, to: tx.from, gas: numberToHex(TRANSACTION_GAS_LIMIT), data: concat([pad(tx.to!), tx.input]) };
  const params = [call, numberToHex(tx.blockNumber! - 1n), { [tx.from]: { code: METER } }];
  const result = (await client.request({ method: 'eth_call', params } as never)) as Hex;
  const [used, succeeded] = [BigInt(result.slice(0, 66)), BigInt(`0x${result.slice(66)}`)];
  if (succeeded !== 1n) throw new Error(`The call of transaction ${tx.hash} fails when it runs again`);
  return used - METER_STEPS;
}

/** What a mined transaction did on the local chain. The chain must still hold the state it ran on. */
export async function transactionWork({ publicClient: client, fusaka }: LocalChain, tx: Transaction, receipt: TransactionReceipt): Promise<TransactionWork> {
  if (tx.to === null || tx.value !== 0n) throw new Error(`Transaction ${tx.hash} sends ether or deploys a contract, which the new prices treat apart`);
  const top = (await client.request({ method: 'debug_traceTransaction', params: [tx.hash, { tracer: 'callTracer' }] } as never)) as CallFrame;
  const reached = new Set<string>();
  let modexp = 0n;
  const visit = (frame: CallFrame): void => {
    for (const call of frame.calls ?? []) {
      if (call.to && !isPrecompile(call.to)) reached.add(call.to.toLowerCase());
      if (!fusaka && call.to && BigInt(call.to) === MODEXP) modexp += modexpRise(call.input!);
      visit(call);
    }
  };
  visit(top);
  reached.delete(tx.to!.toLowerCase());
  reached.delete(tx.from.toLowerCase());
  const bytes = Buffer.from(tx.input.slice(2), 'hex');
  let zeroBytes = 0;
  for (const byte of bytes) if (byte === 0) zeroBytes++;
  const otherBytes = bytes.length - zeroBytes;
  const words = [...(await changedWords(client, tx.hash)).values()];
  const sum = (kind: keyof ChangedWords): number => words.reduce((total, w) => total + w[kind], 0);
  let gasUsed = receipt.gasUsed;
  if (gasUsed === START.old + LEAST_ZERO_BYTE.old * BigInt(zeroBytes) + LEAST_OTHER_BYTE.old * BigInt(otherBytes)) {
    // It paid the least its bytes cost, which says no more than that it used at most as much.
    const spent = START.old + ZERO_BYTE * BigInt(zeroBytes) + OTHER_BYTE * BigInt(otherBytes) + (await gasOfCall(client, tx));
    const back = CLEARED_WORD_REFUND.old * BigInt(sum('cleared'));
    gasUsed = spent - (back < spent / 5n ? back : spent / 5n);
  }
  return {
    gasUsed,
    zeroBytes,
    otherBytes,
    accounts: reached.size,
    modexp,
    fresh: sum('fresh'),
    writtenOver: sum('writtenOver'),
    cleared: sum('cleared'),
  };
}
