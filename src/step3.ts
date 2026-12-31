// Build step 3, end to end (SPEC.md section 7): the ceremony contract runs each epoch.
//
// Deposit requests are queued on the contract, a committee drawn from the credit of the rankings
// before it signs each epoch's batch or a heartbeat, off-chain first and on-chain when that fails,
// and the contract judges the faults injected along the way. Each depositor then checks the
// committee's signatures for its own request's transactions and only after that sends coins on
// Bitcoin regtest.
//
// The first credit window comes first and takes no deposits: epoch 1 has no draw and fails as it
// opens, and each epoch after it signs a heartbeat with its drawn committee. The run's miners check
// in for the first picks of every draw, as many as it has places. They pass over a pick on a credit
// whose place the plan faults in the epoch that signs meanwhile: the fault cancels it at the next
// opening, which takes the pick out of the next draw, and would leave its last place empty there.
//
// The epochs after it are scripted so one run shows every case the one-month cut asks for:
//   1. The relay drops one seat's messages, so off-chain signing stalls. In the on-chain
//      round one signer posts no nonce and another posts a bad partial signature, which
//      the contract checks itself. Both are replaced by standbys, and the deposit goes
//      to the final committee's key.
//   2. An empty epoch signs a heartbeat, entirely off-chain.
//   3. A clean epoch with a deposit completes off-chain alone.
//   4. A standby posts an invalid nonce and a member posts its signatures late. The
//      late member is replaced.
//   5. Nobody posts the final signatures, so the finish window runs out and the epoch
//      fails.
//   6. The failed epoch's request is signed by the next committee.
//   7. A member posts an invalid nonce that nobody checks until the finish window. The others
//      post blanks for the message it spoils. The nonce is accused in the window, which ends it
//      at once, and only its owner is replaced.
//   8. A member posts a bad partial signature that nobody accuses, so the finish window runs out
//      and the epoch fails. Once the next epoch has opened, the helper client proves the bad
//      signature, and the opening after that cancels the member's credit.
//   9. Three seats post no nonces, more absences than the ready pool holds. The pool's two
//      standbys fill two seats, and a second nonce phase calls the three standbys outside it.
//  10. Two members withhold their signatures. The pool's standbys take both seats, and the
//      repeated nonce phase calls the next two standbys in rank order to fill the pool again.
//      The last standby is never called, and it is paid.
//  11. The pool's standbys post no nonces. The seats sign on-chain without them, and the
//      standbys outside the pool, which are never called, are paid.
//  12. Three seats post no nonces, and so does the first standby called past the pool. The
//      next one takes the seat, and the silent standby is out and is not paid.
//
// The ready pool is 2 of the 5 standbys (SPEC.md section 8, settled), so the first nonce phase
// of each on-chain round asks the seats and ranks 5 and 6. Ranks 7 to 9 post nonces only when
// they are called, in rank order.
//
// Each deposit also mints the test token, which is the mint of build step 4. It runs here
// because it needs a real Bitcoin block: a STUB relayer vouches for the block's header, and
// the portal checks that the deposit is in it before it mints to the request's recipient.
//
// The withdrawal path is a STUB: each deposit is spent by a plain payout to a stand-in
// operator address.
import { inclusionOf } from './bitcoinProof.ts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { CeremonyClient, ranksOf, Status } from './ceremonyClient.ts';
import { DUST_LIMIT_SATS, LOCAL_RESERVATION_TIME_SEC, LOCAL_SELECTION, stubOperatorScripts, stubOperatorSecret, type Config, type SelectionParams } from './config.ts';
import { Depositor } from './depositor.ts';
import { RankedSigner, runEpochCeremony, type CeremonyEnv, type CeremonyOutcome, type CheckedIn, type Fault } from './epochCeremony.ts';
import { mine as mineSolution } from './miner.ts';
import { operatorAccounts } from './network.ts';
import { PortalClient } from './portalClient.ts';
import { verifyPlaceKeys } from './ranking.ts';
import { KeyStore } from './keyStore.ts';
import { checkInDraw, drawnSigners, firstFullEpoch, warpToOpening } from './runDraws.ts';
import { fundAddress, mine as mineBlock, prepareRegtest } from './regtest.ts';
import { RelayChannel, RelayServer } from './relay.ts';
import { encodeRequest, validateRequest } from './requests.ts';
import { BitcoinRpc } from './rpc.ts';
import { connectAnvil } from './evm.ts';
import { depositCostSats, SIGNATURES_PER_OPERATOR, type DepositRequest, type TxSetParams } from './txset.ts';
import { broadcastClaim, broadcastPayout, operatorSignatures } from './claims.ts';
import { ensureConnector, placeLabel } from './ceremonyParts.ts';
import { HelperClient } from './clients/helperClient.ts';
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';

