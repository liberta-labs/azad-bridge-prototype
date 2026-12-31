// A challenger (SPEC.md section 8, settled; section 12, "Stage 2 build order", steps 6 and 6a). It
// checks every report of places while the report's dispute window is open: it downloads each kept
// copy from Celestia at the places the report gives, checks it against its entry, and challenges a
// report it finds false, which forfeits the operator's circuit bond and pays the challenger a third
// of it. It keeps each copy it downloads for the claims that rely on it.
//
// It watches every claim on a deposit, whether the deposit has minted or not. A claim needs a burn
// behind it: the portal must hold the deposit for a withdrawal the claim's operator paid. The portal
// holds only a minted deposit, so a claim on one that has not minted never has a burn behind it.
// - A minted deposit it finds in the portal's log.
// - Any other it finds on Bitcoin. It reads each block once, for transactions with a deposit's shape
//   and for spends of their tickets (`ClaimScanner`). When a ticket of such a transaction is spent,
//   or the deadline of the request it names is near, and that request's epoch has completed, it works
//   the request out. The transaction is watched if it is the request's deposit, and forgotten if not.
//   So the work follows what is on Bitcoin and not the requests, which cost little to post. One that
//   names a request no epoch has opened is forgotten once its block is settled.
// - A deposit in a block the scan never read, under the height its first scan started at or pruned
//   by the node, it finds by its coin: it works out once each request that can still mint, and looks
//   its deposit up among the node's unspent coins.
//
// For a deposit it watches, it checks the circuit of each of the deposit's operators against
// its entry, downloading any it does not hold yet, watches Bitcoin for their claims, and challenges
// a claim for which the portal holds no match of that deposit and operator with a paid withdrawal.
// It shows the claim to the portal first, after which the operator can reserve no withdrawal with
// the deposit, and a payment of its proven later no longer keeps its bond from the challenger. Then
// it waits for a reservation of the operator's that already holds the deposit to end, when it can
// end before half the claim's first waiting period, and nothing can answer the challenge any more.
// It does not wait past that half: from there the challenge goes out at once, and the claim is
// shown after. It pays for the challenge and for a cancel from coins of its own,
// names its own Ethereum address in the challenge, and tells the node's RPC how much the challenge
// burns. A claim another party challenged first it follows all the same, since that party may be the
// claiming operator itself, but only once that challenge is in a block: one that waits in the
// mempool can be taken back. Once a spend of the deposit is in a block, it challenges no claim on
// it: the portal pays nothing for a challenge mined after the spend.
//
// Only a challenge in a block keeps a claim's quick payout from being mined. The committee signs a
// challenge for its own input and output alone, so anyone can outbid the challenger's with a copy
// paid from coins of their own, and then let the copy go by spending its coin elsewhere, and a
// challenge can be priced out of the mempool too. So while a claim's connector and its deposit are
// unspent in blocks, in every stage in which a challenge is what stops the quick payout, each look
// first checks that a challenge is in a block or that one of the challenger's own waits in the
// mempool, whatever became of the claim's proof, and sends its own again when none does. Each
// challenge of a claim pays twice the fee rate of the one before, up to a cap, and one of its own
// that waits through a block unmined is sent again on the same coin at that higher rate, which
// replaces it. The challenge has to be in a block before the claim's first wait is over: the quick
// payout can be mined in the wait's last block, so before that block it can replace a challenge
// that waits, and it can pay its fee from the deposit itself, beyond any cap. So once
// `CAP_BLOCKS_LEFT` blocks of the wait are left, a challenge pays the cap. It knows a challenge in a
// block as its own by the address it names, after a restart or a reorganization too.
//
// A deposit that has not minted it mints itself, once a claim on it is in a block, and when the
// request's deadline is near (`mintLeadSec`), while the deposit's coin is unspent and the mint is
// open. The portal shows a claim, and pays for a failed one, only on a minted deposit, and a deposit
// that has not minted by its deadline never mints. It mints on the record the portal holds for the
// request (`recordToMint`). A claim on a deposit whose request cannot mint any more it leaves alone, and it
// stops watching such a deposit once a final block of the EVM chain is past the deadline (SPEC.md
// section 8, settled). Until a deposit mints, the committee's signature for a challenge can be in
// its batch's blob alone, which a beacon node keeps for about 18 days. So it reads the blob of every
// batch when its epoch completes, whether or not a claim has appeared, through the ceremony client's
// blob source: that is where a client keeps the blobs it has read.
//
// When the operator posts its proof, the challenger evaluates the circuit on it in a process of its
// own (`rust/circuit`). A valid proof ends its part. An invalid one gives up the secret that unlocks
// the cancel. An evaluation that fails is an alarm: nothing on Bitcoin stops the slow payout then.
// A challenged claim with no proof by the deadline it times out. A cancel or a timeout counts once
// it is in a block: one that leaves the mempool unmined, as a timeout does when the proof is posted
// after all, puts the claim back to be answered again. It shows the portal each cancel or
// timeout of a challenge of its own, which frees the deposit and pays it the operator's share of the
// epoch bond, unless the portal had the operator's payment for the deposit before it was shown the
// claim. It shows the portal every spend of a deposit it sees as well, which the portal counts
// as a payout it allows or as a theft. That frees the share of every operator the portal was shown
// no claim of, so the challenger first shows it every claim it challenged.
//
// A look first does what is due on Bitcoin for the claims it follows (a challenge kept up, a
// timeout), then finds the deposits and claims that are new and challenges those that are due, and
// only then does the slower work, which waits for the EVM chain to take a transaction or for a
// download: mints, no more than a few a look, notices to the portal, proofs to it, the evaluation of
// proofs, and the reading of circuits, blobs and reports. None of that holds up a challenge: between
// its items the look does what is due on Bitcoin again, every `KEEP_UP_EVERY_MS` at most.
//
// A plan file, read again at each look, can name claims the challenger leaves alone until they
// have paid out, claims it challenges while their operator can still prove a payment, and claims it
// challenges though the payment is proven: a challenger that is too late, one that is too early, and
// one that is wrong, for the cases of build order step 6.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { decodeEventLog, type Address, type Hex, type Log } from 'viem';
import type { HDAccount } from 'viem/accounts';
import type { Built } from './anchors.ts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { blobLengths, BLOBS, decodeReport, shareCount, type BlobPlace, type CelestiaNode } from './celestia.ts';
import { batchedRequest, type BatchedRequest, type CeremonyClient, type EpochRecord, type QueuedRequest } from './ceremonyClient.ts';
import {
  cancelTx,
  CLAIM_CONNECTOR_VOUT,
  completedChallenge,
  readRevealedProof,
  SIGNATURES_PER_OPERATOR,
  timeoutBlocks,
  timeoutTx,
  type ChallengeSetParams,
  type FeeSource,
} from './challengeSet.ts';
import { downloadKept, placeOf, type CopyTools, type Download, type ReportFault } from './circuitCopies.ts';
import { evaluateCircuit, writeRevealed } from './circuitProgram.ts';
import { keptPositions } from './circuitStock.ts';
import { reason, type ClientLog } from './clients/common.ts';
import { loadArtifact, sendCall, type Evm } from './evm.ts';
import { merkleProof } from './merkle.ts';
import { COMMIT_STATUS } from './operatorStock.ts';
import { OperatorWallet } from './operatorWallet.ts';
import { RpcError, type BitcoinRpc } from './rpc.ts';
import { readSignedStage2, recordToMint, type CompletedRecord, type SignedStage2 } from './signedSet.ts';
import { placesOf, readBatch, readEntries, readStage2, type Place, type Stage2View } from './stage2Chain.ts';
import { satsToBtcString } from './regtest.ts';
import {
  ClaimScanner,
  inputOrder,
  isSpentInBlock,
  leftChain,
  provenInclusion,
  RECENT_BLOCKS,
  transactionsOf,
  txOf,
  unsigned,
  type ProvenInclusion,
  type SeenDeposit,
} from './stage2Bitcoin.ts';
import { DEPOSIT_VOUT } from './txset.ts';

/** The highest fee rate the node's RPC sends at without complaint, in BTC per 1,000 vbytes: its own default. */
const MAX_FEE_RATE_BTC_PER_KVB = 0.1;

/**
 * How many blocks under Bitcoin's tip a challenger with no scan kept starts reading, unless set: a
 * week of blocks at Bitcoin's pace, which is how long a request's deposit can mint in the design.
 */
export const SCAN_BACK_BLOCKS = RECENT_BLOCKS;
/** How many of the latest blocks scanned keep their hash, unless set: a day of blocks at Bitcoin's pace. */
export const SCAN_REORG_BLOCKS = 144;
/** How long before a request's deadline the challenger mints its deposit, unless set: a day, in seconds. */
export const MINT_LEAD_SEC = 86_400n;
/** How many deposits the challenger mints in one look at most, unless set. The others wait for the looks after. */
export const MINTS_PER_LOOK = 3;
/** The highest fee rate a challenge pays, in satoshis per vbyte, unless set. */
export const CHALLENGE_FEE_RATE_CAP = 100;
/**
 * How many blocks of a claim's first wait are left, at most, when a challenge of it pays the cap. A
 * claim's first wait has `firstWaitBlocks - n` blocks left once `n` blocks are on top of the
 * claim's, and its quick payout can be mined in the last of them. So with `k` left, a challenge at
 * the cap has `k - 1` blocks in which nothing but another challenge can take its place.
 */
export const CAP_BLOCKS_LEFT = 3;
/**
 * How often, at most, a look stops between the items of its slower work to do again what is due on
 * Bitcoin for the claims the challenger follows, in milliseconds. A challenge that leaves the
 * mempool during that work is sent again within this time, once the item under way is done.
 */
export const KEEP_UP_EVERY_MS = 5_000;
/** The file in the challenger's folder that keeps its scan of Bitcoin's blocks. */
const SCAN_FILE = 'claim-scan.json';

export type ChallengerPlan = {
  /** Claims, as `<deposit txid>/<place>`, the challenger leaves alone until they have paid out. */
  late?: string[];
  /** Claims, named the same way, the challenger challenges without waiting for a reservation of their operator that holds the deposit to end. */
  early?: string[];
  /** Claims, named the same way, the challenger challenges though the portal holds the deposit for a withdrawal their operator paid. */
  wrong?: string[];
};

