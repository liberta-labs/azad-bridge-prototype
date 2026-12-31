// A STUB operator as a client (SPEC.md section 5.6). It reserves an open withdrawal, pays the
// user from its own coins with the withdrawal's tag in a data output, proves the payment to
// the portal, and picks a minted deposit to be repaid from. Only then does it claim that
// deposit on Bitcoin: the claim spends its ticket into a connector, and once the connector has
// waited out the waiting period, the payout takes the deposit and the connector together.
//
// Given a state file, the operator keeps there the payments it has sent, so a restarted
// operator never pays a withdrawal twice, and the claims and payouts it has sent, so it can
// tell its own spends of a deposit's coins from coins its node has not seen. It reads
// everything else from the two chains again on each look.
//
// One look does the work with a deadline first: proving a payment before its reservation runs
// out. A step that fails for one deposit or withdrawal is reported and tried again on the next
// look, and never stops the work for the others.
//
// Fault injection, for the operator cases of section 5.7:
// - 'offline-after-reserve' reserves the first withdrawal it can, then does nothing more, so
//   the reservation runs out and the portal blocks it from that withdrawal.
// - 'claim-without-paying' serves no withdrawal, and claims every deposit on Bitcoin anyway.
//   The stub verifier cancels each of those claims, so their payouts can never be mined.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import type { HDAccount } from 'viem/accounts';
import { findBlockOf, fromShown, inclusionOf, inMempool } from '../bitcoinProof.ts';
import { bytesToHex, equalBytes, hexToBytes } from '../bytes.ts';
import type { CeremonyClient } from '../ceremonyClient.ts';
import { broadcastClaim, broadcastPayout, operatorSignatures } from '../claims.ts';
import { OperatorWallet } from '../operatorWallet.ts';
import { WithdrawalStatus, type PortalClient, type Withdrawal } from '../portalClient.ts';
import type { BitcoinRpc } from '../rpc.ts';
import { addSignedSets, type SignedSet } from '../signedSet.ts';
import { reason, type ClientLog } from './common.ts';

export const OPERATOR_FAULTS = ['offline-after-reserve', 'claim-without-paying'] as const;
export type OperatorFault = (typeof OPERATOR_FAULTS)[number];

export type OperatorClientOptions = {
  ceremony: CeremonyClient;
  portal: PortalClient;
  bitcoin: BitcoinRpc;
  network: BTC_NETWORK;
  /** The operator's position in the transaction set's operator list. */
  index: number;
  /** The operator's Ethereum account, by which the portal knows it. */
  account: HDAccount;
  /** The operator's Bitcoin key. Its key-path Taproot output is the operator's script in the transaction set. */
  secret: Uint8Array;
  /** The lowest fee, in satoshis, a withdrawal must offer before this operator reserves it. */
  minFeeSats: bigint;
  /** The fee rate, in satoshis per vbyte, of the operator's payments and of the packages it broadcasts. */
  feeRate: number;
  /** The file the operator keeps its payments in. Without one they are kept in memory only. */
  statePath?: string;
  fault?: OperatorFault;
  log: ClientLog;
};

/** A payment the operator has sent for a withdrawal. Hex fields, so it can be written to a file. */
type SentPayment = {
  withdrawalId: string;
  /** As Bitcoin Core shows it. */
  txid: string;
  /** The serialization without witnesses, which the portal reads. */
  unsigned: string;
  raw: string;
  /** The Bitcoin tip when it was sent. It confirms in a block above this. */
  sentAtHeight: number;
};

/** What the operator keeps in its state file. Heights are the Bitcoin tip when each was sent. */
export type OperatorState = {
  payments: Map<bigint, SentPayment>;
  /** Claims sent, by deposit as Bitcoin Core shows its ID. */
  claims: Map<string, number>;
  /** Payouts sent, by deposit as Bitcoin Core shows its ID. */
  payouts: Map<string, number>;
};

/** The smallest coin of its own the operator spends on the fee of a claim. */
const MIN_FEE_COIN_SATS = 2_000n;

/**
 * The share of the reservation time that must be left for the operator to start a payment. A
 * payment has to confirm, and its block has to be vouched for, before the reservation runs out,
 * or the user can cancel and keep both the bitcoin and the tokens.
 */
const PAY_BEFORE_SHARE = 2n;

