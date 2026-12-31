// A stage 2 deposit between being sent and minting (SPEC.md section 8, settled). A request
// mints only until its deadline, and a deposit that has not minted by then is stranded, so the
// depositor's tool watches its deposit until the caller counts it settled, which for the tool is
// once the header source counts enough confirmations to mint:
//
// - The deposit's own fee cannot be raised, since the committee signed for its ID. A deposit
//   still unconfirmed `slowAfterBlocks` blocks after it was sent is pulled in by a child that
//   spends its change and pays for both. Each further `slowAfterBlocks` blocks it waits, the
//   child is replaced by one paying twice the fee rate, as far as the change allows.
// - A first confirmation does not end the watch. A reorganization can take the deposit's block
//   out of the chain, which puts the deposit back among the transactions waiting for a block, and
//   it is then watched as before. Only blocks it waits outside the chain count toward its next
//   child, so blocks it spent in a branch that lost do not raise the fee.
// - A deposit still unconfirmed `cancelBeforeSec` before the deadline is cancelled: one of its own
//   coins is spent back to the depositor, paying more than the deposit and its child together.
//   Nodes take the cancel in place of the deposit although the deposit does not signal
//   replacement, since full replacement by fee is Bitcoin Core's default. While the deposit is
//   unconfirmed only its change can be spent, so the cancel never has to outpay someone else's
//   child.
// - The deposit can still win the race against its cancel. It is then minted as usual. Its
//   confirmation evicts the cancel, so should a reorganization take the deposit out again, the
//   cancel is sent again.
// - A deposit in a block whose deposit output a block has spent, as an operator's payout spends it,
//   ends the watch. Its output is no coin of the chain's any more, so it reads as unconfirmed, and no
//   child or cancel changes that: one would only spend coins on a deposit already taken.
import { setTimeout as sleep } from 'node:timers/promises';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { submitPackage } from './anchors.ts';
import { bytesToHex } from './bytes.ts';
import { reason, type ClientLog } from './clients/common.ts';
import { TAPROOT_DUST_SATS } from './config.ts';
import type { Depositor } from './depositor.ts';
import { RPC_NOT_FOUND, RpcError, type BitcoinRpc } from './rpc.ts';
import { txOf } from './stage2Bitcoin.ts';

export type DepositWatchPolicy = {
  /**
   * How many blocks a deposit waits unconfirmed before a child pulls it in, and then before each
   * replacement of the child.
   */
  slowAfterBlocks: number;
  /** The fee rate the first child gives the deposit and itself together, in satoshis per virtual byte. */
  childFeeRate: number;
  /** How long before its request's mint deadline a deposit still unconfirmed is cancelled, in seconds. */
  cancelBeforeSec: bigint;
};

/** The depositor tool's policy: a child after three blocks, and a cancel with a day left. */
export const DEPOSIT_WATCH_POLICY: DepositWatchPolicy = { slowAfterBlocks: 3, childFeeRate: 10, cancelBeforeSec: 86_400n };

/** A deposit that has been sent, as the watch needs it. */
export type WatchedDeposit = {
  raw: Uint8Array;
  /** Its ID, as Bitcoin shows it. */
  txid: string;
  /** What it pays its miner, in satoshis. */
  feeSats: bigint;
  vsize: number;
  /** Its change output, which a child spends to pull it in. Without one, the deposit can only be cancelled. */
  change: { vout: number; amountSats: bigint } | undefined;
  /** One of the depositor's own coins that it spends, which a cancel spends back to the depositor. */
  cancelCoin: { txid: string; vout: number; amountSats: bigint };
};

/**
 * How a watch ends: the deposit settled, with what `settled` gave; a cancel of it confirmed; or the
 * deposit is in a block and a block has spent its deposit output (`taken`).
 */
export type WatchOutcome<T> = { confirmed: true; settled: T } | { confirmed: false; cancelTxid: string } | { confirmed: false; taken: true };

export type WatchOptions<T> = {
  bitcoin: BitcoinRpc;
  /** The wallet the deposit's coins and change belong to, which signs the child and the cancel. */
  depositor: Depositor;
  network: BTC_NETWORK;
  deposit: WatchedDeposit;
  /** The last moment the deposit's request may mint, in the time `now` gives. */
  deadline: bigint;
  /** The time the deadline is counted in: the EVM chain's, in seconds. */
  now: () => Promise<bigint>;
  /**
   * Asked on each turn the deposit is in a block: a value once the deposit needs no more watching,
   * such as the proof of its block once the header source counts enough confirmations, and
   * `undefined` until then.
   */
  settled: () => Promise<T | undefined>;
  policy: DepositWatchPolicy;
  pollMs: number;
  signal: AbortSignal;
  log: ClientLog;
};

type Sent = { txid: string; feeSats: bigint; feeRate: number };

/**
 * Waits until the deposit is settled, as `settled` judges it, until a cancel of it confirms, or until a
 * block spends the deposit output of the deposit in its block.
 */
