// What the stub header relayer reports to the header source as the node's chain changes, checked without a node.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { blockHash } from '../../src/bitcoinProof.ts';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { HeaderRelayer } from '../../src/clients/headerRelayer.ts';
import type { PortalClient } from '../../src/portalClient.ts';
import type { BitcoinRpc } from '../../src/rpc.ts';

/**
 * A node whose chain holds, at each height h from 1 to the tip, a block of branch `branches[h]`
 * on top of the block below it. Each header names its parent's hash, so a block that changes
 * changes every block above it, as on a real chain.
 */
class FakeNode {
  branches: string[] = [];
  /** Every header the node has shown, by the hash it is shown by: a node keeps the blocks of branches it left. */
  readonly #known = new Map<string, string>();

  /** The chain as it is now: each height's header, and its hash as a node shows it. */
  chain(): { raw: Uint8Array; shown: string }[] {
    const blocks: { raw: Uint8Array; shown: string }[] = [];
    let parent = new Uint8Array(32);
    for (let h = 0; h < this.branches.length; h++) {
      const raw = new Uint8Array(80);
      raw[0] = this.branches[h]!.charCodeAt(0);
      raw.set(parent, 4);
      new DataView(raw.buffer).setUint32(36, h, true);
      parent = Uint8Array.from(blockHash(raw));
      const shown = bytesToHex(Uint8Array.from(parent).reverse());
      this.#known.set(shown, bytesToHex(raw));
      blocks.push({ raw, shown });
    }
    return blocks;
  }

  call = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    const chain = this.chain();
    if (method === 'getblockcount') return (chain.length - 1) as T;
    if (method === 'getblockhash') return chain[params[0] as number]!.shown as T;
    if (method === 'getblockheader') {
      const raw = this.#known.get(params[0] as string);
      if (raw === undefined) throw new Error(`no block ${params[0]}`);
      return raw as T;
    }
    throw new Error(`unexpected ${method}`);
  };

  /** A chain of `tip` blocks, all of `branch`. */
  static of(branch: string, tip: number): FakeNode {
    const node = new FakeNode();
    node.branches = Array.from({ length: tip + 1 }, () => branch);
    return node;
  }
}

/** The hash the header source keeps for a block: the header's hash in hashing order. */
function kept(raw: Uint8Array): Hex {
  return `0x${bytesToHex(blockHash(raw))}`;
}

/** The stub header source: one hash per height, and the last report is the tip. */
class FakeSource {
  hashes = new Map<number, Hex>();
  tip = 0;
  vouched: number[] = [];
  reads = 0;
  /** Runs after each report, for a test to change the node while the relayer reports. */
  afterVouch: (height: number) => void = () => {};
  tipHeight = async (): Promise<number> => this.tip;
  hashAt = async (height: number): Promise<Hex> => {
    this.reads++;
    return this.hashes.get(height) ?? `0x${'00'.repeat(32)}`;
  };
  vouch = async (_account: HDAccount, raw: Uint8Array, height: number): Promise<void> => {
    this.hashes.set(height, kept(raw));
    this.tip = height;
    this.vouched.push(height);
    this.afterVouch(height);
  };
  /** Reports `node`'s blocks from `from` to `to`, as an earlier relayer would have. */
  report(node: FakeNode, from: number, to: number): void {
    const chain = node.chain();
    for (let h = from; h <= to; h++) this.hashes.set(h, kept(chain[h]!.raw));
    this.tip = Math.max(this.tip, to);
  }
  /** Whether the source holds the node's block at every height from `from` to the node's tip. */
  agrees(node: FakeNode, from: number): boolean {
    const chain = node.chain();
    for (let h = from; h < chain.length; h++) if (this.hashes.get(h) !== kept(chain[h]!.raw)) return false;
    return this.tip === chain.length - 1;
  }
}