export class OperatorClient {
  readonly wallet: OperatorWallet;
  readonly #options: OperatorClientOptions;
  /** Every request a completed epoch signed for, by request ID. */
  readonly #sets = new Map<bigint, SignedSet>();
  /** Payments, claims and payouts this operator has sent, kept in the state file. */
  readonly #state: OperatorState;
  /** Withdrawals that can no longer change: paid and matched to a deposit, or cancelled. */
  readonly #final = new Map<bigint, Withdrawal>();
  /** Deposits this operator is done with: repaid, its claim cancelled, or paid out to another operator. */
  readonly #settled = new Set<string>();
  /** Things already reported once, so a waiting operator does not repeat itself every look. */
  readonly #reported = new Set<string>();
  #offline = false;

  constructor(options: OperatorClientOptions) {
    this.#options = options;
    this.wallet = new OperatorWallet(options.secret, options.network);
    this.#state = loadState(options.statePath);
  }

  /** Checks this operator is the one the deployment names at its index, on both chains. */
  async check(): Promise<void> {
    const { ceremony, portal, index, account } = this.#options;
    const script = (await ceremony.protocol()).operatorScripts[index];
    if (!script || !equalBytes(script, this.wallet.script)) throw new Error(`Operator ${index}'s key does not match the transaction set's operator ${index}`);
    const address = (await portal.operatorAddresses())[index];
    if (address?.toLowerCase() !== account.address.toLowerCase()) throw new Error(`The portal's operator ${index} is ${address}, not ${account.address}`);
  }

