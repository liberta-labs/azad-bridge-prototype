// The withdrawal side of the user's tool (SPEC.md section 5.6): one withdrawal, start to finish.
//
// A public withdrawal locks one deposit unit of the test token, at the stub portal or at stage
// 2's desk, naming the Bitcoin script to be paid and the fee the operator keeps. A private one,
// the tool's default (SPEC.md section 8, settled), burns one unit of zBTC on Aztec instead,
// through zBTC's client, which names the same two. Operators find the burn in zBTC's public logs
// and bring its message from Aztec's outbox to the desk once its epoch is proven on Ethereum, so
// the tool waits for one, and brings the burn from the user's account only if none has after a
// set wait, or never if no wait is set. Either way the tool then waits until
// an operator has proven its payment, or the withdrawal is cancelled. It does not take the
// contract's word for the payment: it finds the transaction on its own Bitcoin node and checks
// that its script got one unit less the fee and that the payment carries the tag of this
// withdrawal and the operator that proved it. What the desk sends back to Aztec for a private
// request, the bonds it collected or the unit on a cancel, zBTC's client claims there.
//
// The stub portal's operators are a fixed list.
import { setTimeout as sleep } from 'node:timers/promises';
import { RawTx } from '@scure/btc-signer';
import type { Address } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { BurnRefused, type AztecBurn, type AztecSide, type OutboxProof } from '../aztecSide.ts';
import { findBlockOf, toShown } from '../bitcoinProof.ts';
import { bytesToHex, equalBytes, hexToBytes } from '../bytes.ts';
import { tagScript } from '../operatorWallet.ts';
import { WithdrawalStatus, type PortalClient, type Withdrawal } from '../portalClient.ts';
import type { BitcoinRpc } from '../rpc.ts';
import { reason, waitFor, type ClientLog } from './common.ts';

export type WithdrawerClientOptions = {
  portal: PortalClient;
  bitcoin: BitcoinRpc;
  /**
   * The account that holds the test token, and gets it back if the withdrawal is cancelled. It
   * also sends a private withdrawal's request to the desk when no operator has.
   */
  account: HDAccount;
  pollMs: number;
  log: ClientLog;
};

export type WithdrawalResult = {
  withdrawalId: bigint;
  /** The account that locked the tokens, or the zero address for a private withdrawal. */
  owner: Address;
  /** The operator that paid. */
  operator: number;
  /** The payment as Bitcoin Core shows its ID, and its block. */
  paymentTxid: string;
  blockHash: string;
  /** What reached the user's script, in satoshis. */
  receivedSats: bigint;
  feeSats: bigint;
};

export type PrivateWithdrawalResult = WithdrawalResult & {
  /** The name zBTC's client keeps the burn under. */
  burnId: string;
  /** What the desk sent back to Aztec for the request and zBTC's client claimed there, in satoshis: the bonds it collected. */
  refundedSats: bigint;
};

/** A private withdrawal that was cancelled: its unit, and the bonds it collected, went back to Aztec. */
export class WithdrawalCancelledError extends Error {
  constructor(
    readonly withdrawalId: bigint,
    readonly refundedSats: bigint,
  ) {
    super(`Withdrawal ${withdrawalId} was cancelled, and ${refundedSats} sats went back to Aztec`);
  }
}

/** How many times a private request is sent before the tool gives up: the waiting list can move under it. */
const REQUEST_ATTEMPTS = 5;

/** How many of a payment's outputs are looked at for the one paying the user. */
const PAYMENT_OUTPUTS = 8;

export class WithdrawerClient {
  readonly #options: WithdrawerClientOptions;

  constructor(options: WithdrawerClientOptions) {
    this.#options = options;
  }

  /** Asks for one deposit unit to be paid to `script`, less `feeSats` for the operator, and waits until it is. */
  async withdraw(options: { script: Uint8Array; feeSats: bigint; signal: AbortSignal }): Promise<WithdrawalResult> {
    const { portal, bitcoin, account, log } = this.#options;
    const fromHeight = await bitcoin.call<number>('getblockcount');
    const id = await portal.requestWithdrawal(account, options.script, options.feeSats);
    log('withdrawal requested', { withdrawalId: id, script: bytesToHex(options.script), feeSats: options.feeSats });
    return this.#awaitPayment(id, fromHeight, options.signal);
  }

