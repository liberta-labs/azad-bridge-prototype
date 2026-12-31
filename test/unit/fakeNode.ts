// A stand-in for a Bitcoin Core node with a transaction index, for tests that drive a client block by
// block. It checks no script and no signature: it keeps the coins of its blocks and of its mempool,
// the fees paid, and what Bitcoin Core's policy asks of a replacement and of a version 3 (TRUC)
// transaction and its child. A test decides what each block holds, can mine any transaction the
// node was ever sent (a replaced version never leaves every miner), can take blocks off the tip
// again, and can break the connection around a send.
import { Address, OutScript, RawTx } from '@scure/btc-signer';
import { blockHash, doubleSha256, fromShown, merkleInclusion, toShown } from '../../src/bitcoinProof.ts';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { REGTEST } from '../../src/config.ts';
import { RpcError, type BitcoinRpc } from '../../src/rpc.ts';
import { unsigned } from '../../src/stage2Bitcoin.ts';
import { secretKey } from './fixtures.ts';

/** An output, with its script in hex. */
export type Output = { script: string; sats: bigint };
export type Tx = { txid: string; raw: string; version: number; inputs: string[]; outputs: Output[]; fee: bigint; vsize: number };
export type Block = { hash: string; header: Uint8Array; txids: string[]; height: number; spent: Map<string, Output> };

/** A coin as `FakeNode.coins` names it. */
export const coinOf = (txid: string, vout: number): string => `${txid}:${vout}`;

/** The ID of a transaction as Bitcoin Core shows it, from its serialization with or without witnesses. */
export const txidOf = (raw: Uint8Array): string => toShown(doubleSha256(hexToBytes(unsigned(raw).slice(2))));

/** An unsigned transaction that spends these coins, with its ID. */
export function makeTx(inputs: string[], outputs: Output[], version = 2): { txid: string; raw: Uint8Array; vsize: number } {
  const raw = RawTx.encode({
    version,
    segwitFlag: false,
    inputs: inputs.map((coin) => {
      const [txid, vout] = coin.split(':');
      return { txid: hexToBytes(txid!), index: Number(vout), finalScriptSig: new Uint8Array(), sequence: 0xfffffffd };
    }),
    outputs: outputs.map((o) => ({ amount: o.sats, script: hexToBytes(o.script) })),
    witnesses: undefined,
    lockTime: 0,
  });
  return { txid: txidOf(raw), raw, vsize: raw.length };
}

const sum = (amounts: bigint[]): bigint => amounts.reduce((a, b) => a + b, 0n);
const btc = (sats: bigint): number => Number(sats) / 1e8;
/** Bitcoin Core's limits on a version 3 transaction (BIP 431), in vbytes. */
const TRUC_VSIZE = 10_000;
const TRUC_CHILD_VSIZE = 1_000;

export class FakeNode {
  readonly blocks: Block[] = [];
  readonly staleBlocks: Block[] = [];
  readonly mempool = new Map<string, Tx>();
  /** Every transaction it was ever sent, replaced ones among them. */
  readonly seen = new Map<string, Tx>();
  readonly minedIn = new Map<string, Block>();
  /** The block a transaction was in before a reorganization took that block off the chain. */
  readonly staleIn = new Map<string, Block>();
  /** The unspent outputs of its blocks, by `<txid>:<vout>`. */
  readonly coins = new Map<string, Output>();
  /** The least fee its mempool takes, in satoshis. */
  minFee = 0n;
  /** sendrawtransaction's default ceiling, 0.10 BTC per 1,000 vbytes, in satoshis per vbyte. */
  maxFeeRate = 10_000n;
  /** What a replacement pays for its own size on top of what it evicts, in satoshis per 1,000 vbytes. */
  incrementalFee = 100n;
  /** Whether the transaction index answers for a transaction only a stale block holds, with that block, as Bitcoin Core's does. */
  staleIndex = false;
  /** What happens to the next transaction sent: the connection breaks before the node takes it, or after. */
  breaks?: 'before' | 'after';

  constructor(coins: ({ txid: string; vout: number } & Output)[]) {
    for (const c of coins) this.coins.set(coinOf(c.txid, c.vout), { script: c.script, sats: c.sats });
    this.mine([]);
  }

