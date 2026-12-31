import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RawTx } from '@scure/btc-signer';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it } from 'vitest';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { REGTEST } from '../../src/config.ts';
import { OperatorWallet, tagScript } from '../../src/operatorWallet.ts';
import { RpcError, type BitcoinRpc } from '../../src/rpc.ts';
import { ClaimScanner, inputOrder, isSpent, isSpentInBlock, leftChain, RECENT_BLOCKS, TagScanner, txOf, unsigned, type ClaimScannerOptions } from '../../src/stage2Bitcoin.ts';
import { operatorSecret, secretKey } from './fixtures.ts';

type Tx = { txid: string; vout: { value: number; scriptPubKey: { hex: string } }[] };

/**
 * A node with the given blocks, from height 0, and waiting transactions. A waiting transaction listed as
 * `gone` was mined or replaced after the mempool was listed. Each block is under the hash `hashes` gives
 * its height, or `block-<height>`, and names the one under it as its parent. `onRead` is told of each
 * block read, after the read, and can change the chain then, as a reorganization would.
 */
function nodeOf(chain: { blocks: Tx[][]; waiting: Tx[]; gone?: string[]; hashes?: string[] }, onRead?: (hash: string) => void): BitcoinRpc & { calls: string[] } {
  const calls: string[] = [];
  const hashOf = (height: number): string => chain.hashes?.[height] ?? `block-${height}`;
  const call = async (method: string, params: unknown[] = []): Promise<unknown> => {
    calls.push(method === 'getblock' ? `getblock ${params[0]}` : method);
    if (method === 'getblockcount') return chain.blocks.length - 1;
    if (method === 'getblockhash') return hashOf(Number(params[0]));
    if (method === 'getblock') {
      const height = chain.blocks.findIndex((_, at) => hashOf(at) === params[0]);
      if (height < 0) throw new RpcError('Block not found', -5);
      const block = { tx: chain.blocks[height]!, ...(height > 0 ? { previousblockhash: hashOf(height - 1) } : {}) };
      onRead?.(String(params[0]));
      return block;
    }
    if (method === 'getrawmempool') return [...chain.waiting.map((tx) => tx.txid), ...(chain.gone ?? [])];
    if (method === 'getrawtransaction') {
      const tx = chain.waiting.find((t) => t.txid === params[0]);
      if (!tx) throw new RpcError('No such mempool or blockchain transaction', -5);
      return tx;
    }
    throw new Error(`Unexpected call ${method}`);
  };
  return { call, calls } as unknown as BitcoinRpc & { calls: string[] };
}

/**
 * A node that holds blocks of transaction IDs, from height 0, and waiting transactions. With
 * `txindex` it finds a confirmed transaction by its ID alone. It has pruned the blocks under
 * `prunedBelow`. Each block names the one under it as its parent. The chain can be changed between
 * calls, as a reorganization would, and by `onRead`, which is told of each block read after the read.
 */
function indexNodeOf(
  chain: { blocks: string[][]; hashes?: string[]; waiting: string[]; txindex?: boolean; prunedBelow?: number },
  onRead?: (hash: string) => void,
): BitcoinRpc & { calls: string[] } {
  const calls: string[] = [];
  const hashOf = (height: number): string => chain.hashes?.[height] ?? `block-${height}`;
  const heightOf = (hash: string): number => chain.blocks.findIndex((_, height) => hashOf(height) === hash);
  const call = async (method: string, params: unknown[] = []): Promise<unknown> => {
    calls.push(method === 'getblock' ? `getblock ${params[0]}` : method);
    if (method === 'getindexinfo') return chain.txindex ? { txindex: { synced: true, best_block_height: chain.blocks.length - 1 } } : {};
    if (method === 'getblockcount') return chain.blocks.length - 1;
    if (method === 'getblockhash') return hashOf(Number(params[0]));
    if (method === 'getblockheader') return { height: heightOf(String(params[0])) };
    if (method === 'getblock') {
      const height = heightOf(String(params[0]));
      if (height < (chain.prunedBelow ?? 0)) throw new RpcError('Block not available (pruned data)', -1);
      const block = { tx: chain.blocks[height]!, ...(height > 0 ? { previousblockhash: hashOf(height - 1) } : {}) };
      onRead?.(String(params[0]));
      return block;
    }
    if (method === 'getrawtransaction') {
      const [txid, , blockHash] = params as [string, boolean, string | undefined];
      if (blockHash !== undefined) {
        if (chain.blocks[heightOf(blockHash)]?.includes(txid)) return { hex: `hex of ${txid}` };
      } else if (chain.waiting.includes(txid)) {
        return { hex: `hex of ${txid}` };
      } else if (chain.txindex) {
        const height = chain.blocks.findIndex((txids) => txids.includes(txid));
        if (height >= 0) return { hex: `hex of ${txid}`, blockhash: hashOf(height) };
      }
      throw new RpcError('No such mempool or blockchain transaction', -5);
    }
    throw new Error(`Unexpected call ${method}`);
  };
  return { call, calls } as unknown as BitcoinRpc & { calls: string[] };
}