  /**
   * Burns one unit of zBTC on Aztec and waits until the burn is paid to `script` on Bitcoin, less
   * `feeSats` for the operator. `aztec` burns the unit from its own account under `burnId`, and
   * finds where the burn's message sits in Aztec's outbox once its epoch is proven on Ethereum,
   * which zBTC's client keeps. An operator then brings the burn to the desk as a private withdrawal
   * request. If none has `bringAfterMs` after the message can be taken, the tool brings it itself,
   * from the user's account; with `bringAfterMs` unset it never does. A burn zBTC's client already
   * made under `burnId` is not made again, and a burn someone already brought is not brought again,
   * so a withdrawal that stopped is carried on by asking for it again under the same name and fee.
   * A burn the gate refuses, which it does only when what it has sent to Aztec does not cover a
   * unit, ends the withdrawal with `BurnRefused`; asked for again later, the tool brings it again.
   * What the desk sends back to Aztec for the request is claimed there. A deployment with no gate
   * to Aztec takes no private withdrawals, so on one nothing is burned.
   */
  async withdrawPrivately(options: {
    aztec: Pick<AztecSide, 'burn' | 'outboxProof' | 'claimRefund'>;
    burnId: string;
    script: Uint8Array;
    feeSats: bigint;
    bringAfterMs?: number;
    signal: AbortSignal;
  }): Promise<PrivateWithdrawalResult> {
    const { portal, bitcoin, pollMs, log } = this.#options;
    const { aztec, burnId, script, feeSats, bringAfterMs, signal } = options;
    if (!(await portal.gate())) throw new Error('The deployment has no gate to Aztec, so it takes no private withdrawals: withdraw the public token instead');
    const fromHeight = await bitcoin.call<number>('getblockcount');
    const keepWaiting = (err: unknown): void => log('still waiting', { burnId, reason: reason(err) });

    // 1. The burn, on Aztec. Its name is logged first, so a withdrawal that stops can be carried on.
    log('burning on Aztec', { burnId, script: bytesToHex(script), feeSats });
    const burn = await aztec.burn(burnId, `0x${bytesToHex(script)}`, feeSats);
    log('burned on Aztec', { burnId, txHash: burn.txHash });
    // The request repeats what the burn's message names: a burn made earlier under the same name
    // keeps the script and fee it was made with.
    const named = { script: hexToBytes(burn.script.slice(2)), feeSats: burn.fee };
    if (named.feeSats !== feeSats || !equalBytes(named.script, script)) {
      log('the burn names its own script and fee', { burnId, script: burn.script.slice(2), feeSats: burn.fee });
    }

    // 2. The request, which an operator brings to the desk. Its message leaves Aztec's outbox only
    //    once the epoch it is in is proven on Ethereum. The tool brings the burn itself only when no
    //    operator has after the wait set, since that shows the user's account beside the withdrawal.
    let id = await portal.privateWithdrawalOf(burn.refundHash);
    if (id === undefined) {
      const proof = await waitFor(() => aztec.outboxProof(burnId), pollMs, signal, keepWaiting);
      log('waiting for an operator to bring the burn', { burnId, ...(bringAfterMs === undefined ? {} : { bringsItAfterMs: bringAfterMs }) });
      const deadline = bringAfterMs === undefined ? undefined : Date.now() + bringAfterMs;
      const found = await waitFor(
        async () => {
          const brought = await portal.privateWithdrawalOf(burn.refundHash);
          if (brought !== undefined) return { id: brought };
          return deadline !== undefined && Date.now() >= deadline ? { id: undefined } : undefined;
        },
        pollMs,
        signal,
        keepWaiting,
      );
      id = found.id;
      if (id === undefined) {
        log('no operator brought the burn: bringing it', { burnId });
        id = await this.#bringBurn(burn, proof, named.script, named.feeSats, signal);
      }
    }
    log('withdrawal requested', { withdrawalId: id, burnId, script: burn.script.slice(2), feeSats: named.feeSats });

    // 3. The payment, or a cancel by the burn's cancel key, and what either sent back to Aztec.
    const settled = await this.#settle(id, signal);
    const refundedSats = await this.#claimRefunds(id, burn, aztec, burnId, signal);
    if (settled.status === WithdrawalStatus.Cancelled) throw new WithdrawalCancelledError(id, refundedSats);
    return { ...(await this.#paid(id, settled, fromHeight, signal)), burnId, refundedSats };
  }

  /** Waits for a withdrawal requested earlier. Its payment confirmed at `fromHeight` or above. */
  resume(id: bigint, fromHeight: number, signal: AbortSignal): Promise<WithdrawalResult> {
    return this.#awaitPayment(id, fromHeight, signal);
  }

  /** Gives the locked tokens back, which the portal allows while no reservation holds. */
  async cancel(id: bigint): Promise<void> {
    await this.#options.portal.cancelWithdrawal(this.#options.account, id);
    this.#options.log('withdrawal cancelled', { withdrawalId: id });
  }

  async #awaitPayment(id: bigint, fromHeight: number, signal: AbortSignal): Promise<WithdrawalResult> {
    const settled = await this.#settle(id, signal);
    if (settled.status === WithdrawalStatus.Cancelled) throw new Error(`Withdrawal ${id} was cancelled`);
    return this.#paid(id, settled, fromHeight, signal);
  }

  /** Waits until a withdrawal is paid or cancelled, and notes each reservation of it on the way. */
  async #settle(id: bigint, signal: AbortSignal): Promise<Withdrawal> {
    const { portal, pollMs, log } = this.#options;
    let reservedBy: number | undefined;
    // A cancelled withdrawal is final too, so the wait ends on it as well as on a payment.
    return waitFor(
      async () => {
        const w = await portal.withdrawal(id);
        if (w.status === WithdrawalStatus.Open && (w.reservedUntil !== 0n || w.dueHeight !== 0n) && w.reservedBy !== reservedBy) {
          reservedBy = w.reservedBy;
          const until = w.dueHeight !== 0n ? { dueHeight: w.dueHeight } : { until: w.reservedUntil };
          log('withdrawal reserved', { withdrawalId: id, operator: w.reservedBy, ...until });
        }
        return w.status === WithdrawalStatus.Paid || w.status === WithdrawalStatus.Cancelled ? w : undefined;
      },
      pollMs,
      signal,
      (err) => log('still waiting', { withdrawalId: id, reason: reason(err) }),
    );
  }