export type ChallengerOptions = {
  evm: Evm;
  ceremony: CeremonyClient;
  portal: Address;
  circuitCheck: Address;
  bitcoin: BitcoinRpc;
  network: BTC_NETWORK;
  /** The challenger's Ethereum account: it sends the portal calls and is named in each challenge. */
  account: HDAccount;
  /** The key of the challenger's own Bitcoin coins, which pay its burns and fees. */
  secret: Uint8Array;
  /**
   * The fee rate of its cancels and timeouts, and of the first challenge of a claim while more than
   * `CAP_BLOCKS_LEFT` blocks of its first wait are left, in satoshis per vbyte.
   */
  feeRate: number;
  tools: CopyTools;
  /** The Celestia node kept copies are downloaded from. */
  celestia: CelestiaNode;
  /** Where downloaded copies and revealed proofs go, and where the scan of Bitcoin's blocks is kept. */
  folder: string;
  planPath?: string;
  /** How many blocks under Bitcoin's tip the scan starts when the folder keeps none. Default `SCAN_BACK_BLOCKS`. */
  scanBackBlocks?: number;
  /**
   * How many of the latest blocks scanned keep their hash, which is how deep a reorganization the scan
   * notices, at least 1. Default `SCAN_REORG_BLOCKS`.
   */
  scanReorgBlocks?: number;
  /** How long before its request's deadline a deposit nobody has minted is minted by the challenger, in seconds. Default `MINT_LEAD_SEC`. */
  mintLeadSec?: bigint;
  /** How many deposits the challenger mints in one look at most, at least 1. Default `MINTS_PER_LOOK`. */
  mintsPerLook?: number;
  /**
   * The highest fee rate a challenge pays, in satoshis per vbyte. Each challenge of a claim after the
   * first pays twice the rate of the one before, from `feeRate` up to this, and once `CAP_BLOCKS_LEFT`
   * blocks of the claim's first wait are left a challenge pays this. Default `CHALLENGE_FEE_RATE_CAP`.
   */
  challengeFeeRateCap?: number;
  log: ClientLog;
};

/**
 * `freed`: the portal freed the operator's share before the claim was proven failed, so nothing is
 * left to win. `paid-out`: the claim's payout took the deposit. `stopped`: a claim another party
 * challenged, which can pay nothing since the deposit's spend. `lost`: the challenge was mined after
 * the deposit's spend, or was in no block when a block spent the deposit, which the portal pays
 * nothing for.
 */
type ClaimStage = 'challenged' | 'matched' | 'left' | 'valid' | 'cancelled' | 'alarm' | 'timed-out' | 'failure-proven' | 'freed' | 'paid-out' | 'stopped' | 'lost';

/** The stages a claim this challenger challenged goes on from. */
const OPEN_STAGES: readonly ClaimStage[] = ['challenged', 'cancelled', 'timed-out'];
/**
 * The stages in which a challenge is what keeps the claim's quick payout from being mined: a proof,
 * a cancel and a timeout leave the claim's connector alone, and an alarm stops nothing on Bitcoin.
 */
const GUARDED_STAGES: readonly ClaimStage[] = [...OPEN_STAGES, 'alarm'];
/** ChallengePortal.DepositStatus. A deposit the portal holds no record of, since it has not minted, has none. */
const DEPOSIT = { none: 0, minted: 1, spent: 2, stolen: 3 } as const;
/** ChallengePortal.RequestState of a request that has not minted, lapsed or been refused, and of one that has minted. */
const REQUEST_OPEN = 0;
const REQUEST_MINTED = 1;

/**
 * `claimBlock`: the block the claim was in when it was noted, as Bitcoin Core shows its hash.
 * `challenge`: the challenger's own, the last it sent or the one of its own a block holds, or none
 * when another party's challenge is the one in a block.
 * `end`: the cancel or the timeout the challenger sent, and `endBlock` the block it was last seen in.
 * `stopped`: whether the claim was reported stopped on another party's challenge and its end.
 */
type Claim = { stage: ClaimStage; claimHeight: number; claimBlock: string; challenge?: OwnChallenge; end?: Built; endBlock?: string; stopped?: boolean };

/**
 * A challenge of the challenger's own. One it sent carries what a challenge that replaces it goes by
 * (`sent`): the coin that pays its burn and its fee, its fee rate, and Bitcoin's height when it was
 * sent. One it found in a block carries none.
 */
type OwnChallenge = Built & { sent?: { coin: FeeSource['coin']; feeRate: number; tip: number } };

/**
 * An operator's circuit for a deposit. `bad` says why the challenger holds no copy of its tables to
 * evaluate. `unread` marks one whose reading threw, or that was not read yet, so that nothing is known
 * of it: a circuit's entries and uploads are its operator's own, and one that cannot be read must not
 * keep the deposit from being watched.
 */
type Circuit = { operator: number; place?: ReturnType<typeof placeOf>; entry?: Uint8Array; inputs?: string[]; tablesFile?: string; bad?: string; unread?: boolean };

/** A download of a kept copy that found the copy cannot be relied on. */
type Failed = Extract<Download, { ok: false }>;

/**
 * A commit's report of places, the positions its commit keeps, which are the order of its copies,
 * and what the download of each kept copy the challenger cannot rely on found. That keeps the fault
 * a challenge proves, so a look after a challenge that failed makes it again without downloading
 * the copy again.
 */
type Report = { operator: Address; number: bigint; places: Uint8Array; checked: boolean; kept?: number[]; unusable: Map<number, Failed> };

type Settings = {
  minConfirmations: bigint;
  failureConfirmations: bigint;
  headers: Address;
  desk: Address;
  disputeWindow: bigint;
  tablesBytes: number;
  lightClient: Address;
  /** Seconds from the end of the epoch that signed a request to the request's deadline (ChallengePortal.MINT_WINDOW). */
  mintWindow: bigint;
  /** Seconds from the end of an epoch that ended on its committee's word until its deposits mint (ChallengePortal.CHECK_WINDOW). */
  checkWindow: bigint;
};

/** The epochs of the event log, looked up by the requests their batches hold (`batchesOf`). */
type Batches = {
  /** The epoch that completed with request `id` in its batch, or undefined while none has. */
  signer(id: bigint): CompletedRecord | undefined;
  /** Whether an epoch has opened with request `id` in its batch. */
  opened(id: bigint): boolean;
};

/** What a look reads of the EVM chain once, for every deposit it then deals with. */
type Chain = {
  /** What the event log keeps of every epoch that has opened. */
  records: EpochRecord[];
  /** The same epochs by request. */
  batches: Batches;
  /** The time of the latest block. */
  now: bigint;
  /** The time of the latest final block. Undefined where the node names none. */
  final?: bigint;
  /** Every deposit request the log holds, read the first time one is asked for. */
  requests(): Promise<QueuedRequest[]>;
};

/** A request's deposit as worked out from the chain: its signed set, the request as its batch holds it, and the epoch that signed for it. */
type Worked = { signed: SignedStage2; queued: BatchedRequest; epoch: CompletedRecord };

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

/**
 * What the challenger reads of a deposit's record at the portal (ChallengePortal.DepositRecord), which
 * a mint makes: one that has not minted reads as all zeros. `failed`, `claimed` and `freed` are
 * bitmaps over places. `payer` is the place the deposit's spend paid, or 255 for none, and
 * `spentHeight` the spend's block.
 */
type DepositRecord = { status: number; failed: number; claimed: number; freed: number; payer: number; spentHeight: number };

const has = (places: number, place: number): boolean => ((places >> place) & 1) === 1;

/** A transaction of a block as Bitcoin Core shows it at verbosity 2. */
type BlockTx = { txid: string; hex: string; vsize: number; vin: { txid?: string; vout?: number }[]; vout: { scriptPubKey: { hex: string } }[] };

type Watched = {
  /** As Bitcoin Core shows it. */
  depositTxid: string;
  signed: SignedStage2;
  /** The request as its batch holds it, which its signed set is read from. */
  queued: BatchedRequest;
  params: ChallengeSetParams;
  /** Where the batch's assignment has each operator's circuit, in the order of the deposit's operators. */
  spots: Place[];
  /** Each operator's circuit, in the same order, as last read. */
  circuits: Circuit[];
  /** Whether the circuits have been read since the deposit was watched. */
  circuitsRead: boolean;
  claims: Map<number, Claim>;
  /** The places whose claim the portal has been shown, by this challenger or another. */
  shown: Set<number>;
  /** The places whose claim is in a block and is to be shown to the portal before it is challenged. */
  noticeDue: Set<number>;
  /** The first and the last moment the deposit may mint, in the EVM chain's time (ChallengePortal.opensAt, deadlineOf). */
  opens: bigint;
  deadline: bigint;
  /** Whether the portal holds a record of the deposit, which its mint makes. */
  minted: boolean;
  /**
   * Whether the request could never mint when a look last read it: it was refused, or it had lapsed,
   * or its deadline had passed with nothing minted. A claim on a deposit that has not minted and never
   * can is left alone.
   */
  cannotMint: boolean;
  /** Whether the challenger has reported that the portal holds no record the deposit can mint on. */
  recordMissed: boolean;
  /** Whether the portal has taken the deposit's payout or theft. */
  spendProven: boolean;
  /** Whether nothing is left to do: the spend is proven, and no claim this challenger follows is open. */
  settled: boolean;
};

export class Challenger {
  readonly #o: ChallengerOptions;
  readonly #wallet: OperatorWallet;
  readonly #watched = new Map<string, Watched>();
  /** Deposits minted on a record of another transaction than their request's. */
  readonly #falseRecords = new Set<string>();
  readonly #portalAbi = loadArtifact('ChallengePortal').abi;
  readonly #checkAbi = loadArtifact('CircuitCheck').abi;
  /** Every report of places seen, by `<operator>/<number>`. */
  readonly #reports = new Map<string, Report>();
  /** The epochs whose batch's blob has been read. */
  readonly #blobsRead = new Set<bigint>();
  /** How many challenges the challenger has sent of each claim, by `<deposit txid>/<place>`. */
  readonly #challenges = new Map<string, number>();
  /** The transaction in a block that spent each claim's connector, by the claim's ID, once a look found it, with that block. */
  readonly #connectorSpenders = new Map<string, { tx: Built; own: boolean; block: string }>();
  /** The requests whose deposit is still to be looked up by its coin, while the scan has passed over blocks. */
  #unscanned?: Set<bigint>;
  /** When the challenger last finished doing what is due on Bitcoin for the claims it follows, by `Date.now()`. */
  #keptUpAt = 0;
  #scan?: ClaimScanner;
  #view?: Stage2View;
  #settings?: Settings;
  #spentCoins = new Set<string>();

  constructor(options: ChallengerOptions) {
    // A scan that keeps the hash of no block it read notices no reorganization.
    if (options.scanReorgBlocks !== undefined && !(Number.isInteger(options.scanReorgBlocks) && options.scanReorgBlocks >= 1)) {
      throw new Error(`scanReorgBlocks must be a whole number of at least 1, not ${options.scanReorgBlocks}`);
    }
    if (options.mintsPerLook !== undefined && !(Number.isInteger(options.mintsPerLook) && options.mintsPerLook >= 1)) {
      throw new Error(`mintsPerLook must be a whole number of at least 1, not ${options.mintsPerLook}`);
    }
    if (options.challengeFeeRateCap !== undefined && !(options.challengeFeeRateCap > 0)) {
      throw new Error(`challengeFeeRateCap must be above 0, not ${options.challengeFeeRateCap}`);
    }
    this.#o = options;
    this.#wallet = new OperatorWallet(options.secret, options.network);
    mkdirSync(options.folder, { recursive: true });
  }

  /** The challenger's Bitcoin address, which its coins are paid to. */
  get address(): string {
    return this.#wallet.address;
  }