const tag = sha256(Uint8Array.of(1));
const otherTag = sha256(Uint8Array.of(2));
const userScript = '0014'.padEnd(44, '11');
/** A payment as the node decodes it: to the user, then the tag's data output. */
const payment = (txid: string, btc: number, withTag = tag, script = userScript): Tx => ({
  txid,
  vout: [
    { value: btc, scriptPubKey: { hex: script } },
    { value: 0, scriptPubKey: { hex: bytesToHex(tagScript(withTag)) } },
  ],
});

describe("stage 2's Bitcoin helpers", () => {
  it('turns a shown transaction ID into the byte order the contracts take it in', () => {
    expect(inputOrder(`00${'11'.repeat(30)}ff`)).toBe(`0xff${'11'.repeat(30)}00`);
  });

  it('strips the witnesses from a transaction, leaving the bytes its ID is the hash of', () => {
    const wallet = new OperatorWallet(operatorSecret(0), REGTEST);
    const coin = { txid: bytesToHex(secretKey('coin')), vout: 0, amountSats: 2_000_000n, script: wallet.script, secret: operatorSecret(0) };
    const paid = wallet.pay([coin], { script: hexToBytes(userScript), amountSats: 1_000_000n }, tag, 2);
    const stripped = hexToBytes(unsigned(paid.raw).slice(2));
    expect(RawTx.decode(stripped).segwitFlag).toBe(false);
    expect(bytesToHex(Uint8Array.from(sha256(sha256(stripped))).reverse())).toBe(paid.txid);
  });

  it("finds a withdrawal's payment by its tag, in a block or waiting to be mined", async () => {
    const node = nodeOf({ blocks: [[], [payment('mined', 0.0499)]], waiting: [payment('waiting', 0.05, otherTag)] });
    const scanner = new TagScanner(node, 0);
    expect(await scanner.find(tag, hexToBytes(userScript), 4_990_000n)).toEqual(['mined']);
    expect(await scanner.find(otherTag, hexToBytes(userScript), 5_000_000n)).toEqual(['waiting']);
  });

  it('passes over a tagged payment that pays too little or pays another script', async () => {
    const node = nodeOf({ blocks: [[payment('short', 0.0498), payment('elsewhere', 0.05, tag, '0014'.padEnd(44, '22'))]], waiting: [] });
    const scanner = new TagScanner(node, 0);
    expect(await scanner.find(tag, hexToBytes(userScript), 4_990_000n)).toEqual([]);
    expect(await scanner.find(otherTag, hexToBytes(userScript), 0n)).toEqual([]);
  });

  it('reads each block once, from the height it starts at, and skips a waiting transaction that is gone', async () => {
    const chain = { blocks: [[payment('before', 0.05)], [], [payment('after', 0.05)]], waiting: [], gone: ['replaced'] };
    const node = nodeOf(chain);
    const scanner = new TagScanner(node, 1);
    expect(await scanner.find(tag, hexToBytes(userScript), 5_000_000n)).toEqual(['after']);
    expect(await scanner.find(tag, hexToBytes(userScript), 5_000_000n)).toEqual(['after']);
    expect(node.calls.filter((c) => c.startsWith('getblock '))).toEqual(['getblock block-1', 'getblock block-2']);
  });

  it('gives every payment it has seen with the tag, a replaced one among them', async () => {
    const chain = { blocks: [[]] as Tx[][], waiting: [payment('first', 0.05)] };
    const scanner = new TagScanner(nodeOf(chain), 0);
    expect(await scanner.find(tag, hexToBytes(userScript), 5_000_000n)).toEqual(['first']);
    chain.waiting = [];
    chain.blocks.push([payment('second', 0.05)]);
    expect(await scanner.find(tag, hexToBytes(userScript), 5_000_000n)).toEqual(['first', 'second']);
  });

  it('reads again a block a reorganization replaced while it read the one above, which names another parent', async () => {
    const chain = { blocks: [[], [payment('replaced', 0.05)], []] as Tx[][], hashes: ['h0', 'h1', 'h2'], waiting: [] as Tx[] };
    // Once block 1 is read, the node moves to another chain from block 1 up.
    const node = nodeOf(chain, (hash) => {
      if (hash !== 'h1') return;
      chain.blocks = [[], [payment('replacing', 0.05)], []];
      chain.hashes = ['h0', 'h1b', 'h2b'];
    });
    const scanner = new TagScanner(node, 0);
    expect(await scanner.find(tag, hexToBytes(userScript), 5_000_000n)).toEqual(['replaced', 'replacing']);
    expect(node.calls.filter((c) => c.startsWith('getblock '))).toEqual(['getblock h0', 'getblock h1', 'getblock h2b', 'getblock h1b', 'getblock h2b']);
  });
});

