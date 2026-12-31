// STUB: the Blobstream relayer (SPEC.md section 8, settled; section 12, "Stage 2 build order", step
// 6a). It holds the one key `StubBlobstream` trusts, and posts the root over each new range of the
// Celestia node's blocks: from where the last range ended up to the node's latest block. Nothing
// checks it: the light client takes whatever root this key posts. The light client the design calls
// for is brought up to date by anyone, with a proof of Celestia's headers.
//
// A range is a transaction on the EVM chain, and Celestia makes a block every few seconds, so on a
// public chain the relayer waits a while between ranges: each range then covers many blocks.
//
// A range covers MAX_RANGE_BLOCKS at most, because the Celestia node refuses a tuple root over more.
// A relayer that is further behind, after it was stopped for a while, catches up over several
// ranges, one each tick, and only a range that reaches the node's latest block starts the wait.
import type { Address } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { bytesToHex } from '../bytes.ts';
import type { CelestiaNode } from '../celestia.ts';
import { loadArtifact, sendCall, type Evm } from '../evm.ts';
import type { ClientLog } from './common.ts';

/** The most blocks one range covers: the Celestia node's limit for a tuple root. */
export const MAX_RANGE_BLOCKS = 10_000n;

export type BlobstreamRelayerOptions = {
  evm: Evm;
  /** The stub light client. */
  lightClient: Address;
  celestia: CelestiaNode;
  /** The height the first range starts at, when the light client holds none yet. By default 1, the stand-in's first block. */
  firstBlock?: bigint;
  /** The least time between two ranges, in milliseconds. By default a range goes out at every tick that finds new blocks. */
  everyMs?: number;
  /** STUB: the relayer's account, which the light client was deployed with. */
  account: HDAccount;
  log: ClientLog;
};

export class BlobstreamRelayer {
  readonly #o: BlobstreamRelayerOptions;
  readonly #abi = loadArtifact('StubBlobstream').abi;
  /** When this process last posted a range, in milliseconds since the epoch. */
  #postedAt = 0;

  constructor(options: BlobstreamRelayerOptions) {
    this.#o = options;
  }

  /**
   * Posts the next range of the node's blocks that the light client does not hold yet, if there
   * are any and the last range that reached the node's latest block is old enough.
   */
  async tick(): Promise<void> {
    const { evm, lightClient, celestia, account, log } = this.#o;
    if (Date.now() - this.#postedAt < (this.#o.everyMs ?? 0)) return;
    const head = await celestia.head();
    const latest = (await evm.publicClient.readContract({ address: lightClient, abi: this.#abi, functionName: 'latestBlock', args: [] })) as bigint;
    // Each range after the first starts where the last ended.
    const start = latest === 0n ? (this.#o.firstBlock ?? 1n) : latest;
    if (head < start) return;
    const end = rangeEnd(start, head);
    const root = await celestia.tupleRoot(start, end);
    await sendCall(evm, account, { address: lightClient, abi: this.#abi, functionName: 'postRange', args: [start, end, `0x${bytesToHex(root)}`] });
    if (end > head) this.#postedAt = Date.now();
    log('range posted', { start, end });
  }
}

/**
 * Where a range from `start` ends, exclusive: just past the node's latest block, `head`, or
 * MAX_RANGE_BLOCKS past `start` when that comes first.
 */
export function rangeEnd(start: bigint, head: bigint): bigint {
  const capped = start + MAX_RANGE_BLOCKS;
  return head + 1n < capped ? head + 1n : capped;
}