  /**
   * One look at both chains. Each step that fails is reported and the look goes on, so that nothing
   * one deposit or one node does keeps the challenger from the claims on another deposit. What is due
   * on Bitcoin for the claims it follows comes first, before anything is read of the EVM chain, then
   * the deposits and claims that are new, and the slower work last, between whose items what is due
   * on Bitcoin is done again.
   */
  async look(): Promise<void> {
    const { log } = this.#o;
    this.#spentCoins.clear();
    const known = [...this.#watched.values()].filter((w) => !w.settled);
    await this.#keepUpAll();
    let chain: Chain | undefined;
    try {
      chain = await this.#chain();
    } catch (err) {
      log('chain-read-failed', { reason: reason(err) });
    }
    const plan = this.#plan();
    const minting = await this.#noticeClaims(known, chain, plan);
    if (chain) {
      try {
        await this.#watchMinted(chain);
      } catch (err) {
        log('minted-step-failed', { reason: reason(err) });
      }
      try {
        await this.#watchClaimed(chain);
      } catch (err) {
        log('scan-step-failed', { reason: reason(err) });
      }
    }
    const before = new Set(known);
    const found = [...this.#watched.values()].filter((w) => !w.settled && !before.has(w));
    minting.push(...(await this.#noticeClaims(found, chain, plan)));
    await this.#slowerWork(minting, chain);
  }

  /** What is due on Bitcoin for every claim the challenger follows, deposit by deposit. */
  async #keepUpAll(): Promise<void> {
    for (const w of [...this.#watched.values()]) if (!w.settled) await this.#keepUp(w);
    this.#keptUpAt = Date.now();
  }

  /**
   * Does what is due on Bitcoin for every claim the challenger follows again, between two items of
   * the slower work, once `KEEP_UP_EVERY_MS` have passed since it last did. A look's slower work can
   * take minutes, and a challenge an operator takes out of the mempool meanwhile is sent again within
   * that interval and the item under way. Counted from the end of the last pass, so a long pass
   * still leaves the slower work its turn.
   */
  async #keepUpAgain(): Promise<void> {
    if (Date.now() - this.#keptUpAt >= KEEP_UP_EVERY_MS) await this.#keepUpAll();
  }

  /** What is due on Bitcoin for each claim the challenger follows on a deposit (`#keepClaim`), each on its own. */
  async #keepUp(w: Watched): Promise<void> {
    for (const [place, claim] of [...w.claims]) {
      try {
        await this.#keepClaim(w, place, claim);
      } catch (err) {
        this.#o.log('claim-step-failed', { deposit: w.depositTxid, place, reason: reason(err) });
      }
    }
  }

  /**
   * Reads how each of these deposits stands while it has not minted, and notes and challenges the
   * claims on it the challenger does not follow yet (`#noticed`). Returns those whose mint is open.
   */
  async #noticeClaims(deposits: Watched[], chain: Chain | undefined, plan: ChallengerPlan): Promise<Watched[]> {
    const { log } = this.#o;
    const open: Watched[] = [];
    for (const w of deposits) {
      if (chain && !w.minted) {
        try {
          const standing = await this.#unminted(w, chain);
          if (standing === 'dropped') continue;
          if (standing === 'open') open.push(w);
        } catch (err) {
          log('request-step-failed', { deposit: w.depositTxid, reason: reason(err) });
        }
      }
      for (let place = 0; place < w.spots.length; place++) {
        if (w.claims.has(place)) continue;
        try {
          await this.#noticed(w, place, plan);
        } catch (err) {
          log('claim-step-failed', { deposit: w.depositTxid, place, reason: reason(err) });
        }
      }
    }
    return open;
  }

  /**
   * The work that waits for the EVM chain to take a transaction, or for a download: mints, no more
   * than `mintsPerLook` a look, those of deposits with a claim first and then those whose deadline
   * comes first; the claims' notices to the portal, the evaluation of their proofs and the proofs of
   * their failure; the proofs of the deposits' spends; the circuits of deposits not read yet; the
   * batches' blobs; and the checks of reports. Before each item it keeps up the claims the challenger
   * follows when that is due (`#keepUpAgain`).
   */
  async #slowerWork(minting: Watched[], chain: Chain | undefined): Promise<void> {
    const { log } = this.#o;
    if (chain) {
      const claimed = (w: Watched): number => (w.claims.size > 0 || w.noticeDue.size > 0 ? 0 : 1);
      minting.sort((a, b) => claimed(a) - claimed(b) || (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : 0));
      let mints = 0;
      for (const w of minting) {
        if (mints >= (this.#o.mintsPerLook ?? MINTS_PER_LOOK)) break;
        await this.#keepUpAgain();
        try {
          if (await this.#mint(w, chain)) mints++;
        } catch (err) {
          mints++;
          log('mint-step-failed', { deposit: w.depositTxid, reason: reason(err) });
        }
      }
    }
    for (const w of [...this.#watched.values()]) {
      if (w.settled) continue;
      for (let place = 0; place < w.spots.length; place++) {
        await this.#keepUpAgain();
        try {
          await this.#settleClaim(w, place);
        } catch (err) {
          log('claim-step-failed', { deposit: w.depositTxid, place, reason: reason(err) });
        }
      }
      await this.#keepUpAgain();
      try {
        await this.#proveSpend(w);
      } catch (err) {
        log('spend-step-failed', { deposit: w.depositTxid, reason: reason(err) });
      }
    }
    for (const w of this.#watched.values()) if (!w.settled && !w.circuitsRead) await this.#readCircuits(w);
    if (chain) {
      try {
        await this.#readBlobs(chain);
      } catch (err) {
        log('blob-step-failed', { reason: reason(err) });
      }
    }
    try {
      await this.#checkReports();
    } catch (err) {
      log('report-step-failed', { reason: reason(err) });
    }
  }

  // -------------------- Deposits --------------------

  /** What this look reads of the EVM chain once. */
  async #chain(): Promise<Chain> {
    const { evm, ceremony, log } = this.#o;
    const records = await ceremony.epochRecords();
    const now = (await evm.publicClient.getBlock()).timestamp;
    let final: bigint | undefined;
    try {
      final = (await evm.publicClient.getBlock({ blockTag: 'finalized' })).timestamp;
    } catch (err) {
      // Without it no deposit is dropped at this look, which costs work and puts nothing at risk.
      log('final-block-read-failed', { reason: reason(err) });
    }
    let requests: Promise<QueuedRequest[]> | undefined;
    return { records, batches: batchesOf(records), now, final, requests: () => (requests ??= ceremony.requests()) };
  }

  /**
   * Reads the blob of every batch whose epoch ended on its committee's word, once, while a deposit of
   * the batch can still mint. The read checks the blob against its versioned hash and leaves it with
   * the ceremony client's blob source. A claim on a deposit that has not minted is then challenged
   * with the signature from that copy, whatever the beacon nodes still serve when the claim comes.
   * A blob that cannot be read is asked for again at the next look.
   */
  async #readBlobs(chain: Chain): Promise<void> {
    const { ceremony, log } = this.#o;
    const { mintWindow } = await this.#settingsOf();
    for (const { epoch, completed } of chain.records) {
      if (!completed || BigInt(completed.root) === 0n || this.#blobsRead.has(epoch)) continue;
      // Past the deadline the signatures of every deposit that minted are in the portal's log.
      if (chain.now > completed.end + mintWindow) continue;
      await this.#keepUpAgain();
      try {
        await ceremony.batchBlob(epoch);
        this.#blobsRead.add(epoch);
      } catch (err) {
        log('batch-blob-read-failed', { epoch: epoch.toString(), reason: reason(err) });
      }
    }
  }

  /**
   * Watches every deposit the portal has minted. Each is worked out on its own: one that fails is
   * reported, and tried again at the next look, and the others are watched all the same.
   */
  async #watchMinted(chain: Chain): Promise<void> {
    const { evm, portal, log } = this.#o;
    for (const entry of await evm.logs(portal)) {
      const event = decoded(this.#portalAbi, entry);
      if (event?.eventName !== 'Minted') continue;
      const depositTxid = bytesToHex(hexToBytes((event.args.depositTxid as Hex).slice(2)).reverse());
      if (this.#watched.has(depositTxid)) continue;
      const id = event.args.id as bigint;
      try {
        const worked = await this.#workOut(id, chain);
        // A committee whose every member lied can have minted on a record of another transaction. No
        // operator can claim that one, so there is nothing here to challenge.
        if (worked.signed.set.depositTxid !== depositTxid) {
          if (!this.#falseRecords.has(depositTxid)) log('deposit of a false record', { deposit: depositTxid, request: id.toString() });
          this.#falseRecords.add(depositTxid);
          continue;
        }
        await this.#watch(worked);
      } catch (err) {
        log('deposit-load-failed', { deposit: depositTxid, request: id.toString(), reason: reason(err) });
      }
    }
  }

  /**
   * Watches the deposits found on Bitcoin that the portal's log does not show. A transaction with a
   * deposit's shape is worked out when one of its tickets has been spent in a block, which a claim
   * does, or when its request's deadline is near, when the challenger mints the deposit itself. Until
   * then nothing is read of the EVM chain for it.
   *
   * It is forgotten when it is not the deposit of the request it names, and once a final block is
   * past its request's deadline, after which it cannot mint. A deposit that has minted is kept until
   * then too: what shows its mint is read at the EVM chain's latest block, which a reorganization can
   * undo. One that names a request no epoch has opened is forgotten once its block is too deep for
   * the scan to notice a reorganization: a deposit is built only once its request's epoch has
   * completed, so its block comes after the epoch's opening.
   *
   * A request is worked out once in a look, whatever number of transactions name it, and one that
   * fails is reported and tried again at the next look.
   */
  async #watchClaimed(chain: Chain): Promise<void> {
    const { log } = this.#o;
    const scan = await this.#scanOf();
    const pruned = await scan.scan();
    if (pruned.length > 0) log('blocks-not-scanned', { from: pruned[0], to: pruned.at(-1), reason: 'the node has pruned them' });
    if (scan.skipped) await this.#unscannedDeposits(chain, scan);
    const { mintWindow } = await this.#settingsOf();
    const lead = this.#o.mintLeadSec ?? MINT_LEAD_SEC;
    const claimed = new Set(scan.claims.map((claim) => claim.deposit));
    const forgotten: string[] = [];
    /** The transactions to work a request out for, by the request's ID. */
    const wanted = new Map<bigint, string[]>();
    for (const [txid, seen] of scan.deposits) {
      const epoch = chain.batches.signer(seen.id);
      if (!epoch) {
        if (!chain.batches.opened(seen.id) && seen.height < scan.settledBelow) forgotten.push(txid);
        // While no epoch has completed with the request, nobody has signed for it, and a claim on its
        // deposit waits here for the signatures.
        continue;
      }
      const deadline = epoch.completed.end + mintWindow;
      if (chain.final !== undefined && chain.final > deadline) {
        forgotten.push(txid);
        continue;
      }
      // Past its deadline a request cannot mint, and a claim on its deposit is left alone.
      if (this.#watched.has(txid) || chain.now > deadline) continue;
      if (!claimed.has(txid) && chain.now + lead < deadline) continue;
      wanted.set(seen.id, [...(wanted.get(seen.id) ?? []), txid]);
    }
    for (const [id, txids] of wanted) {
      try {
        const worked = await this.#workOut(id, chain);
        for (const txid of txids) {
          if (txid === worked.signed.set.depositTxid) {
            await this.#watch(worked);
            continue;
          }
          // Anyone can send a transaction with a deposit's shape. This one is not what the request's
          // committee signed for, so nothing can claim it.
          forgotten.push(txid);
          log('not-a-deposit', { transaction: txid, request: id.toString() });
        }
      } catch (err) {
        log('deposit-load-failed', { request: id.toString(), transactions: txids, reason: reason(err) });
      }
    }
    scan.forget(forgotten);
  }

  /**
   * Looks for the deposits of the blocks the scan passed over (`ClaimScanner.skipped`), which it
   * could not note. Each request whose deadline has not passed is worked out once, and its deposit
   * looked up among the node's unspent coins. One found there is noted with the scan, so a later
   * spend of its tickets is seen, and is watched at once where a block has spent one of its tickets
   * already, since that claim may be in a block the scan passed over too. One not there has not been
   * mined, and the scan sees it when it is, or has been spent, after which it cannot mint. A request
   * that fails is reported and tried again at the next look. Once every one has been worked out, the
   * scan is told so.
   */
  async #unscannedDeposits(chain: Chain, scan: ClaimScanner): Promise<void> {
    const { bitcoin, log } = this.#o;
    const { mintWindow } = await this.#settingsOf();
    const canMint = (record: CompletedRecord): boolean => chain.now <= record.completed.end + mintWindow;
    const unscanned = (this.#unscanned ??= new Set(
      chain.records
        .filter((r): r is CompletedRecord => r.completed !== undefined && canMint(r as CompletedRecord))
        .flatMap((r) => Array.from({ length: r.batchCount }, (_, i) => BigInt(r.batchStart + i))),
    ));
    const found: [string, SeenDeposit][] = [];
    for (const id of [...unscanned]) {
      try {
        const epoch = chain.batches.signer(id);
        if (epoch && canMint(epoch)) {
          const worked = await this.#workOut(id, chain);
          const txid = worked.signed.set.depositTxid;
          const coin = this.#watched.has(txid) || scan.deposits.has(txid) ? null : await bitcoin.call<{ bestblock: string; confirmations: number } | null>('gettxout', [txid, DEPOSIT_VOUT, false]);
          if (coin) {
            const { height } = await bitcoin.call<{ height: number }>('getblockheader', [coin.bestblock]);
            found.push([txid, { id, height: height - coin.confirmations + 1 }]);
            log('deposit-noted', { deposit: txid, request: id.toString() });
            for (const op of worked.signed.set.operators) {
              if (!(await isSpentInBlock(bitcoin, txid, op.ticketVout))) continue;
              await this.#watch(worked);
              break;
            }
          }
        }
        unscanned.delete(id);
      } catch (err) {
        log('deposit-load-failed', { request: id.toString(), reason: reason(err) });
      }
    }
    scan.add(found);
    if (unscanned.size > 0) return;
    this.#unscanned = undefined;
    scan.clearSkipped();
  }

  /**
   * A request's deposit, worked out from the chain: its transactions, and the committee's signature
   * for each of its messages. Throws unless the event log shows an epoch that completed with the
   * request.
   */
  async #workOut(id: bigint, chain: Chain): Promise<Worked> {
    const epoch = chain.batches.signer(id);
    const queued = batchedRequest(await chain.requests(), id);
    if (!epoch || !queued) throw new Error(`The event log shows no completed epoch with request ${id}`);
    return { signed: await this.#signedOf(queued, epoch.epoch), queued, epoch };
  }

  /**
   * A request's signed set, read from the chain. The committee's keys are read from its check-ins
   * and tested against the key the contract stored for it, so that the challenger watches a deposit
   * whatever a check of the committee's draw would say of it.
   */
  #signedOf(queued: BatchedRequest, epoch: bigint): Promise<SignedStage2> {
    return readSignedStage2(this.#o.ceremony, this.#o.network, queued, epoch, { committee: 'check-ins' });
  }

  /**
   * Starts watching a deposit that was worked out: where its operators' circuits are, and how the
   * portal holds it. The circuits themselves are read with the look's slower work.
   */
  async #watch({ signed, queued, epoch }: Worked): Promise<void> {
    const { evm, log } = this.#o;
    const depositTxid = signed.set.depositTxid;
    const view = await this.#viewOf();
    const operators = await Promise.all(signed.operators.map((i) => view.roster.operator(i)));
    const params: ChallengeSetParams = { ...view.params, operatorScripts: operators.map((o) => o.script), operatorKeys: operators.map((o) => o.key) };
    // A batch is kept under its first request.
    const batch = await readBatch(evm, view.addresses.challengeSet, BigInt(epoch.batchStart));
    const spots = await placesOf(view.roster, batch, Number(signed.requestId - batch.first));
    const { mintWindow, checkWindow } = await this.#settingsOf();
    const { end, root } = epoch.completed;
    // A challenger started again finds the deposits the portal has already closed, as spent
    // (2) or stolen (3). Following one again would resend steps Bitcoin and the portal refuse.
    const { status } = await this.#record(depositTxid);
    const settled = status >= DEPOSIT.spent;
    this.#watched.set(depositTxid, {
      depositTxid,
      signed,
      queued,
      params,
      spots,
      circuits: spots.map((spot) => ({ operator: spot.operator, bad: 'not read yet', unread: true })),
      circuitsRead: false,
      claims: new Map(),
      shown: new Set(),
      noticeDue: new Set(),
      opens: BigInt(root) === 0n ? end : end + checkWindow,
      deadline: end + mintWindow,
      minted: status !== DEPOSIT.none,
      cannotMint: false,
      recordMissed: false,
      spendProven: settled,
      settled,
    });
    log('deposit-watched', {
      deposit: depositTxid,
      request: signed.requestId.toString(),
      operators: signed.operators,
      ...(status === DEPOSIT.none ? { minted: false } : {}),
    });
  }

  /**
   * Reads each of a deposit's circuits, downloading its copy where the challenger holds none. One
   * whose reading threw is reported, and read again when a proof has to be evaluated on it.
   */
  async #readCircuits(w: Watched): Promise<void> {
    w.circuitsRead = true;
    for (const [place, spot] of w.spots.entries()) {
      await this.#keepUpAgain();
      const circuit = await this.#circuitOf(spot);
      w.circuits[place] = circuit;
      if (circuit.unread) this.#o.log('circuit-read-failed', { deposit: w.depositTxid, place, reason: circuit.bad });
    }
  }

  /**
   * The circuit at one place of a batch's assignment, checked against its entry, with its copy
   * downloaded unless the challenger holds it. A read that throws gives a circuit marked unread, which
   * is read again when a proof has to be evaluated on it.
   */
  async #circuitOf(spot: Place): Promise<Circuit> {
    const { evm, circuitCheck, tools } = this.#o;
    try {
      const view = await this.#viewOf();
      const operator = await view.roster.operator(spot.operator);
      const entries = await readEntries(evm, circuitCheck, operator.account, spot.number);
      const entry = entries[spot.position];
      if (!entry) throw new Error(`Commit ${spot.number} of ${operator.account} has no entry at position ${spot.position}`);
      const place = placeOf({ chainId: BigInt(evm.chain.id), circuitCheck, operator: operator.account, number: spot.number }, spot.position);
      const circuit: Circuit = { operator: spot.operator, place, entry, inputs: await tools.statement.inputsOf(tools.program, place) };
      const report = this.#reports.get(`${operator.account.toLowerCase()}/${spot.number}`);
      const download: Download = report ? await this.#download(report, spot.position, entries) : { ok: false, reason: 'no places were reported' };
      if (download.ok) circuit.tablesFile = download.tablesFile;
      else circuit.bad = download.reason;
      return circuit;
    } catch (err) {
      return { operator: spot.operator, bad: reason(err), unread: true };
    }
  }

  /**
   * Reads how a watched deposit the portal held no record of stands: `dropped`, `open` when its mint
   * is open, and `shut` otherwise, which is also what one that has minted since gives.
   *
   * It notes whether the request can never mint: it was refused, or it lapsed, or its deadline passed
   * with nothing minted. Such a deposit is dropped once a final block of the EVM chain is past the
   * deadline (SPEC.md section 8, settled): without a mint the portal neither shows a claim nor pays
   * for a failed one.
   */
  async #unminted(w: Watched, chain: Chain): Promise<'dropped' | 'open' | 'shut'> {
    const { evm, portal, log } = this.#o;
    const id = w.signed.requestId;
    if ((await this.#record(w.depositTxid)).status !== DEPOSIT.none) {
      w.minted = true;
      return 'shut';
    }
    const state = Number(await evm.publicClient.readContract({ address: portal, abi: this.#portalAbi, functionName: 'requestState', args: [id] }));
    const open = state === REQUEST_OPEN && chain.now <= w.deadline;
    // A request that reads as minted while its deposit shows no record either minted between the two
    // reads, which the next look finds, or minted on a record of another transaction. Neither is a
    // reason to leave a claim on this deposit alone, so the deposit stays watched.
    w.cannotMint = !open && state !== REQUEST_MINTED;
    if (w.cannotMint && chain.final !== undefined && chain.final > w.deadline) {
      this.#watched.delete(w.depositTxid);
      log('deposit-dropped', { deposit: w.depositTxid, request: id.toString() });
      return 'dropped';
    }
    return open && chain.now >= w.opens ? 'open' : 'shut';
  }

  /**
   * Mints a watched deposit whose mint is open, when a claim of one of its operators is in a block,
   * and in the last `mintLeadSec` before the request's deadline, once the header source counts the
   * deposit's confirmations. It never mints a deposit whose coin is spent: that would make tokens
   * with no bitcoin behind them. It mints on the record the portal holds for the request
   * (`recordToMint`), and follows the deposit by that record's signatures from then on. Returns
   * whether it sent a mint.
   */
  async #mint(w: Watched, chain: Chain): Promise<boolean> {
    const { evm, portal, account, bitcoin, log } = this.#o;
    const id = w.signed.requestId;
    const lead = this.#o.mintLeadSec ?? MINT_LEAD_SEC;
    if (chain.now + lead < w.deadline && !(await this.#claimInBlock(w))) return false;
    if ((await bitcoin.call<unknown>('gettxout', [w.depositTxid, DEPOSIT_VOUT, true])) === null) return false;
    const at = await this.#inclusion(w.depositTxid, 'spend');
    if (!at) return false;
    const mint = await recordToMint(evm, portal, w.signed, () => this.#signedOf(w.queued, w.signed.epoch));
    if (!mint) {
      // Its epoch ended with no root, or on a root that does not hold its record, and the portal has not
      // worked the deposit out (ChallengePortal.check), or it found a record this client cannot give.
      if (!w.recordMissed) log('mint-waits-for-a-record', { deposit: w.depositTxid, request: id.toString() });
      w.recordMissed = true;
      return false;
    }
    w.signed = mint.signed;
    const { record, signatures } = mint.signed.record;
    await sendCall(evm, account, { address: portal, abi: this.#portalAbi, functionName: 'mint', args: [id, mint.signed.epoch, record, hex(signatures), mint.proof, at] });
    w.minted = true;
    log('deposit-minted', { deposit: w.depositTxid, request: id.toString() });
    return true;
  }

  /** Whether a claim of one of a deposit's operators is in a block. */
  async #claimInBlock(w: Watched): Promise<boolean> {
    for (const op of w.signed.set.operators) {
      if ((await txOf(this.#o.bitcoin, op.claim.txid))?.height !== undefined) return true;
    }
    return false;
  }

  // -------------------- Reports --------------------

  /** Reads every new report of places, and checks each one whose dispute window is open. */
  async #checkReports(): Promise<void> {
    const { evm, circuitCheck, log } = this.#o;
    for (const entry of await evm.logs(circuitCheck)) {
      const event = decoded(this.#checkAbi, entry);
      if (event?.eventName !== 'PlacesReported') continue;
      const operator = event.args.operator as Address;
      const number = event.args.number as bigint;
      const key = `${operator.toLowerCase()}/${number}`;
      if (this.#reports.has(key)) continue;
      this.#reports.set(key, { operator, number, places: hexToBytes((event.args.places as Hex).slice(2)), checked: false, unusable: new Map() });
    }
    for (const report of this.#reports.values()) {
      if (report.checked) continue;
      await this.#keepUpAgain();
      try {
        await this.#checkReport(report);
      } catch (err) {
        log('report-check-failed', { operator: report.operator, number: report.number.toString(), reason: reason(err) });
      }
    }
  }

  /**
   * Downloads every kept copy of a report's commit and challenges the first fault a challenge
   * proves. A challenge that fails for any reason but the contract's refusal leaves the report
   * unchecked, so the next look makes it again: a place proof reads a whole block from the Celestia
   * node and runs a program, and either can fail for a while. Once the dispute window has closed,
   * or the commit has settled, nothing is proven.
   */
  async #checkReport(report: Report): Promise<void> {
    const { evm, log } = this.#o;
    const commit = await this.#commitOf(report);
    const last = commit.seedsBlock > commit.reportBlock ? commit.seedsBlock : commit.reportBlock;
    const tip = await evm.publicClient.getBlockNumber({ cacheTime: 0 });
    if (Number(commit.status) !== COMMIT_STATUS.pending || tip > last + (await this.#settingsOf()).disputeWindow) {
      report.checked = true;
      return;
    }
    const started = Date.now();
    const entries = await readEntries(evm, this.#o.circuitCheck, report.operator, report.number);
    const kept = await this.#keptOf(report);
    for (const position of kept) {
      const download = await this.#download(report, position, entries);
      if (download.ok || !download.fault) continue;
      log('false-report-found', { operator: report.operator, number: report.number.toString(), position, reason: download.reason });
      try {
        await this.#challengePlace(report, entries, position, download.fault);
      } catch (err) {
        // A challenge the contract refuses is not made again: the report stays as it is.
        if (!/CircuitCheck__/.test(String((err as Error).message))) throw err;
        report.checked = true;
        log('place-challenge-refused', { operator: report.operator, number: report.number.toString(), position, reason: reason(err) });
        return;
      }
      report.checked = true;
      const blob = download.fault.kind === 'place' ? download.fault.blob : undefined;
      log('place-challenged', { operator: report.operator, number: report.number.toString(), position, blob, fault: download.fault.kind });
      return;
    }
    report.checked = true;
    log('report-checked', { operator: report.operator, number: report.number.toString(), kept: kept.length, unusable: report.unusable.size, seconds: (Date.now() - started) / 1000 });
  }

  /**
   * The kept copy at `position` of a report's commit, downloaded from its places once and kept in
   * the challenger's folder. A copy that cannot be relied on is remembered with the reason.
   */
  async #download(report: Report, position: number, entries: Uint8Array[]): Promise<Download> {
    const tablesFile = join(this.#o.folder, `${report.operator.toLowerCase()}-${report.number}-${position}.bin`);
    if (existsSync(tablesFile)) return { ok: true, tablesFile };
    const known = report.unusable.get(position);
    if (known) return known;
    const index = (await this.#keptOf(report)).indexOf(position);
    if (index < 0) return { ok: false, reason: 'the copy is not kept' };
    const places = decodeReport(report.places).slice(index * BLOBS, (index + 1) * BLOBS);
    const { tablesBytes } = await this.#settingsOf();
    const download = await downloadKept(this.#o.tools, this.#o.celestia, report.operator, places, entries[position]!, tablesBytes, tablesFile);
    if (!download.ok) report.unusable.set(position, download);
    return download;
  }

  /**
   * Proves a report false for the kept copy at `position`. A report that names the copy's blobs by
   * other commitments than its entry's needs no paths. A place that does not hold its blob is
   * proven with the light client's range that holds its block, the path of the block's data root
   * to the range's root, and what the block holds at the place with its paths to that data root.
   */
  async #challengePlace(report: Report, entries: Uint8Array[], position: number, fault: ReportFault): Promise<void> {
    const { evm, circuitCheck, account, celestia } = this.#o;
    const blob = fault.kind === 'place' ? fault.blob : 0;
    const challenge = {
      position,
      blob,
      entry: hex(entries[position]!),
      entryProof: merkleProof(entries, position).map(hex),
      places: hex(report.places),
      nonce: 0n,
      dataRoot: hex(new Uint8Array(32)),
      tupleProof: { sideNodes: [] as Hex[], key: 0n, numLeaves: 0n },
      proof: { squareSize: 0n, rowRoots: '0x' as Hex, rowSideNodes: [] as Hex[], subtreeRoots: '0x' as Hex, subtreeSideNodes: '0x' as Hex },
    };
    if (fault.kind === 'place') {
      const index = (await this.#keptOf(report)).indexOf(position);
      const place: BlobPlace = decodeReport(report.places)[index * BLOBS + blob]!;
      const range = await this.#rangeOf(place.height);
      const tuple = await celestia.tupleProof(place.height, range.startBlock, range.endBlock);
      const { tablesBytes } = await this.#settingsOf();
      challenge.nonce = range.nonce;
      challenge.dataRoot = hex(tuple.dataRoot);
      challenge.tupleProof = tuple.proof;
      challenge.proof = await celestia.placeProof(place.height, place.start, shareCount(blobLengths(tablesBytes)[blob]!));
    }
    await sendCall(evm, account, { address: circuitCheck, abi: this.#checkAbi, functionName: 'challengePlace', args: [report.operator, report.number, challenge, account.address] });
  }

  /** The light client's range that holds block `height`, from the ranges it logged. */
  async #rangeOf(height: bigint): Promise<{ nonce: bigint; startBlock: bigint; endBlock: bigint }> {
    const abi = loadArtifact('StubBlobstream').abi;
    for (const entry of await this.#o.evm.logs((await this.#settingsOf()).lightClient)) {
      const event = decoded(abi, entry);
      if (event?.eventName !== 'DataCommitmentStored') continue;
      const [startBlock, endBlock] = [event.args.startBlock as bigint, event.args.endBlock as bigint];
      if (startBlock <= height && height < endBlock) return { nonce: event.args.proofNonce as bigint, startBlock, endBlock };
    }
    throw new Error(`The light client holds no range with block ${height}`);
  }

  /** The positions a report's commit keeps, in increasing order, which is the order of the report's copies. */
  async #keptOf(report: Report): Promise<number[]> {
    if (!report.kept) {
      const commit = await this.#commitOf(report);
      report.kept = keptPositions({ copies: Number(commit.copies), kept: commit.kept });
    }
    return report.kept;
  }

  async #commitOf(report: Report): Promise<{ kept: readonly [bigint, bigint]; copies: number; seedsBlock: bigint; reportBlock: bigint; status: number }> {
    return (await this.#o.evm.publicClient.readContract({
      address: this.#o.circuitCheck,
      abi: this.#checkAbi,
      functionName: 'commitOf',
      args: [report.operator, report.number],
    })) as { kept: readonly [bigint, bigint]; copies: number; seedsBlock: bigint; reportBlock: bigint; status: number };
  }

  // -------------------- Claims --------------------

  /**
   * Notes the claim at `place` once it is in a block, and challenges it once that is due. Before half
   * its first waiting period the claim is shown to the portal first, with the look's slower work, and
   * a reservation of its operator's that holds the deposit and can end before then is waited for.
   */
  async #noticed(w: Watched, place: number, plan: ChallengerPlan): Promise<void> {
    const { bitcoin, log } = this.#o;
    const op = w.signed.set.operators[place]!;
    w.noticeDue.delete(place);
    // A claim is a version 3 transaction that leaves the mempool with its fee's child, so a
    // challenge, which spends it too, waits until it confirms. A reorganization can take a claim
    // out of its block again.
    const claimTx = await txOf(bitcoin, op.claim.txid);
    if (claimTx?.height === undefined || claimTx.blockHash === undefined) return;
    const claimHeight = claimTx.height;
    const claimBlock = claimTx.blockHash;
    const name = `${w.depositTxid}/${place}`;
    if (plan.late?.includes(name)) {
      w.claims.set(place, { stage: 'left', claimHeight, claimBlock });
      log('claim-left', { deposit: w.depositTxid, place });
      return;
    }
    // The portal can neither show nor settle a claim on a deposit that has not minted and never
    // can, and nobody is owed anything for that deposit.
    if (!w.minted && w.cannotMint) return;
    const spender = await this.#connectorSpender(op.claim.txid, claimHeight);
    // A challenger started again, or one whose note of the claim a reorganization took, finds its own
    // challenge in a block by the address it names, and follows it to the timeout and the failure's
    // proof as it would have. A match the operator made since does not take the challenge back.
    if (spender?.own) {
      w.claims.set(place, { stage: 'challenged', claimHeight, claimBlock, challenge: spender.tx });
      log('claim-challenge-found', { deposit: w.depositTxid, place, challenge: spender.tx.txid });
      return;
    }
    const wrong = plan.wrong?.includes(name) === true;
    if (!wrong && (await this.#matchStands(w, place))) {
      w.claims.set(place, { stage: 'matched', claimHeight, claimBlock });
      log('claim-matched', { deposit: w.depositTxid, place });
      return;
    }
    // Once a spend of the deposit is in a block, a challenge stops nothing, and the portal pays
    // nothing for one mined after the spend.
    if (!(await this.#depositUnspent(w))) return;
    if (spender) {
      // Spent in a block by the claim's quick payout, which the spend's proof settles, or by another
      // party's challenge, which may be the claiming operator's own. That one the challenger follows
      // as it would its own, and proving the failure pays whom it names.
      if (spender.tx.txid === op.quickPayout.txid) return;
      w.claims.set(place, { stage: 'challenged', claimHeight, claimBlock });
      log('claim-challenged-by-another', { deposit: w.depositTxid, place });
      return;
    }
    // A spend of the connector that only waits in the mempool is neither yet: its sender can still
    // take it back, and the claim would then pay out with nobody having challenged it. So the
    // challenger goes on to its own challenge, which the node takes in place of the waiting spend, or
    // refuses while that spend waits.
    const until = claimHeight + Math.floor(w.params.firstWaitBlocks / 2);
    const tip = await bitcoin.call<number>('getblockcount');
    const beforeHalf = tip < until;
    if (beforeHalf) {
      if (!w.shown.has(place)) {
        w.noticeDue.add(place);
        return;
      }
      if (!wrong && !plan.early?.includes(name) && (await this.#waitsFor(w, place, until))) return;
    }
    // Past half the first wait the challenge goes out at once, and the claim is shown after.
    const claim: Claim = { stage: 'challenged', claimHeight, claimBlock };
    // A challenge the node may have taken though the send broke is looked for at the next look.
    const sent = await this.#challenge(w, place, claim, tip).finally(() => {
      if (claim.challenge) w.claims.set(place, claim);
    });
    log('claim-challenged', { deposit: w.depositTxid, place, challenge: sent.tx.txid, vsize: sent.tx.vsize, pastHalf: !beforeHalf });
  }

  /**
   * What is due on Bitcoin for a claim the challenger follows, before anything else in the look and
   * again between the items of its slower work: a claim a reorganization took out of its block is
   * forgotten, a challenge is kept up (`#keepChallenged`), and a challenged claim whose proof did not
   * come in time is timed out.
   */
  async #keepClaim(w: Watched, place: number, claim: Claim): Promise<void> {
    if (!GUARDED_STAGES.includes(claim.stage)) return;
    if (await this.#undone(w, place, claim)) return;
    if (!(await this.#keepChallenged(w, place, claim))) return;
    if (claim.stage === 'challenged') await this.#timeOut(w, place, claim);
  }

  /**
   * Keeps a challenge of the claim at `place` where the claim's quick payout can still be mined. The
   * quick payout spends the deposit and the claim's connector, so it can be mined for as long as no
   * block has spent either, and only a challenge in a block spends the connector for good. One that
   * waits in the mempool can be outbid by another party's copy, which its sender can let go by
   * spending its coin elsewhere, or priced out. So unless a challenge is in a block, one of the
   * challenger's own must wait in the mempool, and it is sent again when none does, whatever became
   * of the claim's proof. One that waits is raised as the blocks go by (`#raise`), since it has to
   * be in a block before the claim's first wait is over.
   *
   * A challenge in a block is followed as the challenger's own when it names its address, and as
   * another party's when not. Once a block has spent the deposit, a challenge of its own that no
   * block holds wins nothing, since the portal pays nothing for one mined after the spend. Returns
   * whether anything is left to do on Bitcoin for the claim: not once the claim's quick payout or
   * another spend of the deposit is in a block while no challenge is.
   */
  async #keepChallenged(w: Watched, place: number, claim: Claim): Promise<boolean> {
    const { bitcoin, log } = this.#o;
    const op = w.signed.set.operators[place]!;
    const spender = await this.#connectorSpender(op.claim.txid, claim.claimHeight);
    if (spender) {
      // The claim's quick payout took the deposit, which the spend's proof settles.
      if (spender.tx.txid === op.quickPayout.txid) return false;
      if (spender.own && claim.challenge?.txid !== spender.tx.txid) {
        // An earlier challenge of its own than the last it sent can be the one mined.
        claim.challenge = spender.tx;
        log('claim-challenge-found', { deposit: w.depositTxid, place, challenge: spender.tx.txid });
      } else if (!spender.own && claim.challenge) {
        // Outbid by another party's, which may be the claiming operator's own: the claim is followed
        // as that one's, and proving the failure pays whom it names.
        delete claim.challenge;
        log('claim-challenged-by-another', { deposit: w.depositTxid, place });
      }
      return true;
    }
    if (!(await this.#depositUnspent(w))) {
      if (claim.challenge && OPEN_STAGES.includes(claim.stage) && (await this.#depositSpent(w))) {
        claim.stage = 'lost';
        log('challenge-never-mined', { deposit: w.depositTxid, place, challenge: claim.challenge.txid });
      }
      return false;
    }
    const tip = await bitcoin.call<number>('getblockcount');
    if (claim.challenge && (await this.#waiting(claim.challenge.txid))) {
      await this.#raise(w, place, claim, tip);
      return true;
    }
    const again = claim.challenge !== undefined;
    if (!again) log('challenge-left-its-block', { deposit: w.depositTxid, place });
    const { tx, feeRate } = await this.#challenge(w, place, claim, tip);
    log(again ? 'claim-challenged-again' : 'claim-challenged', { deposit: w.depositTxid, place, challenge: tx.txid, vsize: tx.vsize, feeRate });
    return true;
  }

  /**
   * Raises the challenge of its own that waits in the mempool for the claim at `place`, at Bitcoin's
   * height `tip`: once a block has come since it was sent and the next rate (`#rateOf`) is above
   * its rate, it is sent again on the same coin at the next rate, which replaces it. So it pays more
   * at each block it waits through unmined, and the cap once `CAP_BLOCKS_LEFT` blocks of the
   * claim's first wait are left. One the challenger found in a block, and a reorganization put back
   * in the mempool, stays as it is unless it was the last one sent: the coin of no other is noted. A
   * raise that fails is reported, and a later look tries again.
   */
  async #raise(w: Watched, place: number, claim: Claim, tip: number): Promise<void> {
    const { log } = this.#o;
    const sent = claim.challenge?.sent;
    if (!sent || tip <= sent.tip || this.#rateOf(w, place, claim, tip) <= sent.feeRate) return;
    try {
      const { tx, feeRate } = await this.#challenge(w, place, claim, tip, sent.coin);
      log('challenge-raised', { deposit: w.depositTxid, place, challenge: tx.txid, vsize: tx.vsize, feeRate });
    } catch (err) {
      log('claim-step-failed', { deposit: w.depositTxid, place, reason: reason(err) });
    }
  }

  /**
   * The transaction in a block from the claim's on that spent the claim's connector, and whether it
   * is a challenge of this challenger's own: one with the data output that names its account as the
   * payee (`completedChallenge`). Undefined while no block has spent the connector, and where the
   * blocks read do not show the spend. A spend found is kept, and looked for again only once its
   * block has left the chain.
   */
  async #connectorSpender(claimTxid: string, claimHeight: number): Promise<{ tx: Built; own: boolean } | undefined> {
    const { bitcoin, account } = this.#o;
    const known = this.#connectorSpenders.get(claimTxid);
    if (known && !(await leftChain(bitcoin, known.block))) return known;
    this.#connectorSpenders.delete(claimTxid);
    if (!(await isSpentInBlock(bitcoin, claimTxid, CLAIM_CONNECTOR_VOUT))) return undefined;
    // OP_RETURN and a push of the payee's 20 bytes.
    const payee = `6a14${account.address.slice(2).toLowerCase()}`;
    const tip = await bitcoin.call<number>('getblockcount');
    for (let height = claimHeight; height <= tip; height++) {
      const hash = await bitcoin.call<string>('getblockhash', [height]);
      const block = await bitcoin.call<{ tx: BlockTx[] }>('getblock', [hash, 2]);
      const tx = block.tx.find((t) => t.vin.some((input) => input.txid === claimTxid && input.vout === CLAIM_CONNECTOR_VOUT));
      if (!tx) continue;
      const spender = { tx: { raw: hexToBytes(tx.hex), txid: tx.txid, vsize: tx.vsize }, own: tx.vout.some((o) => o.scriptPubKey.hex.toLowerCase() === payee), block: hash };
      this.#connectorSpenders.set(claimTxid, spender);
      return spender;
    }
    return undefined;
  }

  /** Whether a transaction waits in the node's mempool. */
  async #waiting(txid: string): Promise<boolean> {
    try {
      await this.#o.bitcoin.call('getmempoolentry', [txid]);
      return true;
    } catch (err) {
      if (err instanceof RpcError) return false;
      throw err;
    }
  }

  /**
   * The slower work on the claim at `place`: its notice to the portal, what the deposit's proven spend
   * means for it, the evaluation of its proof, and the proof of its failure.
   */
  async #settleClaim(w: Watched, place: number): Promise<void> {
    const { bitcoin, log } = this.#o;
    const claim = w.claims.get(place);
    const show = (): Promise<void> =>
      this.#showClaim(w, place).catch((err: unknown) => log('claim-notice-failed', { deposit: w.depositTxid, place, reason: reason(err) }));
    if (!claim) {
      if (w.noticeDue.has(place)) await show();
      return;
    }
    if (!OPEN_STAGES.includes(claim.stage)) return;
    // A claim challenged before it could be shown is shown now. A spend proven first freed its
    // share, unless someone else showed it in time.
    if (!w.shown.has(place)) await show();
    if (w.spendProven) {
      if (!w.shown.has(place)) return this.#shareFreed(w, place, claim);
      const record = await this.#record(w.depositTxid);
      if (record.payer === place) {
        // The claim's payout took the deposit before its challenge confirmed.
        claim.stage = 'paid-out';
        log('claim-paid-out', { deposit: w.depositTxid, place });
        return;
      }
      if (!claim.challenge) return this.#stopped(w, place, claim, 'stopped');
      if (((await txOf(bitcoin, claim.challenge.txid))?.height ?? 0) > record.spentHeight) return this.#lost(w, place, claim, record);
    }
    if (claim.stage === 'challenged') return this.#evaluate(w, place, claim);
    // A cancel or a timeout stops a claim once it is in a block, and not before.
    if (!(await this.#ended(w, place, claim))) return;
    // Another party's challenge pays this challenger nothing once the claim is stopped. The claim is
    // still kept challenged while its deposit is unspent, since that challenge can leave its block.
    if (!claim.challenge) return this.#stopped(w, place, claim);
    return this.#proveFailure(w, place, claim);
  }

  /**
   * Whether the cancel or the timeout the challenger sent for a claim is in a block. While it waits in
   * the mempool the claim is not stopped yet. Once it has left the mempool unmined, the claim is put
   * back where it stood before it was sent, and the next look answers it again. That matters most for
   * a timeout: the operator's proof spends the same coin, so a proof posted after all can take the
   * timeout's place, and the slow payout then goes through unless that proof is evaluated.
   */
  async #ended(w: Watched, place: number, claim: Claim): Promise<boolean> {
    const { bitcoin, log } = this.#o;
    if (claim.endBlock !== undefined && !(await leftChain(bitcoin, claim.endBlock))) return true;
    delete claim.endBlock;
    const end = claim.end && (await txOf(bitcoin, claim.end.txid));
    if (end?.blockHash !== undefined) {
      claim.endBlock = end.blockHash;
      return true;
    }
    if (end) return false;
    log('claim-end-never-mined', { deposit: w.depositTxid, place, end: claim.end?.txid });
    claim.stage = 'challenged';
    delete claim.end;
    return false;
  }

  /**
   * Forgets what was noted of a claim that a reorganization took out of its block, and everything
   * built on it with it, and returns whether it did. The claim is then followed from the start: if it
   * is in a block again, it is noted again, as the challenger's own challenge in a block shows it.
   */
  async #undone(w: Watched, place: number, claim: Claim): Promise<boolean> {
    if (!(await leftChain(this.#o.bitcoin, claim.claimBlock))) return false;
    w.claims.delete(place);
    this.#o.log('claim-left-its-block', { deposit: w.depositTxid, place });
    return true;
  }

  /**
   * Whether the deposit's coin is unspent in a block. Where it is not, a block has spent it, or the
   * deposit itself is in no block: it has not confirmed, or a reorganization took it out.
   */
  async #depositUnspent(w: Watched): Promise<boolean> {
    return (await this.#o.bitcoin.call<unknown>('gettxout', [w.depositTxid, DEPOSIT_VOUT, false])) !== null;
  }

  /**
   * Whether a spend of the deposit is in a block: the deposit is in one, and its coin is gone. The
   * node shows no coin for a deposit that is in no block either, and that one is not spent. On a node
   * without a transaction index a deposit that confirmed too far back to be found reads as not spent.
   */
  async #depositSpent(w: Watched): Promise<boolean> {
    if (await this.#depositUnspent(w)) return false;
    return (await txOf(this.#o.bitcoin, w.depositTxid))?.height !== undefined;
  }

  /** A challenge mined after the deposit's spend stopped nothing, and the portal pays nothing for it. */
  #lost(w: Watched, place: number, claim: Claim, record: DepositRecord): void {
    claim.stage = 'lost';
    this.#o.log('challenge-after-spend', { deposit: w.depositTxid, place, spentHeight: record.spentHeight });
  }

  /** Reports once that a claim another party challenged is stopped, and moves it to `stage`. */
  #stopped(w: Watched, place: number, claim: Claim, stage = claim.stage): void {
    claim.stage = stage;
    if (claim.stopped) return;
    claim.stopped = true;
    this.#o.log('claim-stopped', { deposit: w.depositTxid, place });
  }

  /** A deposit as the portal keeps it. One that has not minted has status `DEPOSIT.none`. */
  async #record(depositTxid: string): Promise<DepositRecord> {
    const { evm, portal } = this.#o;
    const r = (await evm.publicClient.readContract({ address: portal, abi: this.#portalAbi, functionName: 'depositOf', args: [inputOrder(depositTxid)] })) as DepositRecord;
    return { status: Number(r.status), failed: Number(r.failed), claimed: Number(r.claimed), freed: Number(r.freed), payer: Number(r.payer), spentHeight: Number(r.spentHeight) };
  }

  #shareFreed(w: Watched, place: number, claim: Claim): void {
    claim.stage = 'freed';
    this.#o.log('claim-share-freed', { deposit: w.depositTxid, place });
  }

  /** Whether the portal holds the deposit for a paid withdrawal of the operator at `place`. */
  async #matchStands(w: Watched, place: number): Promise<boolean> {
    const hold = (await this.#o.evm.publicClient.readContract({
      address: this.#o.portal,
      abi: this.#portalAbi,
      functionName: 'holdOf',
      args: [inputOrder(w.depositTxid)],
    })) as readonly [boolean, boolean, number, bigint];
    const [held, last, heldPlace] = hold;
    return held && last && Number(heldPlace) === place;
  }

  /**
   * Whether the challenger waits before it challenges the claim at `place`: the operator's match
   * of the deposit became final since `#matchStands` read the hold, which the next look finds, or a
   * reservation of the operator's that has not run out holds the deposit and can run out before
   * block `until`. One that cannot is not waited for.
   */
  async #waitsFor(w: Watched, place: number, until: number): Promise<boolean> {
    const { evm, portal } = this.#o;
    const [held, last, heldPlace, withdrawal] = (await evm.publicClient.readContract({
      address: portal,
      abi: this.#portalAbi,
      functionName: 'holdOf',
      args: [inputOrder(w.depositTxid)],
    })) as readonly [boolean, boolean, number, bigint];
    if (!held || Number(heldPlace) !== place) return false;
    if (last) return true;
    const { desk } = await this.#settingsOf();
    const deskAbi = loadArtifact('WithdrawalDesk').abi;
    if (await evm.publicClient.readContract({ address: desk, abi: deskAbi, functionName: 'isAbandoned', args: [withdrawal] })) return false;
    const { endHeight } = (await evm.publicClient.readContract({ address: desk, abi: deskAbi, functionName: 'withdrawal', args: [withdrawal] })) as { endHeight: bigint };
    return Number(endHeight) < until;
  }

  /** Shows the portal that the claim at `place` is on Bitcoin, once it is deep enough, unless someone has. The portal takes it until it has taken the deposit's spend. */
  async #showClaim(w: Watched, place: number): Promise<void> {
    const { evm, portal, account, log } = this.#o;
    const record = await this.#record(w.depositTxid);
    if (!has(record.claimed, place)) {
      if (record.status !== DEPOSIT.minted) return;
      const claim = w.signed.set.operators[place]!.claim.txid;
      const at = await this.#inclusion(claim, 'spend');
      if (!at) return;
      await sendCall(evm, account, { address: portal, abi: this.#portalAbi, functionName: 'showClaim', args: [inputOrder(w.depositTxid), BigInt(place), transactionsOf(w), at] });
      log('claim-shown', { deposit: w.depositTxid, place, claim });
    }
    w.shown.add(place);
  }

  /**
   * Sends a challenge of the claim at `place` that names the challenger's account as the payee, at
   * Bitcoin's height `tip`, at the rate `#rateOf` gives. Only a challenge that is mined pays its fee.
   * A coin too small for the rate pays what it holds past the burn, and never less than `feeRate`.
   * With `replaces`, the coin of a challenge of its own that waits in the mempool, it spends that
   * coin, so it replaces that challenge. Otherwise it takes a coin that nothing spends.
   *
   * The challenge is noted on `claim` before it is sent, so one the node took though the send broke
   * is looked for at the next look. One the node refused leaves `claim` as it was.
   */
  async #challenge(w: Watched, place: number, claim: Claim, tip: number, replaces?: FeeSource['coin']): Promise<{ tx: Built; feeRate: number }> {
    const { account } = this.#o;
    const key = `${w.depositTxid}/${place}`;
    const feeRate = this.#rateOf(w, place, claim, tip);
    const signature = w.signed.signatures[place * SIGNATURES_PER_OPERATOR + 1]!;
    const payee = hexToBytes(account.address.slice(2));
    const coin = replaces ?? (await this.#coin());
    // The coin pays the burn and the fee, and so does the connector's own value.
    const most = coin.amountSats + w.params.coinSats - w.params.challengeBurnSats;
    const fee = (vsize: number): FeeSource => {
      const wanted = BigInt(Math.ceil(vsize * feeRate));
      return { coin, changeScript: this.#wallet.script, feeSats: wanted > most && most > BigInt(Math.ceil(vsize * this.#o.feeRate)) ? most : wanted };
    };
    const sized = completedChallenge(w.signed.set, w.params, place, signature, fee(0), payee);
    const tx = completedChallenge(w.signed.set, w.params, place, signature, fee(sized.vsize), payee);
    this.#challenges.set(key, (this.#challenges.get(key) ?? 0) + 1);
    const before = claim.challenge;
    claim.challenge = { ...tx, sent: { coin, feeRate, tip } };
    try {
      await this.#send(coin, tx.raw, MAX_FEE_RATE_BTC_PER_KVB, satsToBtcString(w.params.challengeBurnSats));
    } catch (err) {
      // A node that answered refused it. Any other failure leaves it unknown whether the node took it.
      if (err instanceof RpcError) claim.challenge = before;
      throw err;
    }
    return { tx, feeRate };
  }

  /**
   * The fee rate of the next challenge of the claim at `place`, at Bitcoin's height `tip`. The first
   * pays `feeRate`, and each after it twice the rate of the one before, up to `challengeFeeRateCap`:
   * the one before waited through a block unmined, left the mempool unmined, or was refused by the
   * node, outbid or priced out. Once `CAP_BLOCKS_LEFT` blocks of the claim's first wait are left, or
   * fewer, it is the cap.
   */
  #rateOf(w: Watched, place: number, claim: Claim, tip: number): number {
    const cap = Math.max(this.#o.challengeFeeRateCap ?? CHALLENGE_FEE_RATE_CAP, this.#o.feeRate);
    if (claim.claimHeight + w.params.firstWaitBlocks - tip <= CAP_BLOCKS_LEFT) return cap;
    return Math.min(this.#o.feeRate * 2 ** (this.#challenges.get(`${w.depositTxid}/${place}`) ?? 0), cap);
  }

  /** Times a challenged claim out once its proof's deadline has passed with no proof posted. A proof that was posted is evaluated with the look's slower work. */
  async #timeOut(w: Watched, place: number, claim: Claim): Promise<void> {
    const { bitcoin, log } = this.#o;
    if (await txOf(bitcoin, w.signed.set.operators[place]!.proof.txid)) return;
    const tip = await bitcoin.call<number>('getblockcount');
    // The timeout path opens when the claim is that many blocks deep, so it can enter the next block.
    if (tip + 1 < claim.claimHeight + timeoutBlocks(w.params)) return;
    const coin = await this.#coin();
    const sized = timeoutTx(w.signed.set, w.params, place, this.#fee(coin, 0));
    const tx = timeoutTx(w.signed.set, w.params, place, this.#fee(coin, sized.vsize));
    await this.#send(coin, tx.raw);
    claim.stage = 'timed-out';
    claim.end = tx;
    log('claim-timed-out', { deposit: w.depositTxid, place, timeout: tx.txid });
  }

  /** Evaluates the claim's proof once it is posted, and cancels the claim, finds the proof valid, or raises the alarm. */
  async #evaluate(w: Watched, place: number, claim: Claim): Promise<void> {
    const { bitcoin, log } = this.#o;
    const program = this.#o.tools.program;
    const proof = await txOf(bitcoin, w.signed.set.operators[place]!.proof.txid);
    if (!proof) return;
    let circuit = w.circuits[place]!;
    // A circuit the challenger holds no copy of is read once more when a proof needs it: its
    // report may have come since, or what kept it from being read may have passed.
    if (!circuit.tablesFile) circuit = w.circuits[place] = await this.#circuitOf(w.spots[place]!);
    if (!circuit.tablesFile || !circuit.entry || !circuit.inputs) {
      if (circuit.unread) {
        // Nothing is known of the circuit yet, so the next look reads it again.
        log('circuit-read-failed', { deposit: w.depositTxid, place, reason: circuit.bad });
        return;
      }
      claim.stage = 'alarm';
      log('evaluation-failed', { deposit: w.depositTxid, place, reason: `the circuit could not be downloaded: ${circuit.bad}` });
      return;
    }
    const { tablesKey, revealed } = readRevealedProof(hexToBytes(proof.hex));
    const revealedFile = join(this.#o.folder, `revealed-${w.depositTxid}-${place}.json`);
    writeRevealed(revealedFile, revealed);
    const outcome = await evaluateCircuit(program, {
      keyFile: this.#o.tools.keyFile,
      tablesFile: circuit.tablesFile,
      tablesHash: circuit.entry.subarray(32, 64),
      tablesKey,
      revealedFile,
      inputs: circuit.inputs,
    });
    if (outcome.result === 'valid') {
      claim.stage = 'valid';
      log('proof-valid', { deposit: w.depositTxid, place });
      return;
    }
    if (outcome.result === 'failed') {
      claim.stage = 'alarm';
      log('evaluation-failed', { deposit: w.depositTxid, place, reason: outcome.reason });
      return;
    }
    const coin = await this.#coin();
    const sized = cancelTx(w.signed.set, w.params, place, outcome.secret, this.#fee(coin, 0));
    const tx = cancelTx(w.signed.set, w.params, place, outcome.secret, this.#fee(coin, sized.vsize));
    await this.#send(coin, tx.raw);
    claim.stage = 'cancelled';
    claim.end = tx;
    log('claim-cancelled', { deposit: w.depositTxid, place, cancel: tx.txid, vsize: tx.vsize });
  }

  /**
   * Shows the portal a challenge and its cancel or timeout once both are deep enough, which pays the
   * challenger the operator's share, or nothing where the operator had paid (ChallengePortal.proveFailedClaim).
   */
  async #proveFailure(w: Watched, place: number, claim: Claim): Promise<void> {
    const { evm, portal, account, bitcoin, log } = this.#o;
    const challengeAt = await this.#inclusion(claim.challenge!.txid, 'failure');
    const endAt = await this.#inclusion(claim.end!.txid, 'failure');
    if (!challengeAt || !endAt) return;
    const record = await this.#record(w.depositTxid);
    // The portal settles a failed claim on a deposit that has minted. Until this one has, the failure
    // waits: the challenger mints the deposit as soon as it can.
    if (record.status === DEPOSIT.none) return;
    if (has(record.freed, place)) return this.#shareFreed(w, place, claim);
    if (has(record.failed, place)) {
      // Someone else proved it, and a share the operator lost went to this challenger, as its challenge names.
      claim.stage = 'failure-proven';
      log('failure-proven-by-another', { deposit: w.depositTxid, place });
      return;
    }
    if (record.status !== DEPOSIT.minted && ((await txOf(bitcoin, claim.challenge!.txid))?.height ?? 0) > record.spentHeight) {
      return this.#lost(w, place, claim, record);
    }
    const before = await this.#balance();
    await sendCall(evm, account, {
      address: portal,
      abi: this.#portalAbi,
      functionName: 'proveFailedClaim',
      args: [
        inputOrder(w.depositTxid),
        BigInt(place),
        transactionsOf(w),
        { challenge: unsigned(claim.challenge!.raw), challengeAt, end: unsigned(claim.end!.raw), endAt },
      ],
    });
    claim.stage = 'failure-proven';
    log('failure-proven', { deposit: w.depositTxid, place, paid: ((await this.#balance()) - before).toString(), tip: await bitcoin.call<number>('getblockcount') });
  }

  // -------------------- Spends --------------------

  /**
   * Shows the portal a payout of the deposit once it is deep enough, unless someone has. The portal
   * then frees the share of every operator it was shown no claim of, so a claim this challenger
   * challenged gets a few blocks to be shown first. It still takes the failure of a claim it was
   * shown, challenged no later than the spend, so the deposit stays followed until every claim this
   * challenger follows is dealt with.
   */
  async #proveSpend(w: Watched): Promise<void> {
    if (w.spendProven) {
      w.settled = ![...w.claims.values()].some((c) => OPEN_STAGES.includes(c.stage));
      return;
    }
    const { evm, portal, account, bitcoin, log } = this.#o;
    if ((await bitcoin.call<unknown>('gettxout', [w.depositTxid, DEPOSIT_VOUT, true])) !== null) return;
    // The node shows no coin for a deposit a block has spent, and none for a deposit that is in no
    // block: one that has not confirmed, or that a reorganization took out. So a missing coin settles
    // nothing by itself. The deposit counts as spent when the portal says so, or when one of its
    // payouts is found in a block below. The portal takes the spend of a minted deposit alone.
    const held = (await this.#record(w.depositTxid)).status;
    if (held === DEPOSIT.none) return;
    if (held !== DEPOSIT.minted) {
      w.spendProven = true;
      log('spend-proven-by-another', { deposit: w.depositTxid });
      return;
    }
    for (const [place, op] of w.signed.set.operators.entries()) {
      for (const payout of [op.quickPayout, op.slowPayout]) {
        const at = await this.#inclusion(payout.txid, 'spend');
        if (!at) continue;
        const spend = await txOf(bitcoin, payout.txid);
        // A claim this challenger challenged is shown as soon as the portal takes it. One still not
        // shown as many blocks after the spend could be proven is not waited for: its block may be
        // one the header source never took, or the portal refuses the notice for another reason.
        const tip = await bitcoin.call<number>('getblockcount');
        const confirmations = Number((await this.#settingsOf()).minConfirmations);
        const unshown = [...w.claims].some(([p, c]) => c.challenge && OPEN_STAGES.includes(c.stage) && !w.shown.has(p));
        if (unshown && tip < (spend?.height ?? tip) + 2 * confirmations) return;
        await sendCall(evm, account, {
          address: portal,
          abi: this.#portalAbi,
          functionName: 'proveSpend',
          args: [inputOrder(w.depositTxid), transactionsOf(w), unsigned(hexToBytes(spend!.hex)), at],
        });
        w.spendProven = true;
        const { status } = await this.#record(w.depositTxid);
        log(status === DEPOSIT.spent ? 'spend-proven' : 'theft-proven', { deposit: w.depositTxid, place, payout: payout.txid });
        return;
      }
    }
  }

  // -------------------- Helpers --------------------

  /** Where a transaction is on Bitcoin, once the header source counts enough confirmations of its block for `use`. */
  async #inclusion(txidShown: string, use: 'failure' | 'spend'): Promise<ProvenInclusion | undefined> {
    const settings = await this.#settingsOf();
    const confirmations = use === 'failure' ? settings.failureConfirmations : settings.minConfirmations;
    return provenInclusion(this.#o.evm, settings.headers, this.#o.bitcoin, txidShown, confirmations);
  }

  /** A confirmed coin of the challenger's own that this look has not spent yet, the largest there is. */
  async #coin(): Promise<FeeSource['coin']> {
    const coin = (await this.#wallet.coins(this.#o.bitcoin)).find((c) => !this.#spentCoins.has(`${c.txid}:${c.vout}`));
    if (!coin) throw new Error(`The challenger has no confirmed coin left at ${this.#wallet.address}`);
    this.#spentCoins.add(`${coin.txid}:${coin.vout}`);
    return coin;
  }

  /** Sends a transaction that `coin` pays the fee of. A send that fails leaves the coin to the look again. */
  async #send(coin: FeeSource['coin'], raw: Uint8Array, ...options: unknown[]): Promise<void> {
    try {
      await this.#o.bitcoin.call('sendrawtransaction', [bytesToHex(raw), ...options]);
    } catch (err) {
      this.#spentCoins.delete(`${coin.txid}:${coin.vout}`);
      throw err;
    }
  }

  #fee(coin: FeeSource['coin'], vsize: number): FeeSource {
    return { coin, changeScript: this.#wallet.script, feeSats: BigInt(Math.ceil(vsize * this.#o.feeRate)) };
  }

  async #balance(): Promise<bigint> {
    const token = (await this.#o.evm.publicClient.readContract({ address: this.#o.portal, abi: this.#portalAbi, functionName: 'TOKEN', args: [] })) as Address;
    return (await this.#o.evm.publicClient.readContract({
      address: token,
      abi: loadArtifact('StubBridgedToken').abi,
      functionName: 'balanceOf',
      args: [this.#o.account.address],
    })) as bigint;
  }

  #plan(): ChallengerPlan {
    const path = this.#o.planPath;
    return path && existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as ChallengerPlan) : {};
  }

  async #viewOf(): Promise<Stage2View> {
    this.#view ??= await readStage2(this.#o.evm, this.#o.ceremony.transactions, this.#o.network);
    return this.#view;
  }

  /** The scan of Bitcoin's blocks, which goes on from what the challenger's folder keeps of it. */
  async #scanOf(): Promise<ClaimScanner> {
    if (!this.#scan) {
      const { roster } = await this.#viewOf();
      this.#scan = new ClaimScanner(this.#o.bitcoin, {
        file: join(this.#o.folder, SCAN_FILE),
        tickets: roster.operatorsPerRequest,
        startBack: this.#o.scanBackBlocks ?? SCAN_BACK_BLOCKS,
        reorgBlocks: this.#o.scanReorgBlocks ?? SCAN_REORG_BLOCKS,
      });
    }
    return this.#scan;
  }

  async #settingsOf(): Promise<Settings> {
    if (!this.#settings) {
      const read = (address: Address, contract: string, functionName: string): Promise<unknown> =>
        this.#o.evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args: [] });
      const [minConfirmations, failureConfirmations, headers, desk, disputeWindow, tablesBytes, lightClient, mintWindow, checkWindow] = await Promise.all([
        read(this.#o.portal, 'ChallengePortal', 'MIN_CONFIRMATIONS'),
        read(this.#o.portal, 'ChallengePortal', 'FAILURE_CONFIRMATIONS'),
        read(this.#o.portal, 'ChallengePortal', 'HEADERS'),
        read(this.#o.portal, 'ChallengePortal', 'DESK'),
        read(this.#o.circuitCheck, 'CircuitCheck', 'DISPUTE_WINDOW'),
        read(this.#o.circuitCheck, 'CircuitCheck', 'TABLES_BYTES'),
        read(this.#o.circuitCheck, 'CircuitCheck', 'LIGHT_CLIENT'),
        read(this.#o.portal, 'ChallengePortal', 'MINT_WINDOW'),
        read(this.#o.portal, 'ChallengePortal', 'CHECK_WINDOW'),
      ]);
      this.#settings = {
        minConfirmations: minConfirmations as bigint,
        failureConfirmations: failureConfirmations as bigint,
        headers: headers as Address,
        desk: desk as Address,
        disputeWindow: disputeWindow as bigint,
        tablesBytes: Number(tablesBytes as bigint),
        lightClient: lightClient as Address,
        mintWindow: BigInt(mintWindow as bigint),
        checkWindow: BigInt(checkWindow as bigint),
      };
    }
    return this.#settings;
  }
}

/**
 * The epochs of `records` by the requests their batches hold. Requests take their IDs in order as
 * batches open, and an epoch that fails hands its batch on whole, so the opened batches cover the
 * IDs from the first one's start on without a gap, and no two completed batches hold one request.
 * A request's completed batch is the last of those sorted by their start that starts at or under it;
 * of two that start together, the one that holds more.
 */
function batchesOf(records: EpochRecord[]): Batches {
  const completed = records
    .filter((r): r is CompletedRecord => r.completed !== undefined)
    .sort((a, b) => a.batchStart - b.batchStart || a.batchCount - b.batchCount);
  const first = records.reduce((lowest, r) => Math.min(lowest, r.batchStart), Infinity);
  const end = records.reduce((highest, r) => Math.max(highest, r.batchStart + r.batchCount), 0);
  return {
    signer(id) {
      let [low, high] = [0, completed.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if (BigInt(completed[middle]!.batchStart) <= id) low = middle + 1;
        else high = middle;
      }
      const record = completed[low - 1];
      return record && id < BigInt(record.batchStart + record.batchCount) ? record : undefined;
    },
    opened: (id) => records.length > 0 && id >= BigInt(first) && id < BigInt(end),
  };
}

function decoded(abi: ReturnType<typeof loadArtifact>['abi'], entry: Log): { eventName: string; args: Record<string, unknown> } | undefined {
  try {
    return decodeEventLog({ abi, data: entry.data, topics: entry.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
  } catch {
    return undefined;
  }
}