describe('a transaction as the node holds it', () => {
  it('finds a waiting transaction, and a confirmed one through the transaction index', async () => {
    const node = indexNodeOf({ blocks: [[], ['mined']], waiting: ['waiting'], txindex: true });
    expect(await txOf(node, 'waiting')).toEqual({ hex: 'hex of waiting' });
    expect(await txOf(node, 'mined')).toEqual({ hex: 'hex of mined', blockHash: 'block-1', height: 1 });
    expect(await txOf(node, 'unknown')).toBeUndefined();
    expect(node.calls.filter((c) => c.startsWith('getblock '))).toEqual([]);
  });

  it('finds a confirmed transaction in the recent blocks of a node without a transaction index, reading each block once', async () => {
    const node = indexNodeOf({ blocks: [['a'], [], ['mined', 'b']], waiting: [] });
    expect(await txOf(node, 'mined')).toEqual({ hex: 'hex of mined', blockHash: 'block-2', height: 2 });
    expect(await txOf(node, 'unknown')).toBeUndefined();
    expect(await txOf(node, 'a')).toEqual({ hex: 'hex of a', blockHash: 'block-0', height: 0 });
    expect(node.calls.filter((c) => c.startsWith('getblock '))).toEqual(['getblock block-0', 'getblock block-1', 'getblock block-2']);
    expect(node.calls.filter((c) => c === 'getindexinfo')).toHaveLength(1);
  });

  it('reads only new blocks as the chain grows, and reads again a block a reorganization replaced', async () => {
    const chain = { blocks: [[], ['old']], hashes: ['block-0', 'block-1'], waiting: [] };
    const node = indexNodeOf(chain);
    expect(await txOf(node, 'old')).toEqual({ hex: 'hex of old', blockHash: 'block-1', height: 1 });
    chain.blocks = [[], ['new'], ['next']];
    chain.hashes = ['block-0', 'block-1b', 'block-2b'];
    expect(await txOf(node, 'old')).toBeUndefined();
    expect(await txOf(node, 'new')).toEqual({ hex: 'hex of new', blockHash: 'block-1b', height: 1 });
    expect(node.calls.filter((c) => c.startsWith('getblock '))).toEqual(['getblock block-0', 'getblock block-1', 'getblock block-1b', 'getblock block-2b']);
  });

  it('reads again a recent block a reorganization replaced while the search read the one above', async () => {
    const chain = { blocks: [[], ['replaced'], []], hashes: ['block-0', 'block-1', 'block-2'], waiting: [] as string[] };
    // Once block 1 is read, the node moves to another chain from block 1 up.
    const node = indexNodeOf(chain, (hash) => {
      if (hash !== 'block-1') return;
      chain.blocks = [[], ['replacing'], []];
      chain.hashes = ['block-0', 'block-1b', 'block-2b'];
    });
    expect(await txOf(node, 'replacing')).toEqual({ hex: 'hex of replacing', blockHash: 'block-1b', height: 1 });
    expect(await txOf(node, 'replaced')).toBeUndefined();
    expect(node.calls.filter((c) => c.startsWith('getblock '))).toEqual(['getblock block-0', 'getblock block-1', 'getblock block-2b', 'getblock block-1b', 'getblock block-2b']);
  });

  it('searches only the last RECENT_BLOCKS blocks, and starts above the blocks a node has pruned', async () => {
    const blocks: string[][] = Array.from({ length: RECENT_BLOCKS + 5 }, (_, height) => [`tx-${height}`]);
    const recent = indexNodeOf({ blocks, waiting: [] });
    expect(await txOf(recent, 'tx-4')).toBeUndefined();
    expect(await txOf(recent, 'tx-5')).toEqual({ hex: 'hex of tx-5', blockHash: 'block-5', height: 5 });
    const pruned = indexNodeOf({ blocks: [['tx-0'], ['tx-1'], ['tx-2']], waiting: [], prunedBelow: 2 });
    expect(await txOf(pruned, 'tx-0')).toBeUndefined();
    expect(await txOf(pruned, 'tx-2')).toEqual({ hex: 'hex of tx-2', blockHash: 'block-2', height: 2 });
    expect(pruned.calls.filter((c) => c.startsWith('getblock '))).toEqual(['getblock block-0', 'getblock block-1', 'getblock block-2']);
  });
});

