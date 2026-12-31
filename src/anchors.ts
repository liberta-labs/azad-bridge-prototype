// Paying the fee of a transaction that pays none (SPEC.md section 5.3).
//
// Every pre-signed transaction of the set pays no fee and has a pay-to-anchor output. Whoever
// broadcasts it builds a child that spends the anchor, adds coins of its own if the anchor holds
// too little, and pays the fee for both. Nodes accept the two together as a package, and miners
// judge them by their combined fee per byte.
import { SigHash, Transaction } from '@scure/btc-signer';
import { bytesToHex } from './bytes.ts';
import { TAPROOT_DUST_SATS } from './config.ts';
import type { BitcoinRpc } from './rpc.ts';
import { ANCHOR_SCRIPT, signKeyPath, withWitnesses } from './txset.ts';

/** A coin a child spends besides the anchor: a key-path Taproot output of `secret`'s key (BIP-86). */
export type FeeCoin = { txid: string; vout: number; amountSats: bigint; script: Uint8Array; secret: Uint8Array };

/** The anchor of a transaction that pays no fee. */
export type Anchor = { txid: string; vout: number; amountSats: bigint };

/** A transaction ready to broadcast, with its size as fees count it. */
export type Built = { raw: Uint8Array; txid: string; vsize: number };

/** The version a child must have when its parent is a version 3 transaction (BIP-431). */
const VERSION_TRUC = 3;
/**
 * The child's output when nothing is left to pay back: OP_RETURN and four bytes, which keep the
 * child above the smallest transaction nodes relay.
 */
const EMPTY_OUTPUT_SCRIPT = Uint8Array.of(0x6a, 0x04, 0x61, 0x7a, 0x61, 0x64);

/** The size of a transaction as fees count it: a quarter of its weight, rounded up (BIP-141). */
export function vsizeOf(raw: Uint8Array, unsignedLength: number): number {
  const weight = unsignedLength * 3 + raw.length;
  return Math.ceil(weight / 4);
}

/** A transaction with its txid and vsize, from its unsigned form and its witnesses. */
export function built(tx: Transaction, witnesses: Uint8Array[][]): Built {
  const unsigned = tx.unsignedTx;
  const raw = withWitnesses(unsigned, witnesses);
  return { raw, txid: tx.id, vsize: vsizeOf(raw, unsigned.length) };
}

/**
 * The child of a parent that pays no fee. It spends the parent's anchor and `coins`, pays the
 * rest to `changeScript`, and leaves enough fee that parent and child together pay
 * `feeRate` satoshis per vbyte. When too little would be left to make an output worth relaying,
 * all of it goes to the fee. `version` is the parent's version: a version 3 parent takes only a
 * version 3 child, and no other parent takes one (BIP-431).
 */
export function anchorChild(
  parent: { anchor: Anchor; vsize: number },
  coins: FeeCoin[],
  changeScript: Uint8Array | null,
  feeRate: number,
  version = VERSION_TRUC,
): Built {
  const total = parent.anchor.amountSats + coins.reduce((sum, c) => sum + c.amountSats, 0n);
  const build = (fee: bigint): Built => {
    const tx = new Transaction({ version, lockTime: 0, allowUnknownOutputs: true, allowUnknownInputs: true, allowLegacyWitnessUtxo: true });
    tx.addInput({ txid: parent.anchor.txid, index: parent.anchor.vout, witnessUtxo: { script: ANCHOR_SCRIPT, amount: parent.anchor.amountSats } });
    for (const coin of coins) tx.addInput({ txid: coin.txid, index: coin.vout, witnessUtxo: { script: coin.script, amount: coin.amountSats } });
    const change = total - fee;
    if (changeScript && change >= TAPROOT_DUST_SATS) tx.addOutput({ script: changeScript, amount: change });
    else tx.addOutput({ script: EMPTY_OUTPUT_SCRIPT, amount: 0n });
    const prevScripts = [ANCHOR_SCRIPT, ...coins.map((c) => c.script)];
    const amounts = [parent.anchor.amountSats, ...coins.map((c) => c.amountSats)];
    const witnesses = [[] as Uint8Array[], ...coins.map((coin, i) => [signKeyPath(tx.preimageWitnessV1(i + 1, prevScripts, SigHash.DEFAULT, amounts), coin.secret)])];
    return built(tx, witnesses);
  };
  // The fee depends on the child's own size, which depends on whether it has change.
  const sized = build(0n);
  const fee = BigInt(Math.ceil(feeRate * (parent.vsize + sized.vsize)));
  if (fee > total) throw new Error(`The anchor and the coins given (${total} sats) do not cover a fee of ${fee} sats`);
  const child = build(fee);
  // Without change the child is a little smaller than measured, so the fee still covers the rate.
  return child;
}

/** Submits a parent that pays no fee together with its child, and throws unless the node takes both. */
export async function submitPackage(rpc: BitcoinRpc, parent: Uint8Array, child: Uint8Array): Promise<void> {
  type Result = { package_msg: string; 'tx-results': Record<string, { txid: string; error?: string }> };
  const result = await rpc.call<Result>('submitpackage', [[bytesToHex(parent), bytesToHex(child)]]);
  if (result.package_msg !== 'success') {
    const errors = Object.values(result['tx-results']).flatMap((r) => (r.error ? [`${r.txid}: ${r.error}`] : []));
    throw new Error(`The node refused the package: ${result.package_msg}${errors.length > 0 ? ` (${errors.join('; ')})` : ''}`);
  }
}

/** The vsize of a signed parent, given its unsigned form. */
export function parentVsize(raw: Uint8Array, unsigned: Uint8Array): number {
  return vsizeOf(raw, unsigned.length);
}