  /** Checks a paid withdrawal's payment on this tool's own Bitcoin node. */
  async #paid(id: bigint, paid: Withdrawal, fromHeight: number, signal: AbortSignal): Promise<WithdrawalResult> {
    const { portal, bitcoin, pollMs, log } = this.#options;
    const keepWaiting = (err: unknown): void => log('still waiting', { withdrawalId: id, reason: reason(err) });
    const proven = (await portal.payments()).get(id);
    if (!proven) throw new Error(`The portal holds no payment for withdrawal ${id}`);
    const paymentTxid = toShown(proven.paymentTxid);

    // The payment, on this tool's own Bitcoin node, which has to show the amount and the tag the
    // contract says it checked.
    const block = await waitFor(() => this.#blockOfPayment(paymentTxid, paid.script, fromHeight), pollMs, signal, keepWaiting);
    const raw = await bitcoin.call<string>('getrawtransaction', [paymentTxid, false, block.hash]);
    const tx = RawTx.decode(hexToBytes(raw));
    const receivedSats = tx.outputs.filter((o) => equalBytes(o.script, paid.script)).reduce((sum, o) => sum + o.amount, 0n);
    const owedSats = (await portal.depositUnit()) - paid.feeSats;
    if (receivedSats < owedSats) {
      throw new Error(`Payment ${paymentTxid} pays ${receivedSats} sats to the script, less than the ${owedSats} owed`);
    }
    const tag = tagScript(await portal.withdrawalTag(id, proven.operator));
    if (!tx.outputs.some((o) => equalBytes(o.script, tag))) throw new Error(`Payment ${paymentTxid} does not carry withdrawal ${id}'s tag`);
    log('withdrawal paid', { withdrawalId: id, operator: proven.operator, paymentTxid, blockHash: block.hash, receivedSats });
    return { withdrawalId: id, owner: paid.owner, operator: proven.operator, paymentTxid, blockHash: block.hash, receivedSats, feeSats: paid.feeSats };
  }