describe('an output a block has spent, and a block that left the chain', () => {
  it('counts no spend that only waits in the mempool, and knows a block a reorganization replaced', async () => {
    const asked: unknown[][] = [];
    const call = async (method: string, params: unknown[] = []): Promise<unknown> => {
      asked.push([method, ...params]);
      // The coin is in the node's blocks, and a transaction in its mempool spends it.
      if (method === 'gettxout') return params[2] === true ? null : { confirmations: 3 };
      if (method === 'getblockheader') return { confirmations: params[0] === 'replaced' ? -1 : 4 };
      throw new Error(`Unexpected call ${method}`);
    };
    const node = { call } as unknown as BitcoinRpc;
    expect(await isSpent(node, 'claim', 0)).toBe(true);
    expect(await isSpentInBlock(node, 'claim', 0)).toBe(false);
    expect(asked).toEqual([
      ['gettxout', 'claim', 0, true],
      ['gettxout', 'claim', 0, false],
    ]);
    expect(await leftChain(node, 'replaced')).toBe(true);
    expect(await leftChain(node, 'kept')).toBe(false);
  });
});

type ScannedTx = { txid: string; vin: { txid?: string; vout?: number; coinbase?: string }[]; vout: Tx['vout'] };

/**
 * A node that holds whole blocks, from height 0, each under the hash `hashes` gives its height and
 * naming the one under it as its parent. The chain can be changed between calls, as a reorganization
 * would, and by `onRead`, which is told of each block read after the read. It has pruned the blocks
 * under `prunedBelow`.
 */
function scanNodeOf(chain: { blocks: ScannedTx[][]; hashes: string[]; prunedBelow?: number }, onRead?: (hash: string) => void): BitcoinRpc & { calls: string[] } {
  const calls: string[] = [];
  const call = async (method: string, params: unknown[] = []): Promise<unknown> => {
    calls.push(method === 'getblock' ? `getblock ${params[0]}` : method);
    if (method === 'getblockcount') return chain.blocks.length - 1;
    if (method === 'getblockhash') return chain.hashes[Number(params[0])];
    if (method === 'getblock') {
      const height = chain.hashes.indexOf(String(params[0]));
      if (height < 0) throw new RpcError('Block not found', -5);
      if (height < (chain.prunedBelow ?? 0)) throw new RpcError('Block not available (pruned data)', -1);
      const block = { tx: chain.blocks[height]!, ...(height > 0 ? { previousblockhash: chain.hashes[height - 1] } : {}) };
      onRead?.(String(params[0]));
      return block;
    }
    throw new Error(`Unexpected call ${method}`);
  };
  return { call, calls } as unknown as BitcoinRpc & { calls: string[] };
}