/**
 * The run's selection settings: the local ones, with the most picks a draw can make. The scripted faults
 * cancel up to five of the 16 credits live in a draw, and each epoch's case needs all ten places. This
 * many picks land on every credit left.
 */
export const STEP3_SELECTION: SelectionParams = { ...LOCAL_SELECTION, signerPicks: 120 };

/** What one scripted epoch does. */
type EpochPlan = {
  title: string;
  /** Deposit requests queued before the epoch opens. */
  deposits: number;
  /** The seat whose relay messages are dropped, which stalls the off-chain attempt. */
  relayDropsRank?: number;
  faults?: Record<number, Fault[]>;
  nobodyFinishes?: boolean;
  /** The first point at which anyone checks the signers' posts: the nonce phase unless it says otherwise. */
  checkedFrom?: CheckedIn;
  /** The helper client looks at the epoch only once the next one has opened, and proves what it finds. */
  provenLate?: boolean;
};

export const STEP3_PLAN: EpochPlan[] = [
  {
    title: 'stalled off-chain, a missed nonce and a bad partial signature',
    deposits: 1,
    relayDropsRank: 1,
    faults: { 3: ['missNonce'], 0: ['badSignature'] },
  },
  { title: 'empty batch, heartbeat signed off-chain', deposits: 0 },
  { title: 'one deposit, signed off-chain alone', deposits: 1 },
  {
    title: 'an invalid nonce from a standby and a late signer',
    deposits: 1,
    faults: { 2: ['stallOffchain'], 6: ['invalidNonce'], 4: ['lateSignature'] },
  },
  { title: 'nobody posts the final signatures', deposits: 1, faults: { 0: ['stallOffchain'] }, nobodyFinishes: true },
  { title: 'the failed epoch\'s request, signed by the next committee', deposits: 0 },
  {
    title: 'a member\'s invalid nonce, accused only in the finish window, which ends there',
    deposits: 1,
    faults: { 0: ['stallOffchain'], 2: ['invalidNonce'] },
    checkedFrom: 'finish window',
  },
  {
    title: 'a member\'s bad partial signature, proven only after the epoch failed and the next one opened',
    deposits: 0,
    faults: { 0: ['stallOffchain'], 2: ['badSignature'] },
    nobodyFinishes: true,
    provenLate: true,
  },
  {
    title: 'three missed nonces, more than the ready pool holds',
    deposits: 1,
    faults: { 0: ['stallOffchain'], 1: ['missNonce'], 2: ['missNonce'], 3: ['missNonce'] },
  },
  {
    title: 'two withheld signatures, and the pool refilled in rank order',
    deposits: 0,
    faults: { 0: ['stallOffchain'], 2: ['withholdSignature'], 4: ['withholdSignature'] },
  },
  {
    title: 'a silent ready pool, and standbys never called',
    deposits: 0,
    faults: { 0: ['stallOffchain'], 5: ['missNonce'], 6: ['missNonce'] },
  },
  {
    title: 'three missed nonces, and a standby called past the pool that posts none',
    deposits: 0,
    faults: { 0: ['stallOffchain'], 1: ['missNonce'], 2: ['missNonce'], 3: ['missNonce'], 7: ['missNonce'] },
  },
];

