// Depositor tool, step 1 subset (SPEC.md section 5.5 and rules 7 and 8):
// post a request naming the coins, independently verify the committee's work,
// and only then sign and send the deposit.
import { p2tr, Transaction } from '@scure/btc-signer';
import { pubSchnorr, randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from './bytes.ts';
import { buildCommittee } from './committee.ts';
import { DUST_LIMIT_SATS, TAPROOT_DUST_SATS } from './config.ts';
import { FINAL_ITEM_SIZE } from './hints.ts';
import { splitItems } from './merkle.ts';
import { claimForAztec, claimForRecipient } from './requests.ts';
import {
  buildTransactionSet,
  makeDepositTx,
  type DepositRequest,
  type FundingInput,
  type TransactionSet,
  type TxSetParams,
} from './txset.ts';

/** What the depositor reads back after signing. In build steps 2 and 3 the contract records this. */
export type CommitteeRecord = {
  /** Member keys, hex, in any order (for example seat order). */
  memberKeys: string[];
  depositAddress: string;
  setHash: string;
  /** The committee's signatures, hex, one per message of the transaction set, in its order. */
  signatures: string[];
};

/** What the ceremony contract and its event log say about the epoch that completed for a request. */
export type OnchainRecord = {
  /** The request's ID in the ceremony contract's queue. */
  requestId: bigint;
  /** The committee's member keys, hex, recomputed by the depositor from the mined ranking. */
  memberKeys: string[];
  /** The key the contract verified the final signatures against, x-only hex. */
  outputKey: string;
  /** Every final signature the epoch logged, 128 bytes each: the message, r, s, and the y coordinate of R. */
  finalItems: Uint8Array;
};

/** What a completed epoch signed for one request. */
export type VerifiedSet = {
  set: TransactionSet;
  /** The committee's signatures, one per message of the set, in its order. */
  signatures: Uint8Array[];
  /** The same signatures as the contract logged them, 128 bytes each, in the set's message order. */
  items: Uint8Array;
};

/**
 * Rule 8, against the ceremony contract. Rebuilds the committee key from the member keys and
 * the transaction set from the request, and checks the contract's key and the committee's
 * signature for every message of the set. Throws on any mismatch.
 *
 * The contract checks an epoch's signatures without knowing which request each is for, and
 * logs them in increasing order of message. So a request's signatures are found here by its
 * messages, and one that is missing means the committee did not sign for the request.
 */
export function verifyOnchainRecord(record: OnchainRecord, request: DepositRequest, params: TxSetParams): VerifiedSet {
  const committee = buildCommittee(record.memberKeys.map(hexToBytes));
  if (bytesToHex(committee.outputKey) !== record.outputKey) {
    throw new Error('The committee key on the contract is not the aggregate of the mined committee');
  }
  const set = buildTransactionSet(committee, request, record.requestId, params);
  return { set, ...signaturesFor(set.messages, committee.outputKey, record.finalItems) };
}

/**
 * The committee's signature for each of `messages`, found among an epoch's logged final
 * signatures by its message and checked against `outputKey`. Throws when one is missing or
 * invalid.
 */
export function signaturesFor(messages: Uint8Array[], outputKey: Uint8Array, finalItems: Uint8Array): Omit<VerifiedSet, 'set'> {
  const byMessage = new Map<string, Uint8Array>();
  for (const item of splitItems(finalItems, FINAL_ITEM_SIZE)) byMessage.set(bytesToHex(item.subarray(0, 32)), item);
  const items = messages.map((msg, i) => {
    const item = byMessage.get(bytesToHex(msg));
    if (!item) throw new Error(`The epoch logged no final signature for message ${i} of the transaction set`);
    return item;
  });
  const signatures = messages.map((msg, i) => {
    const signature = items[i]!.subarray(32, 96);
    if (!schnorr.verify(signature, msg, outputKey)) {
      throw new Error(`Pre-signed signature ${i} of the transaction set is invalid`);
    }
    return Uint8Array.from(signature);
  });
  return { signatures, items: concatBytes(...items) };
}

export class Depositor {
  readonly internalKey: Uint8Array;
  #secretKey: Uint8Array;

  constructor(secretKey: Uint8Array = randomPrivateKeyBytes()) {
    this.#secretKey = Uint8Array.from(secretKey);
    this.internalKey = pubSchnorr(this.#secretKey);
  }

  /** The depositor's own key-path-only Taproot wallet, used for funding coins and change. */
  wallet(network: BTC_NETWORK): { script: Uint8Array; address: string } {
    const pay = p2tr(this.internalKey, undefined, network);
    return { script: pay.script, address: pay.address! };
  }

  /**
   * Builds the deposit request, naming the Ethereum address that receives the test token.
   * Nothing is sent to Bitcoin yet.
   */
  makeRequest(fundingInputs: FundingInput[], depositFeeSats: bigint, network: BTC_NETWORK, recipient: string): DepositRequest {
    return {
      fundingInputs,
      changeScript: bytesToHex(this.wallet(network).script),
      depositFeeSats: depositFeeSats.toString(),
      claim: claimForRecipient(recipient),
    };
  }

  /**
   * A private request, for zBTC on Aztec: the mint message goes to Aztec under `claimHash`, Aztec's hash
   * of a secret the depositor keeps, and whoever shows the secret claims the unit there.
   */
  makePrivateRequest(fundingInputs: FundingInput[], depositFeeSats: bigint, network: BTC_NETWORK, claimHash: string): DepositRequest {
    return {
      fundingInputs,
      changeScript: bytesToHex(this.wallet(network).script),
      depositFeeSats: depositFeeSats.toString(),
      claim: claimForAztec(claimHash),
      isPrivate: true,
    };
  }

  /**
   * Rule 8: recompute the committee key, deposit address, transaction set, and check
   * every pre-signed signature, from the record alone. Throws on any mismatch.
   */
  verify(record: CommitteeRecord, request: DepositRequest, requestId: bigint, params: TxSetParams): TransactionSet {
    const committee = buildCommittee(record.memberKeys.map(hexToBytes));
    const set = buildTransactionSet(committee, request, requestId, params);
    if (set.depositAddress !== record.depositAddress) throw new Error('Deposit address does not match the committee record');
    if (bytesToHex(set.setHash) !== record.setHash) throw new Error('Transaction set hash does not match the committee record');
    if (record.signatures.length !== set.messages.length) {
      throw new Error('Committee record does not have exactly one signature per message of the transaction set');
    }
    set.messages.forEach((msg, i) => {
      if (!schnorr.verify(hexToBytes(record.signatures[i]!), msg, committee.outputKey)) {
        throw new Error(`Pre-signed signature ${i} of the transaction set is invalid`);
      }
    });
    return set;
  }

  /** Rule 8, against the ceremony contract: see `verifyOnchainRecord`. */
  verifyOnchain(record: OnchainRecord, request: DepositRequest, params: TxSetParams): VerifiedSet {
    return verifyOnchainRecord(record, request, params);
  }

  /**
   * Pays `outputs` from coins of the depositor's own wallet, with the rest, less the fee, as
   * change. The testnet harness uses it to pay out what a run needs in one transaction: a
   * coin for each deposit, and the operators' coins.
   */
  send(coins: FundingInput[], outputs: { script: Uint8Array; amountSats: bigint }[], feeSats: bigint, network: BTC_NETWORK): { raw: Uint8Array; txid: string } {
    const wallet = this.wallet(network);
    const tx = new Transaction({ version: 2, lockTime: 0 });
    let total = 0n;
    for (const coin of coins) {
      if (coin.script !== bytesToHex(wallet.script)) throw new Error(`Coin ${coin.txid}:${coin.vout} is not in the depositor's wallet`);
      total += BigInt(coin.amountSats);
      tx.addInput({ txid: coin.txid, index: coin.vout, witnessUtxo: { script: wallet.script, amount: BigInt(coin.amountSats) }, tapInternalKey: this.internalKey });
    }
    const paid = outputs.reduce((sum, o) => sum + o.amountSats, 0n);
    const change = total - paid - feeSats;
    if (change < 0n) throw new Error(`The coins (${total} sats) do not cover ${paid} sats and the fee`);
    for (const o of outputs) tx.addOutput({ script: o.script, amount: o.amountSats });
    // Change below the dust limit goes to Bitcoin miners with the fee.
    if (change >= DUST_LIMIT_SATS) tx.addOutput({ script: wallet.script, amount: change });
    for (let i = 0; i < tx.inputsLength; i++) tx.signIdx(this.#secretKey, i);
    tx.finalize();
    return { raw: tx.extract(), txid: tx.id };
  }

  /**
   * Splits coins of the depositor's own wallet into `count` coins of `amountSats` each, with
   * the rest, less the fee, as change. Each deposit request names its own coin, so a
   * depositor with one coin can only have one request waiting.
   */
  splitCoins(coins: FundingInput[], count: number, amountSats: bigint, feeSats: bigint, network: BTC_NETWORK): { raw: Uint8Array; txid: string } {
    if (!Number.isInteger(count) || count < 1) throw new Error('The number of coins to make must be at least 1');
    const wallet = this.wallet(network);
    const tx = new Transaction({ version: 2, lockTime: 0 });
    let total = 0n;
    for (const coin of coins) {
      if (coin.script !== bytesToHex(wallet.script)) throw new Error(`Coin ${coin.txid}:${coin.vout} is not in the depositor's wallet`);
      total += BigInt(coin.amountSats);
      tx.addInput({ txid: coin.txid, index: coin.vout, witnessUtxo: { script: wallet.script, amount: BigInt(coin.amountSats) }, tapInternalKey: this.internalKey });
    }
    const change = total - BigInt(count) * amountSats - feeSats;
    if (change < 0n) throw new Error(`The coins (${total} sats) do not cover ${count} coins of ${amountSats} sats and the fee`);
    for (let i = 0; i < count; i++) tx.addOutput({ script: wallet.script, amount: amountSats });
    // Change below the dust limit goes to Bitcoin miners with the fee.
    if (change >= DUST_LIMIT_SATS) tx.addOutput({ script: wallet.script, amount: change });
    for (let i = 0; i < tx.inputsLength; i++) tx.signIdx(this.#secretKey, i);
    tx.finalize();
    return { raw: tx.extract(), txid: tx.id };
  }

  /**
   * Signs the deposit exactly as the request describes and checks it has the predicted txid.
   * Returns its size and its change output, if it has one, which a child can spend to pull in
   * a slow deposit.
   */
  signDeposit(
    request: DepositRequest,
    set: Pick<TransactionSet, 'requestId' | 'depositScript' | 'depositTx' | 'depositTxid'>,
    params: Pick<TxSetParams, 'depositUnitSats' | 'ticketSats' | 'operatorScripts'>,
  ): { raw: Uint8Array; txid: string; vsize: number; change: { vout: number; amountSats: bigint } | undefined } {
    const tx = makeDepositTx(request, set.requestId, set.depositScript, params);
    if (!equalBytes(tx.unsignedTx, set.depositTx)) throw new Error('Deposit transaction does not match the verified set');
    for (let i = 0; i < tx.inputsLength; i++) {
      tx.updateInput(i, { tapInternalKey: this.internalKey });
      tx.signIdx(this.#secretKey, i);
    }
    tx.finalize();
    if (tx.id !== set.depositTxid) throw new Error('Signed deposit txid differs from the one the committee signed for');
    // The change, when there is any, is the last output.
    const last = tx.outputsLength - 1;
    const output = tx.getOutput(last);
    const hasChange = output.script !== undefined && equalBytes(output.script, hexToBytes(request.changeScript));
    const change = hasChange ? { vout: last, amountSats: output.amount! } : undefined;
    return { raw: tx.extract(), txid: tx.id, vsize: tx.vsize, change };
  }

  /**
   * Spends one of the wallet's coins back to the wallet, paying `feeSats`: the child that pulls
   * in a slow deposit through its change, or the cancel that takes back one of a deposit's own
   * coins before the deposit confirms.
   */
  sweep(coin: { txid: string; vout: number; amountSats: bigint }, feeSats: bigint, network: BTC_NETWORK): { raw: Uint8Array; txid: string; vsize: number } {
    const wallet = this.wallet(network);
    const amount = coin.amountSats - feeSats;
    if (amount < TAPROOT_DUST_SATS) throw new Error(`Coin ${coin.txid}:${coin.vout} of ${coin.amountSats} sats cannot pay a fee of ${feeSats} sats`);
    const tx = new Transaction({ version: 2, lockTime: 0 });
    tx.addInput({ txid: coin.txid, index: coin.vout, witnessUtxo: { script: wallet.script, amount: coin.amountSats }, tapInternalKey: this.internalKey });
    tx.addOutput({ script: wallet.script, amount });
    tx.signIdx(this.#secretKey, 0);
    tx.finalize();
    return { raw: tx.extract(), txid: tx.id, vsize: tx.vsize };
  }
}
