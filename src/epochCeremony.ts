// The signers' side of one epoch's ceremony (SPEC.md sections 5.4 and 6).
//
// Signing is tried off-chain first: the seats exchange nonces and partial signatures over
// the channel. If that does not complete before the off-chain deadline, the on-chain round runs:
// nonces and partial signatures are posted to the ceremony contract in blobs, and the contract
// removes whoever misses a deadline or is proven to have posted something invalid.
//
// However the batch was signed, the epoch ends on the committee's word where it can (SPEC.md section
// 8, settled): each member's miner signs the heartbeat with its address when there are no deposits,
// and the whole committee signs once more, for the batch's records, when there are. Otherwise the
// contract is shown every final signature and checks them itself.
//
// This runs every signer of an epoch in one process and moves the test chain's clock past
// each deadline itself. Each signer still only does what its own client would: it signs
// with its own key, reads the others' posts from the channel or the contract's event log,
// and checks them. A watcher account sends the transactions anyone may send.
//
// One nonce that is not a valid point makes its message unsignable for every member. A
// member then still posts on time: a blank for that message and real partial signatures
// for the rest. So nobody honest is removed for missing the deadline, and the bad nonce
// can still be accused while the round lasts.
//
// Faults are injected per signer, so the tests can show each one being handled.
import * as musig2 from '@scure/btc-signer/musig2.js';
import type { HDAccount } from 'viem/accounts';
import { batchMessage, batchWord, type SignedRecord } from './batchRecords.ts';
import { bytesToHex, concatBytes } from './bytes.ts';
import { ranksOf, Status, type BatchedRequest, type CeremonyClient, type CeremonyState, type Post } from './ceremonyClient.ts';
import {
  batchOf,
  ensureConnector,
  firstBySender,
  heartbeatSignature,
  isHeartbeatOf,
  isValidNonce,
  nonceAccusation,
  partialAccusation,
  placeLabel,
} from './ceremonyParts.ts';
import { buildCommittee, type Committee } from './committee.ts';
import type { Config } from './config.ts';
import { finalSignatureItem, finalSignatureItems, keyAggHints, NONCE_SIZE, PARTIAL_SIG_SIZE, sortedKeyOrder } from './hints.ts';
import { splitItems } from './merkle.ts';
import { MusigPool } from './musigPool.ts';
import { keysUnder } from './musigWork.ts';
import type { Channel } from './relay.ts';
import { decodeRequest, heartbeatMessage } from './requests.ts';
import type { Signer } from './signer.ts';
import { buildTransactionSet, type TxSetParams } from './txset.ts';

/**
 * What a signer can be made to do wrong, once:
 * - stallOffchain: takes no part in the off-chain attempt.
 * - missNonce: posts no nonces in the next nonce phase it is due in.
 * - invalidNonce: posts a nonce that is not two curve points.
 * - withholdSignature: posts no partial signatures in the next signature phase.
 * - lateSignature: posts its partial signatures after the deadline.
 * - badSignature: posts one partial signature that is wrong.
 */
export type Fault = 'stallOffchain' | 'missNonce' | 'invalidNonce' | 'withholdSignature' | 'lateSignature' | 'badSignature';

/** One ranked place of an epoch: a signing key and the EVM account that mined it. */
export class RankedSigner {
  /** How many sets of on-chain nonces this signer has made in the epoch. */
  nonceSets = 0;

  constructor(
    readonly rank: number,
    readonly account: HDAccount,
    readonly signer: Signer,
    readonly faults: Set<Fault> = new Set(),
  ) {}

  /** True the first time it is asked about a fault it has, and never again. */
  commits(fault: Fault): boolean {
    return this.faults.delete(fault);
  }
}

