// The depositor tool as a client (SPEC.md section 5.5): one deposit, start to finish.
//
// It posts a request naming one of its own coins and who receives the token, waits for an
// epoch's committee to sign for it, checks that committee's key and its signature for every
// transaction of its own request (rule 8), and only then sends the coin on Bitcoin.
// Once the header source counts enough confirmations, it proves the deposit to the portal,
// which mints.
//
// A private request, the tool's default (SPEC.md section 8, settled), names the claim hash of a
// secret that zBTC's client makes and keeps, and its deposit mints zBTC on Aztec: the portal's
// gate sends Aztec a mint message under the claim hash, and zBTC's client claims the unit with
// the secret, into its own account. A public request names an Ethereum address, which the
// portal mints the public test token to.
//
// In stage 2 a request's transactions also depend on the operators and circuits the opening of
// its epoch drew for it (SPEC.md section 12), and the tool sends no deposit in the last days
// before the request's mint deadline. The portal mints such a deposit on its request's record, which
// the committee gave its word for (SPEC.md section 8, settled). So before it pays, the tool works the
// record out itself and checks it under the root the epoch ended on, beside every signature. A record
// that is wrong there, with signatures that hold, is put right first: the portal is asked to work the
// deposit out in full, after which nothing else can mint it. The mint itself waits until the epoch's
// records can no longer be put in doubt.
//
// Anyone may ask the portal to work a request out, with any signatures of the committee that hold, and
// the portal then mints on the record it found and on no other. So before each mint the tool asks the
// portal which record it holds, and mints on that one once it has rebuilt it from the chain itself.
//
// A record that mints on its committee's word is proven with the epoch's blob, which beacon nodes keep
// for about 18 days and can fail to serve. Before the tool sends its coins it puts that blob in the
// folder its connection names (`Evm.blobFolder`), so a run that is started again reads it there. A
// tool whose connection names no folder keeps no copy, and its log says so.
//
// Whether the deposit is on Bitcoin already is read from the coins it spends: its own output says
// nothing once an operator's payout has spent it. A deposit that has minted is not worked on again,
// and one whose output a block spent before it minted is reported and nothing more is sent for it.
//
// Where seats are drawn from credit, the committee the tool checks is the one the epoch's draw
// gives, rebuilt from the chain (SPEC.md section 8, settled), and no epoch in the first window
// of credit takes a request. What the tool checks in place of the jump in mining power is open
// (SPEC.md section 8), so it checks nothing in its place.
//
// The mint is a STUB in both stages: one trusted key vouches for the Bitcoin block, and the
// public token is a test token in the place of the public twin, aBTC.
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { zeroAddress, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import type { AztecSide } from '../aztecSide.ts';
import { recordLeaf, type DepositRecord } from '../batchRecords.ts';
import { fromShown, inclusionOf, type Inclusion } from '../bitcoinProof.ts';
import { blobStore } from '../blobStore.ts';
import { bytesToHex, equalBytes } from '../bytes.ts';
import { protocolDepositCost, type BatchedRequest, type CeremonyClient } from '../ceremonyClient.ts';
import { ensureConnector } from '../ceremonyParts.ts';
import type { Depositor } from '../depositor.ts';
import { DEPOSIT_WATCH_POLICY, watchDeposit, type DepositWatchPolicy } from '../depositWatch.ts';
import { ANVIL_CHAIN_ID } from '../evm.ts';
import { scanFor } from '../operatorWallet.ts';
import type { MintMessage, PortalClient, SignedRequest } from '../portalClient.ts';
import { decodeRequest, encodeRequest, recipientOfClaim, validateRequest } from '../requests.ts';
import type { BitcoinRpc } from '../rpc.ts';
import { readSignedSet, readSignedStage2, signingEpochOfQueued, type SignedSet, type SignedStage2 } from '../signedSet.ts';
import { txOf } from '../stage2Bitcoin.ts';
import { DEPOSIT_VOUT, type DepositRequest, type FundingInput } from '../txset.ts';
import { reason, waitFor, type ClientLog } from './common.ts';

export type DepositorClientOptions = {
  ceremony: CeremonyClient;
  portal: PortalClient;
  bitcoin: BitcoinRpc;
  network: BTC_NETWORK;
  /** The depositor's Bitcoin wallet. */
  depositor: Depositor;
  /** The account the request and the mint are sent from. */
  account: HDAccount;
  /** The fee the deposit transaction pays, in satoshis. */
  depositFeeSats: bigint;
  /**
   * The least change a stage 2 deposit keeps, in satoshis, so a child spending it can pay to
   * pull in a slow deposit. Default `STAGE2_CHANGE_RESERVE_SATS`.
   */
  changeReserveSats?: bigint;
  /** When a stage 2 deposit is pulled in by a child or cancelled. Default `DEPOSIT_WATCH_POLICY`. */
  watchPolicy?: DepositWatchPolicy;
  pollMs: number;
  log: ClientLog;
};

/** A stage 2 deposit that was cancelled, because it was still unconfirmed shortly before its request's mint deadline. */
export class DepositCancelledError extends Error {
  constructor(
    readonly requestId: bigint,
    readonly depositTxid: string,
    readonly cancelTxid: string,
  ) {
    super(`Deposit ${depositTxid} of request ${requestId} was cancelled by ${cancelTxid}, since it had not confirmed in time to mint`);
  }
}

/**
 * A deposit in a block whose deposit output a block spent before the deposit minted, as an operator's
 * payout spends it. The tool sends nothing more for it.
 */
export class DepositTakenError extends Error {
  constructor(
    readonly requestId: bigint,
    readonly depositTxid: string,
  ) {
    super(`Deposit ${depositTxid} of request ${requestId} is in a block, and a block spent its deposit output before it minted. Nothing more is sent for it.`);
  }
}

export type DepositResult = {
  requestId: bigint;
  /** The epoch whose committee signed for the request. */
  epoch: bigint;
  /** The ranks of that committee. */
  committee: number[];
  depositAddress: string;
  depositTxid: string;
  /**
   * The block the deposit confirmed in, as Bitcoin shows it. Absent for a deposit that had minted before
   * the tool looked, when the node does not find its block.
   */
  blockHash?: string;
  /** The public token's recipient, or the zero address for a private request, whose unit went to Aztec. */
  recipient: Address;
  /** What the deposit minted, in satoshis: of the test token, or of zBTC on Aztec for a private request. */
  mintedSats: bigint;
  /** For a private request, the mint message the gate sent Aztec, which the unit's claim there names. */
  mintMessage?: MintMessage;
};

/** How many times a mint is sent before the depositor gives up. */
const MINT_ATTEMPTS = 5;

/** A stage 2 deposit is never sent this close to its mint deadline (SPEC.md section 8, settled). */
const SEND_CUTOFF_SEC = 3n * 24n * 3600n;

/** The least change a stage 2 deposit keeps by default: enough for a child at about 130 satoshis per virtual byte. */
export const STAGE2_CHANGE_RESERVE_SATS = 50_000n;

/**
 * The request the setting `name` tells the depositor command to carry on, by its queue ID, which the tool
 * logs as "request queued": a whole number, or undefined when the setting is unset.
 */
export function resumeSetting(name: string, value: string | undefined): bigint | undefined {
  const named = value?.trim();
  if (!named) return undefined;
  if (!/^\d+$/.test(named)) throw new Error(`${name} must be a request's queue ID, a whole number, not "${value}"`);
  return BigInt(named);
}

/**
 * The folder the depositor command keeps its batches' blobs in when its connection names none: one of
 * its own for each deployment, under the project's git-ignored .state folder. Undefined on a local chain,
 * whose own node serves its blobs and whose runs are thrown away.
 */
export function ownBlobFolder(chainId: number, portal: Address): string | undefined {
  if (chainId === ANVIL_CHAIN_ID) return undefined;
  return fileURLToPath(new URL(`../../.state/${chainId}-${portal.toLowerCase()}/depositor/blobs`, import.meta.url));
}

export class DepositorClient {
  readonly #options: DepositorClientOptions;

  constructor(options: DepositorClientOptions) {
    this.#options = options;
  }

  /** The address of the depositor's Bitcoin wallet, which its coins are sent to. */
  get address(): string {
    return this.#options.depositor.wallet(this.#options.network).address;
  }

  /** The confirmed coins in the depositor's wallet that no transaction in the node's mempool spends, smallest first. */
  async coins(): Promise<FundingInput[]> {
    const { bitcoin } = this.#options;
    const coins: FundingInput[] = [];
    for (const unspent of await scanFor(bitcoin, this.address)) {
      if ((await bitcoin.call<unknown>('gettxout', [unspent.txid, unspent.vout, true])) === null) continue;
      coins.push({ txid: unspent.txid, vout: unspent.vout, amountSats: BigInt(Math.round(unspent.amount * 1e8)).toString(), script: unspent.scriptPubKey });
    }
    return coins.sort((a, b) => (BigInt(a.amountSats) < BigInt(b.amountSats) ? -1 : 1));
  }

  /** What one deposit takes from the wallet: the deposit unit, the tickets it pays operators, and the deposit transaction's fee. */
  async depositCost(): Promise<bigint> {
    return protocolDepositCost(await this.#options.ceremony.protocol()) + this.#options.depositFeeSats;
  }

  /** The least change a deposit keeps: none in stage 1, and in stage 2 enough for a child to pull a slow deposit in. */
  async changeReserve(): Promise<bigint> {
    const { stage } = await this.#options.ceremony.protocol();
    return stage === 1 ? 0n : (this.#options.changeReserveSats ?? STAGE2_CHANGE_RESERVE_SATS);
  }

  /** The size of a coin that pays for exactly one deposit: its cost, and the change it keeps. */
  async coinCost(): Promise<bigint> {
    return (await this.depositCost()) + (await this.changeReserve());
  }

  /**
   * Splits the wallet's coins into `count` coins of exactly one deposit's coin cost each, and
   * returns them. Each request names its own coin, so two requests can only wait at the
   * same time on two coins. The split still has to confirm before the coins are named.
   */
  async split(count: number, feeSats: bigint): Promise<FundingInput[]> {
    const { depositor, bitcoin, network, log } = this.#options;
    const amount = await this.coinCost();
    const { raw, txid } = depositor.splitCoins(await this.coins(), count, amount, feeSats, network);
    await bitcoin.call<string>('sendrawtransaction', [bytesToHex(raw)]);
    log('coins split', { txid, count, amountSats: amount });
    const script = bytesToHex(depositor.wallet(network).script);
    return Array.from({ length: count }, (_, vout) => ({ txid, vout, amountSats: amount.toString(), script }));
  }

  /**
   * Makes one deposit and waits for its mint. `coin` names the coin to spend; without it the
   * smallest coin that covers the deposit is taken. With `claimHash` the request is private and
   * mints zBTC on Aztec under that hash, and the result names the gate's mint message; otherwise
   * it mints the public token to `recipient`, by default the account's own address.
   */
  async deposit(options: { coin?: { txid: string; vout: number }; recipient?: Address; claimHash?: Hex; signal: AbortSignal }): Promise<DepositResult> {
    const { ceremony, network, depositor, account, depositFeeSats, log } = this.#options;
    const protocol = await ceremony.protocol();
    const recipient = options.claimHash ? zeroAddress : (options.recipient ?? account.address);

    // 1. The request. Nothing is sent to Bitcoin yet.
    const cost = protocolDepositCost(protocol);
    const coin = await this.#pickCoin(options.coin, cost + depositFeeSats, protocol.dustLimitSats, await this.changeReserve());
    const request = options.claimHash
      ? depositor.makePrivateRequest([coin], depositFeeSats, network, options.claimHash)
      : depositor.makeRequest([coin], depositFeeSats, network, recipient);
    validateRequest(request, { depositCostSats: cost, dustLimitSats: protocol.dustLimitSats });
    const openAtRequest = await ceremony.ceremonyEpoch();
    const data = encodeRequest(request);
    const claim: Hex = `0x${request.claim}`;
    const queueId = await ceremony.request(account, claim, data);
    log('request queued', { queueId, coin: `${coin.txid}:${coin.vout}`, recipient });
    // A batch is fixed when its epoch opens, so the request is in a later epoch than the one open now.
    return this.#complete({ queueId, depositor: account.address, claim, data, request }, openAtRequest, options.signal);
  }

  /**
   * Makes one private deposit, for zBTC on Aztec, and claims its unit there. `aztec` makes the
   * deposit's secret under `claimId` and keeps it, and once the mint message has crossed to Aztec
   * it claims the unit with the secret, into its own account. A deployment with no gate to Aztec
   * takes no private requests, so on one nothing is requested.
   */
  async depositPrivately(options: {
    aztec: Pick<AztecSide, 'newClaim' | 'claim'>;
    claimId: string;
    coin?: { txid: string; vout: number };
    signal: AbortSignal;
  }): Promise<DepositResult> {
    const { portal, pollMs, log } = this.#options;
    const { aztec, claimId, signal } = options;
    if (!(await portal.gate())) throw new Error('The deployment has no gate to Aztec, so it takes no private requests: deposit for the public token instead');
    const claimHash = await aztec.newClaim(claimId);
    log('claim made', { claimId, claimHash });
    const result = await this.deposit({ coin: options.coin, claimHash, signal });
    const message = result.mintMessage;
    if (!message) throw new Error(`Deposit ${result.depositTxid} minted with no mint message to Aztec`);
    // zBTC's client waits a while for the message to cross before it gives up, so a claim is tried again until it lands.
    log('claiming on Aztec', { claimId, index: message.index, key: message.key });
    await waitFor(
      async () => {
        await aztec.claim(claimId, message.index, message.key);
        return true;
      },
      pollMs,
      signal,
      (err) => log('still waiting', { claimId, reason: reason(err) }),
    );
    log('claimed on Aztec', { claimId, requestId: result.requestId });
    return result;
  }

  /**
   * Carries a request this wallet queued earlier through to its mint: it checks the epoch
   * that signed for it, sends the deposit unless Bitcoin already has it, and mints unless
   * someone already has. A deposit that has minted is returned with its mint, whether or not a
   * payout has spent it since. Throws `DepositTakenError` for a deposit whose output a block spent
   * before it minted.
   */
  async resume(queueId: bigint, signal: AbortSignal): Promise<DepositResult> {
    const queued = (await this.#options.ceremony.requests()).find((r) => r.queueId === queueId);
    if (!queued) throw new Error(`No request with queue ID ${queueId} is queued`);
    const request = decodeRequest(queued.data, queued.claim);
    return this.#complete({ queueId, depositor: queued.depositor, claim: queued.claim, data: queued.data, request }, 0n, signal);
  }

  /** Everything after the request: steps 2 to 6. The epoch that signs is later than `after`. */
  async #complete(
    queued: { queueId: bigint; depositor: Address; claim: Hex; data: Uint8Array; request: DepositRequest },
    after: bigint,
    signal: AbortSignal,
  ): Promise<DepositResult> {
    const { ceremony, portal, bitcoin, network, depositor, account, pollMs, log } = this.#options;
    const { queueId, request } = queued;
    // A private request's unit goes to Aztec as a mint message, to no address on L1.
    const recipient = request.isPrivate ? zeroAddress : recipientOfClaim(request.claim);
    const keepWaiting = (err: unknown): void => log('still waiting', { queueId, reason: reason(err) });

    // 2. The epoch whose committee signed for it, and the ID its batch gave it. A failed epoch
    //    hands its batch to the next, and an epoch in the first window of credit takes none.
    const { epoch, id } = await waitFor(() => signingEpochOfQueued(ceremony, queueId, after), pollMs, signal, keepWaiting);
    const batched = { ...queued, id };

    // 3. Rule 8: the epoch's places, from its ranking or its draw, the committee's key and its
    //    signature for every message of this request's transactions are recomputed here from
    //    public data and compared. In stage 2 the transactions are worked out from the request's
    //    operators and circuits as well. A check that fails is made again: the reads it compares can
    //    come from nodes a block apart, and the deposit is sent only once one passes.
    const stage = (await ceremony.protocol()).stage;
    const signed = await waitFor<SignedSet | SignedStage2>(
      () => (stage === 1 ? readSignedSet(ceremony, network, batched, epoch) : readSignedStage2(ceremony, network, batched, epoch)),
      pollMs,
      signal,
      keepWaiting,
    );
    const { set, committee, items } = signed;
    log('signatures verified', { requestId: id, epoch, committee, depositAddress: set.depositAddress });
    const shown: SignedRequest = { id, epoch, depositor: queued.depositor, claim: queued.claim, data: queued.data, signatures: items };
    const sent = set.depositTxid;
    const txid = fromShown(sent);
    const found = { requestId: id, epoch, committee, depositAddress: set.depositAddress, depositTxid: sent };

    // A deposit that has minted needs nothing more, whoever asked for its mint. Its request is settled,
    // so the portal works nothing out for it, and an operator's payout may have spent it since, so
    // Bitcoin's unspent coins may not hold it. Its block is looked for among those coins first, and
    // then by the transaction's ID.
    const alreadyMinted = async (): Promise<DepositResult> => {
      log('deposit already minted', { requestId: id, depositTxid: sent });
      const { block } = await waitFor(
        async () => ({ block: (await this.#blockOf(sent)) ?? (await txOf(bitcoin, sent))?.blockHash }),
        pollMs,
        signal,
        keepWaiting,
      );
      return this.#mintOf({ ...found, ...(block ? { blockHash: block } : {}), recipient }, queued, signal);
    };
    if (await portal.minted(txid)) return alreadyMinted();

    // 3a. Stage 2: the request's record is under the root the epoch ended on, or the portal has found
    //     it itself. Coins sent on a record that is neither could mint to somebody else. A record under
    //     the root is proven at the mint with the epoch's blob, so a tool that was given a folder has
    //     the blob in it before any coin is sent.
    let minting: SignedStage2 | undefined;
    if ('record' in signed) {
      minting = signed.proof ? signed : await this.#settleRecord(batched, shown, signed);
      log('record verified', { requestId: id, epoch, root: signed.proof !== undefined });
      if (minting.proof) {
        await waitFor(
          async () => {
            await this.#keepBlob(id, epoch);
            return true;
          },
          pollMs,
          signal,
          keepWaiting,
        );
      }
    }

    // 3b. OPEN (SPEC.md section 8, what is still open in drawing seats from credit): what the
    //     tool checks before it sends coins in place of the jump in mining power. Nothing is
    //     checked here until that is decided.

    // 4. The deposit, exactly as the request describes it, unless Bitcoin has it already. It is sent
    //    only while every coin it spends is unspent. Once one is not, the deposit is there, or it is
    //    and a block has spent its output, or the coin went elsewhere, and in none of these is it sent.
    const deposit = depositor.signDeposit(request, set, signed.params);
    const state = await this.#onBitcoin(request, sent);
    if (state === 'unsent') {
      if (stage === 2) await this.#checkSendWindow(id, epoch);
      const reported = await bitcoin.call<string>('sendrawtransaction', [bytesToHex(deposit.raw)]);
      if (reported !== sent) throw new Error(`The node reports deposit ${reported}, but the committee signed for ${sent}`);
      log('deposit sent', { requestId: id, depositTxid: sent });
    } else if (state === 'sent') {
      log('deposit already sent', { requestId: id, depositTxid: sent });
    } else {
      // Someone's mint can have landed since the portal was asked.
      if (await portal.minted(txid)) return alreadyMinted();
      if (state === 'taken') throw new DepositTakenError(id, sent);
      throw new Error(
        `A coin that the deposit of request ${id} spends is not among Bitcoin's unspent coins, and the node holds no deposit ${sent}: ` +
          'the coin went to another transaction, or the deposit confirmed further back than the node finds a transaction. Nothing is sent for it.',
      );
    }

    // 5. Enough confirmations, as the header source counts them.
    const needed = await portal.minConfirmations();
    const counted = async (): Promise<{ proof: Inclusion; block: string } | undefined> => {
      const block = await this.#blockOf(sent);
      if (!block) return undefined;
      const proof = await inclusionOf(bitcoin, sent, block);
      return (await portal.confirmations(proof.blockHash)) >= needed ? { proof, block } : undefined;
    };
    let inclusion: { proof: Inclusion; block: string };
    // 4b. Stage 2: a request mints only until its deadline, so a slow deposit is pulled in with
    //     a child of its change, and one still unconfirmed a day before the deadline is cancelled.
    //     The watch lasts until step 5 is met, not only until the deposit first confirms: a
    //     reorganization can take the deposit's block out of the chain, and the deposit then
    //     waits for a block again. It ends early where a block spends the deposit's output, which
    //     nothing the tool sends can undo.
    if (stage === 2) {
      const first = request.fundingInputs[0]!;
      const outcome = await watchDeposit({
        bitcoin,
        depositor,
        network,
        deposit: {
          raw: deposit.raw,
          txid: sent,
          feeSats: BigInt(request.depositFeeSats),
          vsize: deposit.vsize,
          change: deposit.change,
          cancelCoin: { txid: first.txid, vout: first.vout, amountSats: BigInt(first.amountSats) },
        },
        deadline: await portal.mintDeadline(id, epoch),
        now: async () => (await ceremony.evm.publicClient.getBlock()).timestamp,
        settled: counted,
        policy: this.#options.watchPolicy ?? DEPOSIT_WATCH_POLICY,
        pollMs,
        signal,
        log,
      });
      if (!outcome.confirmed) {
        if ('cancelTxid' in outcome) throw new DepositCancelledError(id, sent, outcome.cancelTxid);
        // A block spent the deposit's output while the watch ran. Someone's mint can have landed first.
        if (await portal.minted(txid)) return alreadyMinted();
        throw new DepositTakenError(id, sent);
      }
      inclusion = outcome.settled;
    } else {
      inclusion = await waitFor(counted, pollMs, signal, keepWaiting);
    }

    // 6. The mint. Anyone may send it, so someone else's mint for this deposit counts too. A
    //    mint that fails is tried again: the node can refuse a transaction for reasons that pass,
    //    such as another of the same account's transactions taking its nonce. In stage 1 the portal
    //    works out the request's messages and checks the committee's signature for each, which needs
    //    the committee's connector key on the transaction set, so the depositor shows it first unless
    //    someone already has. In stage 2 the portal mints on the request's record, once the epoch's
    //    mints are open, and each attempt carries the record the portal holds by then.
    if ('record' in signed) {
      const opens = await portal.mintOpens(id, epoch);
      await waitFor(
        async () => (await portal.minted(txid)) || (await ceremony.evm.publicClient.getBlock()).timestamp >= opens || undefined,
        pollMs,
        signal,
        keepWaiting,
      );
    }
    for (let attempt = 1; !(await portal.minted(txid)); attempt++) {
      try {
        if ('record' in signed) {
          minting = await this.#recordToMint(batched, minting ?? signed);
          await portal.mintOnRecord(account, epoch, minting.record, minting.proof ?? [], inclusion.proof);
        } else {
          await ensureConnector(ceremony, account, signed.outputKeyX, signed.params);
          await portal.mint(account, shown, inclusion.proof);
        }
      } catch (err) {
        if (await portal.minted(txid)) break;
        if (attempt >= MINT_ATTEMPTS) throw err;
        log('mint failed, trying again', { requestId: id, attempt, reason: reason(err) });
        await sleep(pollMs, undefined, { signal });
      }
    }
    return this.#mintOf({ ...found, blockHash: inclusion.block, recipient }, queued, signal);
  }

  /**
   * What a deposit that has minted minted, as the portal's own event shows it, and for a private request
   * the mint message the gate sent Aztec.
   */
  async #mintOf(
    deposit: Omit<DepositResult, 'mintedSats' | 'mintMessage'>,
    queued: { queueId: bigint; claim: Hex; request: DepositRequest },
    signal: AbortSignal,
  ): Promise<DepositResult> {
    const { portal, pollMs, log } = this.#options;
    const { requestId, recipient } = deposit;
    const txid = fromShown(deposit.depositTxid);
    // Read from the mint's own event: another deposit can mint to the same recipient meanwhile.
    // The deposit has minted by now, so a read that fails is made again rather than failing it.
    const mintedSats = await waitFor(
      async () => (await portal.mints()).find((m) => equalBytes(m.depositTxid, txid))?.amount ?? 0n,
      pollMs,
      signal,
      (err) => log('mint read failed, trying again', { requestId, reason: reason(err) }),
    );
    // A private request's unit crosses to Aztec as the gate's mint message, which its claim there names.
    const mintMessage = queued.request.isPrivate
      ? await waitFor(() => portal.mintMessage(txid, queued.claim), pollMs, signal, (err) => log('still waiting', { queueId: queued.queueId, reason: reason(err) }))
      : undefined;
    log('minted', { requestId, recipient, mintedSats, ...(mintMessage ? { mintMessage } : {}) });
    return { ...deposit, mintedSats, ...(mintMessage ? { mintMessage } : {}) };
  }

  /**
   * Where a request's deposit stands on Bitcoin, as the node shows it.
   *
   * A deposit in a block, or waiting for one, spends its request's coins. So while none of them is
   * spent, by a block or by a transaction that waits for one, the deposit is not there: `unsent`.
   *
   * Once one is spent, the deposit itself says the rest. It is `sent` while it waits for a block, and
   * while it is in one with its deposit output spent by no block. A spend of that output that only
   * waits for a block has taken nothing yet: it can still leave the mempool unmined. It is `taken` once
   * a block has spent that output, as an operator's payout does. And it is `gone` when the node holds
   * no such transaction, so that the coin went to another one, such as a cancel. A deposit with its
   * output spent that confirmed further back than a node without a transaction index finds a
   * transaction (`txOf`) reads as `gone` too.
   */
  async #onBitcoin(request: DepositRequest, depositTxid: string): Promise<'unsent' | 'sent' | 'taken' | 'gone'> {
    const { bitcoin } = this.#options;
    /** Whether the node's coin set has an output: of its blocks alone, or as the waiting transactions would leave it. */
    const unspent = async (txid: string, vout: number, withWaiting: boolean): Promise<boolean> =>
      (await bitcoin.call<unknown>('gettxout', [txid, vout, withWaiting])) !== null;
    for (const coin of request.fundingInputs) {
      if (await unspent(coin.txid, coin.vout, true)) continue;
      // The deposit's output unspent, or spent by nothing but a waiting transaction.
      if ((await unspent(depositTxid, DEPOSIT_VOUT, true)) || (await unspent(depositTxid, DEPOSIT_VOUT, false))) return 'sent';
      const held = await txOf(bitcoin, depositTxid);
      if (!held) return 'gone';
      return held.blockHash ? 'taken' : 'sent';
    }
    return 'unsent';
  }

  /**
   * Puts the blob a stage 2 epoch's committee gave its word for in the folder the tool's connection
   * names, under the versioned hash the epoch names, unless it is there already. The blob store checks
   * it against that hash, and has it whole on the disk before it returns. With no folder named, nothing
   * is kept, which the log says.
   */
  async #keepBlob(id: bigint, epoch: bigint): Promise<void> {
    const { ceremony, log } = this.#options;
    const folder = ceremony.evm.blobFolder;
    if (!folder) {
      log('batch blob not kept', { requestId: id, epoch });
      return;
    }
    const blobHash = (await ceremony.epochRecord(epoch))?.completed?.blobHash;
    if (!blobHash) throw new Error(`Epoch ${epoch} is not in the log as completed`);
    const blob = await ceremony.batchBlob(epoch);
    await blobStore({ source: { blob: async () => blob }, folder, prover: ceremony.prover }).blob(blobHash, 0n);
    log('batch blob kept', { requestId: id, epoch, blobHash });
  }

  /**
   * Has the portal work a stage 2 request's deposit out in full, unless it already has, and returns the
   * signed set whose record the portal found: the one in hand, or one read again from the chain
   * (`#checkedSet`). Throws when the portal found a record that is neither's, and when the portal
   * refuses to work the request out, as it does for one that is settled.
   */
  async #settleRecord(batched: BatchedRequest, shown: SignedRequest, signed: SignedStage2): Promise<SignedStage2> {
    const { portal, account, log } = this.#options;
    const { id } = shown;
    if (BigInt(await portal.checkedRecord(id)) === 0n) {
      try {
        await portal.check(account, shown, signed.context);
        log('deposit worked out by the portal', { requestId: id });
      } catch (err) {
        // Someone else's call can have landed first.
        if (BigInt(await portal.checkedRecord(id)) === 0n) throw err;
      }
    }
    const settled = await this.#checkedSet(await portal.checkedRecord(id), batched, signed);
    if (!settled) throw new Error(`The portal worked out another record for request ${id} than this tool, so its deposit is not sent`);
    return settled;
  }

  /**
   * The signed set a stage 2 request's mint must carry: the one in hand while the portal has worked
   * out no record for the request, and after that the one whose record the portal holds
   * (`#checkedSet`), since it mints on no other. Throws while the portal holds a record this tool does
   * not rebuild from the chain.
   */
  async #recordToMint(batched: BatchedRequest, signed: SignedStage2): Promise<SignedStage2> {
    const checked = await this.#options.portal.checkedRecord(batched.id);
    if (BigInt(checked) === 0n) return signed;
    const held = await this.#checkedSet(checked, batched, signed);
    if (!held) throw new Error(`The portal holds a record for request ${batched.id} that this tool does not rebuild from the chain`);
    return held;
  }

  /**
   * The signed set whose record is `checked`, the hash the portal keeps of the record it worked out for
   * a stage 2 request: the set in hand, or else the set the chain gives when it is read again.
   *
   * Whoever asks the portal to work a request out shows it the committee's signatures, and a committee
   * can have signed the same messages more than once. So the portal's record can name other signatures
   * than the record in hand, which then never mints. Read again, the request's signatures are the ones
   * the portal logged, and each is checked as on the first read. The set read again is taken only if
   * its record is the portal's and differs from the one in hand in its signatures alone: the same
   * claim, deposit, operators and transactions. Undefined when neither set's record is the portal's.
   */
  async #checkedSet(checked: Hex, batched: BatchedRequest, signed: SignedStage2): Promise<SignedStage2 | undefined> {
    const { ceremony, network } = this.#options;
    const leafOf = (record: DepositRecord): string => `0x${bytesToHex(recordLeaf(batched.id, record))}`;
    const held = checked.toLowerCase();
    const inHand = signed.record.record;
    if (held === leafOf(inHand)) return signed;
    const again = await readSignedStage2(ceremony, network, batched, signed.epoch);
    const { record } = again.record;
    const sameButSignatures = leafOf({ ...record, signatures: inHand.signatures }) === leafOf(inHand);
    return sameButSignatures && held === leafOf(record) ? again : undefined;
  }

  /**
   * Throws when a stage 2 request's mint deadline is too close to send its deposit: one that
   * has not minted by the deadline never mints.
   */
  async #checkSendWindow(id: bigint, epoch: bigint): Promise<void> {
    const { ceremony, portal } = this.#options;
    const deadline = await portal.mintDeadline(id, epoch);
    const now = (await ceremony.evm.publicClient.getBlock()).timestamp;
    if (now + SEND_CUTOFF_SEC > deadline) {
      throw new Error(`Request ${id} can mint only until ${deadline}, less than ${SEND_CUTOFF_SEC} seconds after the chain's time ${now}, so its deposit is not sent`);
    }
  }

  /**
   * The named coin, or the smallest that covers `cost` and leaves change Bitcoin nodes relay.
   * With a reserve, the change must be at least that, which also rules out none.
   */
  async #pickCoin(named: { txid: string; vout: number } | undefined, cost: bigint, dustLimitSats: bigint, reserve: bigint): Promise<FundingInput> {
    const coins = await this.coins();
    const fits = (c: FundingInput): boolean => {
      const change = BigInt(c.amountSats) - cost;
      return reserve > 0n ? change >= reserve && change >= dustLimitSats : change === 0n || change >= dustLimitSats;
    };
    if (named) {
      const coin = coins.find((c) => c.txid === named.txid && c.vout === named.vout);
      if (!coin) throw new Error(`Coin ${named.txid}:${named.vout} is not an unspent, confirmed coin of ${this.address}`);
      if (reserve > 0n && !fits(coin)) throw new Error(`Coin ${named.txid}:${named.vout} leaves less than the ${reserve} sats of change a deposit keeps`);
      return coin;
    }
    const coin = coins.find(fits);
    if (!coin) throw new Error(`No coin of ${this.address} covers a deposit of ${cost} sats and its change. Send coins to it first.`);
    return coin;
  }

  /** The hash of the block a deposit is in, as Bitcoin shows it, once it has confirmed. */
  async #blockOf(depositTxid: string): Promise<string | undefined> {
    const { bitcoin } = this.#options;
    // The deposit output stays unspent until an operator's payout takes it, so the node's coin set has it.
    const out = await bitcoin.call<{ confirmations: number; bestblock: string } | null>('gettxout', [depositTxid, 0, false]);
    if (!out || out.confirmations < 1) return undefined;
    const tip = await bitcoin.call<{ height: number }>('getblockheader', [out.bestblock]);
    return bitcoin.call<string>('getblockhash', [tip.height - out.confirmations + 1]);
  }
}