const blocksRead = (node: { calls: string[] }): string[] => node.calls.filter((c) => c.startsWith('getblock '));
const paid = (script: string, btc = 0.00004): Tx['vout'][number] => ({ value: btc, scriptPubKey: { hex: script } });
const ticket = paid('5120'.padEnd(68, 'cc'));
/** A deposit's data output: OP_RETURN, a push of 40 bytes, a claim value and the request's ID. */
const dataOutput = (id: number): Tx['vout'][number] => paid(`6a28${'bb'.repeat(32)}${id.toString(16).padStart(16, '0')}`, 0);
/** A transaction with a deposit's shape: the deposit, the data output naming request `id`, a ticket for each operator, and change. */
const depositLike = (txid: string, id: number, tickets = 3): ScannedTx => ({
  txid,
  vin: [{ txid: `the coin of ${txid}`, vout: 0 }],
  vout: [paid('5120'.padEnd(68, 'aa'), 0.05), dataOutput(id), ...Array.from({ length: tickets }, () => ticket), paid('0014'.padEnd(44, 'dd'), 0.001)],
});
const spending = (txid: string, of: string, vout: number): ScannedTx => ({ txid, vin: [{ txid: of, vout }], vout: [paid('51')] });
const coinbase = (height: number): ScannedTx => ({ txid: `coinbase ${height}`, vin: [{ coinbase: '00' }], vout: [paid('51', 50)] });

