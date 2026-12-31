// The STUB verifier as a client (SPEC.md section 5.6). It stands in for the fraud proof: it
// watches Bitcoin for operators' claims, and signs the cancel of every claim for which the
// portal holds no match of that operator, that deposit and a paid withdrawal. It also plays the
// stub challenger, and broadcasts each cancel it signs.
//
// It watches every request a completed epoch signed for, minted or not: each such deposit on
// Bitcoin carries a ticket for every operator, and a claim of an unminted deposit has no match.
//
// A claim is judged once it has confirmed. Nodes relay a version 3 transaction with at most one
// unconfirmed ancestor, and the cancel's child needs the cancel as its own parent, so a cancel
// cannot join a claim that is still in the mempool. The cancel then has the rest of the waiting
// period to confirm before the payout becomes valid.
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { fromShown } from '../bitcoinProof.ts';
import type { CeremonyClient } from '../ceremonyClient.ts';
import { broadcastCancel, operatorSignatures } from '../claims.ts';
import { WithdrawalStatus, type PortalClient } from '../portalClient.ts';
import type { BitcoinRpc } from '../rpc.ts';
import { addSignedSets, type SignedSet } from '../signedSet.ts';
import { signCancelAsVerifier } from '../txset.ts';
import { reason, type ClientLog } from './common.ts';

export type VerifierClientOptions = {
  ceremony: CeremonyClient;
  portal: PortalClient;
  bitcoin: BitcoinRpc;
  network: BTC_NETWORK;
  /** STUB: the stub verifier's key, whose x-only form every connector's cancel path names. */
  secret: Uint8Array;
  /** The fee rate, in satoshis per vbyte, of a cancel and its child. The cancel's own anchor pays it. */
  feeRate: number;
  log: ClientLog;
};

export class VerifierClient {
  readonly #options: VerifierClientOptions;
  readonly #sets = new Map<bigint, SignedSet>();
  /** Claims already judged, as "deposit txid/operator". */
  readonly #judged = new Set<string>();

  constructor(options: VerifierClientOptions) {
    this.#options = options;
  }

  /** One look at Bitcoin: judges every claim that has confirmed since the last look. */
  async tick(): Promise<void> {
    const { ceremony, network, log } = this.#options;
    await addSignedSets(ceremony, network, this.#sets, (requestId, err) => log('signed set rejected', { requestId, reason: reason(err) }));
    for (const signed of this.#sets.values()) {
      for (const op of signed.set.operators) await this.#judge(signed, op.operatorIndex);
    }
  }

  async #judge(signed: SignedSet, operator: number): Promise<void> {
    const { portal, bitcoin, secret, feeRate, log } = this.#options;
    const { set, params, requestId } = signed;
    const key = `${set.depositTxid}/${operator}`;
    if (this.#judged.has(key)) return;
    const op = set.operators[operator]!;
    const connector = await bitcoin.call<{ confirmations: number } | null>('gettxout', [op.claim.txid, 0, true]);
    // No claim, a claim still in the mempool, or a connector already spent.
    if (connector === null || connector.confirmations < 1) return;

    const about = { requestId, depositTxid: set.depositTxid, operator, claimTxid: op.claim.txid };
    const match = await portal.claimOf(fromShown(set.depositTxid));
    const paid = match.claimed && match.operator === operator && (await portal.withdrawal(match.withdrawalId)).status === WithdrawalStatus.Paid;
    if (paid) {
      log('claim allowed', { ...about, withdrawalId: match.withdrawalId });
      this.#judged.add(key);
      return;
    }
    const committeeSignature = operatorSignatures(signed.signatures, operator).cancel;
    const verifierSignature = signCancelAsVerifier(set, operator, secret);
    const cancelTxid = await broadcastCancel(bitcoin, set, params, operator, committeeSignature, verifierSignature, feeRate);
    log('claim cancelled', { ...about, cancelTxid, reason: match.claimed ? `the portal matched the deposit to operator ${match.operator}` : 'the portal holds no match for the deposit' });
    this.#judged.add(key);
  }
}
