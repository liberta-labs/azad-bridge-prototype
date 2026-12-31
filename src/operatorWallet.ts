// A STUB operator's own Bitcoin wallet (SPEC.md section 5.6): the key-path Taproot output of
// one key, which is also the operator's script in the transaction set. Its coins pay
// withdrawals and the fees of the operator's claims, and the payouts that repay the operator
// come back to it.
import { p2tr, SigHash, Transaction } from '@scure/btc-signer';
import { pubSchnorr, type BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { built, type Built, type FeeCoin } from './anchors.ts';
import { concatBytes, hexToBytes } from './bytes.ts';
import { TAPROOT_DUST_SATS } from './config.ts';
import type { BitcoinRpc } from './rpc.ts';
import { signKeyPath } from './txset.ts';

/** The script of a payment's data output: OP_RETURN, then a push of the withdrawal's 32-byte tag. */
export function tagScript(tag: Uint8Array): Uint8Array {
  if (tag.length !== 32) throw new Error('A withdrawal tag is 32 bytes');
  return concatBytes(Uint8Array.of(0x6a, 0x20), tag);
}

/** A signed payment, with its serialization without witnesses, which is what the portal reads, the coins it spends and its fee. */
export type Payment = Built & { unsigned: Uint8Array; inputs: FeeCoin[]; feeSats: bigint };

/**
 * How often, and so for how long, a coin scan that found another scan running is tried again.
 * A node runs one scan at a time, a scan of signet's coin set can take tens of seconds, and every
 * client of a run scans the same node, so a scan waits for the ones ahead of it to end.
 */
const SCAN_ATTEMPTS = 300;
const SCAN_RETRY_MS = 1000;

/** A coin as the node's coin scan reports it, with its amount in BTC. */
export type Unspent = { txid: string; vout: number; scriptPubKey: string; amount: number };

export class OperatorWallet {
  readonly script: Uint8Array;
  readonly address: string;
  readonly #secret: Uint8Array;

  constructor(secret: Uint8Array, network: BTC_NETWORK) {
    this.#secret = Uint8Array.from(secret);
    const pay = p2tr(pubSchnorr(this.#secret), undefined, network);
    this.script = pay.script;
    this.address = pay.address!;
  }

  /** The wallet's confirmed coins that no transaction in the node's mempool spends, largest first. */
  async coins(rpc: BitcoinRpc): Promise<FeeCoin[]> {
    const scan = await scanFor(rpc, this.address);
    const coins: FeeCoin[] = [];
    for (const unspent of scan) {
      if ((await rpc.call<unknown>('gettxout', [unspent.txid, unspent.vout, true])) === null) continue;
      coins.push({ txid: unspent.txid, vout: unspent.vout, amountSats: BigInt(Math.round(unspent.amount * 1e8)), script: hexToBytes(unspent.scriptPubKey), secret: this.#secret });
    }
    return coins.sort((a, b) => (a.amountSats > b.amountSats ? -1 : a.amountSats < b.amountSats ? 1 : 0));
  }

  /**
   * A payment of a withdrawal: `to.amountSats` to `to.script`, the withdrawal's tag in a data
   * output, and the change back to the wallet, at `feeRate` satoshis per vbyte. It spends the
   * fewest of `coins`, largest first, that cover the payment and its fee. It is version 3 (TRUC,
   * BIP 431): while it is unconfirmed, the one child anybody may hang on it is at most 1,000 vbytes,
   * so the payee cannot make replacing it cost more than that child's fee.
   */
  pay(coins: FeeCoin[], to: { script: Uint8Array; amountSats: bigint }, tag: Uint8Array, feeRate: number): Payment {
    const sorted = [...coins].sort((a, b) => (a.amountSats > b.amountSats ? -1 : a.amountSats < b.amountSats ? 1 : 0));
    const sum = (inputs: FeeCoin[]): bigint => inputs.reduce((total, c) => total + c.amountSats, 0n);
    const build = (inputs: FeeCoin[], fee: bigint): Payment => {
      const tx = new Transaction({ version: 3, lockTime: 0, allowUnknownOutputs: true });
      for (const c of inputs) tx.addInput({ txid: c.txid, index: c.vout, witnessUtxo: { script: c.script, amount: c.amountSats } });
      tx.addOutput({ script: to.script, amount: to.amountSats });
      tx.addOutput({ script: tagScript(tag), amount: 0n });
      // Change too small to relay goes to the fee.
      const change = sum(inputs) - to.amountSats - fee;
      if (change >= TAPROOT_DUST_SATS) tx.addOutput({ script: this.script, amount: change });
      const prevScripts = inputs.map((c) => c.script);
      const amounts = inputs.map((c) => c.amountSats);
      const witnesses = inputs.map((c, i) => [signKeyPath(tx.preimageWitnessV1(i, prevScripts, SigHash.DEFAULT, amounts), c.secret)]);
      return { ...built(tx, witnesses), unsigned: tx.unsignedTx, inputs, feeSats: change >= TAPROOT_DUST_SATS ? fee : sum(inputs) - to.amountSats };
    };
    for (let n = 1; n <= sorted.length; n++) {
      const inputs = sorted.slice(0, n);
      // Sized with a change output, so the fee covers the larger of the two shapes.
      const fee = BigInt(Math.ceil(feeRate * build(inputs, 0n).vsize));
      if (sum(inputs) >= to.amountSats + fee) return build(inputs, fee);
    }
    throw new Error(`The wallet's coins (${sum(sorted)} sats) do not cover a payment of ${to.amountSats} sats and its fee`);
  }

  /**
   * Spends `coins` back to the wallet, leaving `feeSats` as the fee. Given the coins of a payment
   * that has not been mined, and a fee above the payment's and its child's, it replaces the payment,
   * so the payment can never be mined. It is version 3, as a payment is.
   */
  sweep(coins: FeeCoin[], feeSats: bigint): Built {
    const total = coins.reduce((sum, c) => sum + c.amountSats, 0n);
    if (total - feeSats < TAPROOT_DUST_SATS) throw new Error(`The coins (${total} sats) do not cover a fee of ${feeSats} sats`);
    const tx = new Transaction({ version: 3, lockTime: 0 });
    for (const c of coins) tx.addInput({ txid: c.txid, index: c.vout, witnessUtxo: { script: c.script, amount: c.amountSats } });
    tx.addOutput({ script: this.script, amount: total - feeSats });
    const prevScripts = coins.map((c) => c.script);
    const amounts = coins.map((c) => c.amountSats);
    return built(
      tx,
      coins.map((c, i) => [signKeyPath(tx.preimageWitnessV1(i, prevScripts, SigHash.DEFAULT, amounts), c.secret)]),
    );
  }
}

/**
 * Spends coins that each sign with their own key, of one wallet or of several, to `outputs` in
 * their order, leaving `feeSats` as the fee. The change goes last, to `change`, unless it is too
 * small to relay, when it goes to the fee too.
 */
export function spendCoins(coins: FeeCoin[], outputs: { script: Uint8Array; amountSats: bigint }[], feeSats: bigint, change: Uint8Array): Built {
  const total = coins.reduce((sum, c) => sum + c.amountSats, 0n);
  const rest = total - outputs.reduce((sum, o) => sum + o.amountSats, 0n) - feeSats;
  if (rest < 0n) throw new Error(`The coins (${total} sats) do not cover the outputs and a fee of ${feeSats} sats`);
  const tx = new Transaction({ version: 2, lockTime: 0 });
  for (const c of coins) tx.addInput({ txid: c.txid, index: c.vout, witnessUtxo: { script: c.script, amount: c.amountSats } });
  for (const o of outputs) tx.addOutput({ script: o.script, amount: o.amountSats });
  if (rest >= TAPROOT_DUST_SATS) tx.addOutput({ script: change, amount: rest });
  const prevScripts = coins.map((c) => c.script);
  const amounts = coins.map((c) => c.amountSats);
  return built(
    tx,
    coins.map((c, i) => [signKeyPath(tx.preimageWitnessV1(i, prevScripts, SigHash.DEFAULT, amounts), c.secret)]),
  );
}

/**
 * The unspent coins of an address, or of several in one scan, from the node's coin set. A node runs
 * one scan at a time, so a busy node is asked again.
 */
export async function scanFor(rpc: BitcoinRpc, address: string | readonly string[]): Promise<Unspent[]> {
  const descriptors = (typeof address === 'string' ? [address] : address).map((a) => `addr(${a})`);
  for (let attempt = 1; ; attempt++) {
    try {
      return (await rpc.call<{ unspents: Unspent[] }>('scantxoutset', ['start', descriptors])).unspents;
    } catch (err) {
      if (attempt >= SCAN_ATTEMPTS || !/already in progress/i.test((err as Error).message)) throw err;
      await sleep(SCAN_RETRY_MS);
    }
  }
}
