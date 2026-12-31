// End-to-end check of the depositor tool's watch over a stage 2 deposit, on regtest: a slow
// deposit is pulled in by a child of its change, and one still unconfirmed a day before its
// request's deadline is cancelled by spending one of its own coins back. A stand-in for the
// deposit spends the depositor's coin into one output and change, as a deposit does, and the
// watch needs nothing else of it. Start the nodes first (npm run regtest:up).
import { setTimeout as sleep } from 'node:timers/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { bytesToHex } from '../../src/bytes.ts';
import { makeConfig } from '../../src/config.ts';
import { Depositor } from '../../src/depositor.ts';
import { watchDeposit, type WatchedDeposit, type WatchOptions } from '../../src/depositWatch.ts';
import { fundAddress, mine, prepareRegtest, type Regtest } from '../../src/regtest.ts';
import { BitcoinRpc } from '../../src/rpc.ts';

const COIN_SATS = 1_000_000n;
const PAID_SATS = 600_000n;
const FEE_SATS = 300n;

describe("the depositor tool's watch over a stage 2 deposit, on regtest", () => {
  const config = makeConfig({});
  const network = config.network;
  let rt: Regtest;

  beforeAll(async () => {
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  });

  /** Sends a stand-in deposit: the depositor's coin into one output of `PAID_SATS` and the change. */
  async function sendDeposit(depositor: Depositor): Promise<WatchedDeposit> {
    const coin = await fundAddress(rt, depositor.wallet(network).address, COIN_SATS);
    const { raw, txid } = depositor.splitCoins([coin], 1, PAID_SATS, FEE_SATS, network);
    await rt.node.call<string>('sendrawtransaction', [bytesToHex(raw)]);
    const { vsize } = await rt.node.call<{ vsize: number }>('getmempoolentry', [txid]);
    return {
      raw,
      txid,
      feeSats: FEE_SATS,
      vsize,
      change: { vout: 1, amountSats: COIN_SATS - PAID_SATS - FEE_SATS },
      cancelCoin: { txid: coin.txid, vout: coin.vout, amountSats: BigInt(coin.amountSats) },
    };
  }

  /** Mines a block that leaves out every transaction waiting in the mempool. */
  async function mineEmpty(): Promise<void> {
    await rt.node.call('generateblock', [rt.minerAddress, []]);
  }

  async function until(ready: () => boolean): Promise<void> {
    for (let i = 0; !ready(); i++) {
      if (i > 600) throw new Error('Timed out waiting for the watch');
      await sleep(50);
    }
  }

  function watch(depositor: Depositor, deposit: WatchedDeposit, rest: Pick<WatchOptions<true>, 'deadline' | 'now' | 'policy' | 'log'>) {
    // A deposit in a block is settled at once: this test keeps no header source.
    const settled = async (): Promise<true> => true;
    return watchDeposit({ bitcoin: rt.node, depositor, network, deposit, settled, pollMs: 50, signal: AbortSignal.timeout(60_000), ...rest });
  }

  it('pulls a slow deposit into a block with a child of its change', async () => {
    const depositor = new Depositor();
    const deposit = await sendDeposit(depositor);
    // Blocks leave out a transaction whose fee, as the node counts it, is nothing, as they leave
    // out one that pays too little in a busy mempool.
    await rt.node.call('prioritisetransaction', [deposit.txid, 0, -Number(FEE_SATS)]);
    const events: string[] = [];
    const watching = watch(depositor, deposit, {
      deadline: 10n ** 12n,
      now: async () => 0n,
      policy: { slowAfterBlocks: 2, childFeeRate: 5, cancelBeforeSec: 86_400n },
      log: (event) => events.push(event),
    });
    // Two blocks without the deposit, then the child, and the block that takes both.
    await mine(rt, 2);
    await until(() => events.includes('deposit pulled in'));
    await mine(rt);
    expect(await watching).toEqual({ confirmed: true, settled: true });
    // The child spent the change.
    expect(await rt.node.call('gettxout', [deposit.txid, 1, true])).toBeNull();
  }, 90_000);

  it('cancels a deposit still unconfirmed a day before its deadline, child and all', async () => {
    const depositor = new Depositor();
    const deposit = await sendDeposit(depositor);
    const events: { event: string; details?: Record<string, unknown> }[] = [];
    let now = 0n;
    const watching = watch(depositor, deposit, {
      // The cancel is due once the clock reaches an hour.
      deadline: 86_400n + 3_600n,
      now: async () => now,
      policy: { slowAfterBlocks: 1, childFeeRate: 5, cancelBeforeSec: 86_400n },
      log: (event, details) => events.push({ event, details }),
    });
    // A block that leaves the deposit out, so a child pulls it in, still unconfirmed.
    await mineEmpty();
    await until(() => events.some((e) => e.event === 'deposit pulled in'));
    const childTxid = events.find((e) => e.event === 'deposit pulled in')!.details!.childTxid as string;

    // A day before the deadline the deposit is cancelled. The cancel pays more than the deposit
    // and its child together, so the node takes it in place of both.
    now = 3_600n;
    await until(() => events.some((e) => e.event === 'deposit cancelled'));
    await rt.node.call('getmempoolentry', [childTxid]).then(
      () => expect.fail('the child should have been evicted'),
      () => {},
    );
    await mine(rt);
    const outcome = await watching;
    expect(outcome.confirmed).toBe(false);
    expect(outcome).toHaveProperty('cancelTxid');
    if (!('cancelTxid' in outcome)) return;
    const cancel = await rt.node.call<{ confirmations: number } | null>('gettxout', [outcome.cancelTxid, 0, false]);
    expect(cancel?.confirmations).toBeGreaterThanOrEqual(1);
    // The deposit can never confirm: its coin is spent.
    expect(await rt.node.call('gettxout', [deposit.txid, 0, true])).toBeNull();
    expect(await rt.node.call('gettxout', [deposit.cancelCoin.txid, deposit.cancelCoin.vout, true])).toBeNull();
  }, 90_000);
});
