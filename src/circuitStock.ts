// An operator's way through the circuit check on a local chain, for runs that need cleared stock
// (SPEC.md section 12, stage 2, build order step 4): commit to copies, record the draw, post the
// opened copies' seeds and the kept copies' places, and clear once the dispute window has passed.
//
// STUB, for local runs only: the entries are made up from a label, the seeds are zeros, and every
// place names share 0 of a made-up block, which a made-up range of the light client holds, with a
// made-up commitment. The contract checks none of them unless someone disputes the commit, and
// nobody does in these runs. A real operator commits real circuits' entries, posts their seeds, and
// reports where its kept copies landed on Celestia.
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { Address, Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { blockHeaderRlp } from './blockHeader.ts';
import { bytesToHex } from './bytes.ts';
import { BLOBS, encodeReport } from './celestia.ts';
import { ENTRY_BYTES } from './challengeSet.ts';
import { loadArtifact, sendCall, type Evm } from './evm.ts';

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

/** A posted seed (CircuitCheck.SEED_BYTES). */
const SEED_BYTES = 32;
/** STUB: the made-up block every made-up place names. */
const MADE_UP_BLOCK = 1n;

/** STUB: a made-up entry for one copy of a commit: seven hashes of a label. */
export function madeUpEntry(label: string, copy: number): Uint8Array {
  return concatBytes(...Array.from({ length: ENTRY_BYTES / 32 }, (_, w) => sha256(utf8ToBytes(`azad-btc/made-up-entry/${label}/${copy}/${w}`))));
}

type Commit = {
  drawBlock: bigint;
  seedsBlock: bigint;
  reportBlock: bigint;
  copies: number;
  kept: readonly [bigint, bigint];
};

export class CircuitStock {
  readonly #abi = loadArtifact('CircuitCheck').abi;

  constructor(
    readonly evm: Evm,
    readonly address: Address,
  ) {}

  async commitOf(operator: Address, number: bigint): Promise<Commit> {
    const c = (await this.evm.publicClient.readContract({ address: this.address, abi: this.#abi, functionName: 'commitOf', args: [operator, number] })) as {
      drawBlock: bigint;
      seedsBlock: bigint;
      reportBlock: bigint;
      copies: number;
      kept: readonly [bigint, bigint];
    };
    return { drawBlock: c.drawBlock, seedsBlock: c.seedsBlock, reportBlock: c.reportBlock, copies: Number(c.copies), kept: c.kept };
  }

  /**
   * STUB: has the light client hold a made-up range of one block, `MADE_UP_BLOCK`, from its
   * relayer's account, unless it holds a range already. Every made-up place names that block.
   */
  async postMadeUpRange(lightClient: Address, relayer: HDAccount): Promise<void> {
    const abi = loadArtifact('StubBlobstream').abi;
    if (((await this.evm.publicClient.readContract({ address: lightClient, abi, functionName: 'latestBlock', args: [] })) as bigint) !== 0n) return;
    const root = sha256(utf8ToBytes('azad-btc/made-up-range'));
    await sendCall(this.evm, relayer, { address: lightClient, abi, functionName: 'postRange', args: [MADE_UP_BLOCK, MADE_UP_BLOCK + 1n, hex(root)] });
  }

  /** Posts the operator's circuit bond, which it must hold in the bond token. */
  async postBond(operator: HDAccount, token: Address, amount: bigint): Promise<void> {
    await sendCall(this.evm, operator, { address: token, abi: loadArtifact('StubBridgedToken').abi, functionName: 'approve', args: [this.address, amount] });
    await sendCall(this.evm, operator, { address: this.address, abi: this.#abi, functionName: 'postBond', args: [] });
  }

  /**
   * Takes one commit of `entries` all the way to the stock on a local chain, mining the blocks
   * each step waits for. Returns the positions the draw kept. The light client must hold the made-up
   * range first (`postMadeUpRange`).
   */
  async commitAndClear(operator: HDAccount, number: bigint, entries: Uint8Array[], anyone: HDAccount): Promise<number[]> {
    const test = this.evm.testClient;
    if (!test) throw new Error('Clearing a commit by mining its waits needs a local chain');
    const call = (from: HDAccount, functionName: string, args: unknown[]): Promise<Hex> =>
      sendCall(this.evm, from, { address: this.address, abi: this.#abi, functionName, args });

    await call(operator, 'commit', [number, hex(concatBytes(...entries))]);
    let commit = await this.commitOf(operator.address, number);
    // The draw reads the random value of its block, which has to be in the past.
    const now = await this.evm.publicClient.getBlockNumber({ cacheTime: 0 });
    if (now <= commit.drawBlock) await test.mine({ blocks: Number(commit.drawBlock - now + 1n) });
    await call(anyone, 'recordDraw', [operator.address, number, hex(await blockHeaderRlp(this.evm, commit.drawBlock))]);
    commit = await this.commitOf(operator.address, number);
    const kept = keptPositions(commit);
    const opened = commit.copies - kept.length;
    await call(operator, 'postSeeds', [number, hex(new Uint8Array(opened * SEED_BYTES))]);
    const places = Array.from({ length: kept.length * BLOBS }, (_, i) => ({
      height: MADE_UP_BLOCK,
      start: 0,
      commitment: sha256(utf8ToBytes(`azad-btc/made-up-commitment/${operator.address}/${number}/${i}`)),
    }));
    await call(operator, 'reportPlaces', [number, hex(encodeReport(places))]);
    commit = await this.commitOf(operator.address, number);
    const window = (await this.evm.publicClient.readContract({ address: this.address, abi: this.#abi, functionName: 'DISPUTE_WINDOW', args: [] })) as bigint;
    const last = commit.seedsBlock > commit.reportBlock ? commit.seedsBlock : commit.reportBlock;
    const tip = await this.evm.publicClient.getBlockNumber({ cacheTime: 0 });
    if (tip <= last + window) await test.mine({ blocks: Number(last + window - tip + 1n) });
    await call(anyone, 'clear', [operator.address, number]);
    return kept;
  }
}

/** The positions a commit's draw keeps, in increasing order. */
export function keptPositions(commit: Pick<Commit, 'copies' | 'kept'>): number[] {
  const kept: number[] = [];
  for (let p = 0; p < commit.copies; p++) {
    if ((commit.kept[p >> 8]! >> BigInt(p & 255)) & 1n) kept.push(p);
  }
  return kept;
}