  get height(): number {
    return this.blocks.length - 1;
  }

  /** The height of the block that holds a transaction. */
  heightOf(txid: string): number | undefined {
    return this.minedIn.get(txid)?.height;
  }

  /** Whether a coin is spent, in a block or in the mempool. */
  isSpent(coin: string): boolean {
    return !this.#output(coin) || [...this.mempool.values()].some((tx) => tx.inputs.includes(coin));
  }

  decode(raw: Uint8Array | string): Tx {
    const bytes = typeof raw === 'string' ? hexToBytes(raw) : raw;
    const decoded = RawTx.decode(bytes);
    const stripped = hexToBytes(unsigned(bytes).slice(2));
    return {
      txid: toShown(doubleSha256(stripped)),
      raw: bytesToHex(bytes),
      version: decoded.version,
      inputs: decoded.inputs.map((i) => coinOf(bytesToHex(i.txid), i.index)),
      outputs: decoded.outputs.map((o) => ({ script: bytesToHex(o.script), sats: o.amount })),
      fee: 0n,
      vsize: Math.ceil((3 * stripped.length + bytes.length) / 4),
    };
  }

  /** A coin of a block, or an output of a transaction in the mempool. */
  #output(coin: string): Output | undefined {
    const [txid, vout] = coin.split(':');
    return this.coins.get(coin) ?? this.mempool.get(txid!)?.outputs[Number(vout)];
  }

  /** The transactions in the mempool that spend outputs of `txids`, and theirs in turn, with `txids`. */
  #withDescendants(txids: Set<string>): Set<string> {
    const all = new Set(txids);
    for (let grew = true; grew; ) {
      grew = false;
      for (const tx of this.mempool.values()) {
        if (all.has(tx.txid) || !tx.inputs.some((i) => all.has(i.split(':')[0]!))) continue;
        all.add(tx.txid);
        grew = true;
      }
    }
    return all;
  }

  /**
   * Takes a transaction into the mempool. A replacement pays more than everything it evicts, its
   * descendants included, and the incremental fee for its own size. A version 3 transaction has at
   * most one child in the mempool, of version 3 and at most 1,000 vbytes, which a new child replaces.
   */
  accept(raw: Uint8Array | string, fromRpc = true): Tx {
    const tx = this.decode(raw);
    if (this.mempool.has(tx.txid)) return this.mempool.get(tx.txid)!;
    if (this.minedIn.has(tx.txid)) throw new RpcError('Transaction outputs already in utxo set', -27);
    const values = tx.inputs.map((i) => this.#output(i));
    if (values.some((v) => v === undefined)) throw new RpcError('bad-txns-inputs-missingorspent', -25);
    tx.fee = sum(values.map((v) => v!.sats)) - sum(tx.outputs.map((o) => o.sats));
    if (tx.fee < 0n) throw new RpcError('bad-txns-in-belowout', -26);
    if (fromRpc && tx.fee > this.maxFeeRate * BigInt(tx.vsize)) throw new RpcError('Fee exceeds maximum configured by user (e.g. -maxtxfee, maxfeerate)', -25);
    if (tx.fee < this.minFee) throw new RpcError('mempool min fee not met', -26);
    const conflicts = new Set([...this.mempool.values()].filter((o) => o.inputs.some((i) => tx.inputs.includes(i))).map((o) => o.txid));
    const parents = [...new Set(tx.inputs.map((i) => i.split(':')[0]!))].flatMap((txid) => this.mempool.get(txid) ?? []);
    if (tx.version === 3 && tx.vsize > TRUC_VSIZE) throw new RpcError('TRUC-violation, version=3 tx is too big', -26);
    for (const parent of parents) {
      if (parent.version !== 3) {
        if (tx.version === 3) throw new RpcError('TRUC-violation, version=3 tx cannot spend from non-version=3 tx', -26);
        continue;
      }
      if (tx.version !== 3) throw new RpcError('TRUC-violation, non-version=3 tx cannot spend from version=3 tx', -26);
      if (tx.vsize > TRUC_CHILD_VSIZE) throw new RpcError('TRUC-violation, version=3 child tx is too big', -26);
      if (parent.inputs.some((i) => this.mempool.has(i.split(':')[0]!))) throw new RpcError('TRUC-violation, tx would have too many ancestors', -26);
      // The parent's other child is evicted, as a replacement would be.
      for (const sibling of this.mempool.values()) {
        if (sibling.txid !== tx.txid && sibling.inputs.some((i) => i.startsWith(`${parent.txid}:`))) conflicts.add(sibling.txid);
      }
    }
    if (conflicts.size > 0) {
      const evicted = this.#withDescendants(conflicts);
      const owed = sum([...evicted].map((t) => this.mempool.get(t)!.fee)) + (this.incrementalFee * BigInt(tx.vsize) + 999n) / 1000n;
      if (tx.fee < owed) throw new RpcError('insufficient fee, rejecting replacement', -26);
      for (const t of evicted) this.mempool.delete(t);
    }
    this.mempool.set(tx.txid, tx);
    this.seen.set(tx.txid, tx);
    return tx;
  }

  /** A new block with these transactions, each sent to the node before. What they conflict with leaves the mempool. */
  mine(txids: string[]): Block {
    const height = this.blocks.length;
    const all = [toShown(secretKey(`coinbase ${height} ${this.staleBlocks.length}`)), ...txids];
    const header = new Uint8Array(80);
    header.set(merkleInclusion(all.map(fromShown), 0).root, 36);
    new DataView(header.buffer).setUint32(68, height, true);
    new DataView(header.buffer).setUint32(76, this.staleBlocks.length, true);
    const block: Block = { hash: toShown(blockHash(header)), header, txids: all, height, spent: new Map() };
    this.blocks.push(block);
    for (const txid of txids) {
      const tx = this.seen.get(txid)!;
      for (const input of tx.inputs) {
        const coin = this.coins.get(input);
        if (!coin) throw new Error(`Block ${height} spends ${input}, which is spent or missing`);
        block.spent.set(input, coin);
        this.coins.delete(input);
      }
      tx.outputs.forEach((o, vout) => this.coins.set(coinOf(txid, vout), o));
      this.minedIn.set(txid, block);
      this.mempool.delete(txid);
      const conflicts = new Set([...this.mempool.values()].filter((o) => o.inputs.some((i) => tx.inputs.includes(i))).map((o) => o.txid));
      for (const t of this.#withDescendants(conflicts)) this.mempool.delete(t);
    }
    return block;
  }

  /** Takes the top `depth` blocks off, mines `replacement` in their place, and puts what still fits back in the mempool. */
  reorg(depth: number, replacement: string[][]): void {
    const disconnected: Block[] = [];
    for (let i = 0; i < depth; i++) {
      const block = this.blocks.pop()!;
      for (const txid of [...block.txids].slice(1).reverse()) {
        this.seen.get(txid)!.outputs.forEach((_, vout) => this.coins.delete(coinOf(txid, vout)));
        this.minedIn.delete(txid);
        this.staleIn.set(txid, block);
      }
      for (const [coin, out] of block.spent) this.coins.set(coin, out);
      disconnected.unshift(block);
      this.staleBlocks.push(block);
    }
    for (const txids of replacement) this.mine(txids);
    for (const block of disconnected) {
      for (const txid of block.txids.slice(1)) {
        if (this.minedIn.has(txid)) continue;
        try {
          this.accept(this.seen.get(txid)!.raw, false);
        } catch {
          // It conflicts with the new chain.
        }
      }
    }
  }

  #blockOf(hash: unknown): Block | undefined {
    return this.blocks.find((b) => b.hash === hash) ?? this.staleBlocks.find((b) => b.hash === hash);
  }

  #answer(method: string, params: unknown[]): unknown {
    const voutOf = (tx: Tx | undefined): unknown => (tx?.outputs ?? []).map((o) => ({ value: btc(o.sats), scriptPubKey: { hex: o.script } }));
    const verbose = (tx: Tx, block?: Block): unknown => ({ txid: tx.txid, hex: tx.raw, vout: voutOf(tx), ...(block ? { blockhash: block.hash } : {}) });
    switch (method) {
      case 'getblockcount':
        return this.height;
      case 'getblockhash':
        return this.blocks[Number(params[0])]!.hash;
      case 'getblockheader': {
        const block = this.#blockOf(params[0]);
        if (!block) throw new RpcError('Block not found', -5);
        if (params[1] === false) return bytesToHex(block.header);
        return { height: block.height, confirmations: this.blocks.includes(block) ? this.height - block.height + 1 : -1 };
      }
      case 'getblock': {
        const block = this.#blockOf(params[0]);
        if (!block) throw new RpcError('Block not found', -5);
        if (params[1] === 1) return { tx: block.txids, height: block.height };
        return { tx: block.txids.map((txid) => ({ txid, vout: voutOf(this.seen.get(txid)) })) };
      }
      case 'getindexinfo':
        return { txindex: { synced: true, best_block_height: this.height } };
      case 'getrawmempool':
        return [...this.mempool.keys()];
      case 'getrawtransaction': {
        const txid = String(params[0]);
        const tx = this.seen.get(txid);
        if (tx && this.mempool.has(txid)) return verbose(tx);
        if (tx && this.minedIn.has(txid)) return verbose(tx, this.minedIn.get(txid));
        if (tx && this.staleIndex && this.staleIn.has(txid)) return verbose(tx, this.staleIn.get(txid));
        throw new RpcError('No such mempool or blockchain transaction', -5);
      }
      case 'getmempoolentry': {
        const tx = this.mempool.get(String(params[0]));
        if (!tx) throw new RpcError('Transaction not in mempool', -5);
        const descendants = this.#withDescendants(new Set([tx.txid]));
        return {
          vsize: tx.vsize,
          fees: { base: btc(tx.fee), descendant: btc(sum([...descendants].map((t) => this.mempool.get(t)!.fee))) },
          spentby: [...this.mempool.values()].filter((o) => o.inputs.some((i) => i.startsWith(`${tx.txid}:`))).map((o) => o.txid),
        };
      }
      case 'getnetworkinfo':
        return { incrementalfee: btc(this.incrementalFee) };
      case 'gettxout': {
        const coin = coinOf(String(params[0]), Number(params[1]));
        if (params[2] === false) return this.coins.has(coin) ? {} : null;
        return this.isSpent(coin) ? null : {};
      }
      case 'scantxoutset': {
        const [descriptor] = params[1] as string[];
        const script = bytesToHex(OutScript.encode(Address(REGTEST).decode(/^addr\((.*)\)$/.exec(descriptor!)![1]!)));
        const unspents = [...this.coins].filter(([, c]) => c.script === script);
        return { unspents: unspents.map(([coin, c]) => ({ txid: coin.split(':')[0], vout: Number(coin.split(':')[1]), scriptPubKey: c.script, amount: btc(c.sats) })) };
      }
      case 'sendrawtransaction': {
        const breaks = this.breaks;
        this.breaks = undefined;
        if (breaks !== 'before') this.accept(String(params[0]));
        if (breaks) throw new Error('fetch failed');
        return null;
      }
      case 'submitpackage': {
        const breaks = this.breaks;
        this.breaks = undefined;
        if (breaks !== 'before') for (const raw of params[0] as string[]) this.accept(raw, false);
        if (breaks) throw new Error('fetch failed');
        return { package_msg: 'success', 'tx-results': {} };
      }
      default:
        throw new Error(`Unexpected call ${method}`);
    }
  }

  /** The node as a client calls it. */
  readonly rpc = { call: async (method: string, params: unknown[] = []) => this.#answer(method, params) } as unknown as BitcoinRpc;
}

/**
 * The header source as the contracts read it (StubHeaderSource), `behind` blocks behind the node.
 * The contracts name a block by its hash in the byte order Bitcoin hashes it in.
 */
export class FakeHeaders {
  behind = 0;
  readonly #node: FakeNode;

  constructor(node: FakeNode) {
    this.#node = node;
  }

  get tip(): bigint {
    return BigInt(this.#node.height - this.behind);
  }

  /** The block with this hash, as the contracts name it, if the source holds it. */
  block(hash: unknown): Block | undefined {
    const height = this.#node.blocks.findIndex((b) => `0x${bytesToHex(fromShown(b.hash))}` === hash);
    return height < 0 || BigInt(height) > this.tip ? undefined : this.#node.blocks[height];
  }

  confirmations(hash: unknown): bigint {
    const block = this.block(hash);
    return block ? this.tip - BigInt(block.height) + 1n : 0n;
  }
}