export async function watchDeposit<T>(options: WatchOptions<T>): Promise<WatchOutcome<T>> {
  const { bitcoin, deposit, policy, pollMs, signal } = options;
  // Blocks the deposit has waited outside the chain, counted from the tip of the last turn.
  let waited = 0;
  let seenHeight = await bitcoin.call<number>('getblockcount');
  let child: Sent | undefined;
  let cancel: Sent | undefined;
  // Each child level is tried once, and a cancel the node lacks once a block, so a node that
  // keeps refusing is not asked again every turn.
  let childTried = 0;
  let cancelTriedAt = -1;
  for (;;) {
    signal.throwIfAborted();
    // A turn whose reads fail is tried again at the next: the watch can last hours, and a node or
    // an EVM endpoint that misses one answer says nothing about the deposit.
    try {
      const height = await bitcoin.call<number>('getblockcount');
      let confirmed = await isConfirmed(bitcoin, deposit.txid);
      if (!confirmed && (await txOf(bitcoin, deposit.txid))?.blockHash !== undefined) {
        // In a block, with its deposit output no unspent coin of the chain's: a block has spent it, or the
        // deposit's own block came between the two reads. Another look at the output tells which.
        confirmed = await isConfirmed(bitcoin, deposit.txid);
        if (!confirmed) return { confirmed: false, taken: true };
      }
      if (confirmed) {
        seenHeight = height;
        const settled = await options.settled();
        if (settled !== undefined) return { confirmed: true, settled };
      } else {
        waited += Math.max(0, height - seenHeight);
        seenHeight = height;
        if (cancel && (await isConfirmed(bitcoin, cancel.txid))) return { confirmed: false, cancelTxid: cancel.txid };
        if ((await options.now()) + policy.cancelBeforeSec >= options.deadline) {
          if (height !== cancelTriedAt && !(cancel && (await inMempool(bitcoin, cancel.txid)))) {
            cancelTriedAt = height;
            cancel = (await sendCancel(options, child)) ?? cancel;
          }
        } else if (deposit.change) {
          const level = Math.floor(waited / policy.slowAfterBlocks);
          if (level > childTried) {
            childTried = level;
            child = (await sendChild(options, deposit.change, level, child)) ?? child;
          }
        }
      }
    } catch (err) {
      if (signal.aborted) throw err;
      options.log('deposit watch turn failed', { depositTxid: deposit.txid, reason: reason(err) });
    }
    await sleep(pollMs, undefined, { signal });
  }
}

/**
 * Pulls the deposit in with a child of its change, at the policy's fee rate doubled for each
 * level after the first. A child that replaces another pays more than it, by at least one
 * satoshi per virtual byte of its own, as nodes ask of a replacement.
 */
async function sendChild(
  options: WatchOptions<unknown>,
  change: { vout: number; amountSats: bigint },
  level: number,
  previous: Sent | undefined,
): Promise<Sent | undefined> {
  const { bitcoin, depositor, network, deposit, policy, log } = options;
  const coin = { txid: deposit.txid, vout: change.vout, amountSats: change.amountSats };
  const feeRate = policy.childFeeRate * 2 ** (level - 1);
  // A child's size does not depend on its fee, so one built with no fee measures it.
  const size = BigInt(depositor.sweep(coin, 0n, network).vsize);
  let feeSats = BigInt(Math.ceil(feeRate * (deposit.vsize + Number(size)))) - deposit.feeSats;
  if (previous && feeSats < previous.feeSats + size) feeSats = previous.feeSats + size;
  if (feeSats < size) feeSats = size;
  if (change.amountSats - feeSats < TAPROOT_DUST_SATS) {
    log('deposit change too small for a larger child', { depositTxid: deposit.txid, feeRate });
    return undefined;
  }
  const built = depositor.sweep(coin, feeSats, network);
  try {
    await bitcoin.call<string>('sendrawtransaction', [bytesToHex(built.raw)]);
  } catch (err) {
    // A node that dropped the deposit takes the two together.
    try {
      await submitPackage(bitcoin, deposit.raw, built.raw);
    } catch {
      log('child refused', { depositTxid: deposit.txid, childTxid: built.txid, reason: reason(err) });
      return undefined;
    }
  }
  log('deposit pulled in', { depositTxid: deposit.txid, childTxid: built.txid, feeRate, feeSats });
  return { txid: built.txid, feeSats, feeRate };
}

/**
 * Cancels the deposit by spending one of its own coins back to the depositor. It pays the fees
 * of the deposit and its child, which it evicts, and its own size at the child's fee rate or
 * more, so both its fee and its fee rate are above theirs.
 */
async function sendCancel(options: WatchOptions<unknown>, child: Sent | undefined): Promise<Sent | undefined> {
  const { bitcoin, depositor, network, deposit, policy, log } = options;
  const feeRate = Math.max(policy.childFeeRate, child?.feeRate ?? 0);
  const size = depositor.sweep(deposit.cancelCoin, 0n, network).vsize;
  const feeSats = deposit.feeSats + (child?.feeSats ?? 0n) + BigInt(Math.ceil(feeRate * size));
  const built = depositor.sweep(deposit.cancelCoin, feeSats, network);
  try {
    await bitcoin.call<string>('sendrawtransaction', [bytesToHex(built.raw)]);
  } catch (err) {
    // The deposit may have confirmed meanwhile, which the next turn sees.
    log('cancel refused', { depositTxid: deposit.txid, cancelTxid: built.txid, reason: reason(err) });
    return undefined;
  }
  log('deposit cancelled', { depositTxid: deposit.txid, cancelTxid: built.txid, feeSats });
  return { txid: built.txid, feeSats, feeRate };
}

/**
 * Whether a transaction's first output is an unspent coin of the chain's: the transaction is in a block,
 * and no block has spent the output. The cancel's stays unspent while the watch runs.
 */
async function isConfirmed(bitcoin: BitcoinRpc, txid: string): Promise<boolean> {
  const out = await bitcoin.call<{ confirmations: number } | null>('gettxout', [txid, 0, false]);
  return out !== null && out.confirmations >= 1;
}

/** Whether the node holds a transaction among those waiting for a block. */
async function inMempool(bitcoin: BitcoinRpc, txid: string): Promise<boolean> {
  try {
    await bitcoin.call<unknown>('getmempoolentry', [txid]);
    return true;
  } catch (err) {
    if (err instanceof RpcError && err.code === RPC_NOT_FOUND) return false;
    throw err;
  }
}