export type CeremonyEnv = {
  client: CeremonyClient;
  channel: Channel;
  config: Config;
  chainId: bigint;
  /** Sends the transactions anyone may send: aggregating the key, final signatures, accusations. */
  watcher: HDAccount;
  log: (line: string) => void;
  /**
   * The messages of a batch that is not empty, for a bridge version other than stage 1's. Without
   * it they are stage 1's, worked out from the requests and `config`.
   */
  batchMessages?: (epoch: bigint, state: CeremonyState, committee: Committee) => Promise<Uint8Array[]>;
  /**
   * What the transaction set needs besides the request to work out the message of batch message
   * `index` when its partial signature is accused (ITransactionSet.message). Stage 2's needs it;
   * without it the accusation carries none, as stage 1's takes.
   */
  accusationContext?: (state: CeremonyState, committee: Committee, index: number) => Promise<Uint8Array>;
  /**
   * The records a committee gives its word for at the end of an epoch with deposits, from the batch's
   * final signatures in message order. Without it, as in stage 1, the contract checks every signature.
   */
  batchRecords?: (epoch: bigint, state: CeremonyState, committee: Committee, signatures: Uint8Array[]) => Promise<SignedRecord[]>;
  /** The threads every signer's MuSig2 work runs on. Without it, the process's own pool. */
  pool?: MusigPool;
};

/** Where a round stood when a signer's post was checked, in the order a round passes through them. */
const CHECKED_IN = ['nonce phase', 'signature phase', 'finish window'] as const;
export type CheckedIn = (typeof CHECKED_IN)[number];

export type CeremonyOptions = {
  /** Nobody posts the final signatures or accuses anyone, so the finish window runs out. */
  nobodyFinishes?: boolean;
  /**
   * The first point at which anyone checks the signers' posts, and accuses the bad ones: the nonce
   * phase, by default, or a later one. Nothing is accused before it, as when every accusation is
   * kept off the chain until then.
   */
  checkedFrom?: CheckedIn;
  /** The committee never gives its word, so the contract is shown every final signature. */
  noWord?: boolean;
  /** Every member lies: what they give their word for in place of the batch's records. */
  falseRecords?: (records: SignedRecord[]) => SignedRecord[];
};

export type CeremonyOutcome = {
  epoch: bigint;
  completed: boolean;
  /** True when the final signatures came from the off-chain attempt alone. */
  signedOffchain: boolean;
  /** The on-chain round the ceremony ended in, or 0. */
  round: number;
  /** Ranks on the final committee, and ranks removed along the way. */
  committee: number[];
  removed: number[];
  /** Ranks asked for nonces in the epoch's on-chain rounds. */
  called: number[];
  /** Ranks removed by an accusation the contract checked, with the fault it found, where the round stood, and the accusation's gas. */
  accused: { rank: number; fault: 'invalid nonce' | 'invalid partial signature'; when: CheckedIn; gas: bigint }[];
  /** Ranks whose late post the contract refused. */
  refusedLate: number[];
  heartbeat: boolean;
  /** The key of the committee that completed the epoch. */
  outputKey: string;
  /** Gas used by the transactions of each kind, in the order they were sent. */
  gas: Record<'noncePost' | 'partialPost' | 'aggregateKey' | 'completeIdle' | 'completeBatch' | 'submitFinal' | 'accusation', bigint[]>;
};

/** The name a signer's place posts under on the channel. */
const labelOf = (s: RankedSigner): string => placeLabel(s.rank, s.signer.publicKey);

function txParams(config: Config): TxSetParams {
  return {
    depositUnitSats: config.depositUnitSats,
    ticketSats: config.ticketSats,
    operatorScripts: config.operatorScripts,
    verifierKey: config.verifierKey,
    waitingBlocks: config.waitingBlocks,
    network: config.network,
  };
}

/** The requests of an epoch's batch, in order. */
async function batchFor(env: CeremonyEnv, epoch: bigint, state: CeremonyState): Promise<BatchedRequest[]> {
  const batch = batchOf(state, await env.client.requests());
  if (batch.length !== state.batchCount) throw new Error(`The event log does not hold every request of epoch ${epoch}'s batch`);
  return batch;
}

