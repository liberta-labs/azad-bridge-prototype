// What the calls of each epoch cost, from a local chain's own receipts: every transaction to the
// selection and ceremony contracts, by the epoch it belongs to and the kind of call it is. A
// transaction's gas is the whole of it, with its base cost and its posted data. On a chain that
// carries one run alone this is the whole of each epoch, whoever sent the calls.
// Beside what each call paid stands what it would pay at the prices of the Glamsterdam upgrade
// (glamsterdam.ts).
import { decodeFunctionData, parseEventLogs, type Abi, type Address, type Hex, type Log } from 'viem';
import type { CeremonyClient } from './ceremonyClient.ts';
import { loadArtifact } from './evm.ts';
import { glamsterdamCost, transactionWork, type ChangedWords, type GlamsterdamCost } from './glamsterdam.ts';

/** What the calls of one kind cost in an epoch. */
export type CallCost = {
  count: number;
  total: bigint;
  min: bigint;
  max: bigint;
  blobs: number;
  /** The same calls at the new prices, and the most any one of them costs there. */
  glamsterdam: GlamsterdamCost & { max: GlamsterdamCost };
  /** The storage words they changed. */
  words: ChangedWords;
  /** What their modular exponentiations cost more on Ethereum than on the local chain, which `total` leaves out: nothing where the chain runs Fusaka's rules. */
  modexp: bigint;
};

/** An epoch's calls by kind. */
export type EpochLedger = Map<string, CallCost>;

/** Where the calls that belong to no epoch are kept: the deposit requests, and the calls to a run's other contracts. */
export const NO_EPOCH = 0n;

/** A contract beside the two an epoch's calls go to, whose calls a ledger keeps as well. */
export type OtherContract = { name: string; address: Address };

/** The calls that name no epoch, with the event whose epoch they belong to. */
const EPOCH_EVENT: Record<string, string> = { advance: 'EpochOpened', fixDrawSeed: 'DrawSeeded', fixSeed: 'SeedFixed' };

const most = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/**
 * Every epoch's ledger of a running chain. `read` takes in the blocks mined since the last time,
 * and has to be called before the chain lets go of the state they ran on, which the storage words
 * each call changed are read from.
 */
export class EpochLedgers {
  readonly epochs = new Map<bigint, EpochLedger>();
  readonly #client: CeremonyClient;
  readonly #contracts: Map<string, Abi>;
  readonly #others: Map<string, { name: string; abi: Abi }>;
  #next: bigint;

  /**
   * `from` is the first block it reads. The calls to `others` belong to no epoch, and are kept apart
   * by contract and call, as in ChallengePortal.mint.
   */
  constructor(client: CeremonyClient, from: bigint, others: OtherContract[] = []) {
    this.#client = client;
    this.#next = from;
    this.#others = new Map(others.map(({ name, address }) => [address.toLowerCase(), { name, abi: loadArtifact(name).abi }]));
    this.#contracts = new Map([
      [client.address.toLowerCase(), loadArtifact('Ceremony').abi],
      [client.selection.selection.toLowerCase(), loadArtifact('Selection').abi],
    ]);
  }

  /** Takes in every block up to the latest. Calls that reverted are left out. */
  async read(): Promise<void> {
    const { evm } = this.#client;
    const { publicClient } = evm;
    const latest = await publicClient.getBlockNumber({ cacheTime: 0 });
    for (; this.#next <= latest; this.#next++) {
      const block = await publicClient.getBlock({ blockNumber: this.#next, includeTransactions: true });
      for (const tx of block.transactions) {
        const other = this.#others.get(tx.to?.toLowerCase() ?? '');
        const abi = this.#contracts.get(tx.to?.toLowerCase() ?? '') ?? other?.abi;
        if (!abi) continue;
        const receipt = await publicClient.getTransactionReceipt({ hash: tx.hash });
        if (receipt.status !== 'success') continue;
        const { functionName, args } = decodeFunctionData({ abi, data: tx.input });
        if (functionName === 'start') continue;
        const work = await transactionWork(evm, tx, receipt);
        const ofEpoch = functionName === 'reveal' && args![2] === true ? 'reveal as operator' : functionName;
        this.#add(other ? NO_EPOCH : this.#epochOf(functionName, args, receipt.logs), other ? `${other.name}.${functionName}` : ofEpoch, {
          count: 1,
          total: receipt.gasUsed,
          min: receipt.gasUsed,
          max: receipt.gasUsed,
          blobs: ((tx as { blobVersionedHashes?: readonly Hex[] }).blobVersionedHashes ?? []).length,
          ...this.#atNewPrices(glamsterdamCost(work)),
          words: { fresh: work.fresh, writtenOver: work.writtenOver, cleared: work.cleared },
          modexp: work.modexp,
        });
      }
    }
  }

  #atNewPrices(cost: GlamsterdamCost): Pick<CallCost, 'glamsterdam'> {
    return { glamsterdam: { ...cost, max: cost } };
  }

  /** The epoch a call belongs to: the one it names first, or the one its event names. */
  #epochOf(functionName: string, args: readonly unknown[] | undefined, logs: Log[]): bigint {
    if (functionName === 'request') return NO_EPOCH;
    const eventName = EPOCH_EVENT[functionName];
    if (!eventName) return args![0] as bigint;
    const events = [...this.#contracts.values()].flatMap((abi) => parseEventLogs({ abi, logs, eventName })) as unknown as { args: { epoch: bigint } }[];
    return events[0]!.args.epoch;
  }

  #add(epoch: bigint, kind: string, call: CallCost): void {
    const ledger = this.epochs.get(epoch) ?? new Map<string, CallCost>();
    this.epochs.set(epoch, ledger);
    const sum = ledger.get(kind);
    if (!sum) {
      ledger.set(kind, call);
      return;
    }
    const [a, b] = [sum.glamsterdam, call.glamsterdam];
    ledger.set(kind, {
      count: sum.count + call.count,
      total: sum.total + call.total,
      min: call.min < sum.min ? call.min : sum.min,
      max: most(sum.max, call.max),
      blobs: sum.blobs + call.blobs,
      glamsterdam: {
        paid: a.paid + b.paid,
        execution: a.execution + b.execution,
        state: a.state + b.state,
        max: { paid: most(a.max.paid, b.max.paid), execution: most(a.max.execution, b.max.execution), state: most(a.max.state, b.max.state) },
      },
      words: {
        fresh: sum.words.fresh + call.words.fresh,
        writtenOver: sum.words.writtenOver + call.words.writtenOver,
        cleared: sum.words.cleared + call.words.cleared,
      },
      modexp: sum.modexp + call.modexp,
    });
  }
}

/** The gas of every call in a ledger. */
export function ledgerTotal(ledger: EpochLedger): bigint {
  return [...ledger.values()].reduce((sum, cost) => sum + cost.total, 0n);
}
