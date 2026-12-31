import { describe, expect, it } from 'vitest';
import { findBlockOf, inMempool } from '../../src/bitcoinProof.ts';
import { REGTEST } from '../../src/config.ts';
import { OperatorWallet } from '../../src/operatorWallet.ts';
import { RPC_NOT_FOUND, RpcError, type BitcoinRpc } from '../../src/rpc.ts';
import { operatorSecret } from './fixtures.ts';

type Answer = (params: unknown[]) => unknown;

/** A node that answers from a table, and records every call it gets. */
function fakeNode(answers: Record<string, Answer>): { rpc: BitcoinRpc; calls: string[] } {
  const calls: string[] = [];
  const rpc = {
    call: async (method: string, params: unknown[] = []) => {
      calls.push(method);
      const answer = answers[method];
      if (!answer) throw new Error(`unexpected call ${method}`);
      return answer(params);
    },
  } as unknown as BitcoinRpc;
  return { rpc, calls };
}

const notInMempool = (): never => {
  throw new RpcError('RPC getmempoolentry: Transaction not in mempool (code -5)', RPC_NOT_FOUND);
};

/** Blocks 10 to 13: the transaction is in block 12. */
const chain = {
  getblockcount: () => 13,
  getblockhash: ([height]: unknown[]) => `hash-${height}`,
  getblock: ([hash]: unknown[]) => ({ tx: hash === 'hash-12' ? ['other', 'wanted'] : ['other'] }),
};

describe('finding where a transaction confirmed', () => {
  it('reads blocks from the given height up to the tip', async () => {
    const { rpc, calls } = fakeNode({ getmempoolentry: notInMempool, ...chain });
    expect(await findBlockOf(rpc, 'wanted', 10)).toEqual({ hash: 'hash-12', height: 12 });
    expect(calls.filter((c) => c === 'getblock')).toHaveLength(3);
    // Nothing above the starting height holds it.
    expect(await findBlockOf(rpc, 'wanted', 13)).toBeUndefined();
  });

  it('does not look at blocks while the transaction waits in the mempool', async () => {
    const { rpc, calls } = fakeNode({ getmempoolentry: () => ({ vsize: 150 }), ...chain });
    expect(await findBlockOf(rpc, 'wanted', 10)).toBeUndefined();
    expect(calls).toEqual(['getmempoolentry']);
  });

  it('passes on every node error but "not found"', async () => {
    const { rpc } = fakeNode({
      getmempoolentry: () => {
        throw new RpcError('RPC getmempoolentry: Work queue depth exceeded (code -32603)', -32603);
      },
    });
    await expect(inMempool(rpc, 'wanted')).rejects.toThrow(/Work queue/);
  });
});

describe('an operator wallet reading its coins', () => {
  const wallet = new OperatorWallet(operatorSecret(0), REGTEST);
  const unspent = (txid: string, amount: number) => ({ txid, vout: 0, scriptPubKey: Buffer.from(wallet.script).toString('hex'), amount });

  it('asks again while another scan runs, and leaves out coins spent in the mempool', async () => {
    let scans = 0;
    const { rpc } = fakeNode({
      scantxoutset: () => {
        scans++;
        if (scans < 3) throw new RpcError('RPC scantxoutset: Scan already in progress, use action "abort" or "status" (code -8)', -8);
        return { unspents: [unspent('aa', 0.0001), unspent('bb', 0.02), unspent('cc', 0.005)] };
      },
      gettxout: ([txid]: unknown[]) => (txid === 'cc' ? null : { confirmations: 3 }),
    });
    const coins = await wallet.coins(rpc);
    expect(scans).toBe(3);
    expect(coins.map((c) => [c.txid, c.amountSats])).toEqual([
      ['bb', 2_000_000n],
      ['aa', 10_000n],
    ]);
  });

  it('gives up on any other scan error', async () => {
    const { rpc } = fakeNode({
      scantxoutset: () => {
        throw new RpcError('RPC scantxoutset: Invalid descriptor (code -8)', -8);
      },
    });
    await expect(wallet.coins(rpc)).rejects.toThrow(/Invalid descriptor/);
  });
});