describe('the scan for claims', () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  /** A scanner's settings, with its file in a folder of its own: three tickets a deposit, and a start well under the tip. */
  const settings = (over: Partial<ClaimScannerOptions> = {}): ClaimScannerOptions => {
    const folder = mkdtempSync(join(tmpdir(), 'claim-scan-'));
    folders.push(folder);
    return { file: join(folder, 'claim-scan.json'), tickets: 3, startBack: 100, reorgBlocks: 100, ...over };
  };

  it("notes a transaction with a deposit's shape, and each spend of one of its tickets", async () => {
    const chain = {
      blocks: [
        [coinbase(0)],
        [coinbase(1), depositLike('deposit', 7)],
        // Its second ticket, its change, and the deposit itself are spent. Only a ticket's spend can be a claim.
        [coinbase(2), spending('claim', 'deposit', 3), spending('change', 'deposit', 5), spending('payout', 'deposit', 0)],
      ],
      hashes: ['h0', 'h1', 'h2'],
    };
    const scanner = new ClaimScanner(scanNodeOf(chain), settings());
    expect(await scanner.scan()).toEqual([]);
    expect([...scanner.deposits]).toEqual([['deposit', { id: 7n, height: 1 }]]);
    expect(scanner.claims).toEqual([{ deposit: 'deposit', place: 1, by: 'claim', height: 2 }]);
    // It started at the first block, so it passed over none.
    expect(scanner.skipped).toBe(false);
  });

  it("passes over a transaction that has no data output where a deposit has it, or too few outputs for a deposit's tickets", async () => {
    const deposit = paid('5120'.padEnd(68, 'aa'), 0.05);
    const blocks: ScannedTx[][] = [
      [
        { txid: 'no data output', vin: [], vout: [deposit, ticket, ticket, ticket, ticket] },
        { txid: 'data output last', vin: [], vout: [deposit, ticket, ticket, ticket, dataOutput(7)] },
        { txid: 'a push of 32 bytes', vin: [], vout: [deposit, paid(`6a20${'bb'.repeat(32)}`, 0), ticket, ticket, ticket] },
        depositLike('one ticket and change', 7, 1),
      ],
    ];
    const chain = { blocks, hashes: ['h0'] };
    const scanner = new ClaimScanner(scanNodeOf(chain), settings());
    await scanner.scan();
    expect([...scanner.deposits.keys()]).toEqual([]);
  });

  it('reads each block once, from its start under the tip, and a scanner started again reads on from the file', async () => {
    const chain = { blocks: [[], [depositLike('too early', 1)], [depositLike('deposit', 7)], []] as ScannedTx[][], hashes: ['h0', 'h1', 'h2', 'h3'] };
    const options = settings({ startBack: 1 });
    const node = scanNodeOf(chain);
    const scanner = new ClaimScanner(node, options);
    await scanner.scan();
    await scanner.scan();
    expect(blocksRead(node)).toEqual(['getblock h2', 'getblock h3']);
    expect([...scanner.deposits.keys()]).toEqual(['deposit']);
    // A ticket is spent in a block mined while no scanner runs.
    chain.blocks.push([spending('claim', 'deposit', 2)]);
    chain.hashes.push('h4');
    const later = scanNodeOf(chain);
    const again = new ClaimScanner(later, options);
    expect([...again.deposits]).toEqual([['deposit', { id: 7n, height: 2 }]]);
    await again.scan();
    expect(blocksRead(later)).toEqual(['getblock h4']);
    expect(again.claims).toEqual([{ deposit: 'deposit', place: 0, by: 'claim', height: 4 }]);
  });

  it('reads again the blocks a reorganization replaced, and forgets what the replaced ones held', async () => {
    const chain = {
      blocks: [[], [depositLike('deposit', 7)], [spending('claim', 'deposit', 2)], [depositLike('late', 8)]] as ScannedTx[][],
      hashes: ['h0', 'h1', 'h2', 'h3'],
    };
    const node = scanNodeOf(chain);
    const options = settings();
    const scanner = new ClaimScanner(node, options);
    await scanner.scan();
    expect([...scanner.deposits.keys()]).toEqual(['deposit', 'late']);
    expect(scanner.claims).toHaveLength(1);
    // The top two blocks are replaced by three: the claim is in none of them.
    chain.blocks = [[], [depositLike('deposit', 7)], [], [depositLike('another', 9)], []];
    chain.hashes = ['h0', 'h1', 'h2b', 'h3b', 'h4b'];
    await scanner.scan();
    expect([...scanner.deposits.keys()]).toEqual(['deposit', 'another']);
    expect(scanner.claims).toEqual([]);
    expect(blocksRead(node)).toEqual(['getblock h0', 'getblock h1', 'getblock h2', 'getblock h3', 'getblock h2b', 'getblock h3b', 'getblock h4b']);
    // The chain falls back to a shorter one: what was noted above its tip is forgotten, in the file too.
    chain.blocks = [[], [depositLike('deposit', 7)], []];
    chain.hashes = ['h0', 'h1', 'h2b'];
    await scanner.scan();
    expect([...scanner.deposits.keys()]).toEqual(['deposit']);
    expect([...new ClaimScanner(node, options).deposits.keys()]).toEqual(['deposit']);
  });

  it('forgets a transaction it is told to, with the spends of its tickets, and notes no later spend of them', async () => {
    const chain = { blocks: [[depositLike('deposit', 7), depositLike('kept', 8)], [spending('claim', 'deposit', 2)]] as ScannedTx[][], hashes: ['h0', 'h1'] };
    const node = scanNodeOf(chain);
    const options = settings();
    const scanner = new ClaimScanner(node, options);
    await scanner.scan();
    scanner.forget(['deposit', 'never seen']);
    expect([...scanner.deposits.keys()]).toEqual(['kept']);
    expect(scanner.claims).toEqual([]);
    chain.blocks.push([spending('another claim', 'deposit', 3), spending('claim of the kept one', 'kept', 4)]);
    chain.hashes.push('h2');
    await scanner.scan();
    expect(scanner.claims).toEqual([{ deposit: 'kept', place: 2, by: 'claim of the kept one', height: 2 }]);
    // A scanner started again has forgotten it as well.
    expect([...new ClaimScanner(node, options).deposits.keys()]).toEqual(['kept']);
  });

  it('passes over the blocks the node has pruned, and says which', async () => {
    const chain = { blocks: [[depositLike('pruned', 1)], [], [depositLike('deposit', 7)]] as ScannedTx[][], hashes: ['h0', 'h1', 'h2'], prunedBelow: 2 };
    const scanner = new ClaimScanner(scanNodeOf(chain), settings());
    expect(await scanner.scan()).toEqual([0, 1]);
    expect([...scanner.deposits.keys()]).toEqual(['deposit']);
    expect(scanner.skipped).toBe(true);
    expect(await scanner.scan()).toEqual([]);
  });

  it('reads again a block a reorganization replaced while it read the one above, which names another parent', async () => {
    const chain = { blocks: [[], [depositLike('replaced', 7)], [], []] as ScannedTx[][], hashes: ['h0', 'h1', 'h2', 'h3'] };
    // Once block 1 is read, the node moves to another chain from block 1 up.
    const node = scanNodeOf(chain, (hash) => {
      if (hash !== 'h1') return;
      chain.blocks = [[], [depositLike('deposit', 8)], [spending('claim', 'deposit', 4)], []];
      chain.hashes = ['h0', 'h1b', 'h2b', 'h3b'];
    });
    const options = settings();
    const scanner = new ClaimScanner(node, options);
    await scanner.scan();
    expect([...scanner.deposits]).toEqual([['deposit', { id: 8n, height: 1 }]]);
    expect(scanner.claims).toEqual([{ deposit: 'deposit', place: 2, by: 'claim', height: 2 }]);
    expect(blocksRead(node)).toEqual(['getblock h0', 'getblock h1', 'getblock h2b', 'getblock h1b', 'getblock h2b', 'getblock h3b']);
    expect([...new ClaimScanner(node, options).deposits.keys()]).toEqual(['deposit']);
  });

  it('refuses to keep the hash of no block, with which it would notice no reorganization', () => {
    const node = scanNodeOf({ blocks: [[]], hashes: ['h0'] });
    expect(() => new ClaimScanner(node, settings({ reorgBlocks: 0 }))).toThrow('reorgBlocks');
    expect(() => new ClaimScanner(node, settings({ reorgBlocks: 1 }))).not.toThrow();
  });

  it('says it passed over the blocks under its first start until told their deposits were found, in its file too', async () => {
    const chain = { blocks: [[], [depositLike('under the start', 7)], [], []] as ScannedTx[][], hashes: ['h0', 'h1', 'h2', 'h3'] };
    const options = settings({ startBack: 1 });
    const node = scanNodeOf(chain);
    const scanner = new ClaimScanner(node, options);
    await scanner.scan();
    expect(blocksRead(node)).toEqual(['getblock h2', 'getblock h3']);
    expect(scanner.skipped).toBe(true);
    expect([...scanner.deposits.keys()]).toEqual([]);
    expect(new ClaimScanner(scanNodeOf(chain), options).skipped).toBe(true);
    // The deposit is found another way, and a scanner started again keeps it and reads on.
    scanner.add([['under the start', { id: 7n, height: 1 }]]);
    scanner.clearSkipped();
    const again = new ClaimScanner(scanNodeOf(chain), options);
    expect(again.skipped).toBe(false);
    expect([...again.deposits]).toEqual([['under the start', { id: 7n, height: 1 }]]);
    // A spend of one of its tickets in a block the scan reads is noted as for any other.
    chain.blocks.push([spending('claim', 'under the start', 3)]);
    chain.hashes.push('h4');
    await again.scan();
    expect(again.claims).toEqual([{ deposit: 'under the start', place: 1, by: 'claim', height: 4 }]);
    // A first scan that starts at the first block passes over none.
    const whole = new ClaimScanner(scanNodeOf(chain), settings());
    await whole.scan();
    expect(whole.skipped).toBe(false);
  });

  it('settles a block once it is deeper than the reorganizations it notices', async () => {
    const chain = { blocks: [[], [], [], [], []] as ScannedTx[][], hashes: ['h0', 'h1', 'h2', 'h3', 'h4'] };
    const scanner = new ClaimScanner(scanNodeOf(chain), settings({ reorgBlocks: 2 }));
    await scanner.scan();
    // It read to block 4, and keeps the hashes of blocks 3 and 4.
    expect(scanner.settledBelow).toBe(3);
  });
});