/** The outcome of an epoch that failed as it opened, with no committee to sign. */
function failedAtOpening(epoch: bigint): CeremonyOutcome {
  return {
    epoch,
    completed: false,
    signedOffchain: false,
    round: 0,
    committee: [],
    removed: [],
    called: [],
    accused: [],
    refusedLate: [],
    heartbeat: false,
    outputKey: '',
    gas: { noncePost: [], partialPost: [], aggregateKey: [], completeIdle: [], completeBatch: [], submitFinal: [], accusation: [] },
  };
}

export type DepositReport = {
  requestId: number;
  /** The epoch whose committee signed for it. */
  epoch: number;
  depositAddress: string;
  depositTxid: string;
  /** What the portal minted to the request's recipient, in satoshis of the test token. */
  mintedSats: bigint;
  claimingOperator: number;
  payoutTxid: string;
  operatorReceivedSats: bigint;
};

export type EpochReport = {
  epoch: number;
  title: string;
  batch: number[];
  outcome: CeremonyOutcome;
  /** STUB tAZAD, in its smallest units, paid to the epoch's ranked signers. */
  rewardsPaid: bigint;
  /** The ranks whose credits the next opening cancelled, for every scripted epoch but the last. */
  cancelled?: number[];
  /**
   * The ranks removed by a proof that landed after the epoch failed and the next one opened, and
   * those whose credits the opening after that cancelled, but for credits it cancelled for a fault
   * in the epoch between.
   */
  removedLate?: number[];
  cancelledLate?: number[];
};

export type Step3Report = {
  ceremony: string;
  selection: string;
  relay: string;
  /** The epochs of the first credit window, which take no deposits. */
  leading: EpochReport[];
  /** The scripted epochs, in the plan's order, from the first after the leading ones. */
  epochs: EpochReport[];
  deposits: DepositReport[];
  /** STUB tAZAD the watcher earned for the transactions that moved epochs forward: none. */
  callerRewards: bigint;
  /** STUB portal, and everything it has minted, in satoshis of the test token. */
  portal: string;
  tokenSupply: bigint;
};

/** Confirmations the run's portal asks for before it mints. */
const MIN_CONFIRMATIONS = 2;

type PendingDeposit = { id: bigint; depositor: Depositor; request: DepositRequest };

/** Number of miner addresses competing in the run. Each can win several places. */
const MINERS = 3;