/** The messages a committee signs for an epoch's batch, or the heartbeat when the batch is empty. */
export async function messagesFor(env: CeremonyEnv, epoch: bigint, state: CeremonyState, committee: Committee): Promise<Uint8Array[]> {
  if (state.batchCount === 0) return [heartbeatMessage(env.chainId, env.client.address, epoch)];
  if (env.batchMessages) return env.batchMessages(epoch, state, committee);
  const batch = await batchFor(env, epoch, state);
  return batch.flatMap((r) => buildTransactionSet(committee, decodeRequest(r.data, r.claim), r.id, txParams(env.config)).messages);
}

/** Runs one epoch's ceremony to its end and reports what happened. */
export async function runEpochCeremony(
  env: CeremonyEnv,
  epoch: bigint,
  signers: RankedSigner[],
  options: CeremonyOptions = {},
): Promise<CeremonyOutcome> {
  const { client, log } = env;
  const pool = env.pool ?? MusigPool.shared();
  const outcome: CeremonyOutcome = {
    epoch,
    completed: false,
    signedOffchain: false,
    round: 0,
    committee: [],
    removed: [],
    called: [],
    accused: [],
    refusedLate: [],
    heartbeat: (await client.stateOf(epoch)).batchCount === 0,
    outputKey: '',
    gas: { noncePost: [], partialPost: [], aggregateKey: [], completeIdle: [], completeBatch: [], submitFinal: [], accusation: [] },
  };
  const gas = async (kind: keyof CeremonyOutcome['gas'], hash: `0x${string}`): Promise<void> => {
    outcome.gas[kind].push(await client.gasUsed(hash));
  };
  /** The committee at `state`: its ranks, best first, and the signers behind `committee.members`, in their order. */
  const committeeOf = (state: CeremonyState): { ranks: number[]; committee: Committee; members: RankedSigner[] } => {
    const ranks = ranksOf(state.members);
    const keys = ranks.map((rank) => signers[rank]!.signer.publicKey);
    return { ranks, committee: buildCommittee(keys), members: sortedKeyOrder(keys).map((i) => signers[ranks[i]!]!) };
  };
  const keyStored = async (state: CeremonyState): Promise<boolean> => (await client.committeeKey(epoch)).members === state.members;
  /** What the contract needs to aggregate the committee's key: its ranks in sorted-key order, and the hints. */
  const keyData = (state: CeremonyState): { sortedRanks: number[]; hints: bigint[] } => {
    const { committee, members } = committeeOf(state);
    return { sortedRanks: members.map((s) => s.rank), hints: keyAggHints(committee.members).hints };
  };
  /** Stores the committee's key on the contract, unless it already holds it. An accusation needs it there first. */
  const ensureKey = async (state: CeremonyState): Promise<void> => {
    if (await keyStored(state)) return;
    const { sortedRanks, hints } = keyData(state);
    await gas('aggregateKey', await client.aggregateKey(env.watcher, epoch, sortedRanks, hints));
  };
  /** The heartbeat signatures of the miners of `ranks`. */
  const heartbeats = (ranks: number[], message: Uint8Array): Promise<Uint8Array[]> => Promise.all(ranks.map((rank) => heartbeatSignature(signers[rank]!.account, message)));
  /**
   * The committee's word for the batch's records, which every member signs with a nonce made for it
   * alone, under the committee's internal key: the contract checks the word under that key, and every
   * signature of the batch under the output key.
   */
  const wordOf = async (state: CeremonyState, records: SignedRecord[]): Promise<{ word: ReturnType<typeof batchWord>; signature: Uint8Array }> => {
    const { committee, members } = committeeOf(state);
    const word = batchWord(records, client.prover);
    const msg = batchMessage(env.chainId, client.address, epoch, word.root, word.blobHash);
    const slot = (s: RankedSigner): string => `epoch-${epoch}/word/${s.rank}/${state.round}`;
    const aggNonce = musig2.nonceAggregate(members.map((s) => s.signer.createNonce(slot(s))));
    const partials = members.map((s) => s.signer.sign({ id: slot(s), committee, msg, under: 'internal' }, aggNonce));
    const [signature] = await pool.combine(keysUnder(committee, 'internal'), [{ msg, aggNonce, partials }]);
    return { word, signature: finalSignatureItem(msg, signature!).subarray(32) };
  };
  /**
   * When the contract takes a batch's final signatures, by its clock: at once where its committees
   * give no word for a batch, and elsewhere once the word has had its time (Ceremony.submitFinal). A
   * round all of whose members have signed moves on to its finish window at the signature deadline,
   * so for one in its signature phase that is a quarter into the window that follows.
   */
  const finalOpensAt = async (state: CeremonyState): Promise<bigint> => {
    if (!(await client.wordFirst())) return 0n;
    if (state.status === Status.Offchain) return state.phaseEnd - (await client.offchainTime()) / 4n;
    const finishTime = await client.finishTime();
    const windowEnd = state.status === Status.Signature ? state.phaseEnd + finishTime : state.phaseEnd;
    return windowEnd - (finishTime * 3n) / 4n;
  };
  const finish = async (state: CeremonyState, committee: Committee, messages: Uint8Array[], signatures: Uint8Array[]): Promise<void> => {
    if (state.batchCount === 0 && !options.noWord) {
      const ranks = ranksOf(state.members);
      await gas('completeIdle', await client.completeIdle(env.watcher, epoch, await heartbeats(ranks, messages[0]!)));
    } else {
      // One transaction: the contract aggregates the key itself when it does not hold it yet.
      const { sortedRanks, hints } = (await keyStored(state)) ? { sortedRanks: [], hints: [] } : keyData(state);
      if (env.batchRecords && state.batchCount !== 0 && !options.noWord) {
        const records = await env.batchRecords(epoch, state, committee, signatures);
        const { word, signature } = await wordOf(state, options.falseRecords?.(records) ?? records);
        await gas('completeBatch', await client.completeBatch(env.watcher, epoch, word, signature, sortedRanks, hints));
      } else {
        // A batch's signatures wait where its committee could give its word. A heartbeat's wait for nothing.
        const opensAt = state.batchCount === 0 ? 0n : await finalOpensAt(state);
        if (opensAt > (await client.selection.chainTime())) await client.selection.warpTo(opensAt);
        await gas('submitFinal', await client.submitFinal(env.watcher, epoch, finalSignatureItems(messages, signatures), sortedRanks, hints));
      }
    }
    outcome.completed = true;
    outcome.outputKey = bytesToHex(committee.outputKey);
  };
  const warpPast = (deadline: bigint): Promise<void> => client.selection.warpTo(deadline + 1n);
  /**
   * Shows the transaction-set contract the committee's connector key, unless it holds it. The
   * contract works out a payout's or cancel's message from it when a partial signature is accused.
   */
  const ensureConnectorOf = async (state: CeremonyState): Promise<void> => {
    // Stage 2's transaction set takes what it needs in the accusation's context instead.
    if (state.batchCount === 0 || (await client.protocol()).stage === 2) return;
    await ensureConnector(client, env.watcher, (await client.committeeKey(epoch)).outputKeyX, txParams(env.config));
  };

  // -------------------- Off-chain attempt --------------------
  {
    const state = await client.stateOf(epoch);
    const { ranks, committee, members } = committeeOf(state);
    const seats = ranks.map((rank) => signers[rank]!);
    const messages = await messagesFor(env, epoch, state, committee);
    const slot = (s: RankedSigner, j: number): string => `epoch-${epoch}/offchain/${s.rank}/${j}`;
    const nonceTopic = `epoch-${epoch}/nonces`;
    const partialTopic = `epoch-${epoch}/partials`;
    const heartbeatTopic = `epoch-${epoch}/heartbeat`;
    const addressesSign = state.batchCount === 0 && !options.noWord;

    /** Puts a seat's post on the channel under its place's name, with the place's own signature of it. */
    const post = (seat: RankedSigner, topic: string, payload: Uint8Array): Promise<void> =>
      env.channel.post(seat.signer.signPost({ topic, sender: labelOf(seat), payload: bytesToHex(payload) }));
    /**
     * Each seat's first post under `topic` that carries its signature, the one every reader takes. A post
     * of another topic, or under a name that is no seat's, is passed over unchecked.
     */
    const seatPosts = async (topic: string): Promise<Map<string, Uint8Array>> =>
      firstBySender(await env.channel.read(topic), { topic, senders: seats.map(labelOf) });
    for (const seat of seats) {
      if (seat.commits('stallOffchain')) continue;
      if (addressesSign) {
        await post(seat, heartbeatTopic, await heartbeatSignature(seat.account, messages[0]!));
        continue;
      }
      const nonces = messages.map((_, j) => seat.signer.createNonce(slot(seat, j)));
      await post(seat, nonceTopic, concatBytes(...nonces));
    }
    const noncesBySender = await seatPosts(nonceTopic);
    const everyNonceIn = seats.every((seat) => noncesBySender.get(labelOf(seat))?.length === NONCE_SIZE * messages.length);

    if (addressesSign) {
      const bySender = await seatPosts(heartbeatTopic);
      const given = seats.map((seat) => bySender.get(labelOf(seat)) ?? new Uint8Array(0));
      const valid = await Promise.all(seats.map((seat, i) => isHeartbeatOf(seat.account.address, messages[0]!, given[i]!)));
      if (valid.every(Boolean)) {
        await gas('completeIdle', await client.completeIdle(env.watcher, epoch, given));
        outcome.completed = true;
        outcome.outputKey = bytesToHex(committee.outputKey);
        outcome.signedOffchain = true;
        outcome.committee = ranks;
        log(`Epoch ${epoch}: the ${seats.length} seats' miners signed the heartbeat; accepted`);
        return outcome;
      }
    }

    let signatures: Uint8Array[] | undefined;
    if (everyNonceIn) {
      // Nonces per message, in the order of committee.members.
      const publicNonces = messages.map((_, j) =>
        members.map((member) => noncesBySender.get(labelOf(member))!.subarray(j * NONCE_SIZE, (j + 1) * NONCE_SIZE)),
      );
      const aggNonces = publicNonces.map((list) => musig2.nonceAggregate(list));
      const signStarted = Date.now();
      for (const seat of seats) {
        const partials = await seat.signer.signMany(
          messages.map((msg, j) => ({ id: slot(seat, j), committee, msg, under: 'output' as const })),
          aggNonces,
          pool,
        );
        await post(seat, partialTopic, concatBytes(...partials));
      }
      log(`Epoch ${epoch}: the ${seats.length} seats made their partial signatures in ${(Date.now() - signStarted) / 1000} s, one seat after another`);
      const partialsBySender = await seatPosts(partialTopic);
      // Every seat checks every partial signature it reads before anything is combined. Here the
      // check runs once for all of them.
      const perMessage = messages.map((_, j) =>
        members.map((member) => partialsBySender.get(labelOf(member))?.subarray(j * PARTIAL_SIG_SIZE, (j + 1) * PARTIAL_SIG_SIZE)),
      );
      const checkStarted = Date.now();
      const verdicts = await pool.check(
        keysUnder(committee, 'output'),
        messages.map((msg, j) => ({ msg, publicNonces: publicNonces[j]!, partials: perMessage[j]! })),
      );
      log(`Epoch ${epoch}: checked every partial signature off-chain in ${(Date.now() - checkStarted) / 1000} s`);
      if (verdicts.every((row) => row.every(Boolean))) {
        signatures = await pool.combine(
          keysUnder(committee, 'output'),
          messages.map((msg, j) => ({ msg, aggNonce: aggNonces[j]!, partials: perMessage[j] as Uint8Array[] })),
        );
      }
    }

    if (signatures) {
      await finish(state, committee, messages, signatures);
      outcome.signedOffchain = true;
      outcome.committee = ranks;
      log(`Epoch ${epoch}: the ${seats.length} seats signed ${messages.length} message(s) off-chain; accepted`);
      return outcome;
    }
    // Nobody is blamed for a stall. Off-chain nonces are thrown away and never used on-chain.
    for (const seat of seats) seat.signer.discardNonces(`epoch-${epoch}/offchain/`);
    log(`Epoch ${epoch}: the off-chain attempt did not complete; the on-chain round takes over at the deadline`);
    await warpPast(state.phaseEnd);
  }

  // -------------------- On-chain rounds --------------------
  const slotOf = (s: RankedSigner, j: number): string => `epoch-${epoch}/onchain/${s.rank}/${s.nonceSets}/${j}`;
  /** Each signer's latest nonce post, by rank. */
  const latestNonces = async (): Promise<Map<number, Post>> => new Map((await client.noncePosts(epoch)).map((p) => [p.rank, p]));
  /** Where a round at `state` stands, for its posts' checks. */
  const standingOf = (state: CeremonyState): CheckedIn =>
    state.status === Status.Nonce ? 'nonce phase' : state.status === Status.Signature ? 'signature phase' : 'finish window';
  /** Whether anyone checks the signers' posts while the round stands at `state`. */
  const checks = (state: CeremonyState): boolean =>
    !options.nobodyFinishes && CHECKED_IN.indexOf(standingOf(state)) >= CHECKED_IN.indexOf(options.checkedFrom ?? 'nonce phase');
  /**
   * Anyone can check a posted nonce. Each one that still counts and is not valid is proven
   * to the contract, which removes its signer. Returns the ranks removed.
   */
  const accuseBadNonces = async (): Promise<number[]> => {
    const accused: number[] = [];
    for (const [rank, post] of await latestNonces()) {
      // Read for each: an accusation of a member in the finish window starts the next round.
      const now = await client.stateOf(epoch);
      const bit = 1n << BigInt(rank);
      if ((now.nonces & bit) === 0n || (now.removed & bit) !== 0n) continue;
      const index = splitItems(post.data, NONCE_SIZE).findIndex((nonce) => !isValidNonce(nonce));
      if (index < 0) continue;
      await gas('accusation', await client.accuseNonce(env.watcher, epoch, nonceAccusation(rank, index, post, client.prover)));
      outcome.accused.push({ rank, fault: 'invalid nonce', when: standingOf(now), gas: outcome.gas.accusation.at(-1)! });
      accused.push(rank);
      log(`Epoch ${epoch} round ${now.round}: rank ${rank} posted an invalid nonce; the contract checked it in the ${standingOf(now)} and removed the signer`);
    }
    return accused;
  };

  /** A round's committee, the messages it signs, and what its members posted for them. */
  type Round = {
    state: CeremonyState;
    ranks: number[];
    committee: Committee;
    /** The signers behind `committee.members`, in their order. */
    members: RankedSigner[];
    messages: Uint8Array[];
    posted: Map<number, Post>;
    /** Each message's nonces, in the order of committee.members, and their aggregate. */
    publicNonces: Uint8Array[][];
    aggNonces: (Uint8Array | undefined)[];
    /** The messages nobody can sign, because a member's nonce for them is not a valid point, and the others. */
    unsignable: number[];
    signable: number[];
  };
  const roundOf = async (state: CeremonyState): Promise<Round> => {
    const { ranks, committee, members } = committeeOf(state);
    const messages = await messagesFor(env, epoch, state, committee);
    const posted = await latestNonces();
    const publicNonces = messages.map((_, j) => members.map(({ rank }) => posted.get(rank)!.data.subarray(j * NONCE_SIZE, (j + 1) * NONCE_SIZE)));
    const aggNonces = publicNonces.map((list) => (list.every(isValidNonce) ? musig2.nonceAggregate(list) : undefined));
    const unsignable = aggNonces.flatMap((agg, j) => (agg === undefined ? [j] : []));
    const signable = aggNonces.flatMap((agg, j) => (agg === undefined ? [] : [j]));
    return { state, ranks, committee, members, messages, posted, publicNonces, aggNonces, unsignable, signable };
  };
  /** A round's partial-signature posts, by rank. */
  const partialPostsOf = async (state: CeremonyState): Promise<Map<number, Post>> =>
    new Map((await client.partialPosts(epoch)).filter((p) => p.round === state.round).map((p) => [p.rank, p]));
  /** One member's partial signature for message `j` of a round, if it posted any. */
  const partialOf = (partials: Map<number, Post>, member: RankedSigner, j: number): Uint8Array | undefined =>
    partials.get(member.rank)?.data.subarray(j * PARTIAL_SIG_SIZE, (j + 1) * PARTIAL_SIG_SIZE);

  /**
   * Checks every nonce and partial signature posted in a round, and proves each bad one to the
   * contract. In the finish window a member proven at fault starts the next round, so nobody else is
   * accused after one. Returns whether a member was removed.
   */
  const judge = async (round: Round, partials: Map<number, Post>): Promise<boolean> => {
    const { state, ranks, committee, members, messages, posted, publicNonces, signable } = round;
    const when = standingOf(state);
    const checkStarted = Date.now();
    // A bad nonce that got past the nonce phase is still on record and can be accused now.
    const removed = (await accuseBadNonces()).filter((rank) => ranks.includes(rank));
    if (when === 'finish window' && removed.length > 0) return true;
    // Nobody's partial signature for an unsignable message can be judged.
    const verdicts = await pool.check(
      keysUnder(committee, 'output'),
      signable.map((j) => ({ msg: messages[j]!, publicNonces: publicNonces[j]!, partials: members.map((member) => partialOf(partials, member, j)) })),
    );
    for (const s of ranks.map((rank) => signers[rank]!)) {
      const post = partials.get(s.rank);
      if (!post || removed.includes(s.rank)) continue;
      const memberIndex = members.indexOf(s);
      const bad = verdicts.findIndex((row) => !row[memberIndex]);
      if (bad < 0) continue;
      const j = signable[bad]!;
      await ensureKey(state);
      await ensureConnectorOf(state);
      const perRequest = (await client.protocol()).signaturesPerRequest;
      const accusation = partialAccusation(state, ranks, posted, s.rank, j, post, await client.requests(), perRequest, client.prover);
      if (env.accusationContext) accusation.context = await env.accusationContext(state, committee, j);
      await gas('accusation', await client.accusePartialSignature(env.watcher, epoch, accusation));
      outcome.accused.push({ rank: s.rank, fault: 'invalid partial signature', when, gas: outcome.gas.accusation.at(-1)! });
      log(`Epoch ${epoch} round ${state.round}: rank ${s.rank} posted a bad partial signature; the contract checked it in the ${when} and removed the signer`);
      removed.push(s.rank);
      if (when === 'finish window') break;
    }
    log(`Epoch ${epoch} round ${state.round}: checked every posted nonce and partial signature in ${(Date.now() - checkStarted) / 1000} s`);
    return removed.length > 0;
  };

  for (;;) {
    const state = await client.stateOf(epoch);
    outcome.round = state.round;
    if (state.status === Status.Complete || state.status === Status.Failed) break;
    const count = await client.messageCount(epoch);

    if (state.status === Status.Nonce) {
      const nonceStarted = Date.now();
      for (const rank of ranksOf(state.members & ~state.removed & ~state.nonces)) {
        const s = signers[rank]!;
        if (s.commits('missNonce')) {
          log(`Epoch ${epoch} round ${state.round}: rank ${rank} posts no nonces`);
          continue;
        }
        s.nonceSets++;
        const nonces = concatBytes(...Array.from({ length: count }, (_, j) => s.signer.createNonce(slotOf(s, j))));
        if (s.commits('invalidNonce')) {
          // x = 5 for the second point of the first nonce: no curve point has it.
          nonces.fill(0, 34, 66);
          nonces[65] = 5;
        }
        await gas('noncePost', await client.postNonces(s.account, epoch, state.round, rank, nonces));
      }
      log(`Epoch ${epoch} round ${state.round}: the signers made and posted their nonces in ${(Date.now() - nonceStarted) / 1000} s, one after another`);
      if (checks(state)) await accuseBadNonces();
      await warpPast(state.phaseEnd);
      continue;
    }

    const round = await roundOf(state);
    const { ranks, committee, members, messages, aggNonces, unsignable, signable } = round;

    const late: { signer: RankedSigner; partials: Uint8Array }[] = [];
    if (state.status === Status.Signature) {
      const signStarted = Date.now();
      for (const s of ranks.map((rank) => signers[rank]!)) {
        if (((state.signed >> BigInt(s.rank)) & 1n) === 1n) continue;
        if (s.commits('withholdSignature')) {
          log(`Epoch ${epoch} round ${state.round}: rank ${s.rank} withholds its partial signatures`);
          continue;
        }
        // A blank stands in for a message nobody can sign. The contract cannot hold it against
        // the member: it refuses to judge a partial signature while a nonce for its message is invalid.
        const made = await s.signer.signMany(
          signable.map((j) => ({ id: slotOf(s, j), committee, msg: messages[j]!, under: 'output' as const })),
          signable.map((j) => aggNonces[j]!),
          pool,
        );
        const each: Uint8Array[] = messages.map(() => new Uint8Array(PARTIAL_SIG_SIZE));
        signable.forEach((j, k) => (each[j] = made[k]!));
        const partials = concatBytes(...each);
        // The nonce made for an unsignable message is wiped, so it can never sign anything.
        s.signer.discardNonces(`epoch-${epoch}/onchain/${s.rank}/${s.nonceSets}/`);
        if (s.commits('badSignature')) partials[partials.length - 1]! ^= 1;
        if (s.commits('lateSignature')) {
          late.push({ signer: s, partials });
          continue;
        }
        await gas('partialPost', await client.postPartialSignatures(s.account, epoch, state.round, s.rank, partials));
      }
      log(`Epoch ${epoch} round ${state.round}: the committee made and posted its partial signatures in ${(Date.now() - signStarted) / 1000} s, one member after another`);
    }

    if (unsignable.length > 0 && state.status === Status.Signature) {
      log(`Epoch ${epoch} round ${state.round}: a nonce for message ${unsignable.join(', ')} is not valid, so members post a blank for it`);
    }
    // Everyone checks every partial signature that was posted, before anything is combined. A bad one
    // is proven to the contract.
    const partials = await partialPostsOf(state);
    const checked = checks(state);
    const accusedSomeone = checked && (await judge(round, partials));

    if (checked && !accusedSomeone && unsignable.length === 0 && members.every((s) => partials.has(s.rank))) {
      const signatures = await pool.combine(
        keysUnder(committee, 'output'),
        messages.map((msg, j) => ({ msg, aggNonce: aggNonces[j]!, partials: members.map((member) => partialOf(partials, member, j)!) })),
      );
      await finish(state, committee, messages, signatures);
      outcome.committee = ranks;
      log(`Epoch ${epoch}: completed on-chain in round ${state.round} with committee ranks ${ranks.join(', ')}`);
      break;
    }

    // A member proven at fault in the finish window has ended it, and no deadline is waited for.
    if (state.status === Status.Finish && accusedSomeone) {
      const now = await client.stateOf(epoch);
      if (now.round === state.round && now.status === Status.Finish) throw new Error(`Epoch ${epoch}'s finish window went on after an accusation that held`);
      continue;
    }
    await warpPast(state.phaseEnd);
    for (const { signer, partials: posted } of late) {
      let accepted = true;
      try {
        await client.postPartialSignatures(signer.account, epoch, state.round, signer.rank, posted);
      } catch {
        accepted = false;
      }
      if (accepted) throw new Error(`The contract accepted rank ${signer.rank}'s partial signatures after the deadline`);
      outcome.refusedLate.push(signer.rank);
      log(`Epoch ${epoch} round ${state.round}: rank ${signer.rank} posted after the deadline and was refused`);
    }
  }

  const final = await client.stateOf(epoch);
  outcome.round = final.round;
  outcome.removed = ranksOf(final.removed);
  outcome.called = ranksOf(final.called);
  if (final.status === Status.Failed) log(`Epoch ${epoch}: the ceremony failed in round ${final.round}`);
  return outcome;
}
