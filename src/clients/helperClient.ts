// The helper process (SPEC.md section 7.1): it sends the calls anyone may send and only one
// party needs to. It opens each epoch once mining for it has closed, stores the seed of each
// draw from its seed block's header, and the seed of the epoch being mined where nobody has, completes
// each epoch, accuses a nonce or a partial signature that fails its check, and claims the rewards of a
// completed epoch for the addresses that earned them. After a stage 2 epoch it checks the records the
// committee gave its word for, and stops a deposit whose record is wrong (secondCheck.ts).
//
// An epoch completes on its committee's word where it can (SPEC.md section 8, settled): on the
// heartbeat signatures of the members' miners when it has no deposits, and in stage 2 on one signature
// by the whole committee over the batch's records, under the committee's internal key. A committee that
// has signed every message but whose word does not come completes the epoch all the same, shortly before
// its time is up: the contract is then shown every final signature, and checks them itself.
//
// The word goes in a transaction that carries the batch's blob, and whoever fills the blob space of every
// block with dearer transactions keeps out one that never raises its fee. So it is priced again while it
// waits, up to a cap for one post (the ladder in src/evm.ts), until the head start the contract gives it
// ends. A node takes no other call from an account with such a transaction waiting. So while the node
// holds a transaction of the helper's own account, its other calls go from a second account, where the
// helper has one that can pay: the final signatures among them, once the word's time is up.
//
// Each step of a turn stands alone: one that fails is logged, and the steps after it are still taken.
// Within a step, what needs the relay stands alone too, so a relay that cannot be read holds up no call
// that needs nothing from it. The ceremony is read at one block a turn (`heldNoncePosts` in
// ceremonyParts.ts says why).
//
// It holds no signing key. Everything it posts is built from public data: the epoch's places,
// the requests and the signers' posts on the chain, block headers, and the seats' messages on
// the relay. A message on the relay counts only with the signature of the place it is posted for. It
// checks every partial signature before it combines any, and the contract checks the result.
import * as musig2 from '@scure/btc-signer/musig2.js';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { encodeFunctionData, type Abi, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { batchMessage, batchWord, type BatchWord } from '../batchRecords.ts';
import { BatchSource } from '../batchSource.ts';
import { bytesToHex, hexToBytes } from '../bytes.ts';
import { blockHeaderRlp } from '../blockHeader.ts';
import { ranksOf, Status, type CeremonyClient, type CeremonyState, type EpochPosts, type Post } from '../ceremonyClient.ts';
import {
  committeeOf,
  firstBySender,
  heartbeatTopic,
  heldNoncePosts,
  isHeartbeatOf,
  isValidNonce,
  isValidPartial,
  keyDataOf,
  nonceAccusation,
  noncesByMessage,
  offchainNonceTopic,
  offchainPartialTopic,
  partialAccusation,
  placeLabel,
  wordNonceTopic,
  wordPartialTopic,
  type RankedCommittee,
} from '../ceremonyParts.ts';
import { gasLimitFor, loadArtifact, NotSentError, RevertedCallError, type Repricing, type SendOptions } from '../evm.ts';
import { finalSignatureItem, finalSignatureItems, NONCE_SIZE, PARTIAL_SIG_SIZE } from '../hints.ts';
import { splitItems } from '../merkle.ts';
import { MusigPool } from '../musigPool.ts';
import { keysUnder } from '../musigWork.ts';
import { PortalClient } from '../portalClient.ts';
import { isSignedPost, type Channel, type ChannelMessage } from '../relay.ts';
import { heartbeatMessage } from '../requests.ts';
import { checkEpoch, stopWrong } from '../secondCheck.ts';
import { entryArg, provableBlocks, type DrawnPlace } from '../selection.ts';
import { readStage2 } from '../stage2Chain.ts';
import { reason, type ClientLog } from './common.ts';
import { DEFAULT_EPOCH_TIP_BUDGET, DEFAULT_POST_TIP_CAP, DEFAULT_POST_WAIT_MS } from './signerClient.ts';

export type HelperClientOptions = {
  ceremony: CeremonyClient;
  /** The account the helper's calls are sent from, the committee's word among them. Stage 1 pays nothing for those calls. */
  account: HDAccount;
  /**
   * An account that sends the helper's calls while the node holds a call of `account`'s that carries a
   * blob, the committee's word for a batch: a node takes no other call from an account with one waiting. It
   * must be an account no other client sends from, with ETH for the calls. Without it, or while it cannot
   * pay for a call, a turn that sends the word waits for it to land or be given up, and nothing else is
   * sent while the node holds it.
   */
  secondAccount?: HDAccount;
  channel: Channel;
  network: BTC_NETWORK;
  /** How often the helper looks at the chain, in milliseconds. A failed call waits a multiple of it. */
  pollMs: number;
  log: ClientLog;
  /** The threads the helper's checks and final signatures run on. Without it, the process's own pool. */
  pool?: MusigPool;
  /**
   * The most one call with the committee's word pays its block's builder in tips, in wei (`Repricing.cap`).
   * What the chain burns for it comes on top. Unset means `DEFAULT_POST_TIP_CAP`.
   */
  postTipCap?: bigint;
  /**
   * The most the helper's calls with the committee's word of one epoch take in tips together, in wei: what
   * those in blocks paid, and the caps of those still waiting. A call the budget has no whole cap left
   * for is sent once, at the node's prices, and never priced again. Unset means `DEFAULT_EPOCH_TIP_BUDGET`.
   */
  epochTipBudget?: bigint;
  /** How long before its deadline a call with the committee's word offers its cap, in seconds (`Repricing.capLeadSeconds`). Unset means the send layer's own. */
  capLeadSeconds?: bigint;
  /**
   * How long after its deadline a call with the committee's word is still waited for, in milliseconds.
   * The helper's own account sends nothing else meanwhile. Unset means `DEFAULT_POST_WAIT_MS`.
   */
  postWaitMs?: number;
  /**
   * How many blocks the helper leaves the seed of the epoch being mined to the miners, whose first claim
   * stores it: it stores the seed once its block is this old. Unset means `DEFAULT_HELPER_SEED_WAIT_BLOCKS`.
   */
  seedWaitBlocks?: bigint;
  /**
   * The most bytes of call data the final signatures are sent in with the committee's keys beside them.
   * Where the two together would be more, the committee's key is stored first in a call of its own, and
   * the final signatures go alone. Unset means `DEFAULT_FINAL_CALL_BYTES`.
   */
  finalCallBytes?: number;
};

/** How many blocks the helper leaves the seed of the epoch being mined to the miners where it is not told. */
export const DEFAULT_HELPER_SEED_WAIT_BLOCKS = 20n;
/**
 * The most bytes of call data the final signatures are sent in with the committee's keys where the helper
 * is not told: a little under the most a node passes on in one transaction, which leaves room for the
 * rest of the transaction.
 */
export const DEFAULT_FINAL_CALL_BYTES = 125_000;

/** A failed call is tried again after this many turns, doubling each time up to the cap. */
const RETRY_TURNS = 4;
const RETRY_CAP_MS = 60_000;

/** The least gas any transaction takes. */
const TRANSACTION_GAS = 21_000n;

/**
 * The most posts under one place's name and one topic the helper looks at, oldest first, each at the cost
 * of a check of its signature. A place posts its heartbeat, and its part of a round's word, once, and once
 * more each time its client starts over.
 */
const POSTS_CHECKED = 4;

/** The block a turn reads the ceremony at: its number and its time. */
type Pinned = { number: bigint; timestamp: bigint };

/** What `aggregateKey` and the calls that complete an epoch take besides the committee: none where the contract holds its key. */
type KeyData = { sortedRanks: number[]; hints: bigint[] };

export class HelperClient {
  readonly #options: HelperClientOptions;
  readonly #batches: BatchSource;
  readonly #pool: MusigPool;
  readonly #postTipCap: bigint;
  readonly #epochTipBudget: bigint;
  readonly #postWaitMs: number;
  readonly #seedWaitBlocks: bigint;
  readonly #finalCallBytes: number;
  /** Calls that went through, and when a failed one may be tried again. */
  readonly #done = new Set<string>();
  readonly #retry = new Map<string, { failures: number; notBefore: number }>();
  /** The calls of `account`'s that carry a blob and have not ended, by key. While there is one, `account` sends nothing else. */
  readonly #blobCalls = new Set<string>();
  /**
   * Whether the node held a transaction of `account`'s outside a block when it was last asked, whatever
   * this process knows of it: `account` then sends nothing that carries no blob (`#readOwnAccount`).
   */
  #ownHeld = false;
  /** Whether the second account could pay for a call when its balance was last read (`#readSecondAccount`). */
  #secondCanPay = true;
  /** What `account`'s calls with a blob have taken of each epoch's budget for tips, in wei, by epoch. */
  readonly #tipsTaken = new Map<bigint, bigint>();
  /** The places of the epoch being served, and of one that failed before it: their draws'. */
  readonly #places = new Map<bigint, DrawnPlace[]>();
  /** The first invalid item of a post, or -1, so a post is checked once. */
  readonly #checked = new Map<string, number>();
  /**
   * The blobs of the nonce posts the contract was seen to hold, by round and rank, for the epoch being
   * served. Nobody can post a nonce in a signature phase or a finish window, so a post the contract held
   * in one stays the one it holds for the rest of that round.
   */
  readonly #heldPosts = new Map<string, string>();
  #heldEpoch = 0n;
  /** The final signatures of a round, and the word they make, for the epoch being served: each is worked out once. */
  readonly #combined = new Map<string, Promise<Uint8Array[]>>();
  readonly #words = new Map<string, Promise<BatchWord>>();
  /** Epochs whose records need no more checking: they were right, or each wrong one is stopped. */
  readonly #recordsChecked = new Set<bigint>();
  /**
   * Epochs seen final while their records could still be checked, and not checked yet: when each may be
   * tried again, and what kept the last try from checking them.
   */
  readonly #unchecked = new Map<bigint, { failures: number; notBefore: number; reason: string }>();
  #portal: Promise<PortalClient> | undefined;
  /** How many blocks back the contracts read a block's hash (`provableBlocks`). */
  #reach: Promise<bigint> | undefined;
  /** The epoch whose seed block this helper moved, whose seed it then stores without waiting again. */
  #movedSeedOf: bigint | undefined;
  #ceremonyAbi: Abi | undefined;

  constructor(options: HelperClientOptions) {
    this.#options = options;
    this.#batches = new BatchSource(options.ceremony, options.network);
    this.#pool = options.pool ?? MusigPool.shared();
    this.#postTipCap = options.postTipCap ?? DEFAULT_POST_TIP_CAP;
    this.#epochTipBudget = options.epochTipBudget ?? DEFAULT_EPOCH_TIP_BUDGET;
    this.#postWaitMs = options.postWaitMs ?? DEFAULT_POST_WAIT_MS;
    this.#seedWaitBlocks = options.seedWaitBlocks ?? DEFAULT_HELPER_SEED_WAIT_BLOCKS;
    this.#finalCallBytes = options.finalCallBytes ?? DEFAULT_FINAL_CALL_BYTES;
    if (!options.secondAccount) {
      options.log('no second account', { effect: "a turn that sends the committee's word for a batch waits for it to land, and sends nothing else meanwhile" });
    }
  }

  /**
   * One turn. Each step stands alone: one that fails is logged and costs the others nothing, and so does
   * a read that fails before them. So the opening is tried on every turn, whatever the steps before it
   * met, and the contract refuses it while it is not due. It comes before the second check, whose reads
   * of a beacon node can take a while.
   */
  async tick(): Promise<void> {
    const { ceremony } = this.#options;
    // Which account sends what in this turn follows from what the node holds of each.
    await this.#step('own account', () => this.#readOwnAccount());
    await this.#step('second account', () => this.#readSecondAccount());
    // Mining counts as started where the read fails: the steps below read what they need themselves.
    if (!(await this.#guarded('start', () => ceremony.started(), true))) {
      await this.#send('start', 'mining started', {}, (from) => ceremony.start(from));
      return;
    }
    const epoch = await this.#guarded<bigint | undefined>('ceremony epoch', () => ceremony.ceremonyEpoch(), undefined);
    if (epoch !== undefined && epoch !== 0n) {
      const at = await this.#guarded<Pinned | undefined>('latest block', () => ceremony.evm.publicClient.getBlock(), undefined);
      if (at) {
        await this.#step('serving', () => this.#serve(epoch, at));
        // The epoch before can have failed shortly before this one opened.
        if (epoch > 1n) await this.#step('late accusations', async () => this.#accuseLate(epoch - 1n, await ceremony.stateOf(epoch - 1n, at.number), at));
      }
    }
    await this.#step('mining seed', () => this.#seedMining());
    await this.#step('opening', () => this.#openNextEpoch());
    if (epoch !== undefined) await this.#step('second check', () => this.#checkRecords(epoch));
  }

  /** Takes one step of a turn. One that throws is logged, and the turn goes on. */
  async #step(name: string, work: () => Promise<void>): Promise<void> {
    return this.#guarded(name, work, undefined);
  }

  /** Does one part of a turn that stands alone: one that throws is logged and gives `otherwise`, and the turn goes on. */
  async #guarded<T>(name: string, work: () => Promise<T>, otherwise: T): Promise<T> {
    try {
      return await work();
    } catch (err) {
      this.#options.log(`${name} failed`, { reason: reason(err) });
      return otherwise;
    }
  }

  // -------------------- the epoch being signed --------------------

  /** Does what is due in the epoch being signed, as its ceremony stood at block `at`. */
  async #serve(epoch: bigint, at: Pinned): Promise<void> {
    const { ceremony } = this.#options;
    const state = await ceremony.stateOf(epoch, at.number);
    if (state.status === Status.Complete) {
      // Every place of the epoch's draw, which may hold fewer than the seats and standbys.
      const ranks = Array.from({ length: (await ceremony.signersOf(epoch)).length }, (_, rank) => rank);
      await this.#send(`claim/${epoch}`, 'rewards claimed', { epoch }, (from) => ceremony.claimRewards(from, epoch, ranks));
      return;
    }
    if (state.status === Status.Failed) return this.#accuseLate(epoch, state, at);
    if (state.status === Status.Offchain) return this.#finishOffchain(epoch, state, at.timestamp);
    if (state.status !== Status.Nonce && state.status !== Status.Signature && state.status !== Status.Finish) return;

    const posts = await ceremony.posts(epoch);
    await this.#accuseBadNonces(epoch, state, posts.nonces, at.number);
    if (state.status === Status.Nonce) return;
    // A relay that cannot be read leaves an epoch with no deposits to its committee's final signature.
    if (state.batchCount === 0 && !state.roundVoid && (await this.#guarded('heartbeats', () => this.#completeIdle(epoch, state), false))) return;
    await this.#judgeRound(epoch, state, posts, at);
  }

  /**
   * Proves what the signers of a failed epoch's last round posted wrong, for as long as the contract
   * takes it: the length of a finish window after the epoch failed. Nothing brings the epoch back,
   * but a signer proven at fault loses its credit, as one accused in time does.
   */
  async #accuseLate(epoch: bigint, state: CeremonyState, at: Pinned): Promise<void> {
    const { ceremony } = this.#options;
    if (state.status !== Status.Failed || (state.nonces | state.signed) === 0n) return;
    // The accusation would land in a block after `at`, whose time is later.
    if (at.timestamp >= state.phaseEnd + (await ceremony.finishTime())) return;
    const posts = await ceremony.posts(epoch);
    await this.#accuseBadNonces(epoch, state, posts.nonces, at.number);
    if (state.signed !== 0n) await this.#judgeRound(epoch, state, posts, at);
  }

  async #placesOf(epoch: bigint): Promise<DrawnPlace[]> {
    let places = this.#places.get(epoch);
    if (!places) {
      places = await this.#options.ceremony.selection.openedPlaces(epoch);
      for (const kept of this.#places.keys()) if (kept + 1n < epoch) this.#places.delete(kept);
      this.#places.set(epoch, places);
    }
    return places;
  }

  async #messagesFor(epoch: bigint, state: CeremonyState, ranked: RankedCommittee): Promise<Uint8Array[]> {
    return this.#batches.messages(epoch, state, ranked.committee);
  }

  /**
   * Completes an epoch with no deposits on the heartbeat signatures of its committee's miners, once
   * every one is on the relay. Returns whether they are.
   */
  async #completeIdle(epoch: bigint, state: CeremonyState): Promise<boolean> {
    const { ceremony, channel } = this.#options;
    const protocol = await ceremony.protocol();
    const places = await this.#placesOf(epoch);
    const message = heartbeatMessage(protocol.chainId, protocol.ceremony, epoch);
    const topic = heartbeatTopic(protocol, epoch);
    const posted = await channel.read(topic);
    const ranks = ranksOf(state.members);
    const signatures: Uint8Array[] = [];
    for (const rank of ranks) {
      const place = places[rank];
      if (!place) return false;
      // What a place posted is looked at until one is its miner's signature.
      const given = signedPayloads(posted, topic, placeLabel(rank, place.key));
      const own = await Promise.all(given.map((signature) => isHeartbeatOf(place.miner, message, signature)));
      const signature = given[own.indexOf(true)];
      if (!signature) return false;
      signatures.push(signature);
    }
    await this.#send(`final/${epoch}/${state.round}`, 'epoch completed on its heartbeat', { epoch, round: state.round, committee: ranks }, (from) =>
      ceremony.completeIdle(from, epoch, signatures),
    );
    return true;
  }

  /**
   * Combines the seats' off-chain partial signatures, once every one is on the relay and passes its check.
   * @param now The time of the block the state was read at
   */
  async #finishOffchain(epoch: bigint, state: CeremonyState, now: bigint): Promise<void> {
    const { ceremony, channel, log } = this.#options;
    const key = `final/${epoch}/0`;
    // Each seat's first message is the one that counts, so a verdict on them does not change.
    if (this.#done.has(key) || this.#checked.has(key)) return;
    if (state.batchCount === 0) {
      await this.#completeIdle(epoch, state);
      return;
    }
    const protocol = await ceremony.protocol();
    // A seat's nonce for the committee's word comes after those for the batch's messages.
    const givesWord = await this.#batches.givesWord(state);
    const ranked = committeeOf(await this.#placesOf(epoch), state.members);
    const messages = await this.#messagesFor(epoch, state, ranked);

    // Only the seats' names are read, under the topic asked for.
    const seats = ranked.ranks.map((rank, i) => placeLabel(rank, ranked.keys[i]!));
    const nonceTopic = offchainNonceTopic(protocol, epoch);
    const partialTopic = offchainPartialTopic(protocol, epoch);
    const nonces = firstBySender(await channel.read(nonceTopic), { topic: nonceTopic, senders: seats });
    const partials = firstBySender(await channel.read(partialTopic), { topic: partialTopic, senders: seats });
    const noncesBySeat = new Map<number, Uint8Array>();
    const partialsBySeat = new Map<number, Uint8Array>();
    for (const [i, rank] of ranked.ranks.entries()) {
      const seatNonces = nonces.get(seats[i]!);
      const seatPartials = partials.get(seats[i]!);
      if (seatNonces?.length !== NONCE_SIZE * (messages.length + (givesWord ? 1 : 0)) || seatPartials?.length !== PARTIAL_SIG_SIZE * messages.length) return;
      noncesBySeat.set(rank, seatNonces);
      partialsBySeat.set(rank, seatPartials);
    }
    const { publicNonces, aggNonces } = noncesByMessage(ranked, noncesBySeat, messages.length);
    // Once the seats' partial signatures were combined, every one of them has passed.
    const firstBad = this.#combined.has(`${epoch}/0`)
      ? new Map<number, number>()
      : await this.#firstBadPartials(ranked, messages, publicNonces, aggNonces, partialsBySeat);
    const badRank = ranked.ranks.find((rank) => (firstBad.get(rank) ?? -1) >= 0);
    const bad = badRank === undefined ? undefined : { rank: badRank, index: firstBad.get(badRank)! };
    if (bad || aggNonces.some((aggNonce) => aggNonce === undefined)) {
      // Nobody is blamed off-chain. The on-chain round takes over at the deadline.
      log('off-chain signatures unusable', { epoch, rank: bad?.rank });
      this.#checked.set(key, bad?.index ?? 0);
      return;
    }
    const wordNonces = new Map([...noncesBySeat].map(([rank, nonces]) => [rank, nonces.subarray(NONCE_SIZE * messages.length)]));
    await this.#complete(epoch, state, ranked, messages, aggNonces as Uint8Array[], partialsBySeat, givesWord ? wordNonces : undefined, now);
  }

  /**
   * Proves to the contract every posted nonce that still counts and is not two curve points. A post is
   * accused only where it is the one the contract held at `block`, the block the state was read at: the
   * accusation opens the blob the contract holds, and the event log can be behind that block or ahead of it.
   */
  async #accuseBadNonces(epoch: bigint, state: CeremonyState, logged: Post[], block: bigint): Promise<void> {
    const { ceremony } = this.#options;
    for (const [rank, latest] of latestByRank(logged)) {
      const bit = 1n << BigInt(rank);
      if ((state.nonces & bit) === 0n || (state.removed & bit) !== 0n) continue;
      // Posts are good but for a rare one, which alone is worth asking the contract about.
      if (this.#firstBadNonce(epoch, latest) < 0) continue;
      const post = (await heldNoncePosts(ceremony, epoch, logged, [rank], block))?.get(rank);
      if (!post) continue;
      const index = this.#firstBadNonce(epoch, post);
      if (index < 0) continue;
      await this.#send(`accuse/nonce/${epoch}/${post.round}/${rank}`, 'invalid nonce accused', { epoch, round: state.round, rank, index }, (from) =>
        ceremony.accuseNonce(from, epoch, nonceAccusation(rank, index, post, ceremony.prover)),
      );
    }
  }

  /** The first of a nonce post's items that is not two curve points, or -1. Each post is checked once. */
  #firstBadNonce(epoch: bigint, post: Post): number {
    const key = `nonce/${epoch}/${post.round}/${post.rank}`;
    let index = this.#checked.get(key);
    if (index === undefined) {
      index = splitItems(post.data, NONCE_SIZE).findIndex((nonce) => !isValidNonce(nonce));
      this.#checked.set(key, index);
    }
    return index;
  }

  /**
   * Checks every partial signature posted in the round. A bad one is proven to the contract.
   * When every member's are in and pass, and the epoch has not failed, the epoch is completed.
   * @param logged The epoch's posts, from one read of the event log
   * @param at The block the state was read at
   */
  async #judgeRound(epoch: bigint, state: CeremonyState, logged: EpochPosts, at: Pinned): Promise<void> {
    const { ceremony, channel } = this.#options;
    const ranked = committeeOf(await this.#placesOf(epoch), state.members);
    const partialPosts = new Map(logged.partials.filter((post) => post.round === state.round).map((post) => [post.rank, post]));
    // A verdict, and an accusation, worked out from a member's older nonce post would be wrong, so each
    // member's must be the one the contract holds.
    const posts =
      state.status === Status.Failed
        ? lastNoncePosts(state, ranked, logged.nonces, partialPosts)
        : await this.#postsHeld(epoch, state.round, logged.nonces, ranked.ranks, at.number);
    if (!posts) return;
    const messages = await this.#messagesFor(epoch, state, ranked);
    const nonceData = new Map([...posts].map(([rank, post]) => [rank, post.data]));
    const { publicNonces, aggNonces } = noncesByMessage(ranked, nonceData, messages.length);
    const partials = new Map([...partialPosts].map(([rank, post]) => [rank, post.data]));

    const judged = (rank: number): boolean => partials.has(rank) && (state.removed & (1n << BigInt(rank))) === 0n;
    const keyOf = (rank: number): string => `partial/${epoch}/${state.round}/${rank}`;
    const unchecked = new Map(ranked.ranks.filter((rank) => judged(rank) && !this.#checked.has(keyOf(rank))).map((rank) => [rank, partials.get(rank)!]));
    if (unchecked.size > 0) {
      const firstBad = await this.#firstBadPartials(ranked, messages, publicNonces, aggNonces, unchecked);
      for (const [rank, index] of firstBad) this.#checked.set(keyOf(rank), index);
    }

    let accused = false;
    for (const rank of ranked.ranks) {
      if (!judged(rank)) continue;
      const key = keyOf(rank);
      const index = this.#checked.get(key)!;
      if (index < 0) continue;
      accused = true;
      // The contract checks a partial signature against the committee's key, which has to be stored first.
      if ((await ceremony.committeeKey(epoch)).members !== state.members) {
        const { sortedRanks, hints } = keyDataOf(ranked);
        await this.#send(`key/${epoch}/${state.members}`, 'committee key aggregated', { epoch }, (from) => ceremony.aggregateKey(from, epoch, sortedRanks, hints));
      }
      // Its openings take a second or more to make, so an accusation that has gone through is not made again.
      if (this.#done.has(`accuse/${key}`)) continue;
      const post = partialPosts.get(rank)!;
      const queued = await ceremony.requests();
      const perRequest = (await ceremony.protocol()).signaturesPerRequest;
      const context = await this.#batches.accusationContext(state, ranked.committee, index);
      await this.#send(`accuse/${key}`, 'invalid partial signature accused', { epoch, round: state.round, rank, index }, (from) =>
        ceremony.accusePartialSignature(from, epoch, { ...partialAccusation(state, ranked.ranks, posts, rank, index, post, queued, perRequest, ceremony.prover), context }),
      );
    }

    if (accused || state.roundVoid || state.status === Status.Failed) return;
    if (aggNonces.some((aggNonce) => aggNonce === undefined)) return;
    if (!ranked.ranks.every((rank) => partials.has(rank))) return;
    let wordNonces: Map<number, Uint8Array> | undefined;
    if (await this.#batches.givesWord(state)) {
      const names = ranked.ranks.map((rank, i) => placeLabel(rank, ranked.keys[i]!));
      // A relay that cannot be read gives the word no nonces, and leaves the round to its final signatures
      // once the word's time is up.
      const posted = await this.#guarded(
        'word nonces',
        async () => {
          const topic = wordNonceTopic(await ceremony.protocol(), epoch, state.round);
          return firstBySender(await channel.read(topic), { topic, senders: names });
        },
        new Map<string, Uint8Array>(),
      );
      wordNonces = new Map(ranked.ranks.map((rank, i) => [rank, posted.get(names[i]!) ?? new Uint8Array(0)]));
    }
    await this.#complete(epoch, state, ranked, messages, aggNonces as Uint8Array[], partials, wordNonces, at.timestamp);
  }

  /**
   * The nonce post the contract held at `block` for each of `ranks`, picked out of the event log's
   * `logged` (`heldNoncePosts`), or undefined while the log does not show one of them. A post already
   * seen to be held in this round is not asked about again.
   */
  async #postsHeld(epoch: bigint, round: number, logged: Post[], ranks: number[], block: bigint): Promise<Map<number, Post> | undefined> {
    if (this.#heldEpoch !== epoch) {
      this.#heldPosts.clear();
      this.#heldEpoch = epoch;
    }
    const held = new Map<number, Post>();
    const unseen: number[] = [];
    for (const rank of ranks) {
      const hash = this.#heldPosts.get(`${round}/${rank}`);
      const post = hash === undefined ? undefined : logged.find((each) => each.rank === rank && each.blobHash.toLowerCase() === hash);
      if (post) held.set(rank, post);
      else unseen.push(rank);
    }
    if (unseen.length === 0) return held;
    const found = await heldNoncePosts(this.#options.ceremony, epoch, logged, unseen, block);
    if (!found) return undefined;
    for (const [rank, post] of found) {
      held.set(rank, post);
      this.#heldPosts.set(`${round}/${rank}`, post.blobHash.toLowerCase());
    }
    return held;
  }

  /**
   * For each rank in `partials`, the first message whose partial signature fails its check, or -1.
   * Nobody's partial signature for a message can be judged while a nonce for it is invalid.
   */
  async #firstBadPartials(
    ranked: RankedCommittee,
    messages: Uint8Array[],
    publicNonces: Uint8Array[][],
    aggNonces: (Uint8Array | undefined)[],
    partials: Map<number, Uint8Array>,
  ): Promise<Map<number, number>> {
    const signable = messages.flatMap((_, j) => (aggNonces[j] === undefined ? [] : [j]));
    const verdicts = await this.#pool.check(
      keysUnder(ranked.committee, 'output'),
      signable.map((j) => ({
        msg: messages[j]!,
        publicNonces: publicNonces[j]!,
        partials: ranked.memberRanks.map((rank) => partials.get(rank)?.subarray(j * PARTIAL_SIG_SIZE, (j + 1) * PARTIAL_SIG_SIZE)),
      })),
    );
    const firstBad = new Map<number, number>();
    for (const rank of partials.keys()) {
      const memberIndex = ranked.memberRanks.indexOf(rank);
      const at = verdicts.findIndex((row) => !row[memberIndex]);
      firstBad.set(rank, at < 0 ? -1 : signable[at]!);
    }
    return firstBad;
  }

  /**
   * Completes a round whose every partial signature has passed its check: on the committee's word once
   * every member has given it, and otherwise by showing the contract every final signature. Where the
   * committee gives its word, or the contract waits for one (`wordFirst`), the final signatures wait until
   * the word's time is up (`#timeIsShort`): they cost more, and such a contract refuses them before. The
   * word stands alone: whatever keeps it from being made or sent, the final signatures still go once its
   * time is up.
   * @param wordNonces Each member's nonce for the committee's word, by rank, or undefined where the committee gives none
   * @param now The time of the block the state was read at
   */
  async #complete(
    epoch: bigint,
    state: CeremonyState,
    ranked: RankedCommittee,
    messages: Uint8Array[],
    aggNonces: Uint8Array[],
    partials: Map<number, Uint8Array>,
    wordNonces: Map<number, Uint8Array> | undefined,
    now: bigint,
  ): Promise<void> {
    const { ceremony, account } = this.#options;
    const key = `final/${epoch}/${state.round}`;
    const wordKey = `word/${epoch}/${state.round}`;
    if (this.#done.has(key) || this.#done.has(wordKey)) return;
    const signatures = await this.#once(this.#combined, epoch, state.round, () =>
      this.#pool.combine(
        keysUnder(ranked.committee, 'output'),
        messages.map((msg, j) => ({
          msg,
          aggNonce: aggNonces[j]!,
          partials: ranked.memberRanks.map((rank) => partials.get(rank)!.subarray(j * PARTIAL_SIG_SIZE, (j + 1) * PARTIAL_SIG_SIZE)),
        })),
      ),
    );
    const details = { epoch, round: state.round, messages: messages.length, committee: ranked.ranks };
    const keyData = async (): Promise<KeyData> => ((await ceremony.committeeKey(epoch)).members === state.members ? { sortedRanks: [], hints: [] } : keyDataOf(ranked));
    if (wordNonces) {
      const nonces = wordNonces;
      await this.#step('word', async () => {
        const word = await this.#once(this.#words, epoch, state.round, async () => batchWord(await this.#batches.records(epoch, state, ranked.committee, signatures), ceremony.prover));
        const signature = await this.#wordSignature(epoch, state.round, ranked, word, nonces);
        if (!signature) return;
        const { sortedRanks, hints } = await keyData();
        await this.#sendBlob(epoch, wordKey, "epoch completed on its committee's word", { ...details, root: word.root }, await this.#headStartEnd(state), (options) =>
          ceremony.completeBatch(account, epoch, word, signature, sortedRanks, hints, options),
        );
      });
      if (this.#done.has(wordKey)) return;
    }
    const waits = wordNonces !== undefined || (state.batchCount !== 0 && (await ceremony.wordFirst()));
    if (waits && !(await this.#timeIsShort(state, now))) return;
    const items = finalSignatureItems(messages, signatures);
    const keys = await keyData();
    // With the committee's keys beside them, the final signatures can make a call larger than a node passes
    // on. The key is then stored first, in a call of its own, and the signatures go alone.
    const apart = keys.sortedRanks.length > 0 && (await this.#finalCallSize(epoch, items, keys)) > this.#finalCallBytes;
    if (apart) {
      const stored = `key/${epoch}/${state.members}`;
      await this.#send(stored, 'committee key aggregated', { epoch }, (from) => ceremony.aggregateKey(from, epoch, keys.sortedRanks, keys.hints));
      if (!this.#done.has(stored)) return;
    }
    const shown: KeyData = apart ? { sortedRanks: [], hints: [] } : keys;
    await this.#send(key, 'final signatures posted', details, (from) => ceremony.submitFinal(from, epoch, items, shown.sortedRanks, shown.hints));
  }

  /** What `work` gives for a round of the epoch being served, worked out once. What it gave for other epochs is dropped. */
  #once<T>(kept: Map<string, Promise<T>>, epoch: bigint, round: number, work: () => Promise<T>): Promise<T> {
    const key = `${epoch}/${round}`;
    for (const other of [...kept.keys()]) if (!other.startsWith(`${epoch}/`)) kept.delete(other);
    let made = kept.get(key);
    if (!made) {
      made = work();
      kept.set(key, made);
      made.catch(() => kept.delete(key));
    }
    return made;
  }

  /**
   * A round's committee's signature for its word, as `completeBatch` takes it, once every member's part
   * of it is on the relay. The word is signed under the committee's internal key, so each part is checked
   * and the parts are combined under that key. A part that does not hold is passed over for another
   * the member posted.
   */
  async #wordSignature(epoch: bigint, round: number, ranked: RankedCommittee, word: BatchWord, nonces: Map<number, Uint8Array>): Promise<Uint8Array | undefined> {
    const { ceremony, channel } = this.#options;
    const protocol = await ceremony.protocol();
    const { committee, memberRanks } = ranked;
    const publicNonces = memberRanks.map((rank) => nonces.get(rank)!);
    if (!publicNonces.every((nonce) => nonce.length === NONCE_SIZE && isValidNonce(nonce))) return undefined;
    const aggNonce = musig2.nonceAggregate(publicNonces);
    const msg = batchMessage(protocol.chainId, protocol.ceremony, epoch, word.root, word.blobHash);
    const topic = wordPartialTopic(protocol, epoch, round);
    const posted = await channel.read(topic);
    const partials: Uint8Array[] = [];
    for (const [memberIndex, member] of committee.members.entries()) {
      const given = signedPayloads(posted, topic, placeLabel(memberRanks[memberIndex]!, member));
      const partial = given.find((p) => p.length === PARTIAL_SIG_SIZE && isValidPartial(committee, 'internal', msg, aggNonce, publicNonces, memberIndex, p));
      if (!partial) return undefined;
      partials.push(partial);
    }
    const [signature] = await this.#pool.combine(keysUnder(committee, 'internal'), [{ msg, aggNonce, partials }]);
    return finalSignatureItem(msg, signature!).subarray(32);
  }

  /**
   * Whether a round has too little time left to wait for its committee's word any longer. This is the
   * contract's own rule for a batch's final signatures where committees give their word
   * (`Ceremony._requireWordWaited`): never in a signature phase, and from the end of the word's head start
   * (`#headStartEnd`).
   * @param now The time of the block the state was read at. A later block's is later, so what holds at it
   *        holds for the block a call sent now lands in, while the phase lasts
   */
  async #timeIsShort(state: CeremonyState, now: bigint): Promise<boolean> {
    return state.status !== Status.Signature && now >= (await this.#headStartEnd(state));
  }

  /**
   * When the head start the contract gives the word of the round at `state` ends: the time from which it
   * takes the round's final signatures. That is when no more than a quarter of the off-chain attempt is
   * left, or three quarters of the round's finish window, which follows a signature phase whose members
   * have all signed. A word for the round is priced again up to then, so it has offered the cap for one
   * post before the final signatures may go.
   */
  async #headStartEnd(state: CeremonyState): Promise<bigint> {
    const { ceremony } = this.#options;
    if (state.status === Status.Offchain) return state.phaseEnd - (await ceremony.offchainTime()) / 4n;
    const finishTime = await ceremony.finishTime();
    const windowEnd = state.status === Status.Signature ? state.phaseEnd + finishTime : state.phaseEnd;
    return windowEnd - (finishTime * 3n) / 4n;
  }

  /** How many bytes of call data `submitFinal` takes with `items` and the key data `keys`, as `CeremonyClient.submitFinal` sends them. */
  async #finalCallSize(epoch: bigint, items: Uint8Array, keys: KeyData): Promise<number> {
    const places = await this.#options.ceremony.signersOf(epoch);
    const committee = {
      sortedRanks: keys.sortedRanks,
      hints: keys.hints,
      signers: keys.sortedRanks.map((rank) => entryArg(places[rank]!)),
      keys: keys.sortedRanks.map((rank) => places[rank]!.shown),
    };
    const abi = (this.#ceremonyAbi ??= loadArtifact('Ceremony').abi);
    const data = encodeFunctionData({ abi, functionName: 'submitFinal', args: [epoch, `0x${bytesToHex(items)}`, committee] });
    return (data.length - 2) / 2;
  }

  // -------------------- the second check --------------------

  /**
   * Checks the records of every epoch up to `current` that ended on its committee's word and whose
   * deposits do not mint yet, and stops each deposit whose record is wrong. Each epoch is checked on its
   * own: one whose check fails, as where no beacon node serves its blob, is tried again after a wait that
   * grows with each failure, and the others are checked meanwhile.
   */
  async #checkRecords(current: bigint): Promise<void> {
    const { ceremony, network, log } = this.#options;
    if (current === 0n || (await ceremony.protocol()).stage === 1) return;
    this.#portal ??= readStage2(ceremony.evm, ceremony.transactions, network).then(({ addresses }) => PortalClient.attach(ceremony.evm, addresses.portal));
    this.#portal.catch(() => (this.#portal = undefined));
    const portal = await this.#portal;
    const [window, now] = [await portal.checkWindow(), await ceremony.selection.chainTime()];
    for (let epoch = current; epoch > 0n; epoch--) {
      const state = await ceremony.stateOf(epoch);
      const final = state.status === Status.Complete || state.status === Status.Failed;
      const closes = state.phaseEnd + 1n + window;
      // Epochs end in order, so the window of every epoch before this one has closed too.
      if (final && now > closes) return this.#leftUnchecked(epoch);
      if (!final || this.#recordsChecked.has(epoch)) continue;
      const tried = this.#unchecked.get(epoch);
      if (tried && Date.now() < tried.notBefore) continue;
      const found = await checkEpoch(ceremony, this.#batches, epoch).catch((err: unknown) => {
        const failures = (tried?.failures ?? 0) + 1;
        this.#unchecked.set(epoch, { failures, notBefore: Date.now() + this.#retryWait(failures), reason: reason(err) });
        log('records not checked', { epoch, secondsLeft: closes - now, reason: reason(err) });
        return null;
      });
      if (found === null) continue;
      const wrong = found?.wrong ?? [];
      if (found && wrong.length === 0) log('records checked', { epoch, requests: state.batchCount });
      for (const each of wrong) {
        const { id } = each.request;
        await this.#send(`stop/${id}`, 'wrong deposit stopped', { epoch, requestId: id, badSignature: each.bad?.index }, (from) =>
          stopWrong(portal, from, each, found!.blob, ceremony.prover),
        );
      }
      if (wrong.every((each) => this.#done.has(`stop/${each.request.id}`))) {
        this.#recordsChecked.add(epoch);
        this.#unchecked.delete(epoch);
      } else {
        this.#unchecked.set(epoch, { failures: 0, notBefore: 0, reason: 'a wrong deposit is not stopped' });
      }
    }
  }

  /**
   * Logs, once, each epoch up to `through` seen with its records unchecked, whose window has closed: its
   * deposits may mint from then on, whatever their records say.
   */
  async #leftUnchecked(through: bigint): Promise<void> {
    const { ceremony, log } = this.#options;
    for (const [epoch, { reason: why }] of this.#unchecked) {
      if (epoch > through) continue;
      this.#unchecked.delete(epoch);
      const root = await ceremony.signedBatch(epoch).then(
        (signed) => signed.root,
        () => undefined,
      );
      log('records left unchecked', { epoch, root, reason: why });
    }
  }

  // -------------------- the next epoch --------------------

  /**
   * Ends the current epoch and opens the next, once mining for the next has closed, its reveals
   * have ended and its draw is over.
   * Stores that draw's seed from its seed block's header as soon as the block is past.
   */
  async #openNextEpoch(): Promise<void> {
    const { ceremony } = this.#options;
    const selection = ceremony.selection;
    const mining = await selection.miningEpoch();
    if (mining === 0n) return;
    const drawOver = await this.#drawOver(mining);
    // Zero while the ranking is short, or while the ceremony being signed has not ended.
    const closesAt = await selection.revealsCloseAt(mining);
    if (!drawOver || closesAt === 0n || (await selection.chainTime()) < closesAt) return;
    await this.#send(`advance/${mining}`, 'epoch opened', { epoch: mining }, (from) => ceremony.advance(from));
  }

  /**
   * Whether the draw of epoch `epoch` is over: it has none, its check-ins have closed, or its seed
   * block can no longer be proven, which voids it. Stores its seed once the chain is past its seed
   * block.
   */
  async #drawOver(epoch: bigint): Promise<boolean> {
    const { ceremony } = this.#options;
    const selection = ceremony.selection;
    const draw = await selection.drawInfo(epoch);
    if (draw.seedBlock === 0n) return true;
    if (draw.seededAt !== 0n) return (await selection.chainTime()) >= draw.seededAt + (await selection.checkInWindow());
    const tip = await ceremony.evm.publicClient.getBlockNumber({ cacheTime: 0 });
    if (tip <= draw.seedBlock) return false;
    // A call sent now lands in a block after the tip, which cannot prove a block this many or more blocks before the tip.
    if (tip - draw.seedBlock >= (await this.#provable())) return true;
    await this.#send(`seed/${epoch}`, 'draw seeded', { epoch, seedBlock: draw.seedBlock }, async (from) =>
      selection.fixDrawSeed(from, await blockHeaderRlp(ceremony.evm, draw.seedBlock)),
    );
    return false;
  }

  /**
   * Stores the seed of the epoch being mined where nobody has. Until it is stored the contract takes no
   * claim and no reveal, and it can store it only while it can read the hash of the seed block. The first
   * claim stores it too, so the helper leaves it to the miners until the seed block is `seedWaitBlocks`
   * old. Once the hash is out of the contract's reach the seed can never be stored, and mining stops until
   * someone moves the seed block: the helper does, and stores the new block's seed as soon as the chain is
   * past it, since the new block's hash goes out of reach in its turn.
   */
  async #seedMining(): Promise<void> {
    const { ceremony } = this.#options;
    const selection = ceremony.selection;
    const epoch = await selection.miningEpoch();
    if (epoch === 0n) return;
    const info = await selection.epochInfo(epoch);
    if (info.seeded || info.seedBlock === 0n) return;
    const age = (await ceremony.evm.publicClient.getBlockNumber({ cacheTime: 0 })) - info.seedBlock;
    // A call sent now lands in a block after the tip, which cannot read the hash of a block this many or more blocks before the tip.
    if (age >= (await this.#provable())) {
      const moved = `seed-block/${epoch}/${info.seedBlock}`;
      await this.#send(moved, 'seed block moved', { epoch, from: info.seedBlock }, (from) => selection.moveSeedBlock(from));
      if (this.#done.has(moved)) this.#movedSeedOf = epoch;
      return;
    }
    // The hash of the seed block does not exist in the block itself.
    if (age < 1n || (this.#movedSeedOf !== epoch && age < this.#seedWaitBlocks)) return;
    await this.#send(`mining-seed/${epoch}/${info.seedBlock}`, 'mining seed stored', { epoch, seedBlock: info.seedBlock }, (from) => selection.fixSeed(from));
  }

  /** How many blocks back the contracts read a block's hash (`provableBlocks`), asked of the chain once. */
  #provable(): Promise<bigint> {
    let reach = this.#reach;
    if (!reach) {
      reach = provableBlocks(this.#options.ceremony.evm);
      reach.catch(() => (this.#reach = undefined));
      this.#reach = reach;
    }
    return reach;
  }

  // -------------------- sending --------------------

  /**
   * Notes whether the node holds a transaction of `account`'s that is in no block: its count of the
   * account's transactions with those that wait is above its count of those in blocks. It can be the
   * committee's word whose wait in `sendCall` ran out, or one sent before this process started. While the
   * node holds one that carries a blob, it takes no call without one from the account.
   */
  async #readOwnAccount(): Promise<void> {
    const { ceremony, account } = this.#options;
    const client = ceremony.evm.publicClient;
    const [waiting, landed] = await Promise.all([
      client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
      client.getTransactionCount({ address: account.address, blockTag: 'latest' }),
    ]);
    this.#ownHeld = waiting > landed;
  }

  /**
   * Notes whether the second account can pay for a call: a node takes no transaction whose most cost its
   * sender's balance does not cover, and no call goes with less gas than `sendCall` gives the least a
   * transaction takes. One that cannot counts as none (`#second`), which is logged each time it comes to that.
   */
  async #readSecondAccount(): Promise<void> {
    const { ceremony, secondAccount, log } = this.#options;
    if (!secondAccount) return;
    const client = ceremony.evm.publicClient;
    const [balance, fees] = await Promise.all([client.getBalance({ address: secondAccount.address }), client.estimateFeesPerGas()]);
    const least = gasLimitFor(TRANSACTION_GAS) * fees.maxFeePerGas;
    const canPay = balance >= least;
    if (!canPay && this.#secondCanPay) {
      log('second account cannot pay', { address: secondAccount.address, balance, least, effect: 'the helper does as with no second account until it can' });
    }
    this.#secondCanPay = canPay;
  }

  /** The second account, where the helper has one that can pay for a call. */
  #second(): HDAccount | undefined {
    return this.#secondCanPay ? this.#options.secondAccount : undefined;
  }

  /**
   * Sends a call that carries no blob, once. It goes from `account`, or from the second account while
   * `account` is busy with a call that carries a blob: one of its calls waits for a block in this process
   * (`#sendBlob`), or the node holds a transaction of its own (`#readOwnAccount`). A node takes no other
   * call from an account with one waiting, and `sendCall` would hold the turn until that one is in a block.
   * With no second account that can pay, nothing goes meanwhile. A call that fails is tried again later,
   * after a wait that grows with each failure.
   */
  async #send(key: string, event: string, details: Record<string, unknown>, call: (from: HDAccount) => Promise<Hex | void>): Promise<void> {
    if (this.#done.has(key) || !this.#due(key)) return;
    const { account } = this.#options;
    const from = this.#blobCalls.size === 0 && !this.#ownHeld ? account : this.#second();
    if (!from) return;
    await this.#attempt(key, event, from === account ? details : { ...details, sender: from.address }, () => call(from));
  }

  /**
   * Sends a call of `account`'s that carries a blob, once, priced again while it waits for a block
   * (`#priced`) until `deadline`. With a second account that can pay, the turn goes on without it, and
   * the second account sends what else is due while it waits. With none, nothing else could be sent
   * meanwhile, and the turn waits for it. Its outcome is logged as `#send`'s is.
   */
  async #sendBlob(
    epoch: bigint,
    key: string,
    event: string,
    details: Record<string, unknown>,
    deadline: bigint,
    call: (options: SendOptions) => Promise<Hex>,
  ): Promise<void> {
    if (this.#done.has(key) || this.#blobCalls.has(key) || !this.#due(key)) return;
    this.#blobCalls.add(key);
    const sent = this.#attempt(key, event, details, () => this.#priced(epoch, deadline, call)).finally(() => this.#blobCalls.delete(key));
    if (!this.#second()) await sent;
  }

  /**
   * Sends a call with a blob on the ladder of `sendCall`: priced again while it waits, up to the cap for
   * one post, until `deadline`, and waited for `postWaitMs` past it. The calls of one epoch take their
   * caps from the epoch's budget for tips while they wait, and once one is in a block, whether it went
   * through or reverted there, it keeps no more of the budget than it paid. One that never reached a node
   * gives its whole cap back. A call the budget has no whole cap left for is sent once, at the node's
   * prices, and never priced again.
   */
  async #priced(epoch: bigint, deadline: bigint, call: (options: SendOptions) => Promise<Hex>): Promise<Hex> {
    const { ceremony, log, capLeadSeconds } = this.#options;
    const cap = this.#postTipCap;
    const ladder: Repricing = { deadline, cap, receiptWaitMs: this.#postWaitMs, ...(capLeadSeconds === undefined ? {} : { capLeadSeconds }) };
    for (const other of [...this.#tipsTaken.keys()]) if (other + 1n < epoch) this.#tipsTaken.delete(other);
    const taken = this.#tipsTaken.get(epoch) ?? 0n;
    if (taken + cap > this.#epochTipBudget) {
      log('tip budget used up', { epoch, budget: this.#epochTipBudget, taken });
      // A ladder with no steps: the one version offers the node's tip.
      return call({ reprice: { ...ladder, steps: [] } });
    }
    this.#tipsTaken.set(epoch, taken + cap);
    // What stays taken once the outcome is known: all of it, unless the call is known to have cost less.
    let kept = cap;
    const landed: { tip?: bigint } = {};
    try {
      const hash = await call({
        reprice: {
          ...ladder,
          landed: (tip) => {
            landed.tip = tip;
          },
        },
      });
      if (landed.tip !== undefined) {
        try {
          // The tip offered for each unit of gas the call used is the most it paid its block's builder.
          const paid = landed.tip * (await ceremony.gasUsed(hash));
          if (paid < cap) kept = paid;
        } catch {
          // The receipt could not be read, so the whole cap stays taken.
        }
      }
      return hash;
    } catch (err) {
      // A call that never reached a node paid nothing.
      if (err instanceof NotSentError) kept = 0n;
      if (err instanceof RevertedCallError && err.tip !== undefined) {
        // One that reverted in its block paid for the gas it used there all the same.
        const paid = err.tip * err.receipt.gasUsed;
        if (paid < cap) kept = paid;
      }
      throw err;
    } finally {
      const left = this.#tipsTaken.get(epoch);
      if (left !== undefined) this.#tipsTaken.set(epoch, left - (cap - kept));
    }
  }

  /** Makes one try of the call under `key`, and notes that it went through, or when it may be tried again. */
  async #attempt(key: string, event: string, details: Record<string, unknown>, call: () => Promise<Hex | void>): Promise<void> {
    const failures = (this.#retry.get(key)?.failures ?? 0) + 1;
    try {
      const hash = await call();
      this.#done.add(key);
      this.#retry.delete(key);
      this.#options.log(event, typeof hash === 'string' ? { ...details, hash } : details);
    } catch (err) {
      this.#retry.set(key, { failures, notBefore: Date.now() + this.#retryWait(failures) });
      this.#options.log(`${event}: failed`, { ...details, reason: reason(err) });
    }
  }

  /** Whether the call under `key` may be tried now: it has not failed, or the wait after its last failure is over. */
  #due(key: string): boolean {
    const retry = this.#retry.get(key);
    return !retry || Date.now() >= retry.notBefore;
  }

  /** How long a call or a check waits after `failures` failures in a row, in milliseconds: some turns, doubling with each failure, up to a cap. */
  #retryWait(failures: number): number {
    return Math.min(this.#options.pollMs * RETRY_TURNS * 2 ** (failures - 1), RETRY_CAP_MS);
  }
}

/** Each signer's latest post. A signer's latest nonce post is the one that counts. */
function latestByRank(posts: Post[]): Map<number, Post> {
  const latest = new Map<number, Post>();
  for (const post of posts) latest.set(post.rank, post);
  return latest;
}

/**
 * The nonce post each member of a failed epoch's last committee signed with, or undefined while the read
 * of the event log `nonces` come from may not hold them all. The contract clears a voided committee's
 * nonces before it finds too few signers left to go on, so once such a failure is stored it shows none of
 * that committee's (`nonceBlob`), though its accusation opens them all the same. Nonces are posted in
 * nonce phases alone and nothing is posted after a failure, so a partial-signature post of the last round
 * comes after every nonce post of the epoch. A read of the log holds every log up to the block it ends at,
 * so one that holds the last round's post of each member that signed holds each member's last nonce post
 * too, which is the one the contract holds.
 * @param partials The last round's partial-signature posts from the same read, by rank
 */
function lastNoncePosts(state: CeremonyState, ranked: RankedCommittee, nonces: Post[], partials: Map<number, Post>): Map<number, Post> | undefined {
  if (!ranksOf(state.signed).every((rank) => partials.has(rank))) return undefined;
  const latest = latestByRank(nonces);
  return ranked.ranks.every((rank) => latest.has(rank)) ? latest : undefined;
}

/**
 * The payloads of the posts under `topic` and the name `sender`, oldest first, that carry its signature
 * (`isSignedPost`), from the first `POSTS_CHECKED` of them. A post of another topic, which a relay can
 * serve, or under another name is passed over before its signature is checked. One whose signature does
 * not hold is passed over, as `firstBySender` passes it over: only the holder of the key in a name posts
 * under it.
 */
function signedPayloads(posted: ChannelMessage[], topic: string, sender: string): Uint8Array[] {
  return posted
    .filter((message) => message.topic === topic && message.sender === sender)
    .slice(0, POSTS_CHECKED)
    .filter((message) => isSignedPost(message))
    .map((message) => hexToBytes(message.payload));
}

/**
 * The role of another client of the run whose account by default is the one at `index`, or undefined.
 * `roles` is the run's table of them (`ROLES` in src/network.ts), where a role whose name starts with
 * "helper" is the helper's own, and one whose name starts with "first" numbers its clients' accounts from
 * its own index up to the next role's.
 */
export function otherClientsRole(roles: Readonly<Record<string, number>>, index: number): string | undefined {
  const byIndex = Object.entries(roles).sort(([, a], [, b]) => a - b);
  for (const [i, [role, at]] of byIndex.entries()) {
    const next = byIndex[i + 1]?.[1] ?? Number.POSITIVE_INFINITY;
    if (index === at || (role.startsWith('first') && index > at && index < next)) return role.startsWith('helper') ? undefined : role;
  }
  return undefined;
}
