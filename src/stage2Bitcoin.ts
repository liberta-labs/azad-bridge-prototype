// What the stage 2 clients read of Bitcoin in common (SPEC.md section 12): a transaction as the
// node holds it, the forms the contracts take a transaction and its ID in, where a transaction is
// once the header source counts enough confirmations of its block, the payments of withdrawals,
// which carry their tag in a data output, and the transactions that look like deposits, with the
// spends of their tickets.
//
// The node may be pruned and keep no transaction index, as the project's signet node is. Such a
// node finds a transaction by its ID only while it waits in the mempool, so a confirmed one is
// looked for in the node's recent blocks.
import { existsSync, readFileSync } from 'node:fs';
import { RawTx } from '@scure/btc-signer';
import type { Address, Hex } from 'viem';
import { inclusionOf } from './bitcoinProof.ts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { FIRST_TICKET_VOUT } from './challengeSet.ts';
import { replaceFileSync } from './clients/common.ts';
import { loadArtifact, type Evm } from './evm.ts';
import { RpcError, type BitcoinRpc } from './rpc.ts';
import type { SignedStage2 } from './signedSet.ts';

/** Where a transaction is on Bitcoin, as the contracts take it (ChallengePortal.Inclusion). */
export type ProvenInclusion = { blockHash: Hex; index: bigint; proof: Hex[] };

/**
 * How many blocks back from the tip a node without a transaction index is searched: a week of
 * blocks at Bitcoin's pace. A transaction that confirmed further back is not found on such a node.
 */
export const RECENT_BLOCKS = 1008;

/**
 * A transaction as the node holds it: its bytes, and its block once it has confirmed. Undefined
 * for one the node has not seen, and, on a node without a transaction index, for one that
 * confirmed more than RECENT_BLOCKS blocks back.
 */
export async function txOf(rpc: BitcoinRpc, txidShown: string): Promise<{ hex: string; blockHash?: string; height?: number } | undefined> {
  try {
    const tx = await rpc.call<{ hex: string; blockhash?: string }>('getrawtransaction', [txidShown, true]);
    if (!tx.blockhash) return { hex: tx.hex };
    const header = await rpc.call<{ height: number; confirmations: number }>('getblockheader', [tx.blockhash]);
    // The transaction index still names the block of a transaction a reorganization took off the
    // chain. Such a transaction is not in the mempool either, which the node would have answered from.
    if (header.confirmations < 0) return undefined;
    return { hex: tx.hex, blockHash: tx.blockhash, height: header.height };
  } catch (err) {
    if (!(err instanceof RpcError)) throw err;
  }
  if (await hasTxIndex(rpc)) return undefined;
  const block = await recentBlocksOf(rpc).find(txidShown);
  if (!block) return undefined;
  // Told the block, the node reads the transaction from it.
  const tx = await rpc.call<{ hex: string }>('getrawtransaction', [txidShown, true, block.hash]);
  return { hex: tx.hex, blockHash: block.hash, height: block.height };
}

/** Whether each node connection's node keeps a transaction index, asked once. */
const txIndexed = new WeakMap<BitcoinRpc, Promise<boolean>>();

function hasTxIndex(rpc: BitcoinRpc): Promise<boolean> {
  let known = txIndexed.get(rpc);
  if (!known) {
    known = rpc.call<Record<string, unknown>>('getindexinfo', ['txindex']).then((indexes) => 'txindex' in indexes);
    // A failed ask is not kept, so the next lookup asks again.
    known.catch(() => txIndexed.delete(rpc));
    txIndexed.set(rpc, known);
  }
  return known;
}

/** Each node connection's recent blocks. */
const recentBlocks = new WeakMap<BitcoinRpc, RecentBlocks>();

function recentBlocksOf(rpc: BitcoinRpc): RecentBlocks {
  let blocks = recentBlocks.get(rpc);
  if (!blocks) {
    blocks = new RecentBlocks(rpc);
    recentBlocks.set(rpc, blocks);
  }
  return blocks;
}

/**
 * Whether a block just read names another parent than the block kept under it: a reorganization
 * replaced that one after it was read. Bitcoin Core names the parent of every block but the first.
 */