function relayer(node: FakeNode, source: FakeSource, logs: string[] = []): HeaderRelayer {
  return new HeaderRelayer({
    portal: source as unknown as PortalClient,
    bitcoin: node as unknown as BitcoinRpc,
    account: {} as HDAccount,
    log: (event) => logs.push(event),
  });
}

/** The heights from `from` to `to`. */
function heights(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

describe('HeaderRelayer', () => {
  it('reports again the blocks of another branch an earlier relayer left below a matching tip', async () => {
    const node = FakeNode.of('a', 100);
    const source = new FakeSource();
    source.report(node, 60, 100);
    source.report(FakeNode.of('b', 79), 70, 79);
    await relayer(node, source).tick();
    expect(source.vouched).toEqual(heights(70, 100));
    expect(source.agrees(node, 60)).toBe(true);
  });

  it('follows a reorganization down to the block both agree on, past six blocks', async () => {
    const node = FakeNode.of('a', 100);
    const source = new FakeSource();
    source.report(node, 60, 100);
    const r = relayer(node, source);
    await r.tick();
    expect(source.vouched).toEqual([]);
    for (let h = 81; h <= 100; h++) node.branches[h] = 'c';
    node.branches.push('c', 'c');
    await r.tick();
    expect(source.vouched).toEqual(heights(81, 102));
    expect(source.agrees(node, 60)).toBe(true);
  });

  it('catches up from near the tip after a long absence', async () => {
    const node = FakeNode.of('a', 100);
    const source = new FakeSource();
    source.report(node, 50, 60);
    await relayer(node, source).tick();
    expect(source.vouched).toEqual(heights(77, 100));
  });

  it('says so when the branches differ below its window', async () => {
    const node = FakeNode.of('a', 100);
    const source = new FakeSource();
    source.report(node, 1, 100);
    const logs: string[] = [];
    const r = relayer(node, source, logs);
    await r.tick();
    for (let h = 30; h <= 100; h++) node.branches[h] = 'd';
    await r.tick();
    expect(logs).toContain('reorganization deeper than the window');
    expect(source.vouched[0]).toBe(53);
    expect(source.agrees(node, 53)).toBe(true);
  });

  it('reports one branch when the node switches branches in the middle of a report', async () => {
    // The source holds the node's chain to 95; while the relayer reports 96 to 100, the node
    // switches to a branch that leaves it at 96.
    const node = FakeNode.of('a', 100);
    const source = new FakeSource();
    source.report(node, 60, 95);
    source.afterVouch = (height) => {
      if (height !== 97 || node.branches[96] === 'e') return;
      for (let h = 96; h <= 100; h++) node.branches[h] = 'e';
      node.branches.push('e');
    };
    const r = relayer(node, source);
    await r.tick();
    expect(source.vouched).toEqual(heights(96, 100));
    await r.tick();
    expect(source.vouched.slice(5)).toEqual(heights(96, 101));
    expect(source.agrees(node, 60)).toBe(true);
  });

  it('finds a report of another branch below a matching tip at the next new block', async () => {
    const node = FakeNode.of('a', 100);
    const source = new FakeSource();
    source.report(node, 60, 100);
    const r = relayer(node, source);
    await r.tick();
    expect(source.vouched).toEqual([]);
    // Two reports of another branch under reports the node agrees with, as a mixed report leaves.
    source.report(FakeNode.of('f', 90), 85, 86);
    node.branches.push('a');
    await r.tick();
    expect(source.vouched).toEqual(heights(85, 101));
    expect(source.agrees(node, 60)).toBe(true);
  });

  it('reads nothing more from the source on a turn where neither tip moved', async () => {
    const node = FakeNode.of('a', 100);
    const source = new FakeSource();
    source.report(node, 60, 99);
    const r = relayer(node, source);
    await r.tick();
    expect(source.vouched).toEqual([100]);
    const reads = source.reads;
    await r.tick();
    expect(source.reads).toBe(reads);
    expect(source.vouched).toEqual([100]);
  });
});
