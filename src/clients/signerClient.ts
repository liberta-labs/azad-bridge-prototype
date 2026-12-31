// The signer client (SPEC.md section 5.4): one miner address that mines places in the next
// epoch's ranking, and signs for every place it holds in the epoch being signed.
//
// Each place a solution of its holds in a finalized ranking is a credit (SPEC.md section 8,
// settled), and the client's places in an epoch are those its credits take in the epoch's draw. It
// checks in for each pick that lands on one of them where the pick can take a place, and stores the
// draw's seed when nobody has. A credit signs in each draw with a key of its own (rule 9): each reveal
// registers the root of a fresh list of keys, one for each draw the credit counts in, and a check-in
// shows the draw's key. The client keeps the lists in its key store, through a restart. Once an
// epoch's ceremony is final it passes every list's key for that epoch, which can then not be made
// again, and it deletes a list whose credit can take no place: when the last epoch it can sit in is
// over, when the credit was cancelled, or when its solution did not end in the final ranking. A list
// that is deleted cannot be made again, so one goes only on what the chain shows an epoch later, and
// stays whenever a reveal that named its root may have reached a node.
//
// It runs on the chain's own clock. Each turn it reads where the ceremony stands and does
// what is due for its places: off-chain it posts nonces and partial signatures to the relay,
// and in the on-chain round it posts them to the ceremony contract, in blobs. It sends nothing that
// anyone could send: the calls that complete an epoch, accusations and the call that opens an epoch
// are the helper process's. One call anyone may send it sends as a backup: the one that stores the
// seed of the epoch being mined, or moves its seed block, where nobody else has for a while.
//
// It runs three loops on its one address, and none waits for another's turns: one signs for its
// places, one checks in, and one stores seeds and mines. A turn of signing can wait long on reads and
// on its posts' blocks, a check-in has a short window of its own from the draw's seed, and the mining's
// reads take their time on a public endpoint. The address's calls are
// mined in the order of their nonces, though, and a node takes no call of one kind from an address with
// one of the other kind waiting, so while a batch has signing of the client's due its posts come first:
// the client then checks in only between posts or once the window is about to close, the mining waits,
// and claims and reveals wait.
//
// Where the ceremony stands is read at one block a turn, and never at a block before the one an
// earlier turn acted on: a public endpoint can answer two calls from nodes a phase apart, and a
// place that signed on such a mix would sign over nonces that are not the ones the contract holds.
// Nor does a turn sign once it finds that block's hash changed while it read: nodes on two forks can
// each answer for a block of one number.
//
// A post in a blob is one a place loses its credit for missing, and whoever fills the blob space of
// every block of a phase with dearer transactions keeps out a post that never raises its fee. So each
// post goes out with the phase's deadline and is priced again while it waits (the ladder in
// src/evm.ts), up to a cap for one post and a budget for the miner's posts of one epoch, which grows
// with the places it holds there. The nonce post of an epoch's first nonce phase is made late in the
// off-chain attempt and handed to the node once the next block can only be in that phase, so it can
// land in the phase's first block. A check-in is priced again the same way until its window ends, since
// whoever keeps the others' check-ins out of every block of the window fills the epoch's places with its
// own picks. It takes its cap from the budget of the epoch whose opening named the draw, which is the
// epoch being signed while the window is open.
//
// The relay is not trusted, and may be down or slow. In a turn, what goes to the chain comes before
// what crosses the relay, and what fails on the relay costs that part of the turn alone. A reader takes
// each place's first post under the topic it asked for that carries the place's signature, and passes
// over what the relay served of other topics or under other names without checking it.
//
// What completes an epoch is the committee's word (SPEC.md section 8, settled). In an epoch with no
// deposits a place gives it by signing the heartbeat with the miner's address. In a stage 2 epoch with
// deposits the committee signs once more, over the records of the batch (batchRecords.ts), and the
// contracts check no more than that signature. So a place signs for the records only once it has made
// every final signature out of the committee's partial signatures, checked each one, and worked the
// records out from them itself. The word is signed under the committee's internal key, and every other
// message under its output key (`SigningKey` in src/musigWork.ts).
//
// Nonce safety (rule 6): a place makes nonces of its own, also where two places sign with one key, and
// signs at most once with each, whatever happens after.
// The round is marked as signed before the first partial signature is made, so a turn that
// fails halfway is never tried again with the same nonces. The committee's word takes a nonce of its
// own in every round. A post that is priced again is the same blob under the same account nonce, so
// its nonces go on chain once. A post that is made again holds a new set, and a place signs with the
// one set the contract holds and wipes every other. A partial signature is made in a signature phase
// alone, whose committee the nonce deadline has fixed.
import { setTimeout as sleep } from 'node:timers/promises';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import type { Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { batchMessage, batchWord } from '../batchRecords.ts';
import { BatchSource } from '../batchSource.ts';
import { blockHeaderRlp } from '../blockHeader.ts';
import { bytesToHex, concatBytes, equalBytes } from '../bytes.ts';
import { Status, type CeremonyClient, type CeremonyState, type Post, type ReadyPost } from '../ceremonyClient.ts';
import {
  committeeOf,
  firstBySender,
  firstNonceRanks,
  heartbeatSignature,
  heartbeatTopic,
  heldNoncePosts,
  noncesByMessage,
  offchainNonceTopic,
  offchainPartialTopic,
  placeLabel,
  wordNonceTopic,
  wordPartialTopic,
  type RankedCommittee,
} from '../ceremonyParts.ts';
import { countedPicks, creditOf, creditParts, duePicks, lastEpochOf, picksOf } from '../draw.ts';
import { ANVIL_CHAIN_ID, CAP_LEAD_SECONDS, NotSentError, RevertedCallError, type Repricing, type SendOptions } from '../evm.ts';
import { NONCE_SIZE, PARTIAL_SIG_SIZE } from '../hints.ts';
import { KeyStore } from '../keyStore.ts';
import { grind, targetFor, type Solution } from '../miner.ts';
import { MusigPool } from '../musigPool.ts';
import { keysUnder } from '../musigWork.ts';
import type { Channel, ChannelMessage } from '../relay.ts';
import { checkInRefusal, provableBlocks, type DrawnPlace, type OwnCheckIn, type RankedEntry, type SelectionClient } from '../selection.ts';
import type { Signer } from '../signer.ts';
import { reason, runLoop, type ClientLog } from './common.ts';

/** The most one post pays its block's builder in tips where a client is given no cap, in wei: 0.002 ETH. */
export const DEFAULT_POST_TIP_CAP = 2_000_000_000_000_000n;
/**
 * Eight caps for one post, in wei: the most one account's calls of one epoch take in tips together, where
 * a client that keeps one budget for its account is given none. A signer's budget grows with the places
 * it holds instead (`TIP_CAPS_PER_PLACE`).
 */
export const DEFAULT_EPOCH_TIP_BUDGET = 8n * DEFAULT_POST_TIP_CAP;
/**
 * How many caps for one post a miner's budget for an epoch holds for each place it holds in the epoch,
 * where it is given no budget: a nonce post and a partial-signature post in each of two rounds, at the cap
 * each. Were the budget the same however many places the miner held, the posts of its last places would
 * go out with no ladder, and anyone could tell which those are.
 */
export const TIP_CAPS_PER_PLACE = 4n;
/**
 * How many caps for one post a miner's budget for an epoch holds for its check-ins, where it is given no
 * budget: the check-ins of the draw the epoch's opening named, which are open while the epoch is signed.
 * A miner can have picks in that draw and hold no place in the epoch.
 */
export const TIP_CAPS_FOR_CHECK_INS = 1n;
/** How long after a phase's deadline a post is still waited for where a client is not told, in milliseconds: three slots of Hoodi or Sepolia. */
export const DEFAULT_POST_WAIT_MS = 36_000;
/** The time between blocks of Hoodi and Sepolia, in seconds: what a client on a chain that is not a local one takes where it is not told. */
export const PUBLIC_BLOCK_SECONDS = 12n;
/** How many blocks before a phase's deadline a post offers its cap, where a client that knows its chain's block time is not told. */
export const CAP_LEAD_BLOCKS = 2n;
/**
 * The gas limit of a nonce post that is sent before its phase opens, where a client is given none. Such
 * a post cannot be estimated, and it can be the phase's first, which also stores the phase's opening.
 */
export const DEFAULT_EARLY_POST_GAS = 400_000n;
/** How many blocks the client leaves the seed of the epoch being mined to others where it is not told: some more than the helper waits. */
export const DEFAULT_SEED_WAIT_BLOCKS = 25n;
/** How many blocks deep a credit's cancellation must be before its keys go, where a client is not told: as many as the log reader reads again at the tip (UNSETTLED_BLOCKS in src/evm.ts). */
export const DEFAULT_SETTLED_BLOCKS = 8n;

/** How many times a view is asked for at one block before the turn leaves the ceremony alone. An endpoint with several nodes can answer the next try from one that knows the block. */
const PINNED_READ_TRIES = 3;
/** The round of an epoch's first nonce phase, as Ceremony numbers it. */
const FIRST_ROUND = 1;
/**
 * The posts of the first nonce phase are made ready once the latest block is fewer than this many
 * blocks' time before the end of the off-chain attempt: a block ahead of the one they are handed over
 * in, so that making them takes no time from the hand-over.
 */
const READY_BLOCKS_AHEAD = 2n;
/**
 * While a batch is being signed, a check-in goes out whatever the client's posts are doing once the
 * draw's window closes within this many seconds. A check-in mined once the window has closed reverts.
 * The chain time a turn reads lags by up to a slot, and a check-in can wait behind a post the address
 * has already handed to the node, so this leaves the reads, that wait, the send and its fee ladder
 * about half a minute or more.
 */
const CHECK_IN_CLOSING = 75n;
/**
 * While a batch is being signed and the draw's window is not about to close, a check-in goes out only
 * where the signing hands no post to the node for at least this many blocks: as long as a check-in
 * can take from its hand-over to its block, so that it is in a block before the next post needs the
 * address.
 */
const CHECK_IN_CLEAR_BLOCKS = 3n;
/** How far apart, in milliseconds, `tickTogether` starts the turns of the check-ins, and those of the mining, that come beside turns of signing. */
const TICK_DRAW_GAP_MS = 200;
/** How old a turn's finding that signing is due may be and still hold claims and reveals back. */
const SIGNING_STALE_MS = 60_000;
/** The longest a claim or a reveal waits for signing to be over. */
const HOLD_MAX_MS = 300_000;
/** How often a held claim or reveal looks again. */
const HOLD_POLL_MS = 1_000;

export type SignerClientOptions = {
  ceremony: CeremonyClient;
  /**
   * The miner's address. Its solutions are mined for it, its claims and reveals and the posts of the
   * places they win are sent from it, and their rewards are paid to it.
   */
  account: HDAccount;
  channel: Channel;
  network: BTC_NETWORK;
  /** Puzzle hashes tried per turn. Kept low enough that a turn never runs past a signing deadline. */
  hashesPerTurn: number;
  /** Fault injection: places this client holds and takes no part for, as "epoch:rank". */
  silent?: Set<string>;
  /** Fault injection: places this client signs the batch for and then gives no word of the committee's for, as "epoch:rank". */
  wordless?: Set<string>;
  /** Fault injection: epochs whose draws this client does not check in for, as if it were away. */
  away?: Set<bigint>;
  /**
   * Test hook: the only epochs whose rankings the client mines, or every epoch when unset. A
   * client given many hashes a turn and one epoch here is a burst of mining power in that epoch.
   */
  mineEpochs?: Set<bigint>;
  /** Where the client keeps its lists of signing keys. Without it, they live in this process alone. */
  keys?: KeyStore;
  /**
   * The most one post of nonces or of partial signatures pays its block's builder in tips, in wei
   * (`Repricing.cap`), and the most one check-in pays. What the chain burns for the post comes on top.
   * Unset means `DEFAULT_POST_TIP_CAP`.
   */
  postTipCap?: bigint;
  /**
   * The most the miner's posts of one epoch, and its check-ins in the draw the epoch's opening named,
   * take in tips together, in wei, however many places it holds there: what those in blocks paid, and the
   * caps of those still waiting. A post or a check-in the budget has no whole cap left for is sent once,
   * at the node's prices, and never priced again. Unset means `TIP_CAPS_PER_PLACE` caps for each place the
   * miner holds in the epoch, and `TIP_CAPS_FOR_CHECK_INS` more.
   */
  epochTipBudget?: bigint;
  /**
   * How long before its deadline a post or a check-in offers its cap, in seconds
   * (`Repricing.capLeadSeconds`). Unset means the time of `CAP_LEAD_BLOCKS` blocks where the client knows
   * how far apart blocks are (`blockSeconds`), and the send layer's own where it does not.
   */
  capLeadSeconds?: bigint;
  /**
   * How long after a phase's deadline a post is still waited for, in milliseconds. A node takes no
   * other kind of transaction from the miner while a post waits, so its check-ins, claims and reveals
   * wait this long at most past the deadline. A check-in is waited for as long past the last block that
   * can hold it in its window. Unset means `DEFAULT_POST_WAIT_MS`.
   */
  postWaitMs?: number;
  /**
   * The chain's time between blocks, in seconds. With it, the nonce post of an epoch's first nonce
   * phase is made ready late in the off-chain attempt and handed to the node once the next block can
   * only be in that phase, and a check-in's ladder ends with the last block before its window ends.
   * Unset means `PUBLIC_BLOCK_SECONDS` off a local chain. On a local chain it means no post is sent
   * before its phase, and a check-in's ladder ends with the window's last second: such a chain makes
   * blocks as its run sets it to.
   */
  blockSeconds?: bigint;
  /** The gas limit of a nonce post sent before its phase opens, which cannot be estimated. Unset means `DEFAULT_EARLY_POST_GAS`. */
  earlyPostGas?: bigint;
  /**
   * How many blocks the client leaves the seed of the epoch being mined to others: it stores the seed
   * once the seed block is this old, and moves a seed block that has been out of the contract's reach
   * for this many blocks. Unset means `DEFAULT_SEED_WAIT_BLOCKS`.
   */
  seedWaitBlocks?: bigint;
  /** How many blocks deep a credit's cancellation must be before the client deletes the credit's keys. Unset means `DEFAULT_SETTLED_BLOCKS`. */
  settledBlocks?: bigint;
  log: ClientLog;
};

/**
 * One ranked place this client holds in an epoch. Each place has a signer of its own, and so nonces of
 * its own, also where two of them sign with one key.
 */
type Place = {
  rank: number;
  /** The name it posts under on the relay. */
  label: string;
  signer: Signer;
  silent: boolean;
  wordless: boolean;
  /** Whether the relay has the miner's signature of the heartbeat, in an epoch with no deposits. */
  heartbeatPosted: boolean;
  /** The nonces made for the off-chain attempt, the committee's word's last, and whether the relay has them. */
  offchainNonces?: Uint8Array;
  offchainNoncesPosted: boolean;
  offchainSigned: boolean;
  /** The nonce made for the word of an on-chain round's committee, and whether the relay has it. */
  wordNonce?: { round: number; nonce: Uint8Array; posted: boolean };
  /** The last round this place gave its word in, 0 for the off-chain attempt. */
  wordRound?: number;
  /** The public nonces of every set made for the on-chain round. Set n is at index n - 1. */
  sets: Uint8Array[];
  /**
   * The post made ready for the epoch's first nonce phase while its off-chain attempt still ran: the
   * number of its set, the post, and whether it was handed to the node.
   */
  early?: { set: number; post: ReadyPost; handed: boolean };
  /** The round a nonce post was last sent in. */
  nonceRound?: number;
  /** The tip per gas, in wei, of the version of this place's last nonce post that a block took. */
  nonceTip?: bigint;
  /** The round partial signatures were last made in, and the signatures when making them worked. */
  signedRound?: number;
  partials?: Uint8Array;
  sending: boolean;
};

type EpochWork = {
  /** The epoch's places, as its draw holds them. */
  ranking: DrawnPlace[];
  places: Place[];
  /** Messages by committee, so they are built once per committee. */
  messages: Map<bigint, Uint8Array[]>;
  /** The message of the committee's word by round, once the round's partial signatures were checked: undefined where one of them is wrong. */
  words: Map<number, Promise<Uint8Array | undefined>>;
  offchainOver: boolean;
  final: boolean;
  /**
   * What the miner's posts of the epoch, and its check-ins in the draw the epoch's opening named, have
   * taken of its budget for tips, in wei: what each in a block paid at most, and the whole cap of each
   * whose outcome is not known.
   */
  tipsTaken: bigint;
  /** Whether the log has said that the epoch's budget is used up. */
  budgetSpent: boolean;
};

/** An epoch's final ranking as the client keeps it, and whether it was read once the epoch after it was final too. */
type KeptRanking = { ranking: RankedEntry[]; settled: boolean };

/** The block a turn reads the ceremony at: its number, and its hash as a node gave it at the turn's start. */
type TurnBlock = { number: bigint; hash: Hex };

export class SignerClient {
  readonly #options: SignerClientOptions;
  readonly #batches: BatchSource;
  /** The lists of signing keys of the client's revealed solutions, which sign for the credits they hold. */
  readonly #keys: KeyStore;
  readonly #epochs = new Map<bigint, EpochWork>();
  /** Finalized rankings, by epoch, each read at one block where mining had moved past its epoch. */
  readonly #rankings = new Map<bigint, KeptRanking>();
  /** Picks this client checked in for or left out for good, by draw, and draws whose seed it sent. */
  readonly #sent = new Set<string>();
  readonly #postTipCap: bigint;
  /** The budget of an epoch the client was given, which holds whatever places it holds. */
  readonly #epochTipBudget: bigint | undefined;
  readonly #postWaitMs: number;
  readonly #blockSeconds: bigint | undefined;
  readonly #capLeadSeconds: bigint | undefined;
  readonly #earlyPostGas: bigint;
  readonly #seedWaitBlocks: bigint;
  readonly #settledBlocks: bigint;
  #window: number | undefined;
  /** The last epoch whose keys were passed. */
  #passed = 0n;
  #rankedPlaces: number | undefined;
  #checkInWindow: bigint | undefined;
  /** The block the ceremony was last read at. No later turn acts on an earlier one. */
  #signedAt = 0n;
  /** How many blocks back the selection contract reads a block's hash. */
  #reach: Promise<bigint> | undefined;
  /** The epoch whose seed block this client moved, whose seed it then stores without waiting again. */
  #movedSeedOf: bigint | undefined;
  /**
   * Where grinding for an epoch stands, with the solutions found and not yet claimed, and those a
   * call under way is submitting. Work on another seed does not count.
   */
  #mining: { epoch: bigint; seed: string; next: bigint; found: Solution[]; submitting: Solution[] } | undefined;
  /** What the last turn of signing that could tell found: whether a batch still had a step of this client's due, and when. */
  #signing = { due: false, at: 0 };
  /** Whether a turn of signing is under way. */
  #signingNow = false;
  /** How many parts of the signing that make or send posts are under way. */
  #posting = 0;
  /**
   * The chain time before which the signing hands no post to the node, as the last turn of signing that
   * could tell found: when the next phase that may ask the client for one starts, or 0 where a post of
   * the phase under way is still to go.
   */
  #quietUntil = 0n;
  /** The work of an epoch while its places are being read, so that every loop is given the one work. */
  readonly #workLoading = new Map<bigint, Promise<EpochWork>>();

  constructor(options: SignerClientOptions) {
    this.#options = options;
    this.#batches = new BatchSource(options.ceremony, options.network);
    this.#keys = options.keys ?? KeyStore.inMemory();
    this.#postTipCap = options.postTipCap ?? DEFAULT_POST_TIP_CAP;
    this.#epochTipBudget = options.epochTipBudget;
    this.#postWaitMs = options.postWaitMs ?? DEFAULT_POST_WAIT_MS;
    this.#blockSeconds = options.blockSeconds ?? (options.ceremony.evm.chain.id === ANVIL_CHAIN_ID ? undefined : PUBLIC_BLOCK_SECONDS);
    this.#capLeadSeconds = options.capLeadSeconds ?? (this.#blockSeconds === undefined ? undefined : CAP_LEAD_BLOCKS * this.#blockSeconds);
    this.#earlyPostGas = options.earlyPostGas ?? DEFAULT_EARLY_POST_GAS;
    this.#seedWaitBlocks = options.seedWaitBlocks ?? DEFAULT_SEED_WAIT_BLOCKS;
    this.#settledBlocks = options.settledBlocks ?? DEFAULT_SETTLED_BLOCKS;
  }

  /**
   * Runs the client's three loops until `signal` fires, each turn of a loop `pollMs` after its last one
   * ended: the signing (`signTurn`), the check-ins (`checkInTurn`), and the mining with its seed
   * (`drawTurn`). None waits for another's turns. A turn that fails is logged with the loop it was in,
   * and its loop goes on.
   */
  async run(pollMs: number, signal: AbortSignal): Promise<void> {
    const { log } = this.#options;
    await Promise.all([
      runLoop(() => this.signTurn(), pollMs, signal, (event, details) => log(event, { ...details, loop: 'signing' })),
      runLoop(() => this.checkInTurn(), pollMs, signal, (event, details) => log(event, { ...details, loop: 'check-in' })),
      runLoop(() => this.drawTurn(), pollMs, signal, (event, details) => log(event, { ...details, loop: 'draw' })),
    ]);
  }

  /**
   * One turn of signing, with turns of the check-ins and the mining beside it, the client's loops as `run`
   * runs them, for a caller that drives the client turn by turn (`tickTogether`).
   */
  async tick(): Promise<void> {
    await tickTogether([this]);
  }

  /**
   * One turn of signing: passes the keys of the epochs whose ceremony is over (`#retire`), and does what is
   * due for this client's places in the epoch being signed (`#sign`). Its posts have deadlines, and its
   * reads and receipts can take long, so this loop does nothing else: no check-in or mining waits for
   * its turns, and they wait for none of the draw's.
   */
  async signTurn(): Promise<void> {
    const { ceremony } = this.#options;
    this.#signingNow = true;
    try {
      const [ceremonyEpoch, miningEpoch] = await Promise.all([ceremony.ceremonyEpoch(), ceremony.selection.miningEpoch()]);
      await this.#retire(ceremonyEpoch, miningEpoch);
      const signing = ceremonyEpoch === 0n ? false : await this.#sign(ceremonyEpoch);
      // A turn that could not tell leaves the last finding, which grows stale on its own.
      if (signing !== undefined) this.#signing = { due: signing, at: Date.now() };
    } finally {
      this.#signingNow = false;
    }
  }

  /**
   * One turn of the check-ins: stores the seed of the draw under way where nobody has, and checks in for
   * this client's picks due in it (`#checkIn`). A draw's check-ins close CHECK_IN_WINDOW seconds after its
   * seed, so this is a loop of its own: the reads of the mining and of its seed, which on a public endpoint
   * take seconds each and longer when it is slow, never hold a check-in back.
   *
   * While an epoch's batch still has signing of this client's due (`#signingDue`), the posts come first:
   * the draw's seed is left to others, and the client checks in only between posts or once the draw's
   * window is about to close.
   */
  async checkInTurn(): Promise<void> {
    const draw = await this.#options.ceremony.selection.miningEpoch();
    if (draw === 0n) return;
    await this.#checkIn(draw, this.#signingDue());
  }

  /**
   * One turn of the mining: stores the seed of the epoch being mined where it is left to this client, and
   * mines. The seed comes before the mining, which needs it.
   *
   * While an epoch's batch still has signing of this client's due (`#signingDue`), the posts come first:
   * the turn does nothing, and claims and reveals of solutions already found wait too
   * (`#holdWhileSigning`).
   */
  async drawTurn(): Promise<void> {
    const miningEpoch = await this.#options.ceremony.selection.miningEpoch();
    if (miningEpoch === 0n || this.#signingDue()) return;
    await this.#seedMining(miningEpoch);
    await this.#mine(miningEpoch);
  }

  /**
   * Whether a batch has signing of this client's due: as the last turn of signing that could tell found,
   * while a turn of signing is under way, and for SIGNING_STALE_MS after one ended.
   */
  #signingDue(): boolean {
    return this.#signing.due && (this.#signingNow || Date.now() - this.#signing.at < SIGNING_STALE_MS);
  }

  /**
   * Whether a check-in handed over at chain time `now`, while a batch is being signed, can be in a block
   * before the signing next needs the address: no part of the signing is making or sending a post, and
   * the last turn of signing found none due for CHECK_IN_CLEAR_BLOCKS blocks yet. One address's calls
   * are mined in the order of their nonces, and a node takes no call of one kind from an address with
   * one of the other kind waiting (`sendCall`), so a check-in in the way would hold back the next post
   * until its own block.
   */
  #betweenPosts(now: bigint): boolean {
    return this.#posting === 0 && now + CHECK_IN_CLEAR_BLOCKS * (this.#blockSeconds ?? 0n) < this.#quietUntil;
  }

  /** Runs a part of the signing that makes or sends posts, which a check-in waits for while a batch is being signed. */
  async #makingPosts<T>(run: () => Promise<T>): Promise<T> {
    this.#posting++;
    try {
      return await run();
    } finally {
      this.#posting--;
    }
  }

  /** How many draws a ranking's credit counts in. */
  async #creditWindow(): Promise<number> {
    this.#window ??= await this.#options.ceremony.selection.creditWindow();
    return this.#window;
  }

  /**
   * Passes every list's key for an epoch whose ceremony is over, and every one before it (rule 9),
   * which also deletes a list past the last epoch its credit can sit in. Deletes the lists no credit
   * needs (`#deleteSpentLists`). Forgets the work and the rankings of past epochs: a ranking's
   * storage goes to a later epoch soon after.
   */
  async #retire(ceremonyEpoch: bigint, miningEpoch: bigint): Promise<void> {
    const { log } = this.#options;
    const window = await this.#creditWindow();
    for (const epoch of this.#epochs.keys()) {
      if (epoch < ceremonyEpoch) this.#epochs.delete(epoch);
    }
    const over = ceremonyEpoch === 0n || (await this.#ceremonyFinal(ceremonyEpoch)) ? ceremonyEpoch : ceremonyEpoch - 1n;
    const before = this.#keys.size;
    if (over > this.#passed) {
      this.#keys.pass(over);
      this.#passed = over;
      log('keys passed', { epoch: over, lists: before, deleted: before - this.#keys.size });
    }
    try {
      await this.#deleteSpentLists(miningEpoch);
    } catch (err) {
      // Nothing is lost by keeping a list a turn longer, and the signing that follows has deadlines.
      log('key lists left as they are', { reason: reason(err) });
    }
    for (const epoch of this.#rankings.keys()) {
      if (lastEpochOf(epoch, window) < ceremonyEpoch) this.#rankings.delete(epoch);
    }
  }

  /**
   * Deletes the list of a solution its epoch's final ranking does not hold, and that of a cancelled
   * credit. A deleted list cannot be made again, and a credit without its list signs for no place, so
   * each is deleted only on what cannot change: a ranking read at one block where mining had moved
   * past the epoch after its own as well, and a cancellation `settledBlocks` deep. A read right after
   * an epoch's last reveal can come from a node that has not seen that reveal, or be of a block the
   * chain then replaces.
   */
  async #deleteSpentLists(miningEpoch: bigint): Promise<void> {
    const { ceremony, account, log } = this.#options;
    const byEpoch = new Map<bigint, Hex[]>();
    for (const { root, epoch } of this.#keys.entries()) byEpoch.set(epoch, [...(byEpoch.get(epoch) ?? []), root]);
    const old = [...byEpoch].filter(([epoch]) => epoch + 1n < miningEpoch);
    if (old.length === 0) return;
    const tip = await ceremony.evm.publicClient.getBlockNumber({ cacheTime: 0 });
    const cancelled = new Set(
      (await ceremony.selection.cancellations()).filter((c) => c.blockNumber + this.#settledBlocks <= tip).map((c) => c.credit),
    );
    for (const [epoch, roots] of old) {
      const ranking = await this.#settledRanking(epoch);
      if (!ranking) continue;
      // A list signs for as long as one credit that registered it is live.
      const gone = roots.filter(
        (root) => !ranking.some((entry, place) => entry.keyRoot === root && entry.miner.toLowerCase() === account.address.toLowerCase() && !cancelled.has(creditOf(epoch, place))),
      );
      if (gone.length === 0) continue;
      this.#keys.delete(...gone);
      log('key lists deleted', { epoch, lists: gone.length, why: 'out of the final ranking or cancelled' });
    }
  }

  async #ceremonyFinal(epoch: bigint): Promise<boolean> {
    const { status } = await this.#options.ceremony.stateOf(epoch);
    return status === Status.Complete || status === Status.Failed;
  }

  /**
   * An epoch's final ranking, read once. Undefined while the block read does not show the epoch's
   * mining over, and the caller then leaves what it wanted the ranking for to a later turn.
   */
  async #rankingOf(epoch: bigint): Promise<RankedEntry[] | undefined> {
    const known = this.#rankings.get(epoch);
    if (known) return known.ranking;
    const ranking = await this.#readRanking(epoch, 1n);
    if (ranking) this.#rankings.set(epoch, { ranking, settled: false });
    return ranking;
  }

  /**
   * An epoch's final ranking as read once the epoch after it was final too, which is what a list of
   * keys is deleted on. Undefined until then. Where it differs from the ranking read before, the
   * earlier read was of a ranking that still changed, and this one takes its place.
   */
  async #settledRanking(epoch: bigint): Promise<RankedEntry[] | undefined> {
    const known = this.#rankings.get(epoch);
    if (known?.settled) return known.ranking;
    const ranking = await this.#readRanking(epoch, 2n);
    if (!ranking) return undefined;
    if (known && !sameRanking(known.ranking, ranking)) this.#options.log('ranking read again differs', { epoch });
    this.#rankings.set(epoch, { ranking, settled: true });
    return ranking;
  }

  /**
   * An epoch's ranking at one block where the epoch being mined is at least `past` epochs after it,
   * or undefined where that block does not show it so. The two are read at the same block: at a block
   * where mining has moved past the epoch the contract takes no reveal for it, so its ranking is
   * final there.
   */
  async #readRanking(epoch: bigint, past: bigint): Promise<RankedEntry[] | undefined> {
    const { evm, selection } = this.#options.ceremony;
    const block = await evm.publicClient.getBlockNumber({ cacheTime: 0 });
    if ((await selection.miningEpoch(block)) < epoch + past) return undefined;
    return selection.ranking(epoch, block);
  }

  // -------------------- signing --------------------

  /**
   * Does what is due for this client's places in the epoch being signed. Returns whether the epoch's
   * batch still has signing of this client's to come in the phase under way: off-chain, a seat's
   * partial signatures or word, or a first nonce post about to be handed over; in a nonce phase, any
   * place asked to post, which is on the committee of the signature phase that follows; on chain, a
   * committee place's partial signatures or word. An epoch with no deposits gives false, since its one
   * step is the heartbeat. Undefined when this turn could not tell: the node that answered is behind
   * the block an earlier turn acted on, or the state cannot be read at the turn's block.
   */
  async #sign(epoch: bigint): Promise<boolean | undefined> {
    const { ceremony, log } = this.#options;
    // The state, and every nonce post it is acted on with, are read at this one block.
    const { number: block, timestamp: now, hash } = await ceremony.evm.publicClient.getBlock();
    if (block < this.#signedAt) {
      // A node behind the one an earlier turn read can show a round this client has signed in already.
      log('ceremony left for a later turn', { epoch, block, why: `an earlier turn acted on block ${this.#signedAt}` });
      return undefined;
    }
    const state = await this.#pinned('its state', epoch, block, () => ceremony.stateOf(epoch, block));
    if (!state) return undefined;
    this.#signedAt = block;
    const at: TurnBlock = { number: block, hash };
    // The block is from before the epoch opened.
    if (state.status === Status.None) return false;
    const work = await this.#workOf(epoch);
    if (work.final || work.places.length === 0) return false;

    if (state.status === Status.Complete || state.status === Status.Failed) {
      // The ceremony is final: every nonce made for it is wiped, and so is each place's key for the
      // epoch, which `#retire` passes in the key store (rule 9).
      for (const place of work.places) {
        place.signer.discardNonces(`epoch-${epoch}/`);
        place.signer.deleteKey();
      }
      work.final = true;
      log('ceremony final', { epoch, ranks: work.places.map((p) => p.rank) });
      return false;
    }

    const live = work.places.filter((place) => !place.silent);
    if (state.status === Status.Offchain) {
      // The posts for the first nonce phase have a block to catch, so they come first. They are due
      // only once the attempt can end in no more than a block or two, when little is left to sign for.
      const early = await this.#makingPosts(() => this.#postNoncesEarly(epoch, state, work, live, now));
      // Where blocks come a known time apart, those posts are handed to the node a block before the
      // attempt ends. Otherwise the first nonce phase's own turn makes them.
      this.#quietUntil = state.phaseEnd - (this.#blockSeconds ?? 0n);
      // An attempt whose relay failed still has its signing to come.
      const offchain = await this.#relayPart(epoch, 'off-chain attempt', () => this.#signOffchain(epoch, state, work, live));
      return early || (offchain ?? true);
    }
    if (!work.offchainOver) {
      for (const place of work.places) {
        // The off-chain attempt is over. Its nonces are wiped and never used on-chain.
        place.signer.discardNonces(`epoch-${epoch}/offchain/`);
        // A set made ready for the first nonce phase and never handed to the node can never be on the
        // contract, so it is wiped too (rule 6).
        if (place.early && !place.early.handed) place.signer.discardNonces(onchainSetPrefix(epoch, place.rank, place.early.set));
        place.early = undefined;
      }
      work.offchainOver = true;
    }
    if (state.status === Status.Nonce) {
      const left = await this.#makingPosts(() => this.#postNonces(epoch, state, work, live));
      // A post that failed is made again in the next turn. Otherwise the next posts come once the phase is over.
      this.#quietUntil = left ? 0n : state.phaseEnd;
      const asked = state.members & ~state.removed;
      return state.batchCount !== 0 && live.some((place) => ((asked >> BigInt(place.rank)) & 1n) === 1n);
    }
    const left = state.status === Status.Signature && (await this.#makingPosts(() => this.#postPartials(epoch, state, work, live, at)));
    this.#quietUntil = left ? 0n : state.phaseEnd;
    // What crosses the relay comes after what goes to the chain, whose deadlines cost a place its credit.
    if (state.batchCount === 0) await this.#relayPart(epoch, 'heartbeat', () => this.#postHeartbeats(epoch, state, work, live));
    const givesWord = await this.#batches.givesWord(state);
    if (givesWord) await this.#relayPart(epoch, 'word', () => this.#giveWordOnChain(epoch, state, work, live, at));
    if (state.batchCount === 0) return false;
    const ranked = committeeOf(work.ranking, state.members);
    return live.some(
      (place) =>
        ranked.ranks.includes(place.rank) &&
        ((state.status === Status.Signature && ((state.signed >> BigInt(place.rank)) & 1n) === 0n) ||
          (givesWord && !state.roundVoid && place.wordRound !== state.round)),
    );
  }

  /**
   * Runs a part of the turn whose posts and reads cross the relay, and logs what fails in it. The relay
   * is not trusted, and may be down or answer slowly (a `RelayChannel` gives up on a request after
   * `RELAY_TIMEOUT_MS`), so what fails there costs that part alone: never a post to the chain, which has
   * a deadline, nor the rest of the turn. Gives what the part gives, or undefined when it failed.
   */
  async #relayPart<T>(epoch: bigint, part: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (err) {
      this.#options.log('relay part failed', { epoch, part, reason: reason(err) });
      return undefined;
    }
  }

  /**
   * What `read` gives of the ceremony as of `block`, or undefined when it cannot be read there: the
   * node that answers a call may not know the block yet, and the turn then leaves the ceremony alone
   * and goes on with the rest.
   */
  async #pinned<T>(what: string, epoch: bigint, block: bigint, read: () => Promise<T>): Promise<T | undefined> {
    let failure: unknown;
    for (let attempt = 0; attempt < PINNED_READ_TRIES; attempt++) {
      try {
        return await read();
      } catch (err) {
        failure = err;
      }
    }
    this.#options.log('ceremony left for a later turn', { epoch, block, why: `${what} could not be read at the block: ${reason(failure)}` });
    return undefined;
  }

  /**
   * The places this client holds in an epoch that has opened: the places of its draw that its
   * credits hold.
   */
  async #workOf(epoch: bigint): Promise<EpochWork> {
    const known = this.#epochs.get(epoch);
    if (known) return known;
    // The loops can ask for one epoch's work at once. Each place has one signer, which holds its
    // nonces, so every loop must be given the same work.
    let loading = this.#workLoading.get(epoch);
    if (!loading) {
      loading = this.#loadWork(epoch).finally(() => this.#workLoading.delete(epoch));
      this.#workLoading.set(epoch, loading);
    }
    return loading;
  }

  /** Reads the places this client holds in an epoch that has opened, and keeps the work made of them. */
  async #loadWork(epoch: bigint): Promise<EpochWork> {
    const { ceremony, account, log } = this.#options;
    const ranking = await ceremony.selection.openedPlaces(epoch);
    const places: Place[] = [];
    ranking.forEach((entry, rank) => {
      if (entry.miner.toLowerCase() !== account.address.toLowerCase()) return;
      // The place signs with its credit's key for this epoch, which is gone once it was passed.
      if (epoch <= this.#passed || !this.#keys.has(entry.keyRoot)) {
        log('place without a key', { epoch, rank });
        return;
      }
      const signer = this.#keys.signer(entry.keyRoot, epoch);
      const silent = this.#options.silent?.has(`${epoch}:${rank}`) ?? false;
      const wordless = this.#options.wordless?.has(`${epoch}:${rank}`) ?? false;
      if (silent) log('staying silent', { epoch, rank });
      places.push({ rank, label: placeLabel(rank, entry.key), signer, silent, wordless, heartbeatPosted: false, offchainNoncesPosted: false, offchainSigned: false, sets: [], sending: false });
    });
    const work: EpochWork = { ranking, places, messages: new Map(), words: new Map(), offchainOver: false, final: false, tipsTaken: 0n, budgetSpent: false };
    this.#epochs.set(epoch, work);
    if (places.length > 0) log('places held', { epoch, ranks: places.map((p) => p.rank) });
    return work;
  }

  async #messagesFor(epoch: bigint, state: CeremonyState, work: EpochWork, ranked: RankedCommittee): Promise<Uint8Array[]> {
    const known = work.messages.get(state.members);
    if (known) return known;
    const messages = await this.#batches.messages(epoch, state, ranked.committee);
    work.messages.set(state.members, messages);
    return messages;
  }

  /** Puts a post on the relay under a place's name, with the place's own signature of it. */
  async #relay(place: Place, topic: string, payload: string): Promise<void> {
    await this.#options.channel.post(place.signer.signPost({ topic, sender: place.label, payload }));
  }

  /**
   * In an epoch with no deposits, puts the heartbeat signature of this client's miner on the relay for
   * each of its places on the committee. It is the same signature in every round, so it is posted once.
   */
  async #postHeartbeats(epoch: bigint, state: CeremonyState, work: EpochWork, live: Place[]): Promise<void> {
    const { ceremony, account, log } = this.#options;
    const ranked = committeeOf(work.ranking, state.members);
    const due = live.filter((place) => ranked.ranks.includes(place.rank) && !place.heartbeatPosted);
    if (due.length === 0) return;
    const [message] = await this.#messagesFor(epoch, state, work, ranked);
    const payload = bytesToHex(await heartbeatSignature(account, message!));
    const topic = heartbeatTopic(await ceremony.protocol(), epoch);
    for (const place of due) {
      await this.#relay(place, topic, payload);
      place.heartbeatPosted = true;
      log('heartbeat signed', { epoch, rank: place.rank });
    }
  }

  /**
   * The seats sign among themselves over the relay. Nothing is posted to the chain. Returns whether a
   * seat of this client's still has partial signatures or the committee's word to give for a batch.
   */
  async #signOffchain(epoch: bigint, state: CeremonyState, work: EpochWork, live: Place[]): Promise<boolean> {
    const { ceremony, channel, log } = this.#options;
    if (state.batchCount === 0) {
      await this.#postHeartbeats(epoch, state, work, live);
      return false;
    }
    const givesWord = await this.#batches.givesWord(state);
    const ranked = committeeOf(work.ranking, state.members);
    const seats = live.filter((place) => ranked.ranks.includes(place.rank));
    if (seats.every((place) => place.offchainSigned && (!givesWord || place.wordRound !== undefined))) return false;
    const protocol = await ceremony.protocol();
    const messages = await this.#messagesFor(epoch, state, work, ranked);
    // The last nonce is the one for the committee's word.
    const count = messages.length + (givesWord ? 1 : 0);
    const nonceTopic = offchainNonceTopic(protocol, epoch);
    const partialTopic = offchainPartialTopic(protocol, epoch);
    for (const place of seats) {
      place.offchainNonces ??= concatBytes(...Array.from({ length: count }, (_, j) => place.signer.createNonce(offchainSlot(epoch, place.rank, j))));
      if (place.offchainNoncesPosted) continue;
      await this.#relay(place, nonceTopic, bytesToHex(place.offchainNonces));
      place.offchainNoncesPosted = true;
    }

    // Signing waits until every seat's nonces are on the relay.
    const bySeat = onRelay(ranked, nonceTopic, await channel.read(nonceTopic), NONCE_SIZE * count);
    if (!bySeat) return true;
    const aggNonces = noncesByMessage(ranked, bySeat, count).aggNonces;

    for (const place of seats) {
      if (place.offchainSigned) continue;
      // One attempt, whatever comes of it.
      place.offchainSigned = true;
      const why = !equalBytes(bySeat.get(place.rank)!, place.offchainNonces!)
        ? 'the relay shows other nonces for this place'
        : aggNonces.some((aggNonce) => aggNonce === undefined)
          ? 'a seat posted a nonce that is not valid'
          : undefined;
      if (why) {
        place.wordRound = 0;
        log('off-chain signing given up', { epoch, rank: place.rank, why });
        continue;
      }
      // The committee of the off-chain attempt is the seats, whom the opening fixed.
      const partials = await place.signer.signMany(
        messages.map((msg, j) => ({ id: offchainSlot(epoch, place.rank, j), committee: ranked.committee, msg, under: 'output' as const })),
        aggNonces.slice(0, messages.length) as Uint8Array[],
      );
      await this.#relay(place, partialTopic, bytesToHex(concatBytes(...partials)));
      log('signed off-chain', { epoch, rank: place.rank, messages: messages.length });
    }

    const due = seats.filter((place) => place.wordRound === undefined);
    if (!givesWord || due.length === 0) return false;
    // The word waits until every seat's partial signatures are on the relay.
    const partials = onRelay(ranked, partialTopic, await channel.read(partialTopic), PARTIAL_SIG_SIZE * messages.length);
    if (!partials) return true;
    const message = await this.#wordOf(epoch, state, work, ranked, messages, aggNonces as Uint8Array[], partials);
    await this.#giveWord(epoch, 0, ranked, due, (rank) => offchainSlot(epoch, rank, messages.length), message, aggNonces[messages.length]!);
    return false;
  }

  /**
   * What the committee of the round at `state` signs to give its word for the batch, worked out once a
   * round: the round's partial signatures are made into the final ones, each of which is checked against
   * the committee's output key, and the records follow from those. Undefined when one of them does not
   * hold, and the committee then gives no word for them.
   */
  #wordOf(
    epoch: bigint,
    state: CeremonyState,
    work: EpochWork,
    ranked: RankedCommittee,
    messages: Uint8Array[],
    aggNonces: Uint8Array[],
    partials: Map<number, Uint8Array>,
  ): Promise<Uint8Array | undefined> {
    const { ceremony, log } = this.#options;
    let word = work.words.get(state.round);
    if (!word) {
      word = (async () => {
        let signatures: Uint8Array[];
        try {
          signatures = await MusigPool.shared().combine(
            keysUnder(ranked.committee, 'output'),
            messages.map((msg, j) => ({
              msg,
              aggNonce: aggNonces[j]!,
              partials: ranked.memberRanks.map((rank) => partials.get(rank)!.subarray(j * PARTIAL_SIG_SIZE, (j + 1) * PARTIAL_SIG_SIZE)),
            })),
          );
        } catch (err) {
          log('no word for the batch', { epoch, round: state.round, why: reason(err) });
          return undefined;
        }
        const { root, blobHash } = batchWord(await this.#batches.records(epoch, state, ranked.committee, signatures), ceremony.prover);
        const { chainId, ceremony: address } = await ceremony.protocol();
        return batchMessage(chainId, address, epoch, root, blobHash);
      })();
      work.words.set(state.round, word);
      // A log that is behind fails the records, and a later turn works them out again.
      word.catch(() => work.words.delete(state.round));
    }
    return word;
  }

  /**
   * Signs the committee's word for the places `due`, each once in a round, with the nonce made for it under
   * the session `slotOf` names for its rank. The word is signed under the committee's internal key, and
   * it is the only message that is: under that key it can stand in for no signature of the batch.
   */
  async #giveWord(
    epoch: bigint,
    round: number,
    ranked: RankedCommittee,
    due: Place[],
    slotOf: (rank: number) => string,
    message: Uint8Array | undefined,
    aggNonce: Uint8Array,
  ): Promise<void> {
    const { ceremony, log } = this.#options;
    const topic = wordPartialTopic(await ceremony.protocol(), epoch, round);
    for (const place of due) {
      // One attempt, whatever comes of it.
      place.wordRound = round;
      if (place.wordless) log('keeping the word back', { epoch, round, rank: place.rank });
      if (!message || place.wordless) continue;
      const partial = place.signer.sign({ id: slotOf(place.rank), committee: ranked.committee, msg: message, under: 'internal' }, aggNonce);
      await this.#relay(place, topic, bytesToHex(partial));
      log('word given', { epoch, round, rank: place.rank });
    }
  }

  /**
   * The committee of an on-chain round gives its word for the batch over the relay, once every member's
   * partial signatures are on the contract. Its nonces for that one signature cross the relay too, from
   * the moment the committee is known.
   */
  async #giveWordOnChain(epoch: bigint, state: CeremonyState, work: EpochWork, live: Place[], at: TurnBlock): Promise<void> {
    const { ceremony, channel, log } = this.#options;
    if (state.roundVoid) return;
    const ranked = committeeOf(work.ranking, state.members);
    const due = live.filter((place) => ranked.ranks.includes(place.rank) && place.wordRound !== state.round);
    if (due.length === 0) return;
    const protocol = await ceremony.protocol();
    const topic = wordNonceTopic(protocol, epoch, state.round);
    const slotOf = (rank: number): string => wordSlot(epoch, rank, state.round);
    for (const place of due) {
      if (place.wordNonce?.round !== state.round) {
        // What is left from a round that ended without a word is wiped: it will never sign.
        place.signer.discardNonces(`epoch-${epoch}/word/`);
        place.wordNonce = { round: state.round, nonce: place.signer.createNonce(slotOf(place.rank)), posted: false };
      }
      if (place.wordNonce.posted) continue;
      await this.#relay(place, topic, bytesToHex(place.wordNonce.nonce));
      place.wordNonce.posted = true;
    }
    if ((state.signed & state.members) !== state.members) return;
    const wordNonces = onRelay(ranked, topic, await channel.read(topic), NONCE_SIZE);
    if (!wordNonces) return;

    const messages = await this.#messagesFor(epoch, state, work, ranked);
    const partials = new Map((await ceremony.partialPosts(epoch)).filter((post) => post.round === state.round).map((post) => [post.rank, post.data]));
    // The event log can be behind the state, and the next turn then reads it again.
    if (!ranked.ranks.every((rank) => partials.has(rank))) return;
    const nonces = await this.#heldNonces(epoch, ranked.ranks, at);
    if (!nonces) return;
    const { aggNonces } = noncesByMessage(ranked, new Map([...nonces].map(([rank, post]) => [rank, post.data])), messages.length);
    const [aggNonce] = noncesByMessage(ranked, wordNonces, 1).aggNonces;
    const own = due.filter((place) => {
      if (equalBytes(wordNonces.get(place.rank)!, place.wordNonce!.nonce)) return true;
      place.wordRound = state.round;
      log('no word for the batch', { epoch, round: state.round, rank: place.rank, why: 'the relay shows another nonce for this place' });
      return false;
    });
    const signable = aggNonce !== undefined && aggNonces.every((each) => each !== undefined);
    const message = signable ? await this.#wordOf(epoch, state, work, ranked, messages, aggNonces as Uint8Array[], partials) : undefined;
    await this.#giveWord(epoch, state.round, ranked, own, slotOf, message, aggNonce ?? new Uint8Array(0));
  }

  /**
   * Each of `ranks`' nonce posts as the contract holds it at `at`, the block the turn read the ceremony's
   * state at (`heldNoncePosts`). Undefined while the event log does not show one of them, or while the
   * contract cannot be read at the block: the turn then signs nothing, and a later one reads again.
   *
   * Nodes on two forks can each answer for a block of one number, so once these reads are done the
   * block's hash is read again. Where it is not the one the turn started from, the block was replaced
   * while the turn read, its reads may be of two blocks, and it signs nothing either.
   */
  async #heldNonces(epoch: bigint, ranks: number[], at: TurnBlock): Promise<Map<number, Post> | undefined> {
    const { ceremony, log } = this.#options;
    const logged = await ceremony.noncePosts(epoch);
    const held = await this.#pinned('the nonce posts it holds', epoch, at.number, () => heldNoncePosts(ceremony, epoch, logged, ranks, at.number));
    if (!held) return undefined;
    const again = await this.#pinned('its block again', epoch, at.number, () => ceremony.evm.publicClient.getBlock({ blockNumber: at.number }));
    if (!again) return undefined;
    if (again.hash !== at.hash) {
      log('ceremony left for a later turn', { epoch, block: at.number, why: 'the block was replaced while the turn read it' });
      return undefined;
    }
    return held;
  }

  /**
   * Sends one call of the miner's for the epoch of `work` through `send`: a post in a blob for one of its
   * places there, or a check-in in the draw the epoch's opening named. Returns the tip per gas of the
   * version a block took where the call had a ladder.
   *
   * The call goes out with `deadline`, its phase's or its check-in window's, and a ladder up to the cap
   * for one post, while the epoch's budget has a whole cap left: the cap is taken from the budget when
   * the call is sent, and what the call did not pay comes back once a block has taken it, whether the
   * call landed there or reverted. A call that was never handed to the node gives its whole cap back.
   * One whose receipt never came keeps it: what it paid is not known. With no whole cap left the call is
   * sent once, at the tip the node suggests, and is never priced again. It still goes out with its
   * deadline, so it is waited for no longer than a call with a ladder is.
   *
   * The budget is the one the client was given, or else `TIP_CAPS_PER_PLACE` caps for each of its places
   * in the epoch and `TIP_CAPS_FOR_CHECK_INS` for its check-ins.
   *
   * With `shape.capBy`, the ladder offers the cap no later than that chain time, where its own lead
   * before the deadline would offer it later.
   */
  async #sendPost(
    epoch: bigint,
    work: EpochWork,
    deadline: bigint,
    send: (options: SendOptions) => Promise<Hex>,
    shape: { startTip?: bigint; gas?: bigint; capBy?: bigint } = {},
  ): Promise<bigint | undefined> {
    const { ceremony, log } = this.#options;
    const lead = this.#capLeadSeconds;
    const capLeadSeconds = shape.capBy !== undefined && deadline - shape.capBy > (lead ?? CAP_LEAD_SECONDS) ? deadline - shape.capBy : lead;
    const cap = this.#postTipCap;
    const budget = this.#epochTipBudget ?? cap * (TIP_CAPS_PER_PLACE * BigInt(work.places.length) + TIP_CAPS_FOR_CHECK_INS);
    const gas: SendOptions = shape.gas === undefined ? {} : { gas: shape.gas };
    if (work.tipsTaken + cap > budget) {
      if (!work.budgetSpent) log('tip budget used up', { epoch, budget, taken: work.tipsTaken });
      work.budgetSpent = true;
      // A ladder with no steps: the first version's tip is the node's, and no other version follows.
      await send({ ...gas, reprice: { deadline, cap, steps: [], receiptWaitMs: this.#postWaitMs } });
      return undefined;
    }
    work.tipsTaken += cap;
    // What stays taken once the call's outcome is known: all of it, unless the call is known to have cost less.
    let taken = cap;
    const landed: { tip?: bigint } = {};
    const reprice: Repricing = {
      deadline,
      cap,
      receiptWaitMs: this.#postWaitMs,
      landed: (tip) => {
        landed.tip = tip;
      },
      ...(shape.startTip === undefined ? {} : { startTip: shape.startTip }),
      ...(capLeadSeconds === undefined ? {} : { capLeadSeconds }),
    };
    try {
      const hash = await send({ ...gas, reprice });
      if (landed.tip !== undefined) {
        try {
          // The tip offered for each unit of gas the call used is the most it paid its block's builder.
          const paid = landed.tip * (await ceremony.gasUsed(hash));
          if (paid < cap) taken = paid;
        } catch {
          // The receipt could not be read, so the whole cap stays taken.
        }
      }
      return landed.tip;
    } catch (err) {
      if (err instanceof NotSentError) taken = 0n;
      if (err instanceof RevertedCallError && err.tip !== undefined) {
        // A call that reverted in its block paid for the gas it used there all the same.
        const paid = err.tip * err.receipt.gasUsed;
        if (paid < cap) taken = paid;
      }
      throw err;
    } finally {
      work.tipsTaken -= cap - taken;
    }
  }

  /**
   * A new set of nonces for a place, one for each of the epoch's `count` messages, under session names of
   * its own. Every nonce post holds a new set: a place that was on a committee may have signed with its
   * last one.
   */
  #newSet(epoch: bigint, place: Place, count: number): Uint8Array {
    const set = place.sets.length + 1;
    const nonces = concatBytes(...Array.from({ length: count }, (_, j) => place.signer.createNonce(onchainSlot(epoch, place.rank, set, j))));
    place.sets.push(nonces);
    return nonces;
  }

  /**
   * Posts set number `set` of a place's nonces, for round `round` and by the phase's `deadline`: the
   * set itself, or the post made ready from it. Each set is posted through here once. A post that
   * fails leaves the next turn to post a new set, if the contract still expects one. The set of a post
   * that never left this process is wiped at once (rule 6): the contract can never hold it, so it can
   * never be signed with. Any other set stays until the place signs or the ceremony ends, since its
   * post may still land.
   *
   * A blob is posted for one place only. Two places of one key that named one blob would hold one
   * nonce between them, and the contract would let each sign with it. Each place's signer makes nonces
   * of its own, so this refuses what should never come up.
   */
  async #sendNonces(epoch: bigint, round: number, deadline: bigint, work: EpochWork, place: Place, set: number, ready?: ReadyPost, gas?: bigint): Promise<void> {
    const { ceremony, account, log } = this.#options;
    const nonces = place.sets[set - 1];
    if (!nonces) throw new Error(`Rank ${place.rank} has made no set ${set} of nonces`);
    if (work.places.some((other) => other !== place && other.sets.some((made) => equalBytes(made, nonces)))) {
      place.signer.discardNonces(onchainSetPrefix(epoch, place.rank, set));
      log('nonce post failed', { epoch, round, rank: place.rank, reason: 'another place of this client made the same nonces, and a blob is posted for one place only' });
      return;
    }
    place.nonceRound = round;
    try {
      const tip = await this.#sendPost(epoch, work, deadline, (options) => ceremony.postNonces(account, epoch, round, place.rank, ready ?? nonces, options), { gas });
      if (tip !== undefined) place.nonceTip = tip;
      log('nonces posted', { epoch, round, rank: place.rank });
    } catch (err) {
      place.nonceRound = undefined;
      if (err instanceof NotSentError) place.signer.discardNonces(onchainSetPrefix(epoch, place.rank, set));
      log('nonce post failed', { epoch, round, rank: place.rank, reason: reason(err) });
    }
  }

  /**
   * While the off-chain attempt still runs, makes ready the nonce post of each place the first nonce
   * phase will ask, and hands it to the node once the next block can only be in that phase. A post that
   * is made only once the phase is seen to be open misses the phase's first blocks, and a phase's blocks
   * are all a post has to get past whoever fills them with dearer transactions.
   *
   * Who is asked is known from the opening (`firstNonceRanks`). The posts are made once at most one
   * more block of the off-chain attempt can come, and handed over once none can: when the latest block
   * is less than a block's time before the deadline, so that every later block is past it. A post
   * handed over sooner could land while the attempt still runs, and revert. The phase is not open at
   * the node yet, so the call cannot be estimated, and goes with a set gas limit.
   *
   * It never throws: the phase's own turn posts for whatever place this left out. Returns whether a
   * place of this client's is asked in the first nonce phase of an epoch with a batch, once the posts
   * are due to be made.
   */
  async #postNoncesEarly(epoch: bigint, state: CeremonyState, work: EpochWork, live: Place[], now: bigint): Promise<boolean> {
    const blockSeconds = this.#blockSeconds;
    if (blockSeconds === undefined || now + READY_BLOCKS_AHEAD * blockSeconds <= state.phaseEnd) return false;
    const { ceremony, log } = this.#options;
    // A post that fails here is made again in the nonce phase, so the batch's signing is still to come.
    let signing = state.batchCount !== 0;
    try {
      const protocol = await ceremony.protocol();
      const asked = firstNonceRanks(state, protocol.seats + protocol.standbys, protocol.seats + (await ceremony.readyPool()));
      const due = live.filter((place) => asked.includes(place.rank));
      signing &&= due.length > 0;
      const unmade = due.filter((place) => !place.early && place.sets.length === 0);
      if (unmade.length > 0) {
        const count = await ceremony.messageCount(epoch);
        for (const place of unmade) {
          const nonces = this.#newSet(epoch, place, count);
          try {
            place.early = { set: place.sets.length, post: ceremony.readyPost(nonces), handed: false };
          } catch (err) {
            // The set was never posted, and nothing will post it.
            place.signer.discardNonces(onchainSetPrefix(epoch, place.rank, place.sets.length));
            throw err;
          }
        }
        log('first nonce posts made ready', { epoch, ranks: unmade.map((place) => place.rank) });
      }
      if (now + blockSeconds <= state.phaseEnd) return signing;
      const waiting = due.filter((place) => place.early !== undefined && !place.early.handed);
      if (waiting.length === 0) return signing;
      const deadline = state.phaseEnd + (await ceremony.nonceTime());
      await Promise.all(
        waiting.map((place) => {
          const early = place.early!;
          early.handed = true;
          return this.#sendNonces(epoch, FIRST_ROUND, deadline, work, place, early.set, early.post, this.#earlyPostGas);
        }),
      );
    } catch (err) {
      log('first nonce posts not sent early', { epoch, reason: reason(err) });
    }
    return signing;
  }

  /**
   * Posts fresh nonces for every place that is due to post in this nonce phase. Returns whether one of
   * them is left without a post, which the next turn then makes.
   */
  async #postNonces(epoch: bigint, state: CeremonyState, work: EpochWork, live: Place[]): Promise<boolean> {
    const { ceremony } = this.#options;
    const due = live.filter((place) => {
      const bit = 1n << BigInt(place.rank);
      return (state.members & bit) !== 0n && (state.removed & bit) === 0n && (state.nonces & bit) === 0n && place.nonceRound !== state.round;
    });
    if (due.length === 0) return false;
    const count = await ceremony.messageCount(epoch);
    // One miner's posts are handed to the node in this order, each with the next account nonce, and the
    // send layer prices the one with the lowest again first.
    await Promise.all(
      due.map((place) => {
        this.#newSet(epoch, place, count);
        return this.#sendNonces(epoch, state.round, state.phaseEnd, work, place, place.sets.length);
      }),
    );
    // A post that failed leaves its place's round unmarked (`#sendNonces`).
    return due.some((place) => place.nonceRound !== state.round);
  }

  /**
   * Posts partial signatures for every committee place that has not signed in this round. It is called
   * in a signature phase alone: only there is the committee fixed, by the nonce deadline before it, and
   * with the committee the aggregate nonces a partial signature is made over.
   *
   * Nothing is made or posted in a round an accusation has voided. Such a round completes nothing, and
   * a member that posts nothing in it is not at fault. The next round asks its members for new nonces
   * (rule 6), and the sets they posted for the voided round are wiped once they sign or the ceremony
   * ends.
   *
   * Returns whether a place is left with a post that a later turn makes or sends again: one whose
   * signing waits for a later read, or whose post failed.
   */
  async #postPartials(epoch: bigint, state: CeremonyState, work: EpochWork, live: Place[], at: TurnBlock): Promise<boolean> {
    if (state.roundVoid) return false;
    const { ceremony, account, log } = this.#options;
    const ranked = committeeOf(work.ranking, state.members);
    const due = live.filter((place) => ranked.ranks.includes(place.rank) && ((state.signed >> BigInt(place.rank)) & 1n) === 0n && !place.sending);
    if (due.length === 0) return false;
    const messages = await this.#messagesFor(epoch, state, work, ranked);
    // Each member's nonce post is the one the contract holds at the block the state was read at, not
    // its latest in the event log: a signature made from another post would fail the contract's check.
    // While the log does not show one of them, signing waits for the next turn.
    const posts = await this.#heldNonces(epoch, ranked.ranks, at);
    if (!posts) return true;
    const posted = new Map([...posts].map(([rank, post]) => [rank, post.data]));
    const { aggNonces } = noncesByMessage(ranked, posted, messages.length);
    // A blank stands in for a message nobody can sign, because a member's nonce for it is not valid.
    const signable = messages.flatMap((_, j) => (aggNonces[j] === undefined ? [] : [j]));

    const left = await Promise.all(
      due.map(async (place): Promise<boolean> => {
        if (place.signedRound !== state.round) {
          const onChain = posted.get(place.rank)!;
          // The set the contract holds is found by its public nonces, not by what this client believes it sent.
          const set = place.sets.findIndex((nonces) => equalBytes(nonces, onChain)) + 1;
          if (set !== 0 && messages.some((_, j) => !place.signer.hasNonce(onchainSlot(epoch, place.rank, set, j)))) {
            // A set with a nonce gone has signed, which it did in an earlier round, or was wiped because
            // its post never left this process. Either way the contract does not hold it in this round,
            // so the read is not of this round. Nothing is signed and nothing is wiped, and a later turn
            // reads again.
            log('signing left for a later turn', { epoch, round: state.round, rank: place.rank, why: 'the nonces read for this place are not unused' });
            return true;
          }
          place.signedRound = state.round;
          place.partials = undefined;
          if (set === 0) {
            log('cannot sign', { epoch, round: state.round, rank: place.rank, why: 'the nonces on the contract are not this client\'s' });
            return false;
          }
          try {
            const made = await place.signer.signMany(
              signable.map((j) => ({ id: onchainSlot(epoch, place.rank, set, j), committee: ranked.committee, msg: messages[j]!, under: 'output' as const })),
              signable.map((j) => aggNonces[j]!),
            );
            const partials: Uint8Array[] = messages.map(() => new Uint8Array(PARTIAL_SIG_SIZE));
            signable.forEach((j, k) => (partials[j] = made[k]!));
            place.partials = concatBytes(...partials);
          } catch (err) {
            log('cannot sign', { epoch, round: state.round, rank: place.rank, why: reason(err) });
          }
          // Whatever is left of any set is wiped: it will never sign.
          place.signer.discardNonces(`epoch-${epoch}/onchain/`);
        }
        if (!place.partials) return false;
        const partials = place.partials;
        place.sending = true;
        try {
          // It starts at the level this place's nonce post needed to get into a block.
          await this.#sendPost(epoch, work, state.phaseEnd, (options) => ceremony.postPartialSignatures(account, epoch, state.round, place.rank, partials, options), {
            startTip: place.nonceTip,
          });
          log('partial signatures posted', { epoch, round: state.round, rank: place.rank });
          return false;
        } catch (err) {
          // The same bytes are sent again next turn, while the contract still expects them.
          log('partial signature post failed', { epoch, round: state.round, rank: place.rank, reason: reason(err) });
          return true;
        } finally {
          place.sending = false;
        }
      }),
    );
    return left.some((again) => again);
  }

  // -------------------- checking in --------------------

  /**
   * Checks in, in the draw of the epoch being mined, for the picks due (`duePicks`) that landed on
   * this client's credits, all in one call. A pick counts for nobody when its credit was cancelled, or
   * will be at the opening, since the place it held in the epoch being signed was removed for a fault. One
   * on a credit whose list of keys this client does not hold is left alone: it could not sign for the
   * place. Stores the draw's seed first when nobody has.
   *
   * Each pick is checked in with the entry of the final ranking the client picked it by, and that one
   * entry is what the contract is shown. Where the contract says the entry is not the credit's, or not
   * this miner's, the ranking the client kept is wrong: it is dropped, and the next turn reads it again.
   * Where the contract says a credit is cancelled, its pick is left out and the others go again.
   *
   * The call is priced again while it waits (`#sendPost`), up to the cap for one post and until the last
   * block that can still hold it before the window ends, from the budget of the epoch whose opening named
   * the draw. A turn of the check-ins waits for it, up to `postWaitMs` past that. A turn of signing does
   * not, but the address's next post waits for the check-in's block.
   *
   * With `whileSigning`, set while a batch is being signed, the posts come first. The draw's seed is
   * left to others, and the client checks in only between posts (`#betweenPosts`), with a ladder that
   * offers the cap in time for a block before the next post is due, or once the draw's window closes
   * within CHECK_IN_CLOSING seconds, whatever the posts are doing.
   */
  async #checkIn(draw: bigint, whileSigning = false): Promise<void> {
    const { ceremony, account, log } = this.#options;
    const selection = ceremony.selection;
    const info = await selection.drawInfo(draw);
    if (info.seedBlock === 0n) return;
    if (info.seededAt === 0n) return whileSigning ? undefined : this.#seedDraw(draw, info.seedBlock);
    if (this.#options.away?.has(draw)) return;
    this.#checkInWindow ??= await selection.checkInWindow();
    const now = await selection.chainTime();
    const elapsed = now - info.seededAt;
    if (elapsed >= this.#checkInWindow) return;
    const between = whileSigning && this.#checkInWindow - elapsed > CHECK_IN_CLOSING;
    if (between && !this.#betweenPosts(now)) return;

    // The window is short and each read of a public endpoint takes its time, so the reads that do not
    // wait on one another go out together.
    const [cancelled, faulted, rules] = await Promise.all([selection.cancellations(), ceremony.faultedCredits(draw - 1n), selection.drawRules()]);
    const gone = new Set([...cancelled.map((c) => c.credit), ...faulted]);
    const counted = countedPicks(picksOf(info.seed, draw, rules), gone);
    const due = duePicks(counted, info.present, info.places, elapsed, this.#checkInWindow).filter(({ pick }) => !this.#sent.has(`${draw}/${pick}`));
    if (due.length === 0) return;
    const epochs = [...new Set(due.map(({ credit }) => creditParts(credit).epoch))];
    const read = await Promise.all(epochs.map((epoch) => this.#rankingOf(epoch)));
    const rankings = new Map(epochs.map((epoch, i) => [epoch, read[i]]));
    let own: OwnCheckIn[] = [];
    for (const { pick, credit } of due) {
      const { epoch: from, place } = creditParts(credit);
      // No ranking yet: the pick waits for a turn whose read shows the ranking final.
      const entry = rankings.get(from)?.[place];
      if (!entry || entry.miner.toLowerCase() !== account.address.toLowerCase()) continue;
      const key = this.#keys.shown(entry.keyRoot, draw);
      if (key) own.push({ pick, credit, key, entry });
    }
    if (own.length === 0) return;
    // The draw's check-ins are open while the epoch its opening named is signed, and share that epoch's budget.
    const epoch = draw - 1n;
    const work = await this.#workOf(epoch);
    // The contract takes a check-in in a block before the window's end. Where blocks come a known time
    // apart, the last such block is a whole number of them after the block that stored the seed.
    const last = this.#checkInWindow - 1n;
    const deadline = info.seededAt + (this.#blockSeconds === undefined ? last : last - (last % this.#blockSeconds));
    while (own.length > 0) {
      // A post the reads above gave time to start is waited for, as the posts come first. Between posts,
      // the cap is offered two blocks before the next post is due, so that the check-in is in a block by then.
      if (between && !this.#betweenPosts(await selection.chainTime())) return;
      const shape = between ? { capBy: this.#quietUntil - 2n * (this.#blockSeconds ?? 0n) } : {};
      for (const { pick } of own) this.#sent.add(`${draw}/${pick}`);
      try {
        const sending = own;
        await this.#sendPost(epoch, work, deadline, (options) => selection.checkIn(account, draw, sending, options), shape);
        log('checked in', { draw, picks: own.map((o) => o.pick), credits: own.map((o) => `${creditParts(o.credit).epoch}:${creditParts(o.credit).place}`) });
        return;
      } catch (err) {
        // The next turn tries again, while the check-ins are open.
        for (const { pick } of own) this.#sent.delete(`${draw}/${pick}`);
        log('check-in failed', { draw, reason: reason(err) });
        const refusal = checkInRefusal(err);
        const refused = refusal && own.find((o) => o.credit === refusal.credit);
        if (!refusal || !refused) return;
        if (refusal.error !== 'Selection__NotLive') {
          this.#rankings.delete(creditParts(refusal.credit).epoch);
          log('ranking dropped', { draw, epoch: creditParts(refusal.credit).epoch, why: refusal.error });
          return;
        }
        // A cancelled credit's pick counts for nobody. It is left out of this draw for good, and the rest go again.
        this.#sent.add(`${draw}/${refused.pick}`);
        own = own.filter((o) => o !== refused);
      }
    }
  }

  /** Stores a draw's seed from its seed block's header, once the chain is past that block. */
  async #seedDraw(draw: bigint, seedBlock: bigint): Promise<void> {
    const { ceremony, account, log } = this.#options;
    const key = `seed/${draw}`;
    if (this.#sent.has(key)) return;
    if ((await ceremony.evm.publicClient.getBlockNumber({ cacheTime: 0 })) <= seedBlock) return;
    this.#sent.add(key);
    try {
      await ceremony.selection.fixDrawSeed(account, await blockHeaderRlp(ceremony.evm, seedBlock));
      log('draw seeded', { draw, seedBlock });
    } catch (err) {
      // Someone else's call, or the helper's, usually lands first. The next turn reads the seed.
      log('draw seed not stored', { draw, reason: reason(err) });
    }
  }

  // -------------------- mining --------------------

  /**
   * Stores the seed of the epoch being mined where nobody has, as a backup to the helper and to the
   * first claim, either of which usually does. Until the seed is stored the contract takes no claim and
   * no reveal, and it can store it only while it can read the hash of the seed block.
   *
   * While that hash is in the contract's reach, the client stores the seed once the seed block is
   * `seedWaitBlocks` old. Once it is out of reach the seed can never be stored, and mining stops until
   * someone moves the seed block: the client does, once the block has been out of reach for
   * `seedWaitBlocks`, and then stores the new block's seed as soon as the chain is past it.
   *
   * It never throws: what fails here costs the turn nothing else.
   */
  async #seedMining(epoch: bigint): Promise<void> {
    const { ceremony, account, log } = this.#options;
    const selection = ceremony.selection;
    try {
      const info = await selection.epochInfo(epoch);
      if (info.seeded || info.seedBlock === 0n) return;
      const age = (await ceremony.evm.publicClient.getBlockNumber({ cacheTime: 0 })) - info.seedBlock;
      this.#reach ??= provableBlocks(ceremony.evm);
      this.#reach.catch(() => (this.#reach = undefined));
      const reach = await this.#reach;
      // A call sent at this tip lands in a later block, which reads the hash of no block `reach` or more before the tip.
      if (age >= reach) {
        if (age < reach + this.#seedWaitBlocks) return;
        await selection.moveSeedBlock(account);
        this.#movedSeedOf = epoch;
        log('seed block moved', { epoch, from: info.seedBlock });
        return;
      }
      // The hash of the seed block does not exist in the block itself.
      if (age < 1n || (this.#movedSeedOf !== epoch && age < this.#seedWaitBlocks)) return;
      await selection.fixSeed(account);
      log('mining seed stored', { epoch, seedBlock: info.seedBlock });
    } catch (err) {
      // Someone else's call usually lands first. The next turn reads the epoch again.
      log('mining seed not stored', { epoch, reason: reason(err) });
    }
  }

  /**
   * Grinds the puzzle for a short turn, and submits the solutions found that would enter the
   * ranking, all in one claim and one reveal. One submission is under way at a time, and what is
   * found meanwhile goes in the next.
   */
  async #mine(epoch: bigint): Promise<void> {
    if (this.#options.mineEpochs && !this.#options.mineEpochs.has(epoch)) return;
    const { ceremony, account, hashesPerTurn, log } = this.#options;
    const selection = ceremony.selection;
    const [info, closesAt, ranking] = await Promise.all([selection.epochInfo(epoch), selection.miningClosesAt(epoch), selection.ranking(epoch)]);
    // Claims are taken until mining closes, so a solution found later is no use.
    if (closesAt !== 0n && (await selection.chainTime()) >= closesAt) return;

    let seed: Uint8Array;
    try {
      seed = await selection.seed(epoch);
    } catch (err) {
      // There is no seed to mine on: the node has not seen the epoch open, or the seed is not stored and
      // its block is out of the contract's reach until someone moves it (`#seedMining`).
      log('mining waits for a seed', { epoch, reason: reason(err) });
      return;
    }
    const seedHex = bytesToHex(seed);
    if (this.#mining?.epoch !== epoch || this.#mining.seed !== seedHex) this.#mining = { epoch, seed: seedHex, next: 0n, found: [], submitting: [] };
    const mining = this.#mining;

    // A full ranking only takes a solution below its last place, and the client's own solutions on
    // their way to it count as if they were in it.
    this.#rankedPlaces ??= await selection.rankedPlaces();
    const limit = rankingLimit(
      ranking.map((entry) => BigInt(entry.solutionHash)),
      [...mining.found, ...mining.submitting].map((s) => s.hash),
      this.#rankedPlaces,
      targetFor(info.difficulty),
    );
    const { solution, next } = grind({ seed, epoch, payout: account.address, target: limit, fromNonce: mining.next, tries: hashesPerTurn });
    mining.next = next;
    // One that better ones have overtaken since it was found is dropped.
    mining.found = [...mining.found.filter((s) => s.hash <= limit), ...(solution ? [solution] : [])];
    if (mining.submitting.length > 0 || mining.found.length === 0) return;

    const window = await this.#creditWindow();
    mining.submitting = mining.found;
    mining.found = [];
    // Not waited for: signing and mining carry on while the solutions are claimed and revealed.
    void submitSolutions(ceremony.selection, account, epoch, mining.submitting.map((s) => s.nonce), this.#keys, window, this.#options.log, () =>
      this.#holdWhileSigning(),
    ).finally(() => {
      mining.submitting = [];
    });
  }

  /**
   * Resolves once no batch has signing of this client's due, so that a claim or a reveal, a call of the
   * address that waits for its block, does not hold back the address's next post in a blob. A finding
   * that signing is due older than SIGNING_STALE_MS, as when every call fails, holds nothing back, and
   * nothing waits longer than HOLD_MAX_MS. While a batch is being signed its epoch has not ended, so
   * mining for the next ranking is still open, and its reveals stay open for the reveal window after
   * mining closes (`Selection.REVEAL_WINDOW`).
   */
  async #holdWhileSigning(): Promise<void> {
    const started = Date.now();
    while (this.#signingDue() && Date.now() - started < HOLD_MAX_MS) {
      await new Promise((resolve) => setTimeout(resolve, HOLD_POLL_MS));
    }
  }
}

/**
 * One turn of signing of each client, all at once, with turns of the check-ins and turns of the mining
 * of each beside them: the clients' loops as `SignerClient.run` runs them, for a caller that drives them
 * turn by turn. A client's turns of each of the two start with the turns of signing, each
 * TICK_DRAW_GAP_MS after the last one of its loop ended, until every turn of signing is over, so that one
 * client's draw goes on while another still signs. A client's turns of a loop end with one that throws.
 * Throws what a turn threw once every turn is over: a turn of signing's first, then a check-in turn's,
 * and else a mining turn's.
 */
export async function tickTogether(clients: readonly SignerClient[]): Promise<void> {
  let over = false;
  const signing = Promise.allSettled(clients.map((client) => client.signTurn())).finally(() => {
    over = true;
  });
  const beside = (turn: (client: SignerClient) => Promise<void>) =>
    Promise.allSettled(
      clients.map(async (client) => {
        do {
          await turn(client);
          if (!over) await Promise.race([signing, sleep(TICK_DRAW_GAP_MS)]);
        } while (!over);
      }),
    );
  const [signed, checkedIn, mined] = await Promise.all([signing, beside((client) => client.checkInTurn()), beside((client) => client.drawTurn())]);
  const failed = [...signed, ...checkedIn, ...mined].find((each) => each.status === 'rejected');
  if (failed) throw failed.reason;
}

/** Whether two rankings hold the same entries at the same places. */
function sameRanking(a: RankedEntry[], b: RankedEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, place) => {
      const other = b[place]!;
      return (
        entry.solutionHash.toLowerCase() === other.solutionHash.toLowerCase() &&
        entry.miner.toLowerCase() === other.miner.toLowerCase() &&
        entry.keyRoot.toLowerCase() === other.keyRoot.toLowerCase() &&
        entry.claimNumber === other.claimNumber
      );
    })
  );
}

/**
 * The hash a new solution must be below to enter a ranking of `places`, with the client's `own`
 * solutions on their way to it counted in: the last place's, or the difficulty's target while
 * there are fewer solutions than places.
 */
export function rankingLimit(ranking: bigint[], own: bigint[], places: number, target: bigint): bigint {
  const hashes = [...new Set([...ranking, ...own])].sort((a, b) => (a < b ? -1 : 1));
  return hashes.length < places ? target : hashes[places - 1]!;
}

/**
 * Submits solutions `account` mined for its own address in their two parts, each part in one call.
 * It claims them, which shows nothing of them, and once the chain is past the claims' block reveals them, each with the root of a fresh
 * list of `window` keys, one for each draw the credit counts in (rule 9). `keys` keeps the lists
 * before the reveal is sent. A store that cannot keep one means no reveal.
 *
 * The lists are deleted only when the reveal was never handed to a node (`NotSentError`): its roots
 * then went nowhere. After any other failure they are kept. A reveal that timed out, lost its
 * connection, or reverted in a block the chain may still replace can yet land and hold places, and a
 * credit whose list is gone signs for none of them. A kept list that holds no place is deleted once the
 * ranking is final, as is the list of a solution the contract passed over.
 *
 * `hold`, when given, is waited for before the claim and again before the reveal.
 */
export async function submitSolutions(
  selection: Pick<SelectionClient, 'claim' | 'waitPast' | 'reveal'>,
  account: HDAccount,
  epoch: bigint,
  nonces: bigint[],
  keys: Pick<KeyStore, 'create' | 'delete'>,
  window: number,
  log: ClientLog,
  hold?: () => Promise<void>,
): Promise<void> {
  const payout = account.address;
  let claimedIn: bigint;
  try {
    await hold?.();
    claimedIn = await selection.claim(account, epoch, nonces.map((nonce) => ({ nonce, payout })));
  } catch (err) {
    // Claims that failed are given up. Ones whose receipt never came can still land, but without
    // their block there is no knowing when to reveal them.
    log('claims not accepted', { epoch, solutions: nonces.length, reason: reason(err) });
    return;
  }
  log('solutions claimed', { epoch, solutions: nonces.length });
  try {
    await selection.waitPast(claimedIn);
  } catch (err) {
    log('reveal not sent', { epoch, reason: reason(err) });
    return;
  }
  await hold?.();
  const roots: Hex[] = [];
  /** Deletes the lists made here, whose roots never left this process. */
  const drop = (): void => {
    try {
      keys.delete(...roots);
    } catch (err) {
      log('key lists not deleted', { epoch, reason: reason(err) });
    }
  };
  try {
    while (roots.length < nonces.length) roots.push(keys.create(account.address, epoch, window));
  } catch (err) {
    drop();
    log('reveal not sent', { epoch, reason: `a list of keys could not be kept: ${reason(err)}` });
    return;
  }
  const solutions = nonces.map((nonce, i) => ({ nonce, payout, keyRoot: roots[i]! }));
  try {
    await selection.reveal(account, epoch, solutions);
    log('solutions revealed', { epoch, solutions: solutions.length });
  } catch (err) {
    if (err instanceof NotSentError) {
      drop();
      log('reveal not accepted', { epoch, reason: reason(err) });
      return;
    }
    log('reveal outcome unknown', { epoch, lists: roots.length, reason: reason(err) });
  }
}

/**
 * Each member's first message under `topic` among `messages` that carries its signature, by rank, once
 * every member of the committee has one of `size` bytes there. What the relay served of another topic,
 * or under a name that is no member's, is passed over unchecked (`firstBySender`).
 */
function onRelay(ranked: RankedCommittee, topic: string, messages: ChannelMessage[], size: number): Map<number, Uint8Array> | undefined {
  const names = ranked.ranks.map((rank, i) => placeLabel(rank, ranked.keys[i]!));
  const first = firstBySender(messages, { topic, senders: names });
  const byRank = new Map<number, Uint8Array>();
  for (const [i, rank] of ranked.ranks.entries()) {
    const payload = first.get(names[i]!);
    if (payload?.length !== size) return undefined;
    byRank.set(rank, payload);
  }
  return byRank;
}

// The names of a place's signing sessions, each of which takes one nonce. The name goes into the nonce's
// making (Signer.createNonce) and has the place's rank in it, so two places that sign with one key make no
// nonce alike.

/** The session of one message of the off-chain attempt; the committee's word has the last. */
function offchainSlot(epoch: bigint, rank: number, message: number): string {
  return `epoch-${epoch}/offchain/${rank}/${message}`;
}

/** What the session names of one set of a place's on-chain nonces start with, and those of no other set. */
function onchainSetPrefix(epoch: bigint, rank: number, set: number): string {
  return `epoch-${epoch}/onchain/${rank}/${set}/`;
}

/** The session of one message in one set of on-chain nonces. */
function onchainSlot(epoch: bigint, rank: number, set: number, message: number): string {
  return `${onchainSetPrefix(epoch, rank, set)}${message}`;
}

/** The session of the word an on-chain round's committee gives. */
function wordSlot(epoch: bigint, rank: number, round: number): string {
  return `epoch-${epoch}/word/${rank}/${round}`;
}