function parentReplaced(block: { previousblockhash?: string }, below: string | undefined): boolean {
  return below !== undefined && block.previousblockhash !== undefined && block.previousblockhash !== below;
}

/**
 * The lowest of the heights under `next`, down to `lowest`, whose kept hash is no longer the hash of
 * the node's block there, or `next` where the highest one kept still is. A reorganization replaces
 * blocks from the top down, so the hashes kept are checked from the highest down to the first that is
 * still the node's.
 */
async function lowestReplaced(rpc: BitcoinRpc, hashes: ReadonlyMap<number, string>, next: number, lowest = 0): Promise<number> {
  for (let height = next - 1; height >= lowest && hashes.has(height); height--) {
    if ((await rpc.call<string>('getblockhash', [height])) === hashes.get(height)) break;
    next = height;
  }
  return next;
}

/**
 * The IDs of the transactions in a node's last RECENT_BLOCKS blocks. Each block is read once, and
 * read again only when a reorganization has replaced it, also one that happens while a search reads.
 */
export class RecentBlocks {
  readonly #rpc: BitcoinRpc;
  /** The blocks read, by height. */
  readonly #byHeight = new Map<number, { hash: string; txids: Set<string> }>();
  /** The highest height the node has pruned, as far as a block read has shown. */
  #pruned = -1;
  /** One search at a time, so two do not read the same blocks. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(rpc: BitcoinRpc) {
    this.#rpc = rpc;
  }

  /** The block, as Bitcoin Core shows its hash, and the height a transaction confirmed at. Undefined when no recent block holds it. */
  find(txidShown: string): Promise<{ hash: string; height: number } | undefined> {
    const search = this.#queue.then(() => this.#find(txidShown));
    this.#queue = search.catch(() => undefined);
    return search;
  }