  /** One look at both chains, doing whatever is due. */
  async tick(): Promise<void> {
    if (this.#offline) return;
    const { ceremony, portal, network, fault } = this.#options;
    await addSignedSets(ceremony, network, this.#sets, (requestId, err) => this.#once(`invalid ${requestId}`, 'signed set rejected', { requestId, reason: reason(err) }));
    if (fault === 'claim-without-paying') {
      for (const signed of this.#sets.values()) await this.#tryClaimStep(signed, true);
      return;
    }
    // Reservations run on the EVM chain's clock.
    const now = (await portal.evm.publicClient.getBlock()).timestamp;
    const withdrawals = await this.#withdrawals();
    // The proof has a deadline, so it goes before the claims, which can wait for the next look.
    // One withdrawal at a time: a new one is reserved once the last is proven.
    const holding = await this.#proveOrPay(withdrawals, now);
    await this.#settleClaims();
    await this.#claimForPaid(withdrawals);
    if (!holding) await this.#reserveNext(withdrawals, now);
  }

  // -------------------- withdrawals --------------------

  /** Every withdrawal, read again unless it can no longer change. */
  async #withdrawals(): Promise<Withdrawal[]> {
    const { portal } = this.#options;
    const count = await portal.withdrawalCount();
    const all: Withdrawal[] = [];
    for (let id = 0n; id < count; id++) {
      const known = this.#final.get(id);
      if (known) {
        all.push(known);
        continue;
      }
      const w = await portal.withdrawal(id);
      if (w.status === WithdrawalStatus.Cancelled || (w.status === WithdrawalStatus.Paid && w.claimed)) this.#final.set(id, w);
      all.push(w);
    }
    return all;
  }

  /** Whether a reservation of `w` by this operator holds at `now`. */
  #holds(w: Withdrawal, now: bigint): boolean {
    return w.status === WithdrawalStatus.Open && w.reservedUntil !== 0n && w.reservedBy === this.#options.index && now <= w.reservedUntil;
  }

  /**
   * Pays the withdrawal this operator holds a reservation of, or proves the payment once the
   * header source counts enough confirmations for it. Returns whether it holds one.
   */
  async #proveOrPay(withdrawals: Withdrawal[], now: bigint): Promise<boolean> {
    const { portal, bitcoin, account, log } = this.#options;
    let holding = false;
    for (const w of withdrawals) {
      if (!this.#holds(w, now)) continue;
      holding = true;
      try {
        const sent = this.#state.payments.get(w.id);
        if (!sent) {
          // A payment that cannot confirm and be proven in the time left would be lost.
          if ((w.reservedUntil - now) * PAY_BEFORE_SHARE < (await portal.reservationTime())) {
            this.#once(`late ${w.id}`, 'too late to pay', { withdrawalId: w.id, reservedUntil: w.reservedUntil });
            continue;
          }
          await this.#pay(w);
          continue;
        }
        const block = await findBlockOf(bitcoin, sent.txid, sent.sentAtHeight);
        if (!block) {
          // A payment the node dropped is sent again. It is the same transaction, so it pays once.
          if (!(await inMempool(bitcoin, sent.txid))) await bitcoin.call('sendrawtransaction', [sent.raw]);
          continue;
        }
        const inclusion = await inclusionOf(bitcoin, sent.txid, block.hash);
        if ((await portal.confirmations(inclusion.blockHash)) < (await portal.minConfirmations())) continue;
        await portal.provePayment(account, w.id, hexToBytes(sent.unsigned), inclusion);
        log('payment proven', { withdrawalId: w.id, paymentTxid: sent.txid, blockHash: block.hash });
      } catch (err) {
        log('payment step failed', { withdrawalId: w.id, reason: reason(err) });
      }
    }
    return holding;
  }

  /** Reserves the first open withdrawal this operator may take and can pay, and pays it. */
  async #reserveNext(withdrawals: Withdrawal[], now: bigint): Promise<void> {
    const { portal, bitcoin, account, index, minFeeSats, fault, log } = this.#options;
    for (const w of withdrawals) {
      if (w.status !== WithdrawalStatus.Open || this.#state.payments.has(w.id)) continue;
      if (w.reservedUntil !== 0n && now <= w.reservedUntil) continue;
      // The portal blocks an operator whose reservation ran out, from the next reservation on.
      const lapsedHere = w.reservedUntil !== 0n && w.reservedBy === index;
      if (lapsedHere || ((w.blocked >> BigInt(index)) & 1n) === 1n) continue;
      if (w.feeSats < minFeeSats) {
        this.#once(`fee ${w.id}`, 'fee too low', { withdrawalId: w.id, feeSats: w.feeSats, minFeeSats });
        continue;
      }
      // The payment is built before the reservation, so an operator never holds a withdrawal its
      // coins cannot pay, its own Bitcoin fee included. An operator that goes offline once it has
      // reserved never pays, so it needs no coins to.
      if (fault !== 'offline-after-reserve') {
        try {
          await this.#buildPayment(w);
        } catch (err) {
          this.#once(`funds ${w.id}`, 'cannot pay', { withdrawalId: w.id, reason: reason(err) });
          continue;
        }
      }
      try {
        await portal.reserve(account, w.id);
      } catch (err) {
        // Another operator reserved it first.
        log('reservation failed', { withdrawalId: w.id, reason: reason(err) });
        continue;
      }
      const reserved = await portal.withdrawal(w.id);
      log('reserved', { withdrawalId: w.id, until: reserved.reservedUntil, feeSats: w.feeSats });
      if (fault === 'offline-after-reserve') {
        this.#offline = true;
        log('offline', { withdrawalId: w.id });
        return;
      }
      await this.#pay(reserved);
      return;
    }
  }

  /**
   * Pays a withdrawal this operator has reserved: one deposit unit less the fee, tagged with
   * the withdrawal's number and this operator's, so the payment counts for no other operator.
   */
  async #pay(w: Withdrawal): Promise<void> {
    const { bitcoin, statePath, log } = this.#options;
    const { payment, amountSats } = await this.#buildPayment(w);
    const sent: SentPayment = {
      withdrawalId: w.id.toString(),
      txid: payment.txid,
      unsigned: bytesToHex(payment.unsigned),
      raw: bytesToHex(payment.raw),
      sentAtHeight: await bitcoin.call<number>('getblockcount'),
    };
    // Kept before it is sent, so a restart finds it whatever happens next.
    this.#state.payments.set(w.id, sent);
    saveState(statePath, this.#state);
    await bitcoin.call('sendrawtransaction', [sent.raw]);
    log('payment sent', { withdrawalId: w.id, paymentTxid: payment.txid, amountSats });
  }

  /** The payment of a withdrawal, built and signed from the operator's coins now. Throws when they do not cover it and its fee. */
  async #buildPayment(w: Withdrawal): Promise<{ payment: ReturnType<OperatorWallet['pay']>; amountSats: bigint }> {
    const { ceremony, portal, bitcoin, feeRate, index } = this.#options;
    const amountSats = (await ceremony.protocol()).depositUnitSats - w.feeSats;
    const tag = await portal.withdrawalTag(w.id, index);
    return { payment: this.wallet.pay(await this.wallet.coins(bitcoin), { script: w.script, amountSats }, tag, feeRate), amountSats };
  }

