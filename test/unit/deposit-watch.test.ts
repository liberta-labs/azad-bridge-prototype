// The depositor tool's watch over a stage 2 deposit as reorganizations take the deposit's block out
// of the chain, checked without a node.
import { setTimeout as sleep } from 'node:timers/promises';
import { Transaction } from '@scure/btc-signer';
import { describe, expect, it } from 'vitest';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { makeConfig } from '../../src/config.ts';
import { Depositor } from '../../src/depositor.ts';
import { watchDeposit, type DepositWatchPolicy, type WatchedDeposit, type WatchOutcome } from '../../src/depositWatch.ts';
import { RPC_NOT_FOUND, RpcError, type BitcoinRpc } from '../../src/rpc.ts';

const network = makeConfig({}).network;
const COIN_SATS = 1_000_000n;
const PAID_SATS = 600_000n;
const FEE_SATS = 300n;

/** A node whose chain and mempool the test sets by hand. */
class FakeNode {
  height = 100;
  /** Transactions in a block of the node's chain. */
  confirmed = new Set<string>();
  /** Transactions waiting for a block. */
  mempool = new Set<string>();
  /** Transactions in a block whose first output a block has spent. */
  spent = new Set<string>();
  turns = 0;
  call = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    switch (method) {
      case 'getblockcount':
        this.turns++;
        return this.height as T;
      case 'gettxout': {
        const txid = params[0] as string;
        return (this.confirmed.has(txid) && !this.spent.has(txid) ? { confirmations: 1 } : null) as T;
      }
      case 'getrawtransaction': {
        // A node with a transaction index: it finds a transaction in a block, and one that waits for one.
        const txid = params[0] as string;
        if (this.confirmed.has(txid)) return { hex: '00', blockhash: `block of ${txid}` } as T;
        if (this.mempool.has(txid)) return { hex: '00' } as T;
        throw new RpcError('No such mempool or blockchain transaction', RPC_NOT_FOUND);
      }
      case 'getblockheader':
        return { height: this.height, confirmations: 1 } as T;
      case 'getindexinfo':
        return { txindex: { synced: true } } as T;
      case 'getmempoolentry':
        if (this.mempool.has(params[0] as string)) return {} as T;
        throw new RpcError('Transaction not in mempool', RPC_NOT_FOUND);
      case 'sendrawtransaction': {
        const txid = Transaction.fromRaw(hexToBytes(params[0] as string)).id;
        this.mempool.add(txid);
        return txid as T;
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  /** Mines the transaction into the chain, at a new tip. */
  confirm(txid: string, height: number): void {
    this.mempool.delete(txid);
    this.confirmed.add(txid);
    this.height = height;
  }
  /** A reorganization to a branch, tipped at `height`, that lacks the transaction. */
  reorganize(txid: string, height: number): void {
    this.confirmed.delete(txid);
    this.mempool.add(txid);
    this.height = height;
  }
  /** Waits for the watch to take two more turns. */
  async turnsPass(): Promise<void> {
    const until = this.turns + 2;
    for (let i = 0; this.turns < until; i++) {
      if (i > 400) throw new Error('Timed out waiting for the watch');
      await sleep(5);
    }
  }
}

type Event = { event: string; details?: Record<string, unknown> };

async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; !ready(); i++) {
    if (i > 400) throw new Error('Timed out waiting for the watch');
    await sleep(5);
  }
}

/** A stand-in deposit, sent: the depositor's coin into one output of `PAID_SATS` and the change. */
function sendDeposit(node: FakeNode, depositor: Depositor): WatchedDeposit {
  const coin = { txid: 'ab'.repeat(32), vout: 0, amountSats: COIN_SATS.toString(), script: bytesToHex(depositor.wallet(network).script) };
  const { raw, txid } = depositor.splitCoins([coin], 1, PAID_SATS, FEE_SATS, network);
  node.mempool.add(txid);
  return {
    raw,
    txid,
    feeSats: FEE_SATS,
    vsize: 150,
    change: { vout: 1, amountSats: COIN_SATS - PAID_SATS - FEE_SATS },
    cancelCoin: { txid: coin.txid, vout: coin.vout, amountSats: COIN_SATS },
  };
}

function startWatch(
  node: FakeNode,
  deposit: WatchedDeposit,
  options: { deadline: bigint; policy: DepositWatchPolicy; settled: () => Promise<string | undefined> },
): { events: Event[]; watching: Promise<WatchOutcome<string>> } {
  const events: Event[] = [];
  const watching = watchDeposit({
    bitcoin: node as unknown as BitcoinRpc,
    depositor: new Depositor(),
    network,
    deposit,
    now: async () => 0n,
    pollMs: 1,
    signal: AbortSignal.timeout(20_000),
    log: (event, details) => events.push({ event, details }),
    ...options,
  });
  return { events, watching };
}