  /**
   * The block a payment confirmed in, once it has. The output that pays `script` is looked up in
   * the node's coin set, which holds it from any block until it is spent; a spent one is searched
   * for block by block from `fromHeight`.
   */
  async #blockOfPayment(paymentTxid: string, script: Uint8Array, fromHeight: number): Promise<{ hash: string } | undefined> {
    const { bitcoin } = this.#options;
    for (let vout = 0; vout < PAYMENT_OUTPUTS; vout++) {
      const out = await bitcoin.call<{ confirmations: number; bestblock: string; scriptPubKey: { hex: string } } | null>('gettxout', [paymentTxid, vout, false]);
      if (!out || out.scriptPubKey.hex !== bytesToHex(script)) continue;
      const tip = await bitcoin.call<{ height: number }>('getblockheader', [out.bestblock]);
      return { hash: await bitcoin.call<string>('getblockhash', [tip.height - out.confirmations + 1]) };
    }
    return findBlockOf(bitcoin, paymentTxid, fromHeight);
  }

  /**
   * Sends a burn to the desk as a private withdrawal request, and again while the waiting list
   * moves under it, unless someone else brought the same burn meanwhile. A burn the gate refuses
   * is not sent again: the `BurnRefused` it throws ends the withdrawal, and the burn's message
   * stays in Aztec's outbox.
   */
  async #bringBurn(burn: AztecBurn, proof: OutboxProof, script: Uint8Array, feeSats: bigint, signal: AbortSignal): Promise<bigint> {
    const { portal, account, pollMs, log } = this.#options;
    for (let attempt = 1; ; attempt++) {
      try {
        return await portal.requestPrivateWithdrawal(account, script, feeSats, burn, proof);
      } catch (err) {
        const brought = await portal.privateWithdrawalOf(burn.refundHash);
        if (brought !== undefined) return brought;
        if (err instanceof BurnRefused) {
          log('the gate refused the burn', { onAztecSats: err.onAztecSats, unitSats: err.unitSats });
          throw err;
        }
        if (attempt >= REQUEST_ATTEMPTS) throw err;
        log('request failed, trying again', { attempt, reason: reason(err) });
        await sleep(pollMs, undefined, { signal });
      }
    }
  }

  /** Claims on Aztec, through zBTC's client, every refund the desk sent back for private withdrawal `id`, and returns their sum. */
  async #claimRefunds(id: bigint, burn: AztecBurn, aztec: Pick<AztecSide, 'claimRefund'>, burnId: string, signal: AbortSignal): Promise<bigint> {
    const { portal, pollMs, log } = this.#options;
    const keepWaiting = (err: unknown): void => log('still waiting', { withdrawalId: id, burnId, reason: reason(err) });
    const refunds = await waitFor(() => portal.refunds(id, burn.secretHash), pollMs, signal, keepWaiting);
    let total = 0n;
    for (const refund of refunds) {
      // The refund's message has to cross to Aztec first, so its claim is tried again until it lands.
      log('claiming a refund on Aztec', { withdrawalId: id, burnId, amount: refund.amount, index: refund.index, key: refund.key });
      await waitFor(
        async () => {
          await aztec.claimRefund(burnId, refund.amount, refund.index, refund.key);
          return true;
        },
        pollMs,
        signal,
        keepWaiting,
      );
      total += refund.amount;
    }
    if (total > 0n) log('refunds claimed on Aztec', { withdrawalId: id, burnId, refundedSats: total });
    return total;
  }
}