  // -------------------- deposits --------------------

  /** Picks a deposit to be repaid from, for each withdrawal this operator has paid. */
  async #claimForPaid(withdrawals: Withdrawal[]): Promise<void> {
    const { portal, account, index, log } = this.#options;
    for (const w of withdrawals) {
      if (w.status !== WithdrawalStatus.Paid || w.reservedBy !== index || w.claimed) continue;
      const deposit = await this.#pickDeposit();
      if (!deposit) {
        this.#once(`nothing ${w.id}`, 'no deposit to claim', { withdrawalId: w.id });
        continue;
      }
      await portal.claimDeposit(account, w.id, fromShown(deposit.set.depositTxid));
      log('deposit picked', { withdrawalId: w.id, requestId: deposit.requestId, depositTxid: deposit.set.depositTxid });
    }
  }

  /**
   * The oldest minted deposit nobody has claimed, whose coins and whose ticket for this operator
   * are both still unspent on Bitcoin. A ticket is spent once its claim is broadcast, so an
   * operator whose claim of a deposit was cancelled can never claim that deposit again.
   */
  async #pickDeposit(): Promise<SignedSet | undefined> {
    const { portal, bitcoin, index } = this.#options;
    for (const mint of await portal.mints()) {
      const signed = this.#sets.get(mint.requestId);
      if (!signed || (await portal.claimOf(mint.depositTxid)).claimed) continue;
      const txid = signed.set.depositTxid;
      if ((await bitcoin.call<unknown>('gettxout', [txid, 0, true])) === null) continue;
      if ((await bitcoin.call<unknown>('gettxout', [txid, signed.set.operators[index]!.ticketVout, true])) === null) continue;
      return signed;
    }
    return undefined;
  }

  /** Carries each deposit the portal has matched to this operator through its claim to its payout. */
  async #settleClaims(): Promise<void> {
    const { portal, index } = this.#options;
    for (const mint of await portal.mints()) {
      const signed = this.#sets.get(mint.requestId);
      if (!signed || this.#settled.has(signed.set.depositTxid)) continue;
      const match = await portal.claimOf(mint.depositTxid);
      if (match.claimed && match.operator === index) await this.#tryClaimStep(signed, false);
    }
  }

  /** One step of a claim. One that fails is reported and tried again on the next look. */
  async #tryClaimStep(signed: SignedSet, unmatched: boolean): Promise<void> {
    try {
      await this.#advanceClaim(signed, unmatched);
    } catch (err) {
      this.#options.log('claim step failed', { requestId: signed.requestId, depositTxid: signed.set.depositTxid, reason: reason(err) });
    }
  }

  /**
   * The next step of this operator's claim of one deposit: send the claim, then the payout once
   * the connector has waited out the waiting period, then report the outcome. `unmatched` marks
   * the fault where the portal holds no match for the claim.
   */
  async #advanceClaim(signed: SignedSet, unmatched: boolean): Promise<void> {
    const { bitcoin, index, secret, feeRate, statePath, log } = this.#options;
    const { set, params, requestId } = signed;
    const depositTxid = set.depositTxid;
    if (this.#settled.has(depositTxid)) return;
    const op = set.operators[index]!;
    const about = { requestId, depositTxid, claimTxid: op.claim.txid };
    const payout = (): Promise<unknown> =>
      broadcastPayout(bitcoin, set, params, index, operatorSignatures(signed.signatures, index).payout, secret, feeRate);
    const settle = (event: string, details: Record<string, unknown> = {}): void => {
      log(event, { ...about, ...details });
      this.#settled.add(depositTxid);
    };

    // 1. The claim is out and its connector unspent: the payout waits out the waiting period.
    //    The claim spends a ticket of the deposit and has confirmed, so the node has the deposit:
    //    when its coins have left the confirmed coin set, another operator's payout took them.
    const connector = await bitcoin.call<{ confirmations: number } | null>('gettxout', [op.claim.txid, 0, true]);
    if (connector !== null) {
      if (connector.confirmations < params.waitingBlocks) return;
      // Kept before it is sent, so a restart knows the payout is this operator's own.
      this.#state.payouts.set(depositTxid, await bitcoin.call<number>('getblockcount'));
      saveState(statePath, this.#state);
      try {
        await payout();
      } catch (err) {
        if ((await bitcoin.call<unknown>('gettxout', [depositTxid, 0, false])) !== null) throw err;
        settle('deposit paid out to another operator', { payoutRefused: reason(err) });
        return;
      }
      log('payout sent', { ...about, payoutTxid: op.payout.txid });
      return;
    }

    // 2. A payout this operator sent, once it confirms. One that is in no block and not in the
    //    mempool either was refused or dropped, and the coins below tell what happened instead.
    const sentAt = this.#state.payouts.get(depositTxid);
    if (sentAt !== undefined) {
      const block = await findBlockOf(bitcoin, op.payout.txid, sentAt);
      if (block) {
        settle('repaid', { payoutTxid: op.payout.txid, blockHash: block.hash, receivedSats: params.depositUnitSats + params.ticketSats });
        return;
      }
    }
    if (await inMempool(bitcoin, op.payout.txid)) return;

    const deposit = await bitcoin.call<{ confirmations: number } | null>('gettxout', [depositTxid, 0, true]);
    const ticket = await bitcoin.call<unknown>('gettxout', [depositTxid, op.ticketVout, true]);

    // 3. The deposit's coins are not in the coin set.
    //    - With this operator's ticket unspent, the node has the deposit, so another operator's
    //      payout spent the coins.
    //    - With the ticket spent too, the claim that spent it is this operator's. A node also
    //      reports neither for a deposit it has not seen, after a reorganization or while it
    //      catches up, so with no claim on record the operator waits.
    if (deposit === null) {
      if (unmatched) return;
      if (ticket !== null) {
        settle('deposit paid out to another operator');
        return;
      }
      if (!this.#state.claims.has(depositTxid)) {
        this.#once(`unseen ${depositTxid}`, 'deposit not seen by the node', about);
        return;
      }
      settle('deposit paid out to another operator');
      return;
    }

    // 4. The ticket is unspent, so nothing is claimed yet. A claim may only spend a deposit that
    //    has confirmed: nodes relay a version 3 transaction with no unconfirmed parent of another
    //    version.
    if (ticket !== null) {
      if (deposit.confirmations < 1) return;
      const feeCoin = (await this.wallet.coins(bitcoin)).filter((c) => c.amountSats >= MIN_FEE_COIN_SATS).at(-1);
      if (!feeCoin) {
        this.#once(`fee coin ${depositTxid}`, 'no coin for the claim fee', about);
        return;
      }
      // Kept before it is sent, so a restart knows the ticket's spend is this operator's claim.
      this.#state.claims.set(depositTxid, await bitcoin.call<number>('getblockcount'));
      saveState(statePath, this.#state);
      await broadcastClaim(bitcoin, set, params, index, secret, feeCoin, feeRate);
      log(unmatched ? 'claim sent without a match' : 'claim sent', about);
      return;
    }

    // 5. The ticket and the connector are spent, but no payout took the deposit: a cancel took
    //    the connector. The payout is tried all the same, to show it can never be mined.
    try {
      await payout();
    } catch (err) {
      settle('claim cancelled', { cancelTxid: op.cancel.txid, payoutRefused: reason(err) });
    }
  }

  /** Reports an event the first time only. */
  #once(key: string, event: string, details: Record<string, unknown>): void {
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    this.#options.log(event, details);
  }
}

/** The state file's form: plain JSON, so it can be read by eye. */
type StateFile = { payments: SentPayment[]; claims?: Record<string, number>; payouts?: Record<string, number> };

export function loadState(path: string | undefined): OperatorState {
  if (!path || !existsSync(path)) return { payments: new Map(), claims: new Map(), payouts: new Map() };
  const kept = JSON.parse(readFileSync(path, 'utf8')) as StateFile;
  return {
    payments: new Map(kept.payments.map((p) => [BigInt(p.withdrawalId), p])),
    claims: new Map(Object.entries(kept.claims ?? {})),
    payouts: new Map(Object.entries(kept.payouts ?? {})),
  };
}

export function saveState(path: string | undefined, state: OperatorState): void {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const file: StateFile = {
    payments: [...state.payments.values()],
    claims: Object.fromEntries(state.claims),
    payouts: Object.fromEntries(state.payouts),
  };
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
}