describe("the depositor tool's watch over a deposit a reorganization takes out of the chain", () => {
  it('watches it again, counting only the blocks it waits outside the chain toward its child', async () => {
    const node = new FakeNode();
    const depositor = new Depositor();
    const deposit = sendDeposit(node, depositor);
    let headerSourceCounts = false;
    let asked = 0;
    const { events, watching } = startWatch(node, deposit, {
      deadline: 10n ** 12n,
      policy: { slowAfterBlocks: 2, childFeeRate: 5, cancelBeforeSec: 86_400n },
      settled: async () => {
        asked++;
        return headerSourceCounts ? 'proof' : undefined;
      },
    });
    // The deposit confirms at once and stays in the chain for ten blocks, while the header source
    // has not counted enough confirmations.
    node.confirm(deposit.txid, 101);
    await until(() => asked > 0);
    node.height = 110;
    await node.turnsPass();

    // A longer branch without it: the blocks it spent in the branch that lost do not count, so the
    // first block of waiting raises nothing.
    node.reorganize(deposit.txid, 111);
    await node.turnsPass();
    expect(events.map((e) => e.event)).not.toContain('deposit pulled in');

    // Two blocks of waiting bring the first child, at the policy's first fee rate.
    node.height = 112;
    await until(() => events.some((e) => e.event === 'deposit pulled in'));
    expect(events.find((e) => e.event === 'deposit pulled in')!.details!.feeRate).toBe(5);

    // Back in a block, it is settled once the header source counts enough confirmations.
    node.confirm(deposit.txid, 113);
    await node.turnsPass();
    headerSourceCounts = true;
    expect(await watching).toEqual({ confirmed: true, settled: 'proof' });
  });

  it('sends the cancel again when the deposit won the race and then left the chain', async () => {
    const node = new FakeNode();
    const depositor = new Depositor();
    const deposit = sendDeposit(node, depositor);
    const { events, watching } = startWatch(node, deposit, {
      // A day before the deadline already.
      deadline: 86_400n,
      policy: { slowAfterBlocks: 2, childFeeRate: 5, cancelBeforeSec: 86_400n },
      settled: async () => undefined,
    });
    const cancels = (): string[] => events.filter((e) => e.event === 'deposit cancelled').map((e) => e.details!.cancelTxid as string);
    await until(() => cancels().length === 1);
    const cancelTxid = cancels()[0]!;

    // The deposit wins the race, which evicts the cancel, and nothing more is sent while it is in
    // the chain.
    node.mempool.delete(cancelTxid);
    node.confirm(deposit.txid, 101);
    await node.turnsPass();
    await node.turnsPass();
    expect(cancels()).toHaveLength(1);

    // A reorganization takes the deposit out again, and the same cancel goes out again.
    node.reorganize(deposit.txid, 102);
    await until(() => cancels().length === 2);
    expect(cancels()[1]).toBe(cancelTxid);
    node.confirm(cancelTxid, 103);
    expect(await watching).toEqual({ confirmed: false, cancelTxid });
  });
});

describe("the depositor tool's watch over a deposit whose output a block spends", () => {
  it('ends, and sends nothing for the deposit, once a block spends the output of the deposit in its block', async () => {
    const node = new FakeNode();
    const depositor = new Depositor();
    const deposit = sendDeposit(node, depositor);
    let asked = 0;
    const { events, watching } = startWatch(node, deposit, {
      deadline: 10n ** 12n,
      // Each block a deposit waits outside the chain brings a child.
      policy: { slowAfterBlocks: 1, childFeeRate: 5, cancelBeforeSec: 86_400n },
      settled: async () => {
        asked++;
        return undefined;
      },
    });
    // The deposit confirms, and before the header source counts enough confirmations of its block, an
    // operator's payout spends its output in a later block.
    node.confirm(deposit.txid, 101);
    await until(() => asked > 0);
    node.spent.add(deposit.txid);
    node.height = 103;
    expect(await watching).toEqual({ confirmed: false, taken: true });
    expect(events.map((e) => e.event)).not.toContain('deposit pulled in');
  });

  it('goes on when the block of the deposit comes between two of its reads', async () => {
    const node = new FakeNode();
    const deposit = sendDeposit(node, new Depositor());
    const { call } = node;
    node.call = async <T>(method: string, params: unknown[] = []): Promise<T> => {
      const answer = await call<T>(method, params);
      // The node has just said that the deposit's output is no coin of the chain's, and now its block comes.
      if (method === 'gettxout' && answer === null) node.confirm(deposit.txid, 101);
      return answer;
    };
    const { events, watching } = startWatch(node, deposit, {
      deadline: 10n ** 12n,
      policy: { slowAfterBlocks: 1, childFeeRate: 5, cancelBeforeSec: 86_400n },
      settled: async () => 'settled',
    });
    expect(await watching).toEqual({ confirmed: true, settled: 'settled' });
    expect(events).toEqual([]);
  });
});
