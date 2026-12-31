// Broadcasting an operator's claim, its delayed payout, and a cancel (SPEC.md section 5.3).
//
// Each of these transactions pays no fee, so each goes out together with a child that pays for
// it through its anchor (anchors.ts):
// - the claim's child spends a coin of the operator's own;
// - the payout's child spends the payout itself, which pays the operator;
// - the cancel's anchor holds the connector's coins, which pay for the cancel at low fee rates.
import { anchorChild, submitPackage, vsizeOf, type FeeCoin } from './anchors.ts';
import type { BitcoinRpc } from './rpc.ts';
import { DEPOSIT_VOUT, signedCancel, signedClaim, signedPayout, SIGNATURES_PER_OPERATOR, type TransactionSet, type TxSetParams } from './txset.ts';

/** The fee rate, in satoshis per vbyte, the packages pay unless told otherwise. */
export const DEFAULT_FEE_RATE = 2;

/** The committee's three signatures for one operator, out of a request's final signatures in message order. */
export function operatorSignatures(signatures: Uint8Array[], operatorIndex: number): { payout: [Uint8Array, Uint8Array]; cancel: Uint8Array } {
  const first = operatorIndex * SIGNATURES_PER_OPERATOR;
  const [deposit, connector, cancel] = signatures.slice(first, first + SIGNATURES_PER_OPERATOR);
  if (!deposit || !connector || !cancel) throw new Error(`There are no signatures for operator ${operatorIndex}`);
  return { payout: [deposit, connector], cancel };
}

/** The operator spends its ticket into a connector. Its own coin pays the fee. Returns the claim's txid. */
export async function broadcastClaim(
  rpc: BitcoinRpc,
  set: TransactionSet,
  params: TxSetParams,
  operatorIndex: number,
  operatorSecret: Uint8Array,
  feeCoin: FeeCoin,
  feeRate = DEFAULT_FEE_RATE,
): Promise<string> {
  const claim = signedClaim(set, params, operatorIndex, operatorSecret);
  const op = set.operators[operatorIndex]!;
  const child = anchorChild({ anchor: { txid: claim.txid, vout: 1, amountSats: 0n }, vsize: vsizeOf(claim.raw, op.claim.tx.length) }, [feeCoin], feeCoin.script, feeRate);
  await submitPackage(rpc, claim.raw, child.raw);
  return claim.txid;
}

/**
 * The payout of an operator whose connector has waited out the waiting period. The child spends
 * the payout's own output, so the operator needs no other coin. Returns the payout's txid.
 */
export async function broadcastPayout(
  rpc: BitcoinRpc,
  set: TransactionSet,
  params: TxSetParams,
  operatorIndex: number,
  signatures: [Uint8Array, Uint8Array],
  operatorSecret: Uint8Array,
  feeRate = DEFAULT_FEE_RATE,
): Promise<string> {
  const op = set.operators[operatorIndex]!;
  const raw = signedPayout(set, operatorIndex, signatures);
  const operatorScript = params.operatorScripts[operatorIndex]!;
  const paid: FeeCoin = { txid: op.payout.txid, vout: DEPOSIT_VOUT, amountSats: params.depositUnitSats + params.ticketSats, script: operatorScript, secret: operatorSecret };
  const child = anchorChild({ anchor: { txid: op.payout.txid, vout: 1, amountSats: 0n }, vsize: vsizeOf(raw, op.payout.tx.length) }, [paid], operatorScript, feeRate);
  await submitPackage(rpc, raw, child.raw);
  return op.payout.txid;
}

/**
 * Destroys an operator's connector, so its payout can never be mined. The cancel's anchor keeps
 * the connector's coins and the child gives them all to the fee. Returns the cancel's txid.
 */
export async function broadcastCancel(
  rpc: BitcoinRpc,
  set: TransactionSet,
  params: TxSetParams,
  operatorIndex: number,
  committeeSignature: Uint8Array,
  verifierSignature: Uint8Array,
  feeRate = 1,
): Promise<string> {
  const op = set.operators[operatorIndex]!;
  const raw = signedCancel(set, operatorIndex, committeeSignature, verifierSignature);
  const child = anchorChild({ anchor: { txid: op.cancel.txid, vout: 0, amountSats: params.ticketSats }, vsize: vsizeOf(raw, op.cancel.tx.length) }, [], null, feeRate);
  await submitPackage(rpc, raw, child.raw);
  return op.cancel.txid;
}