  async #find(txidShown: string): Promise<{ hash: string; height: number } | undefined> {
    const tip = await this.#rpc.call<number>('getblockcount');
    const lowest = Math.max(0, tip - RECENT_BLOCKS + 1, this.#pruned + 1);
    for (const height of [...this.#byHeight.keys()]) if (height < lowest) this.#byHeight.delete(height);
    // A reorganization replaces blocks from the top down, so the blocks read are checked from the
    // highest down to the first that is still the node's.
    const heights = [...this.#byHeight.keys()].sort((a, b) => b - a);
    for (const height of heights) {
      if (height <= tip && (await this.#rpc.call<string>('getblockhash', [height])) === this.#byHeight.get(height)!.hash) break;
      this.#byHeight.delete(height);
    }
    for (let height = lowest; height <= tip; height++) {
      if (this.#byHeight.has(height)) continue;
      const hash = await this.#rpc.call<string>('getblockhash', [height]);
      let block: { tx: string[]; previousblockhash?: string };
      try {
        block = await this.#rpc.call<{ tx: string[]; previousblockhash?: string }>('getblock', [hash, 1]);
      } catch (err) {
        // A pruned node keeps no blocks under a height, which the search then starts above.
        if (!(err instanceof RpcError && /pruned/i.test(err.message))) throw err;
        this.#pruned = height;
        continue;
      }
      if (parentReplaced(block, this.#byHeight.get(height - 1)?.hash)) {
        // A reorganization replaced blocks under this one while the search read them. Those no longer
        // the node's are dropped, and the search reads on from its lowest height, past the blocks held.
        this.#byHeight.delete(height - 1);
        for (let at = height - 2; this.#byHeight.has(at) && (await this.#rpc.call<string>('getblockhash', [at])) !== this.#byHeight.get(at)!.hash; at--) {
          this.#byHeight.delete(at);
        }
        height = lowest - 1;
        continue;
      }
      this.#byHeight.set(height, { hash, txids: new Set(block.tx) });
    }
    for (const [height, block] of this.#byHeight) if (block.txids.has(txidShown)) return { hash: block.hash, height };
    return undefined;
  }
}

/** Whether an output is spent, by a block or by a transaction in the node's mempool. */
export async function isSpent(rpc: BitcoinRpc, txidShown: string, vout: number): Promise<boolean> {
  return (await rpc.call<unknown>('gettxout', [txidShown, vout, true])) === null;
}

/**
 * Whether a block spends an output of a transaction that is itself in a block. A spend that only
 * waits in the mempool does not count: whoever sent it can replace it, or let it leave the mempool
 * unmined, and the output is then as it was. The node answers the same for an output of a
 * transaction that is in no block, so the caller must know that the transaction is in one.
 */
export async function isSpentInBlock(rpc: BitcoinRpc, txidShown: string, vout: number): Promise<boolean> {
  return (await rpc.call<unknown>('gettxout', [txidShown, vout, false])) === null;
}

/** Whether a block the node once had in its chain has left it: a reorganization replaced it. */
export async function leftChain(rpc: BitcoinRpc, blockHashShown: string): Promise<boolean> {
  return (await rpc.call<{ confirmations: number }>('getblockheader', [blockHashShown])).confirmations < 0;
}

/** A transaction ID in the byte order it takes inside an input, which is how the contracts take one. */
export function inputOrder(txidShown: string): Hex {
  return `0x${bytesToHex(hexToBytes(txidShown).reverse())}`;
}

/** A transaction in the form its ID is the hash of: without witnesses. */
export function unsigned(raw: Uint8Array): Hex {
  return `0x${bytesToHex(RawTx.encode({ ...RawTx.decode(raw), segwitFlag: false, witnesses: undefined }))}`;
}

/** A deposit's claims and proof transactions, as the portal takes them (ChallengePortal.Transactions). */
export function transactionsOf(w: { signed: SignedStage2 }): { claimTxids: Hex[]; proofTxids: Hex[] } {
  return {
    claimTxids: w.signed.set.operators.map((o) => inputOrder(o.claim.txid)),
    proofTxids: w.signed.set.operators.map((o) => inputOrder(o.proof.txid)),
  };
}

/**
 * Where a transaction is on Bitcoin, once the header source counts at least `confirmations` of
 * its block. Undefined before then, and for a transaction that has not confirmed.
 */
export async function provenInclusion(evm: Evm, headers: Address, rpc: BitcoinRpc, txidShown: string, confirmations: bigint): Promise<ProvenInclusion | undefined> {
  const tx = await txOf(rpc, txidShown);
  if (!tx?.blockHash) return undefined;
  const at = await inclusionOf(rpc, txidShown, tx.blockHash);
  const blockHash: Hex = `0x${bytesToHex(at.blockHash)}`;
  const have = (await evm.publicClient.readContract({
    address: headers,
    abi: loadArtifact('StubHeaderSource').abi,
    functionName: 'confirmations',
    args: [blockHash],
  })) as bigint;
  if (have < confirmations) return undefined;
  return { blockHash, index: BigInt(at.index), proof: at.proof.map((h) => `0x${bytesToHex(h)}` as Hex) };
}

type Output = { script: string; sats: bigint };
type DecodedTx = { txid: string; vout: { value: number; scriptPubKey: { hex: string } }[] };

/**
 * Finds the payments of withdrawals on Bitcoin by their tag, in blocks and among the transactions
 * waiting in the node's mempool. It reads each block and each waiting transaction once, from the
 * height it starts at.
 */
export class TagScanner {
  readonly #rpc: BitcoinRpc;
  readonly #from: number;
  #next: number;
  /** The hash of each block read, by height, so a block a reorganization replaced is read again. */
  readonly #hashes = new Map<number, string>();
  /** Every transaction seen with a tag's data output, by the tag in hex. */
  readonly #tagged = new Map<string, { txid: string; outputs: Output[] }[]>();
  readonly #seenWaiting = new Set<string>();

  constructor(rpc: BitcoinRpc, fromHeight: number) {
    this.#rpc = rpc;
    this.#from = fromHeight;
    this.#next = fromHeight;
  }

  /**
   * Every transaction seen so far that carries `tag` in a data output and pays at least `sats` to
   * `script`, as Bitcoin Core shows their IDs. One seen waiting may have been replaced since.
   */
  async find(tag: Uint8Array, script: Uint8Array, sats: bigint): Promise<string[]> {
    await this.#scan();
    const want = bytesToHex(script);
    const tagged = this.#tagged.get(bytesToHex(tag)) ?? [];
    return tagged.filter((tx) => tx.outputs.some((o) => o.script === want && o.sats >= sats)).map((tx) => tx.txid);
  }

  async #scan(): Promise<void> {
    const tip = await this.#rpc.call<number>('getblockcount');
    // Blocks a reorganization replaced are read again, from the lowest one replaced.
    this.#next = await lowestReplaced(this.#rpc, this.#hashes, Math.min(this.#next, tip + 1), this.#from);
    while (this.#next <= tip) {
      const hash = await this.#rpc.call<string>('getblockhash', [this.#next]);
      const block = await this.#rpc.call<{ tx: DecodedTx[]; previousblockhash?: string }>('getblock', [hash, 2]);
      if (parentReplaced(block, this.#hashes.get(this.#next - 1))) {
        // So does one that replaced blocks under this one while they were read.
        this.#next = Math.min(await lowestReplaced(this.#rpc, this.#hashes, this.#next, this.#from), this.#next - 1);
        continue;
      }
      for (const tx of block.tx) this.#note(tx);
      this.#hashes.set(this.#next, hash);
      this.#next++;
    }
    for (const txid of await this.#rpc.call<string[]>('getrawmempool')) {
      if (this.#seenWaiting.has(txid)) continue;
      try {
        this.#note(await this.#rpc.call<DecodedTx>('getrawtransaction', [txid, true]));
        this.#seenWaiting.add(txid);
      } catch (err) {
        // Mined or replaced since the mempool was listed: a block scan finds it if it was mined.
        if (!(err instanceof RpcError)) throw err;
      }
    }
  }

  #note(tx: DecodedTx): void {
    const outputs = tx.vout.map((o) => ({ script: o.scriptPubKey.hex, sats: BigInt(Math.round(o.value * 1e8)) }));
    for (const o of outputs) {
      // OP_RETURN and a push of 32 bytes: the shape of `tagScript`.
      if (o.script.length !== 68 || !o.script.startsWith('6a20')) continue;
      const tag = o.script.slice(4);
      const known = this.#tagged.get(tag) ?? [];
      if (!known.some((k) => k.txid === tx.txid)) known.push({ txid: tx.txid, outputs });
      this.#tagged.set(tag, known);
    }
  }
}

/**
 * A deposit transaction's data output in hex: OP_RETURN, then a push of 40 bytes, which are the
 * request's claim value and its ID, the ID in the last eight (ChallengeGraph).
 */
const DEPOSIT_DATA_PUSH = '6a28';
const DEPOSIT_DATA_HEX = 2 * (2 + 40);
const REQUEST_ID_HEX = 2 * 8;
/** Where a deposit transaction has its data output (ChallengeGraph). Its tickets follow it, from FIRST_TICKET_VOUT. */
const DEPOSIT_DATA_VOUT = 1;

/** A transaction in a block that has a deposit's shape: the request ID its data output names, and the height of its block. */
export type SeenDeposit = { id: bigint; height: number };

/**
 * A spend, in a block, of a ticket of a transaction seen with a deposit's shape: that transaction,
 * the ticket's place among its tickets, the transaction that spends it, both by their IDs as Bitcoin
 * Core shows them, and the height of the spend's block.
 */
export type SeenClaim = { deposit: string; place: number; by: string; height: number };

export type ClaimScannerOptions = {
  /** The file the scan keeps what it has read in. Its folder must exist. */
  file: string;
  /** How many tickets a deposit pays: the operators of a request. */
  tickets: number;
  /** How many blocks under the tip a scanner with nothing kept starts. */
  startBack: number;
  /**
   * How many of the latest blocks read keep their hash, at least one. A reorganization that replaced
   * no more than these is noticed.
   */
  reorgBlocks: number;
};

type ScannedTx = { txid: string; vin?: { txid?: string; vout?: number }[]; vout: { scriptPubKey: { hex: string } }[] };
/** What the scan's file holds. A request ID is a decimal string in it. */
type KeptScan = {
  next: number;
  blocks: [number, string][];
  deposits: [string, { id: string; height: number }][];
  claims: SeenClaim[];
  skipped?: boolean;
};

/**
 * Finds what may be a claim on a deposit, from Bitcoin alone. It reads each block once, and notes
 * every transaction in it with a deposit's shape, and every spend of a ticket of a transaction it
 * noted before. Only a spend of a ticket can be a claim. So whoever follows the scan works a request
 * out when something may have claimed its deposit, and not for every request posted or for every
 * transaction that only looks like a deposit. Nothing is read from any other chain here.
 *
 * What it has noted and the height it has read to are kept in a file, which is written whole after
 * each scan that changed them. A scanner started again reads on from there, so it finds what was
 * mined while none ran. Blocks a reorganization replaced are read again, after what was noted in
 * them is forgotten, also when the reorganization happens while a scan reads: each block read must
 * name the block read under it as its parent. Transactions waiting in the mempool are not read.
 *
 * The blocks under the height a first scan starts at, and those the node has pruned, are never read.
 * The scan says so (`skipped`), so its follower can find their deposits another way (`add`).
 */
export class ClaimScanner {
  readonly #rpc: BitcoinRpc;
  readonly #o: ClaimScannerOptions;
  /** The next height to read. Undefined until a scanner with nothing kept has scanned. */
  #next?: number;
  /** The hash of each of the latest blocks read, by height. */
  readonly #hashes = new Map<number, string>();
  /** Every transaction noted with a deposit's shape, by its ID as Bitcoin Core shows it. */
  readonly #deposits = new Map<string, SeenDeposit>();
  #claims: SeenClaim[] = [];
  #skipped = false;

  constructor(rpc: BitcoinRpc, options: ClaimScannerOptions) {
    // A scan that keeps the hash of no block it read notices no reorganization.
    if (!Number.isInteger(options.reorgBlocks) || options.reorgBlocks < 1) throw new Error(`reorgBlocks must be a whole number of at least 1, not ${options.reorgBlocks}`);
    this.#rpc = rpc;
    this.#o = options;
    if (!existsSync(options.file)) return;
    const kept = JSON.parse(readFileSync(options.file, 'utf8')) as KeptScan;
    this.#next = kept.next;
    for (const [height, hash] of kept.blocks) this.#hashes.set(height, hash);
    for (const [txid, seen] of kept.deposits) this.#deposits.set(txid, { id: BigInt(seen.id), height: seen.height });
    this.#claims = kept.claims;
    this.#skipped = kept.skipped === true;
  }

  /** Every transaction noted with a deposit's shape and not forgotten, by its ID as Bitcoin Core shows it. */
  get deposits(): ReadonlyMap<string, SeenDeposit> {
    return this.#deposits;
  }

  /** Every spend noted of a ticket of one of `deposits`. */
  get claims(): readonly SeenClaim[] {
    return this.#claims;
  }

  /**
   * Whether the scan has passed over blocks, which may hold deposits it never noted: those under the
   * height its first scan started at, and those the node had pruned. It stays so, in the file as
   * well, until `clearSkipped` is called.
   */
  get skipped(): boolean {
    return this.#skipped;
  }

  /** The height under which the scan notices no reorganization: it keeps the hash of no block there. */
  get settledBelow(): number {
    return (this.#next ?? 0) - this.#o.reorgBlocks;
  }

  /**
   * Reads the blocks of the node's chain it has not read, lowest first. Returns the heights it
   * passed over because the node has pruned their blocks: what they hold is never noted.
   */
  async scan(): Promise<number[]> {
    const tip = await this.#rpc.call<number>('getblockcount');
    const kept = this.#next;
    const start = Math.min(kept ?? Math.max(0, tip - this.#o.startBack), tip + 1);
    if (kept === undefined && start > 0) this.#skipped = true;
    let next = await lowestReplaced(this.#rpc, this.#hashes, start);
    let changed = kept === undefined;
    if (kept !== undefined && next < kept) {
      this.#forgetFrom(next);
      changed = true;
    }
    this.#next = next;
    const pruned: number[] = [];
    while (next <= tip) {
      const hash = await this.#rpc.call<string>('getblockhash', [next]);
      let block: { tx: ScannedTx[]; previousblockhash?: string };
      try {
        block = await this.#rpc.call<{ tx: ScannedTx[]; previousblockhash?: string }>('getblock', [hash, 2]);
      } catch (err) {
        if (!(err instanceof RpcError && /pruned/i.test(err.message))) throw err;
        pruned.push(next);
        this.#skipped = true;
        this.#next = ++next;
        changed = true;
        continue;
      }
      if (parentReplaced(block, this.#hashes.get(next - 1))) {
        // A reorganization replaced blocks under this one while this scan read them. What was noted
        // in them is forgotten, and they are read again from the lowest one replaced.
        next = Math.min(await lowestReplaced(this.#rpc, this.#hashes, next), next - 1);
        this.#forgetFrom(next);
        this.#next = next;
        changed = true;
        continue;
      }
      for (const tx of block.tx) this.#note(tx, next);
      this.#hashes.set(next, hash);
      this.#next = ++next;
      changed = true;
    }
    for (const height of [...this.#hashes.keys()]) if (height < next - this.#o.reorgBlocks) this.#hashes.delete(height);
    if (changed) this.#save();
    return pruned;
  }

  /**
   * Notes transactions with a deposit's shape in blocks the scan did not read, found another way. A
   * later spend of a ticket of one is noted as for any other.
   */
  add(found: Iterable<[string, SeenDeposit]>): void {
    let any = false;
    for (const [txid, seen] of found) {
      this.#deposits.set(txid, seen);
      any = true;
    }
    if (any) this.#save();
  }

  /** Notes that the deposits of the blocks the scan passed over have been found another way. */
  clearSkipped(): void {
    if (!this.#skipped) return;
    this.#skipped = false;
    this.#save();
  }

  /**
   * Forgets transactions noted with a deposit's shape, and the spends of their tickets. A later spend
   * of a ticket of one is not noted.
   */
  forget(txids: Iterable<string>): void {
    let any = false;
    for (const txid of txids) any = this.#deposits.delete(txid) || any;
    if (!any) return;
    this.#claims = this.#claims.filter((claim) => this.#deposits.has(claim.deposit));
    this.#save();
  }

  /** Notes what a transaction of the block at `height` shows: the tickets it spends, and whether it has a deposit's shape. */
  #note(tx: ScannedTx, height: number): void {
    for (const input of tx.vin ?? []) {
      // A coinbase input names no transaction.
      if (input.txid === undefined || input.vout === undefined || !this.#deposits.has(input.txid)) continue;
      const place = input.vout - FIRST_TICKET_VOUT;
      if (place >= 0 && place < this.#o.tickets) this.#claims.push({ deposit: input.txid, place, by: tx.txid, height });
    }
    const data = tx.vout[DEPOSIT_DATA_VOUT]?.scriptPubKey.hex;
    if (data === undefined || data.length !== DEPOSIT_DATA_HEX || !data.startsWith(DEPOSIT_DATA_PUSH)) return;
    // A deposit pays a ticket to each of its request's operators after the data output.
    if (tx.vout.length < FIRST_TICKET_VOUT + this.#o.tickets) return;
    this.#deposits.set(tx.txid, { id: BigInt(`0x${data.slice(-REQUEST_ID_HEX)}`), height });
  }

  /** Forgets everything noted in the blocks from `height` up, which the scan then reads again. */
  #forgetFrom(height: number): void {
    for (const at of [...this.#hashes.keys()]) if (at >= height) this.#hashes.delete(at);
    for (const [txid, seen] of [...this.#deposits]) if (seen.height >= height) this.#deposits.delete(txid);
    this.#claims = this.#claims.filter((claim) => claim.height < height && this.#deposits.has(claim.deposit));
  }

  #save(): void {
    if (this.#next === undefined) return;
    const kept: KeptScan = {
      next: this.#next,
      blocks: [...this.#hashes],
      deposits: [...this.#deposits].map(([txid, seen]) => [txid, { id: seen.id.toString(), height: seen.height }]),
      claims: this.#claims,
      ...(this.#skipped ? { skipped: true } : {}),
    };
    replaceFileSync(this.#o.file, JSON.stringify(kept));
  }
}