export async function runStep3(config: Config, log: (line: string) => void = () => {}): Promise<Step3Report> {
  if (config.seats !== 5 || config.standbys !== 5 || config.ceremony.readyPool !== 2) {
    throw new Error('Step 3 scripts its faults by rank for 5 seats and 5 standbys, with 2 in the ready pool');
  }
  const evm = await connectAnvil(config.evm);
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const relay = await RelayServer.start();
  try {
    const deployer = evm.account(0);
    const miners = Array.from({ length: MINERS }, (_, i) => evm.account(i + 1));
    const watcher = evm.account(MINERS + 1);
    const depositorAccount = evm.account(MINERS + 2);
    // STUB: the one key the header source trusts for Bitcoin block headers.
    const headerRelayer = evm.account(MINERS + 3);
    const places = config.selection.rankedPlaces;
    const operators = config.operatorScripts.length;
    const params: TxSetParams = {
      depositUnitSats: config.depositUnitSats,
      ticketSats: config.ticketSats,
      operatorScripts: config.operatorScripts,
      verifierKey: config.verifierKey,
      waitingBlocks: config.waitingBlocks,
      network: config.network,
    };
    const stubScripts = stubOperatorScripts(operators, config.network);
    if (config.operatorScripts.some((script, i) => bytesToHex(script) !== bytesToHex(stubScripts[i]!))) {
      throw new Error('Step 3 signs claims for the operators, so it needs the stand-in operators of stubOperatorScripts');
    }
    const perRequest = operators * SIGNATURES_PER_OPERATOR;

    const client = await CeremonyClient.deploy(evm, deployer, config);
    const selection = client.selection;
    const env: CeremonyEnv = {
      client,
      channel: new RelayChannel(relay.url),
      config,
      chainId: BigInt(await evm.publicClient.getChainId()),
      watcher,
      log,
    };
    // The client that keeps a live protocol moving, for the epoch whose fault is proven late.
    const helper = new HelperClient({
      ceremony: client,
      account: watcher,
      channel: env.channel,
      network: config.network,
      pollMs: 1,
      log: (event, data) => log(`The helper: ${event} ${JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`),
    });
    const operatorAddresses = operatorAccounts(evm, operators).map((a) => a.address);
    const portal = await PortalClient.deploy(evm, deployer, client.address, headerRelayer.address, MIN_CONFIRMATIONS, operatorAddresses, LOCAL_RESERVATION_TIME_SEC);
    log(`Ceremony contract at ${client.address}, selection at ${selection.selection}, relay at ${relay.url}`);
    log(`STUB portal at ${portal.address}, with the test token at ${portal.token}`);
    log(`Ready pool: ${config.ceremony.readyPool} of ${config.standbys} standbys post nonces with the seats in a round's first nonce phase`);

    /** STUB relayer: vouches for the block at the tip of the regtest chain. */
    const vouchForTip = async (): Promise<void> => {
      const tip = await rt.node.call<string>('getbestblockhash');
      const { height } = await rt.node.call<{ height: number }>('getblockheader', [tip]);
      await portal.vouch(headerRelayer, hexToBytes(await rt.node.call<string>('getblockheader', [tip, false])), height);
    };

    // The list of keys each miner registered with a revealed solution, one key for each draw its
    // credit counts in (rule 9).
    const keys = KeyStore.inMemory();
    const window = await selection.creditWindow();
    const nextNonce = new Map<string, bigint>();

    /** Mines until the epoch's ranking is full. */
    const mineEpoch = async (epoch: bigint): Promise<void> => {
      const seed = await selection.seed(epoch);
      const target = await selection.target(epoch);
      while (!(await selection.isFull(epoch))) {
        for (const miner of miners) {
          const solution = mineSolution({ seed, epoch, payout: miner.address, target, fromNonce: nextNonce.get(miner.address) ?? 0n });
          nextNonce.set(miner.address, solution.nonce + 1n);
          const ranking = await selection.ranking(epoch);
          const worst = ranking.length === places ? BigInt(ranking[places - 1]!.solutionHash) : undefined;
          if (worst !== undefined && solution.hash >= worst) continue;
          // A list of keys is made only for a solution that is revealed.
          await selection.claimAndReveal(miner, epoch, solution.nonce, keys.create(miner.address, epoch, window));
        }
      }
    };

    /** The epoch's drawn signers, best first, each with the account that mined the credit holding its place. */
    const rankedSigners = (epoch: bigint, faults: Record<number, Fault[]>): Promise<RankedSigner[]> =>
      drawnSigners(selection, epoch, keys, miners, (rank) => faults[rank] ?? []);

    /** A depositor names its coin and the token's recipient, and posts the request. Nothing is sent to Bitcoin yet. */
    const queueDeposit = async (): Promise<PendingDeposit> => {
      const depositor = new Depositor();
      const coin = await fundAddress(rt, depositor.wallet(config.network).address, depositCostSats(params) + config.depositFeeSats + 500_000n);
      const request = depositor.makeRequest([coin], config.depositFeeSats, config.network, depositorAccount.address);
      validateRequest(request, { depositCostSats: depositCostSats(params), dustLimitSats: DUST_LIMIT_SATS });
      const id = await client.request(depositorAccount, `0x${request.claim}`, encodeRequest(request));
      log(`Deposit request ${id} queued for coin ${coin.txid}:${coin.vout}, naming ${depositorAccount.address} as the recipient`);
      return { id, depositor, request };
    };

    /**
     * The depositor checks the committee's signatures for its own request's transactions (rule
     * 8), sends the deposit, and a stub operator then claims it and, after the waiting period,
     * spends it with its pre-signed payout.
     */
    const depositAndPayOut = async (pending: PendingDeposit, epoch: bigint): Promise<DepositReport> => {
      const keysByRank = await verifyPlaceKeys(selection, epoch);
      const state = await client.stateOf(epoch);
      if (state.status !== Status.Complete) throw new Error(`Epoch ${epoch} has no completed committee`);
      const key = await client.signedBatch(epoch);
      const { set, signatures, items } = pending.depositor.verifyOnchain(
        {
          requestId: pending.id,
          memberKeys: ranksOf(state.members).map((rank) => keysByRank[rank]!),
          outputKey: key.outputKeyX.slice(2),
          finalItems: await client.finalItems(epoch),
        },
        pending.request,
        params,
      );

      const deposit = pending.depositor.signDeposit(pending.request, set, params);
      const sentTxid = await rt.node.call<string>('sendrawtransaction', [bytesToHex(deposit.raw)]);
      if (sentTxid !== set.depositTxid) throw new Error(`Node reports deposit txid ${sentTxid}, expected ${set.depositTxid}`);
      await mineBlock(rt);

      // The mint. The relayer vouches for the deposit's block, and anyone proves the deposit is in
      // it. The portal checks the committee's signature for each of this request's messages, which
      // needs the committee's connector key on the transaction-set contract.
      await ensureConnector(client, watcher, key.outputKeyX, params);
      const inclusion = await inclusionOf(rt.node, sentTxid, await rt.node.call<string>('getbestblockhash'));
      await vouchForTip();
      const signed = {
        id: pending.id,
        epoch,
        depositor: depositorAccount.address,
        claim: `0x${pending.request.claim}` as const,
        data: encodeRequest(pending.request),
        signatures: items,
      };
      let mintedEarly = true;
      try {
        await portal.mint(watcher, signed, inclusion);
      } catch {
        mintedEarly = false;
      }
      if (mintedEarly) throw new Error(`The portal minted for request ${pending.id} with one confirmation of ${MIN_CONFIRMATIONS}`);
      await mineBlock(rt);
      await vouchForTip();
      const recipient = depositorAccount.address;
      const balanceBefore = await portal.balanceOf(recipient);
      await portal.mint(watcher, signed, inclusion);
      const mintedSats = (await portal.balanceOf(recipient)) - balanceBefore;
      let mintedTwice = true;
      try {
        await portal.mint(watcher, signed, inclusion);
      } catch {
        mintedTwice = false;
      }
      if (mintedTwice) throw new Error(`The portal minted twice for request ${pending.id}`);

      // STUB withdrawal: one operator claims, waits out the waiting period, and takes the deposit
      // with its pre-signed payout. Its own coin pays the claim's fee; the payout pays its own.
      const claimingOperator = Number(pending.id) % operators;
      const secret = stubOperatorSecret(claimingOperator);
      const operatorWallet = p2tr(pubSchnorr(secret), undefined, config.network);
      const feeCoin = await fundAddress(rt, operatorWallet.address!, 50_000n);
      await broadcastClaim(rt.node, set, params, claimingOperator, secret, { txid: feeCoin.txid, vout: feeCoin.vout, amountSats: 50_000n, script: operatorWallet.script, secret });
      await mineBlock(rt, 1 + config.waitingBlocks);
      const payoutTxid = await broadcastPayout(rt.node, set, params, claimingOperator, operatorSignatures(signatures, claimingOperator).payout, secret);
      await mineBlock(rt);
      const payout = await rt.node.call<{ confirmations?: number; vout: { value: number }[] }>('getrawtransaction', [payoutTxid, true]);
      if ((payout.confirmations ?? 0) < 1) throw new Error('The payout did not confirm');
      const operatorReceivedSats = BigInt(Math.round(payout.vout[0]!.value * 1e8));
      log(
        `Request ${pending.id}: record and ${perRequest} signatures verified, deposit ${sentTxid} confirmed, ` +
          `${mintedSats} sats of the test token minted to ${recipient}, ` +
          `stub operator ${claimingOperator} claimed and, after ${config.waitingBlocks} blocks, took the deposit with its pre-signed payout`,
      );
      return {
        requestId: Number(pending.id),
        epoch: Number(epoch),
        depositAddress: set.depositAddress,
        depositTxid: sentTxid,
        mintedSats,
        claimingOperator,
        payoutTxid,
        operatorReceivedSats,
      };
    };

    const earnedByMiners = async (): Promise<bigint> => {
      let total = 0n;
      for (const miner of miners) total += await client.earned(miner.address);
      return total;
    };

    // -------------------- The run --------------------
    await client.start(deployer);
    const first = firstFullEpoch(window, places, config.seats + config.standbys);
    const waiting: PendingDeposit[] = [];
    const leading: EpochReport[] = [];
    const epochs: EpochReport[] = [];
    const deposits: DepositReport[] = [];
    log(`Credit window: ${window} epochs. The first ${first - 1n} take no deposits, and the scripted epochs start at epoch ${first}`);
    await mineEpoch(1n);
    // When the check-ins for the epoch being mined close: never opened for epoch 1, which has no draw.
    let checkInsCloseAt = await checkInDraw(selection, 1n, watcher, miners, keys);

    /**
     * Opens the epoch being mined, once the clock is past its reveals and its draw's check-ins. Mining
     * for the next epoch then runs while this one signs, and the next draw is checked in for as soon
     * as its ranking is full, while its seed block's header can still be proven: for all picks but
     * those on the credits that hold the ranks `faulted` in this epoch.
     */
    const open = async (epoch: bigint, faulted: number[] = []): Promise<void> => {
      await warpToOpening(selection, epoch, checkInsCloseAt);
      await client.advance(watcher);
      await mineEpoch(epoch + 1n);
      const drawn = await selection.drawnCredits(epoch);
      const skip = new Set(faulted.flatMap((rank) => (drawn[rank] === undefined ? [] : [drawn[rank]!])));
      checkInsCloseAt = await checkInDraw(selection, epoch + 1n, watcher, miners, keys, skip);
    };

    /** The ranks of a scripted epoch whose credits are among `cancelled`. */
    const ranksAmong = async (e: EpochReport, cancelled: ReadonlySet<bigint>): Promise<number[]> =>
      (await selection.drawnCredits(BigInt(e.epoch))).flatMap((credit, rank) => (cancelled.has(credit) ? [rank] : []));

    for (let epoch = 1n; epoch < first; epoch++) {
      await open(epoch);
      const opened = await client.stateOf(epoch);
      if (opened.status === Status.Failed) {
        log(`--- Epoch ${epoch}: no draw yet, so no committee: it fails as it opens`);
        leading.push({ epoch: Number(epoch), title: 'no draw yet: fails as it opens', batch: [], outcome: failedAtOpening(epoch), rewardsPaid: 0n });
        continue;
      }
      log(`--- Epoch ${epoch}: the first window's drawn committee signs a heartbeat`);
      const ranked = await rankedSigners(epoch, {});
      const outcome = await runEpochCeremony(env, epoch, ranked, {});
      let rewardsPaid = 0n;
      if (outcome.completed) {
        const before = await earnedByMiners();
        await client.claimRewards(watcher, epoch, ranked.map((s) => s.rank));
        rewardsPaid = (await earnedByMiners()) - before;
      }
      // Every list passes its key for the epoch, which can then not be made again (rule 9).
      keys.pass(epoch);
      leading.push({ epoch: Number(epoch), title: 'first window: a heartbeat, no deposit taken', batch: [], outcome, rewardsPaid });
    }

    for (const [i, plan] of STEP3_PLAN.entries()) {
      const epoch = first + BigInt(i);
      for (let d = 0; d < plan.deposits; d++) waiting.push(await queueDeposit());
      // Mining for this epoch closes at its cutoff, and once its reveals and its draw's check-ins
      // have ended the epoch opens.
      const cancelledBefore = (await selection.cancellations()).length;
      await open(epoch, Object.keys(plan.faults ?? {}).map(Number));
      const cancelled = new Set((await selection.cancellations()).slice(cancelledBefore).map((c) => c.credit));
      const before = epochs.at(-1);
      const earlier = epochs.at(-2);
      if (before) before.cancelled = await ranksAmong(before, cancelled);
      if (earlier?.removedLate) {
        const between = await selection.drawnCredits(BigInt(before!.epoch));
        for (const rank of before!.outcome.removed) cancelled.delete(between[rank]!);
        earlier.cancelledLate = await ranksAmong(earlier, cancelled);
      }
      if (before && STEP3_PLAN[i - 1]!.provenLate) {
        await helper.tick();
        before.removedLate = ranksOf((await client.stateOf(BigInt(before.epoch))).removed);
      }
      const opened = await client.stateOf(epoch);
      const batch = Array.from({ length: opened.batchCount }, (_, q) => opened.batchStart + q);
      log(`--- Epoch ${epoch}: ${plan.title}. Batch: ${batch.length === 0 ? 'empty (heartbeat)' : `request(s) ${batch.join(', ')}`}`);

      const ranked = await rankedSigners(epoch, plan.faults ?? {});
      const dropped = plan.relayDropsRank === undefined ? undefined : placeLabel(plan.relayDropsRank, ranked[plan.relayDropsRank]!.signer.publicKey);
      relay.drop = dropped === undefined ? undefined : (message) => message.sender === dropped;
      const outcome = await runEpochCeremony(env, epoch, ranked, {
        nobodyFinishes: plan.nobodyFinishes ?? false,
        ...(plan.checkedFrom ? { checkedFrom: plan.checkedFrom } : {}),
      });
      relay.drop = undefined;

      let rewardsPaid = 0n;
      if (outcome.completed) {
        const before = await earnedByMiners();
        await client.claimRewards(
          watcher,
          epoch,
          ranked.map((s) => s.rank),
        );
        rewardsPaid = (await earnedByMiners()) - before;
        for (const id of batch) {
          const at = waiting.findIndex((p) => Number(p.id) === id);
          if (at < 0) throw new Error(`Request ${id} is in a batch but nobody is waiting on it`);
          deposits.push(await depositAndPayOut(waiting.splice(at, 1)[0]!, epoch));
        }
      } else {
        // A failed epoch ends by the clock. The advance that opens the next epoch is the only call it needs.
        log(`Epoch ${epoch} failed. No seat or standby is paid, and its batch goes to the next epoch`);
      }
      // Every list passes its key for the epoch, which can then not be made again (rule 9).
      keys.pass(epoch);
      epochs.push({ epoch: Number(epoch), title: plan.title, batch, outcome, rewardsPaid });
    }

    if (waiting.length > 0) throw new Error(`${waiting.length} deposit request(s) were never signed for`);
    return {
      ceremony: client.address,
      selection: selection.selection,
      relay: relay.url,
      leading,
      epochs,
      deposits,
      callerRewards: await client.earned(watcher.address),
      portal: portal.address,
      tokenSupply: await portal.totalSupply(),
    };
  } finally {
    await relay.stop();
  }
}
