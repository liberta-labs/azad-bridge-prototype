// A stage 2 operator as a client (SPEC.md section 12: "Stage 2 build order", step 6, and the notes
// for the operator client). Each look it:
//
//   - sets the operator up, once: it registers with the transaction set, takes its first bonds
//     from the test token's stand-in mint, and posts its circuit bond and its epoch bond. STUB: the
//     first bonds are minted backed by no bitcoin (StubBridgedToken.mintFirstBonds);
//   - moves its commits on through the circuit check (src/operatorStock.ts). The kept copies of
//     the commits that cleared are its stock, and the seeds of the kept copies are backed up;
//   - mines places on the operator list of the epoch being mined for as long as mining is open,
//     unless its plan keeps it off: as many as its free shares and its circuits can back requests,
//     less the places it holds on the earlier lists of the credit window, and a place again for each
//     that better solutions push off the list. Each place is an operator credit, from which the
//     requests of the epochs after draw their operators (SPEC.md section 8, settled). The operator
//     claims nothing in a draw and offers nothing: the contracts count it for as long as it has a
//     share and a circuit, and take a place only from an operator that has both. A solution that
//     would also win a seat is passed over, since the operator signs for none;
//   - notes each minted deposit it is an operator of, each on its own, with the committee's keys
//     read from its check-ins;
//   - serves the withdrawals its plan names, by the reservation rules of its notes. It reserves
//     only when the header source's tip is its node's, and only a deposit whose coin Bitcoin shows
//     unspent and on which no other operator's claim can still pay out, and it pays at once. The
//     desk counts a payment only while the operator's reservation holds the request
//     (src/paymentTiming.ts). So it raises the fee of a payment still unmined as the deadline nears,
//     up to what the reservation bond is worth, and spends the payment's coins back to itself while
//     a few blocks are still spare. It shows the desk a payment mined so late that its confirmations
//     would come too late, which gives the reservation the blocks they take. It proves its payment,
//     claims the deposit its match holds, and matches a paid withdrawal whose deposit was stolen to
//     the deposit its plan names. A payment gets one claim: when that fails, nothing repays it
//     unless its deposit is stolen;
//   - answers a challenge of its claim with a proof from the circuit its place holds, and takes the
//     quick payout of a claim nobody challenged, or the slow payout once its proof has stood for
//     the second waiting period. A challenge, a cancel or a timeout counts once it is in a block:
//     one that only waits in the mempool can leave it unmined. The proof goes out as soon as a
//     challenge waits in the mempool all the same, since one mined late leaves little time for it.
//     A reorganization that takes the claim or the proof out of its block puts the claim back where
//     it stood before that transaction was mined. A payout whose deposit another transaction has
//     spent in a block is not sent again;
//   - with an Aztec side, brings the burns of zBTC its plan names to the desk, which it finds in
//     zBTC's public logs once their epoch is proven, and reserves each with the plan's deposit in the
//     same call (src/burnBringer.ts). The desk records a burn whose reservation fails all the same;
//   - frees the shares behind each request it was drawn for that never minted: once a final block of
//     the EVM chain is past the request's deadline, and its turn among the request's operators has
//     come, it releases the request (ChallengePortal.releaseLapsed).
//
// The plan, a file read again at each look, says which withdrawals the operator serves and how,
// and which deposits it claims with no paid withdrawal behind the claim: the cases of build order
// step 6. It can also keep the operator off the operator list, so that a run in which three
// operators mine has every request draw all three. The circuits check the statement the circuit
// check's judge names (src/judge.ts). With SP1's judge, the operator answers with SP1's proof of the
// program the judge names, which a GPU makes and the operator reads from a folder. STUB: with the stand-in
// judge, the circuits check the stand-in statement (src/stage2Step3.ts), so the operator makes its
// proofs itself.
//
// Its state file keeps its payments, its claims and what it reserved and matched, so a restarted
// operator never pays a withdrawal twice or loses track of a claim, and how far the requests it was
// drawn for are settled, so it never reads their batches again. Everything else it reads from the
// two chains again.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RawTx } from '@scure/btc-signer';
import { pubSchnorr, type BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { decodeEventLog, zeroAddress, type Address, type Hex, type Log } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { anchorChild, submitPackage, type FeeCoin } from './anchors.ts';
import { BurnRefused, type AztecSide, type LoggedBurn, type OutboxProof } from './aztecSide.ts';
import { BurnBringer, type BurnPlan } from './burnBringer.ts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import type { CelestiaNode } from './celestia.ts';
import { batchedRequest, type CeremonyClient, type EpochRecord } from './ceremonyClient.ts';
import {
  ANCHOR_VOUT,
  buildChallengeSet,
  CLAIM_ANCHOR_VOUT,
  CLAIM_CONNECTOR_VOUT,
  circuitHashesOfEntry,
  FIRST_PROOF_COIN_VOUT,
  PROOF_COINS,
  PROOF_CONNECTOR_VOUT,
  SIGNATURES_PER_OPERATOR,
  signedClaim,
  signedProof,
  signedQuickPayout,
  signedSlowPayout,
  type ChallengeSet,
  type ChallengeSetParams,
  type CircuitHashes,
  type CircuitLocks,
} from './challengeSet.ts';
import { locksOf, placeOf, type Copy, type CopyTools } from './circuitCopies.ts';
import { readSecrets, revealProof } from './circuitProgram.ts';
import { reason, replaceFileSync, type ClientLog } from './clients/common.ts';
import { loadArtifact, NotSentError, sendCall, type Evm } from './evm.ts';
import { ProofNeeded } from './judge.ts';
import { merkleProof, splitItems } from './merkle.ts';
import { grind, type Solution } from './miner.ts';
import { OperatorStock, type StockFault } from './operatorStock.ts';
import { OperatorWallet, type Payment } from './operatorWallet.ts';
import { canStillBeMined, needsShowing, SPARE_BLOCKS } from './paymentTiming.ts';
import { RpcError, type BitcoinRpc } from './rpc.ts';
import { readSignedStage2, signingEpochOf, signingRecordOf, type SignedStage2 } from './signedSet.ts';
import { inputOrder, isSpent, isSpentInBlock, leftChain, provenInclusion, TagScanner, txOf, unsigned } from './stage2Bitcoin.ts';
import {
  assignedPlaces,
  PLACE_BYTES,
  placesOf,
  readBatch,
  readEntries,
  readStage2,
  requestPart,
  type OpenedBatch,
  type Place,
  type Stage2Contracts,
  type Stage2View,
} from './stage2Chain.ts';
import { registerOperator } from './stage2Contracts.ts';
import { DEPOSIT_VOUT } from './txset.ts';

/** WithdrawalDesk.Status. */
const WITHDRAWAL = { none: 0, open: 1, paid: 2, cancelled: 3 } as const;
/** ChallengePortal.RequestState. */
const REQUEST = { open: 0, minted: 1, lapsed: 2, refused: 3 } as const;
/** ChallengePortal.DepositStatus: `spent` by the payout the portal allows, and `stolen` by any other spend. */
const DEPOSIT = { spent: 2, stolen: 3 } as const;
/** How many blocks before a reservation's deadline the fee of a payment still unmined is raised, once a block. */
const RAISE_MARGIN_BLOCKS = 3;
/** Nonces tried for the operator list in one look, so a long search never holds up a payment or a claim. */
const NONCES_PER_LOOK = 200_000;
/** The smallest coin of its own the operator spends on the fee of a claim. */
const MIN_FEE_COIN_SATS = 2_000n;
/**
 * How long before mining closes the operator stops standing for places, in seconds: one block's time
 * on the public testnets. A stand sent later can land in a block past the close, where the contract
 * takes a solution only with a claim, and the whole call reverts.
 */
export const STAND_LEAD_SECONDS = 12n;
/**
 * How many EVM blocks each operator of a lapsed request waits after the one at the place before it,
 * counted from the latest block when the operator first saw a final block past the request's
 * deadline. The operator at place p waits p turns, so the first in turn releases the request and the
 * others find it released, rather than each paying for a call that reverts.
 */
export const RELEASE_TURN_BLOCKS = 3n;

/** How the operator answers a challenge: a proof from its circuit, a proof made for another circuit, or none. */
export type Answer = 'own-proof' | 'other-proof' | 'none';

/** A circuit of any operator's, by its operator, its commit's number and its position in that commit. */
export type OtherCircuit = { operator: Address; number: string; position: number };

/** A withdrawal the plan has the operator serve. Deposits are named as Bitcoin Core shows their IDs. */
export type ServePlan = {
  /** The withdrawal's number at the desk. */
  withdrawal: string;
  /** The deposit its reservation names. */
  deposit: string;
  /** Claims the deposit as soon as the payment is mined and proves the payment only once the claim is challenged, so a challenger challenges an honest claim. */
  claimEarly?: boolean;
  /** Loses the seed of the circuit the claim needs before it claims, so it cannot answer a challenge: a missing seed, one of the cases of build order step 6. */
  loseSeed?: boolean;
  /**
   * Pays after the reservation's deadline, within its grace, or only in the grace's last blocks, where
   * the payment's confirmations come too late unless the desk is shown the payment.
   */
  payLate?: 'after-deadline' | 'near-the-end';
  /** Reserves the request and never pays it, so the reservation runs out. */
  reserveOnly?: boolean;
  /**
   * Leaves the proof of the payment to another party, or proves it only once the deposit the reservation
   * names was stolen, so that no deposit is matched to the payment until `rematch` is.
   */
  leaveProof?: boolean | 'until-theft';
  /** The deposit the paid withdrawal is matched to when the one it had was stolen and their match does not stand. */
  rematch?: string;
};

/**
 * A claim with no paid withdrawal behind it, and how the operator answers its challenge. An answer of
 * `other-proof` reveals the proof made for the circuit `proofOf` names, as an operator would that
 * copies the proof of another's honest claim, or, with none named, one made for the next circuit of
 * its own commit.
 */
export type FalseClaimPlan = { deposit: string; answer: Answer; proofOf?: OtherCircuit };

export type OperatorPlan = {
  /** Whether the operator mines places on the operator list. By default it does, whenever it can back a request. */
  stand?: boolean;
  serve?: ServePlan[];
  falseClaims?: FalseClaimPlan[];
  /** The burns of zBTC it brings to the desk, with an Aztec side, and the deposit it reserves each with. */
  burns?: BurnPlan[];
  /** The deposits it unwinds with the public token it holds. */
  unwinds?: UnwindPlan[];
};

/**
 * A deposit the operator pays itself out of. It locks one unit of the public token it holds, asks for
 * it to be paid to its own wallet, and reserves the request with the deposit in the same call
 * (`requestWithdrawalAndReserve`), so no other operator can take the request. It then serves the
 * withdrawal like any other, which frees the deposit's share of its bond.
 */
export type UnwindPlan = {
  /** The deposit, as Bitcoin Core shows its ID. */
  deposit: string;
  /**
   * The fee the request names, in satoshis, which the operator keeps itself. Default 0. The desk
   * refuses the reservation while a private request at this fee or a higher one waits.
   */
  feeSats?: string;
};

export type Stage2OperatorOptions = {
  evm: Evm;
  ceremony: CeremonyClient;
  contracts: Stage2Contracts;
  bitcoin: BitcoinRpc;
  network: BTC_NETWORK;
  /** The operator's Ethereum account, by which the contracts know it. */
  account: HDAccount;
  /** The operator's Bitcoin key. Its key-path Taproot output is the operator's payout script and its wallet. */
  secret: Uint8Array;
  /** The epoch bond it posts, in shares. */
  bondShares: bigint;
  tools: CopyTools;
  /** The Celestia node its kept copies are published through. */
  celestia: CelestiaNode;
  /** Where its state, its copies and the backup of its seeds go. */
  folder: string;
  /** How many copies each commit holds. */
  copies: number;
  /** How many commits it makes in all. */
  commits: number;
  fault?: StockFault;
  planPath?: string;
  /** The fee rate of its transactions and packages, in satoshis per vbyte. */
  feeRate: number;
  /** zBTC on Aztec, whose public logs show the burns the operator brings to the desk. Without it, it brings none. */
  aztec?: Pick<AztecSide, 'burnLogs'>;
  /** How often it reads zBTC's logs, at most, in milliseconds (src/burnBringer.ts). */
  burnLookMs?: number;
  log: ClientLog;
};

/** A payment as the state file keeps it. Hex fields, so it can be written to a file. */
type SentPayment = {
  txid: string;
  raw: string;
  /** The serialization without witnesses, which the desk reads. */
  unsigned: string;
  feeSats: string;
  feeRate: number;
  /** The coins it spends. Their key is the wallet's. */
  inputs: { txid: string; vout: number; amountSats: string; script: string }[];
  /** The node's tip when its fee was last raised. */
  raisedAt?: number;
  /** The transaction sent to spend its coins back to the wallet, once it came too late to rely on. */
  withdrawnBy?: string;
  /** That transaction's fee, and the node's tip when it was last sent. */
  withdrawnFeeSats?: string;
  withdrawnAt?: number;
  /** Mined, and not proven before the reservation ran out. */
  lost?: boolean;
};

/** `deposit-taken`: another transaction spent the deposit in a block, so no payout of the claim can be mined. */
type ClaimStage = 'sent' | 'challenged' | 'proof-sent' | 'quick-payout-sent' | 'slow-payout-sent' | 'paid' | 'cancelled' | 'timed-out' | 'deposit-taken';

/** The stages that leave nothing more to do for a claim. */
const SETTLED_STAGES: readonly ClaimStage[] = ['paid', 'cancelled', 'timed-out', 'deposit-taken'];

type ClaimRecord = {
  /** The deposit, as Bitcoin Core shows its ID. */
  deposit: string;
  place: number;
  /** The paid withdrawal the claim repays, for a claim the plan does not call false. */
  withdrawal?: string;
  answer: Answer;
  /** The circuit whose proof an `other-proof` answer reveals, where the plan named one. */
  proofOf?: OtherCircuit;
  stage: ClaimStage;
  payoutTxid?: string;
  /**
   * The block the claim was seen in, and the block the proof was, as Bitcoin Core shows their
   * hashes. A reorganization can take either off the chain again.
   */
  claimBlock?: string;
  proofBlock?: string;
};

type State = {
  setUp: boolean;
  /** By withdrawal number. */
  payments: Record<string, SentPayment>;
  /** By deposit, as Bitcoin Core shows its ID. */
  claims: Record<string, ClaimRecord>;
  /** The withdrawals it has reserved. */
  reserved: string[];
  /** The deposit each paid withdrawal was matched to again. */
  rematched: Record<string, string>;
  /** The deposits whose circuit's seed it lost. */
  lostSeeds: string[];
  /** The withdrawal it asked for and reserved to unwind each deposit, by deposit as Bitcoin Core shows its ID. */
  unwinds?: Record<string, string>;
  /**
   * The first request whose batch is read for requests to release, as a decimal: each request before
   * it that the operator was drawn for has minted or lapsed. Absent: none has been read.
   */
  settledTo?: string;
};

/**
 * Where a payment stands on Bitcoin: in a block; waiting in the node's mempool; `taken-back`, when
 * the transaction that spends its coins back waits or is mined; `replaced`, when something else
 * spent its coins, which is an earlier version of the payment that a miner took after the operator
 * had raised its fee; or `dropped`, when the node holds none of these and the coins are unspent.
 */
type PaymentStanding = { at: 'mined'; height: bigint } | { at: 'taken-back'; mined: boolean } | { at: 'waiting' | 'replaced' | 'dropped' };

/** A minted deposit the operator serves, with what its claim and proof are built from. */
type Served = {
  /** As Bitcoin Core shows it. */
  depositTxid: string;
  signed: SignedStage2;
  params: ChallengeSetParams;
  /** The operator's place among the deposit's operators. */
  place: number;
  /** Every place of the request: whose circuit, from which commit and position. */
  places: Place[];
  /** Whether nothing of the operator's is left locked behind the deposit. */
  done?: boolean;
};

/** What the contracts were deployed with that the operator reckons with. */
type Settings = { share: bigint; reservationBond: bigint; paymentConfirmations: bigint; depositUnit: bigint };

type Withdrawal = {
  owner: Address;
  fee: bigint;
  status: number;
  reserved: boolean;
  operator: number;
  deadlineHeight: bigint;
  minTime: bigint;
  /** The tip's last height at which the reservation holds the request. */
  endHeight: bigint;
  /** Whether the desk was shown the reservation's payment in a block. */
  paymentShown: boolean;
  deposit: Hex;
  script: Hex;
  /** For a private request, the SHA-256 of its cancel key. */
  refundHash: Hex;
  /** For a private request, Aztec's hash of its secret. */
  secretHash: Hex;
  /** For a private request, the bonds it collected and has not sent to Aztec yet. */
  collected: bigint;
};

export class Stage2OperatorClient {
  readonly #o: Stage2OperatorOptions;
  readonly wallet: OperatorWallet;
  readonly #stock: OperatorStock;
  readonly #statePath: string;
  readonly #state: State;
  readonly #served = new Map<string, Served>();
  readonly #notServed = new Set<string>();
  /** What each step last reported waiting for, so a wait is reported once. */
  readonly #noted = new Map<string, string>();
  #position?: number;
  #view?: Stage2View;
  #settings?: Settings;
  /**
   * The search for operator places of one epoch, on the seed `seed` names in hex: the nonce it goes on
   * from, and the solutions it found that no stand was handed to a node with.
   */
  #search?: { epoch: bigint; seed: string; next: bigint; found: Solution[] };
  /** How many places each epoch's operator list has, read once. */
  #places?: number;
  /** Selection.CREDIT_WINDOW, read once. */
  #creditWindow?: bigint;
  /** How many places the operator holds on the earlier lists of the credit window of a mining epoch, counted once an epoch. */
  #earlier?: { epoch: bigint; held: number };
  /** ChallengePortal.MINT_WINDOW, read once. */
  #mintWindow?: bigint;
  /** Ceremony.RECORD_EPOCHS, read once. */
  #recordEpochs?: bigint;
  /**
   * The latest EVM block when the client first saw a final block past each batch's deadline, by the
   * batch's first request. The operators of a request take their turns to release it from there.
   */
  readonly #pastDeadline = new Map<bigint, bigint>();
  #scanner?: TagScanner;
  /** The incremental relay fee the node asks of a replacement, in BTC per 1,000 vbytes. */
  #incrementalRate?: number;
  #coins?: FeeCoin[];
  readonly #spentCoins = new Set<string>();
  readonly #burns?: BurnBringer;
  /** Aztec's outbox, read once from the gate. */
  #outbox?: Address;

  constructor(options: Stage2OperatorOptions) {
    this.#o = options;
    if (options.aztec && options.contracts.gate) {
      this.#burns = new BurnBringer({
        aztec: options.aztec,
        plan: () => this.#plan().burns ?? [],
        taken: (proof) => this.#taken(proof),
        bring: (burn, proof, deposit) => this.#bringBurn(burn, proof, deposit),
        ...(options.burnLookMs === undefined ? {} : { lookMs: options.burnLookMs }),
        log: options.log,
      });
    }
    mkdirSync(options.folder, { recursive: true });
    this.wallet = new OperatorWallet(options.secret, options.network);
    this.#stock = new OperatorStock({
      evm: options.evm,
      circuitCheck: options.contracts.circuitCheck,
      account: options.account,
      operatorKey: pubSchnorr(options.secret),
      tools: options.tools,
      celestia: options.celestia,
      folder: join(options.folder, 'stock'),
      copies: options.copies,
      commits: options.commits,
      fault: options.fault,
      log: options.log,
    });
    this.#statePath = join(options.folder, 'operator.json');
    this.#state = existsSync(this.#statePath)
      ? (JSON.parse(readFileSync(this.#statePath, 'utf8')) as State)
      : { setUp: false, payments: {}, claims: {}, reserved: [], rematched: {}, lostSeeds: [] };
  }

  async look(): Promise<void> {
    this.#coins = undefined;
    this.#spentCoins.clear();
    if (!this.#state.setUp) await this.#step('set-up', () => this.#setUp());
    if (!this.#state.setUp) return;
    await this.#step('stock', () => this.#stock.look());
    const plan = this.#plan();
    if (plan.stand !== false) await this.#step('operator-place', () => this.#minePlace());
    await this.#step('deposits', () => this.#watchMinted());
    const burns = this.#burns;
    if (burns) await this.#step('burns', async () => void (await burns.look()));
    for (const serve of plan.serve ?? []) await this.#step(`withdrawal-${serve.withdrawal}`, () => this.#serve(serve));
    for (const unwind of plan.unwinds ?? []) {
      await this.#step(`unwind-${unwind.deposit}`, async () => {
        const withdrawal = this.#state.unwinds?.[unwind.deposit] ?? (await this.#unwind(unwind));
        if (withdrawal !== undefined) await this.#serve({ withdrawal, deposit: unwind.deposit });
      });
    }
    for (const claim of plan.falseClaims ?? []) await this.#step(`false-claim-${claim.deposit}`, () => this.#falseClaim(claim));
    for (const claim of Object.values(this.#state.claims)) await this.#step(`claim-${claim.deposit}`, () => this.#followClaim(claim));
    await this.#step('shares', () => this.#releaseShares());
    await this.#step('lapsed', () => this.#releaseLapsed());
  }

  // -------------------- Set-up and operator credit --------------------

  async #setUp(): Promise<void> {
    const { evm, contracts, account, secret, bondShares, log } = this.#o;
    if ((await this.#read(contracts.challengeSet, 'ChallengeSet', 'operatorSlot', [account.address])) === 0n) {
      await registerOperator(evm, contracts.challengeSet, { account, key: pubSchnorr(secret), script: this.wallet.script });
    }
    // STUB: the first bonds come from the test token's stand-in mint, backed by no bitcoin.
    if (!(await this.#read(contracts.token, 'StubBridgedToken', 'firstBondsTaken', [account.address]))) {
      await this.#call(contracts.token, 'StubBridgedToken', 'mintFirstBonds', []);
    }
    if ((await this.#read(contracts.circuitCheck, 'CircuitCheck', 'bondOf', [account.address])) === 0n) {
      const bond = (await this.#read(contracts.circuitCheck, 'CircuitCheck', 'CIRCUIT_BOND')) as bigint;
      await this.#call(contracts.token, 'StubBridgedToken', 'approve', [contracts.circuitCheck, bond]);
      await this.#call(contracts.circuitCheck, 'CircuitCheck', 'postBond', []);
    }
    const position = await this.#positionOf();
    const { share } = await this.#settingsOf();
    const posted = ((await this.#read(contracts.portal, 'ChallengePortal', 'bondOf', [BigInt(position)])) as bigint) / share;
    if (posted < bondShares) {
      await this.#call(contracts.token, 'StubBridgedToken', 'approve', [contracts.portal, (bondShares - posted) * share]);
      await this.#call(contracts.portal, 'ChallengePortal', 'postBond', [bondShares - posted]);
    }
    this.#state.setUp = true;
    this.#save();
    log('set-up', { position, account: account.address, wallet: this.wallet.address, epochBond: (bondShares * share).toString() });
  }

  /**
   * Mines places on the operator list of the epoch being mined, a few nonces each look, for as long
   * as mining is open, and stands with the solutions that gain one, in one call with no claim. Each
   * place is a credit that the openings of the CREDIT_WINDOW epochs after this one can pick, and the
   * first of them picks from this list and the CREDIT_WINDOW - 1 lists before it
   * (Selection.operatorPicks). So it stands until the places it holds on those lists are as many as
   * it can back requests (`capacityOf`): a credit more than that is a pick the opening's stop rule
   * counts as one that lands on an operator that cannot serve. Once better solutions push one of its
   * places off the list it mines and stands again. Each solution that enters a full list pushes the
   * last place off, so a solution is sent only when that place is not the operator's own
   * (`placeLimit`). The contract takes a place only from an operator that can back a request
   * (`backedSlot`), so while it can back none it neither mines nor sends.
   *
   * The search is kept by epoch and seed, so once the seed block is moved it mines on the new seed.
   * While the seed cannot be stored (`SelectionClient.seed`) it waits.
   *
   * A stand that no node was handed leaves its solutions to the next look, which sends those that
   * still gain a place. One that was handed over is not sent again, whether or not it landed: a
   * solution the list holds already makes the whole call revert.
   */
  async #minePlace(): Promise<void> {
    const { ceremony, contracts, account, log } = this.#o;
    const selection = ceremony.selection;
    const epoch = await selection.miningEpoch();
    if (epoch === 0n) return;
    // A solution that comes with no claim is taken until mining closes, so a stand goes out only
    // while the block it lands in can still be before the close.
    const closesAt = await selection.miningClosesAt(epoch);
    if (closesAt !== 0n && (await selection.chainTime()) + STAND_LEAD_SECONDS >= closesAt) return;
    const backed = (await this.#read(contracts.challengeSet, 'ChallengeSet', 'backedSlot', [account.address])) as bigint;
    if (backed === 0n) return this.#note('operator-place', 'operator-place-waits', { epoch, reason: 'the operator can back no request' });
    let seed: Uint8Array;
    try {
      seed = await selection.seed(epoch);
    } catch (err) {
      // The node has not seen the epoch open, or the seed is not stored and its block is out of the
      // contract's reach until someone moves it.
      return this.#note('operator-place', 'operator-place-waits', { epoch, reason: reason(err) });
    }
    const seedHex = bytesToHex(seed);
    if (this.#search?.epoch !== epoch || this.#search.seed !== seedHex) this.#search = { epoch, seed: seedHex, next: 0n, found: [] };
    const search = this.#search;
    this.#places ??= await selection.operatorPlaces();
    const places = this.#places;
    const [list, target, signers] = await Promise.all([selection.operatorList(epoch), selection.operatorTarget(epoch), selection.target(epoch)]);
    const earlier = await this.#earlierPlaces(epoch);
    const capacity = Number((await this.#read(contracts.challengeSet, 'ChallengeSet', 'capacityOf', [backed - 1n, BigInt(places + earlier)])) as bigint);
    const me = account.address.toLowerCase();
    const own = list.filter((e) => e.miner.toLowerCase() === me).map((e) => BigInt(e.solutionHash));
    const others = list
      .filter((e) => e.miner.toLowerCase() !== me)
      .map((e) => BigInt(e.solutionHash))
      .sort(ascending);
    const listed = new Set([...own, ...others]);
    // What was found and still gains a place beside the operator's own, best first.
    const kept: Solution[] = [];
    for (const s of [...search.found].sort((a, b) => ascending(a.hash, b.hash))) {
      if (!listed.has(s.hash) && s.hash < placeLimit(others, [...own, ...kept.map((k) => k.hash)], places, target)) kept.push(s);
    }
    const room = capacity - earlier - own.length;
    const limit = placeLimit(others, [...own, ...kept.map((k) => k.hash)], places, target);
    if (kept.length < room && limit > 0n) {
      const { solution, next } = grind({ seed, epoch, payout: account.address, target: limit, fromNonce: search.next, tries: NONCES_PER_LOOK });
      search.next = next;
      // A solution under the signers' target needs a claim and a list of signing keys, since it takes a
      // place in the ranking too, and this client signs for none. One the list holds is its own
      // already, found again by a search that started over.
      if (solution && solution.hash >= signers && !listed.has(solution.hash)) kept.push(solution);
    }
    search.found = kept;
    const take = [...kept].sort((a, b) => ascending(a.hash, b.hash)).slice(0, Math.max(room, 0));
    if (take.length === 0) return;
    try {
      await selection.stand(account, epoch, take.map((s) => s.nonce));
    } catch (err) {
      if (!(err instanceof NotSentError)) search.found = kept.filter((s) => !take.includes(s));
      throw err;
    }
    search.found = kept.filter((s) => !take.includes(s));
    log('operator place mined', { epoch, places: take.length });
  }

  /**
   * How many places the operator holds on the operator lists of the CREDIT_WINDOW - 1 epochs before
   * `epoch`, or of every epoch before it while there are fewer. Nothing cancels an operator credit, so
   * each place counts. Those lists are final while `epoch` is mined, so they are read once an epoch.
   */
  async #earlierPlaces(epoch: bigint): Promise<number> {
    if (this.#earlier?.epoch === epoch) return this.#earlier.held;
    const { ceremony, account } = this.#o;
    const window = (this.#creditWindow ??= BigInt(await ceremony.selection.creditWindow()));
    const me = account.address.toLowerCase();
    let held = 0;
    for (let e = epoch - 1n; e > 0n && e > epoch - window; e--) {
      held += (await ceremony.selection.operatorList(e)).filter((p) => p.miner.toLowerCase() === me).length;
    }
    this.#earlier = { epoch, held };
    return held;
  }

  // -------------------- Deposits --------------------

  /**
   * Notes every minted deposit the operator serves, with its place and the circuit its place holds.
   * Each deposit is loaded on its own: one that cannot be loaded is reported, and tried again at the
   * next look, and the others are noted all the same.
   */
  async #watchMinted(): Promise<void> {
    const { evm, contracts, log } = this.#o;
    const abi = loadArtifact('ChallengePortal').abi;
    const position = await this.#positionOf();
    for (const entry of await evm.logs(contracts.portal)) {
      const event = decoded(abi, entry);
      if (event?.eventName !== 'Minted') continue;
      const depositTxid = shownTxid(event.args.depositTxid as Hex);
      if (this.#served.has(depositTxid) || this.#notServed.has(depositTxid)) continue;
      const id = event.args.id as bigint;
      try {
        await this.#noteMinted(id, depositTxid, position);
      } catch (err) {
        log('deposit-load-failed', { deposit: depositTxid, request: id, reason: reason(err) });
      }
    }
  }

  /**
   * Notes one minted deposit as one the operator serves, or as one it does not. The committee's keys
   * are those its check-ins showed, tested against the key the contract stored for it
   * (`readSignedStage2`): the deposit's coins are locked to that key whatever a check of the
   * committee's draw says, so a ranking the operator cannot rebuild never keeps it from a deposit it
   * serves.
   */
  async #noteMinted(id: bigint, depositTxid: string, position: number): Promise<void> {
    const { evm, ceremony, network, log } = this.#o;
    const epoch = await signingEpochOf(ceremony, id);
    const queued = batchedRequest(await ceremony.requests(), id);
    // The ceremony's log, read from a node behind the one that answered the portal's, is read again
    // at the next look.
    if (epoch === undefined || !queued) return;
    const signed = await readSignedStage2(ceremony, network, queued, epoch, { committee: 'check-ins' });
    const place = signed.operators.indexOf(position);
    // A committee whose every member lied can have minted on a record of another transaction, which the
    // request's operators have no claim on.
    if (place < 0 || signed.set.depositTxid !== depositTxid) {
      this.#notServed.add(depositTxid);
      return;
    }
    const view = await this.#viewOf();
    const record = await ceremony.epochRecord(epoch);
    const batch = await readBatch(evm, view.addresses.challengeSet, BigInt(record!.batchStart));
    const places = await placesOf(view.roster, batch, Number(id - batch.first));
    const operators = await Promise.all(signed.operators.map((i) => view.roster.operator(i)));
    const params: ChallengeSetParams = { ...view.params, operatorScripts: operators.map((o) => o.script), operatorKeys: operators.map((o) => o.key) };
    this.#served.set(depositTxid, { depositTxid, signed, params, place, places });
    log('deposit-served', { deposit: depositTxid, request: id, place, commit: places[place]!.number, position: places[place]!.position });
  }

  /**
   * Frees the operator's share behind each deposit it serves whose spend the portal has taken and
   * did not pay it. The portal frees the share itself, unless it was shown a claim of this operator
   * on the deposit. Then it takes a call, once that claim can no longer be proven failed.
   */
  async #releaseShares(): Promise<void> {
    const { contracts, log } = this.#o;
    for (const s of this.#served.values()) {
      if (s.done) continue;
      const record = (await this.#read(contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(s.depositTxid)])) as {
        status: number;
        failed: number;
        spentHeight: bigint;
        payer: number;
        freed: number;
      };
      const here = (places: number): boolean => ((Number(places) >> s.place) & 1) === 1;
      if (Number(record.status) < DEPOSIT.spent) continue;
      if (here(record.freed) || here(record.failed) || Number(record.payer) === s.place) {
        s.done = true;
        continue;
      }
      const window = (await this.#read(contracts.portal, 'ChallengePortal', 'FAILURE_WINDOW')) as bigint;
      if ((await this.#headerTip()) < BigInt(record.spentHeight) + window) continue;
      await this.#call(contracts.portal, 'ChallengePortal', 'releaseShares', [inputOrder(s.depositTxid)]);
      s.done = true;
      log('shares-released', { deposit: s.depositTxid });
    }
  }

  /**
   * Frees the shares behind each request the operator was drawn for that never minted
   * (ChallengePortal.releaseLapsed). The requests are found in the batches the transaction set logged
   * as their epochs opened (`BatchOpened`), which name each request's operators. One that has neither
   * minted nor lapsed, a refused one among them, is released once a final block of the EVM chain is
   * past its deadline: MINT_WINDOW after the end of the epoch that signed it, as
   * ChallengePortal.deadlineOf has it. Batches are signed in the order they open, and every deadline
   * is the same time after its epoch's end, so the reading stops at the first batch whose deadline is
   * not past. The state file keeps the first request after the batches that are done with, and those
   * are not read again.
   *
   * Every operator of a request sees the same final block, so they take turns: the one at place p of
   * the request waits p turns of RELEASE_TURN_BLOCKS blocks, counted from the latest block when it
   * first saw a final block past the deadline. By then the release of an operator before it is
   * mined, and this one finds the request lapsed and sends nothing.
   */
  async #releaseLapsed(): Promise<void> {
    const { evm, ceremony, contracts } = this.#o;
    const from = BigInt(this.#state.settledTo ?? 0);
    const abi = loadArtifact('ChallengeSet').abi;
    const batches: OpenedBatch[] = [];
    for (const entry of await evm.logs(contracts.challengeSet)) {
      const event = decoded(abi, entry);
      if (event?.eventName !== 'BatchOpened' || (event.args.first as bigint) < from) continue;
      const { epoch, first, count, root, assignment } = event.args as { epoch: bigint; first: bigint; count: bigint; root: Hex; assignment: Hex };
      batches.push({ epoch, first, count: Number(count), root, assignment: hexToBytes(assignment.slice(2)) });
    }
    if (batches.length === 0) return;
    const records = await ceremony.epochRecords();
    const position = await this.#positionOf();
    const perRequest = (await this.#viewOf()).roster.operatorsPerRequest;
    const mintWindow = (this.#mintWindow ??= (await this.#read(contracts.portal, 'ChallengePortal', 'MINT_WINDOW')) as bigint);
    let final: bigint | undefined;
    let latest: bigint | undefined;
    let settledTo = from;
    // Whether a release of this batch or an earlier one still waits.
    let waiting = false;
    for (const batch of batches) {
      const signing = signingRecordOf(records, batch.first);
      if (!signing) break;
      final ??= (await evm.publicClient.getBlock({ blockTag: 'finalized' })).timestamp;
      if (final <= signing.completed.end + mintWindow) break;
      latest ??= await evm.publicClient.getBlockNumber({ cacheTime: 0 });
      const past = this.#pastDeadline.get(batch.first) ?? latest;
      this.#pastDeadline.set(batch.first, past);
      for (let index = 0; index < batch.count; index++) {
        const place = assignedPlaces(batch, index, perRequest).findIndex((p) => p.operator === position);
        if (place < 0) continue;
        if (latest < past + BigInt(place) * RELEASE_TURN_BLOCKS) waiting = true;
        else if (!(await this.#release(batch, index, perRequest, signing.epoch, records))) waiting = true;
      }
      if (waiting) continue;
      settledTo = batch.first + BigInt(batch.count);
      this.#pastDeadline.delete(batch.first);
    }
    if (settledTo === from) return;
    this.#state.settledTo = settledTo.toString();
    this.#save();
  }

  /**
   * Releases request `index` of a batch past its deadline when it has neither minted nor lapsed, and
   * returns whether nothing is left to do for it. The call names the epoch that signed for the
   * request while the ceremony contract keeps that epoch's records, which it does for RECORD_EPOCHS
   * epochs, and after that the oldest epoch it keeps. That one opened after the signing epoch ended,
   * with later requests, and the portal's settings have it open at least MINT_WINDOW before the latest
   * epoch did, so it shows that the deadline has passed. The call is simulated first, against the
   * pending block, so one the portal would refuse is never paid for, and one that another operator's
   * release waiting to be mined would make revert is not sent where the node shows that release.
   */
  async #release(batch: OpenedBatch, index: number, perRequest: number, signedIn: bigint, records: EpochRecord[]): Promise<boolean> {
    const { evm, ceremony, contracts, account, log } = this.#o;
    const id = batch.first + BigInt(index);
    const state = Number(await this.#read(contracts.portal, 'ChallengePortal', 'requestState', [id]));
    if (state === REQUEST.minted || state === REQUEST.lapsed) return true;
    const recordEpochs = (this.#recordEpochs ??= BigInt((await this.#read(ceremony.address, 'Ceremony', 'RECORD_EPOCHS')) as number));
    const latest = records.at(-1)!.epoch;
    const epoch = signedIn + recordEpochs > latest ? signedIn : latest + 1n - recordEpochs;
    const proof = merkleProof(splitItems(batch.assignment, PLACE_BYTES * perRequest), index);
    const args = [id, epoch, batch.first, hex(requestPart(batch, index, perRequest)), proof.map(hex)];
    try {
      await evm.publicClient.simulateContract({
        address: contracts.portal,
        abi: loadArtifact('ChallengePortal').abi,
        functionName: 'releaseLapsed',
        args,
        account: account.address,
        blockTag: 'pending',
      });
    } catch (err) {
      this.#note(`lapsed-${id}`, 'release-waits', { request: id, epoch, reason: reason(err) });
      return false;
    }
    await this.#call(contracts.portal, 'ChallengePortal', 'releaseLapsed', args);
    log('lapsed-released', { request: id, epoch });
    return true;
  }

  // -------------------- Withdrawals --------------------

  async #serve(plan: ServePlan): Promise<void> {
    const id = BigInt(plan.withdrawal);
    const key = `withdrawal-${plan.withdrawal}`;
    const w = await this.#withdrawal(id);
    const me = await this.#positionOf();
    const payment = this.#state.payments[plan.withdrawal];
    const reservedBefore = this.#state.reserved.includes(plan.withdrawal);

    if (!payment) {
      if (w.status !== WITHDRAWAL.open) return this.#note(key, 'withdrawal-closed', { withdrawal: plan.withdrawal, status: w.status });
      const holding = w.reserved && w.operator === me && !(await this.#isAbandoned(id));
      if (holding) {
        if (plan.reserveOnly) return this.#note(key, 'payment-held', { withdrawal: plan.withdrawal, until: 'the reservation ends' });
        if (plan.payLate) {
          const { paymentConfirmations } = await this.#settingsOf();
          const after = plan.payLate === 'after-deadline' ? w.deadlineHeight : w.endHeight - paymentConfirmations;
          if ((await this.#headerTip()) <= after) return this.#note(key, 'payment-held', { withdrawal: plan.withdrawal, until: `the header tip passes ${after}` });
        }
        if (!(await this.#canStillBeMined(w))) return this.#note(key, 'too-late-to-pay', { withdrawal: plan.withdrawal });
        return this.#pay(id, w, plan);
      }
      // The operator may not reserve a request again once its reservation of it ran out.
      if (reservedBefore) return this.#note(key, 'reservation-ran-out', { withdrawal: plan.withdrawal });
      return this.#reserve(id, w, plan);
    }
    if (payment.lost) return;

    if (w.status === WITHDRAWAL.open && w.reserved && w.operator === me && !(await this.#isAbandoned(id))) {
      const standing = await this.#standingOf(payment);
      if (standing.at === 'taken-back') return this.#raiseTakeBack(plan.withdrawal, payment, standing.mined);
      if (standing.at === 'replaced') return this.#findPayment(id, w, payment);
      if (standing.at !== 'mined') {
        if (!(await this.#canStillBeMined(w))) return this.#withdrawPayment(plan.withdrawal, payment);
        if (standing.at === 'dropped') return this.#sendAgain(id, w, payment);
        // Once a block, from the last block a payment can be mined in and still be proven by the
        // deadline, which keeps the bond, less a margin.
        const { paymentConfirmations } = await this.#settingsOf();
        const tip = await this.#o.bitcoin.call<number>('getblockcount');
        return BigInt(tip + RAISE_MARGIN_BLOCKS) + paymentConfirmations < w.deadlineHeight ? undefined : this.#raiseFee(id, w, payment);
      }
      if (payment.withdrawnBy) {
        // A miner took the payment and not the transaction that spends its coins back.
        delete payment.withdrawnBy;
        this.#save();
        this.#o.log('payment-mined-anyway', { withdrawal: plan.withdrawal, payment: payment.txid });
      }
      const { paymentConfirmations } = await this.#settingsOf();
      if (needsShowing(w, standing.height, await this.#headerTip(), paymentConfirmations)) return this.#showPayment(id, payment);
      if (plan.claimEarly) {
        const claim = this.#state.claims[plan.deposit];
        if (!claim) return this.#claimServed(plan, plan.deposit);
        // The payment is proven once the claim is challenged, once its first wait is over, or once
        // the reservation nears its end, after which it would never count.
        const ending = (await this.#headerTip()) + SPARE_BLOCKS >= w.endHeight;
        if (claim.stage === 'sent' && !ending && !(await this.#firstWaitOver(plan.deposit))) return;
      }
      const left = plan.leaveProof === 'until-theft' ? !(await this.#isStolen(w.deposit)) : plan.leaveProof;
      if (left) return this.#note(key, 'proof-left', { withdrawal: plan.withdrawal });
      return this.#provePayment(id, payment);
    }
    if (w.status === WITHDRAWAL.paid && Number(w.operator) === me) {
      if (await this.#matchStands(w.deposit, id)) {
        const deposit = shownTxid(w.deposit);
        if (!this.#state.claims[deposit]) await this.#claimServed(plan, deposit);
        return;
      }
      // Its claim failed. The desk gives the payment another deposit only once the portal has this one
      // as stolen, which it can also be shown later.
      if (!(await this.#isStolen(w.deposit))) return this.#note(key, 'repayment-lost', { withdrawal: plan.withdrawal, deposit: shownTxid(w.deposit) });
      const target = plan.rematch;
      if (!target || this.#state.rematched[plan.withdrawal]) return this.#note(key, 'match-lost', { withdrawal: plan.withdrawal });
      const hold = (await this.#read(this.#o.contracts.portal, 'ChallengePortal', 'holdOf', [inputOrder(target)])) as readonly [boolean, ...unknown[]];
      if (hold[0]) return this.#note(key, 'rematch-waits', { withdrawal: plan.withdrawal, deposit: target, reason: 'the deposit is held' });
      const risk = await this.#depositAtRisk(target);
      if (risk) return this.#note(key, 'rematch-waits', { withdrawal: plan.withdrawal, deposit: target, reason: risk });
      await this.#call(this.#o.contracts.desk, 'WithdrawalDesk', 'matchDeposit', [id, inputOrder(target)]);
      this.#state.rematched[plan.withdrawal] = target;
      this.#save();
      this.#o.log('rematched', { withdrawal: plan.withdrawal, deposit: target });
      return;
    }
    // The operator's reservation ran out before the payment was proven, so the payment never counts.
    // A request still open that nobody holds, and that the operator is not blocked from, is a read
    // of the desk from before the reservation: an Ethereum node behind the others.
    if (w.status === WITHDRAWAL.open && !w.reserved && !((await this.#read(this.#o.contracts.desk, 'WithdrawalDesk', 'blocked', [id, BigInt(me)])) as boolean)) {
      return this.#note(key, 'reservation-unseen', { withdrawal: plan.withdrawal });
    }
    const standing = await this.#standingOf(payment);
    if (standing.at === 'taken-back') return this.#raiseTakeBack(plan.withdrawal, payment, standing.mined);
    // Another version spends the coins, which can still be taken back while it waits.
    if (standing.at === 'replaced') return this.#findPayment(id, w, payment);
    if (standing.at === 'mined') {
      payment.lost = true;
      this.#save();
      this.#o.log('payment-lost', { withdrawal: plan.withdrawal, payment: payment.txid });
      return;
    }
    await this.#withdrawPayment(plan.withdrawal, payment);
  }

  /**
   * Asks for one unit of the public token to be paid to the operator's own wallet and reserves the
   * request with the plan's deposit, in one call, and returns the withdrawal's number. It waits, and
   * returns nothing, while the operator lacks the unit and the bond, the header tip is not its node's,
   * the deposit is held, or a private request at the fee or a higher one waits: the call would revert.
   * It also waits while Bitcoin shows that the deposit may be gone (`#depositAtRisk`).
   */
  async #unwind(plan: UnwindPlan): Promise<string | undefined> {
    const { contracts, bitcoin, account, log } = this.#o;
    const key = `unwind-${plan.deposit}`;
    const fee = BigInt(plan.feeSats ?? 0);
    const waits = (why: string): undefined => void this.#note(key, 'unwind-waits', { deposit: plan.deposit, reason: why });
    const { reservationBond, depositUnit } = await this.#settingsOf();
    const balance = (await this.#read(contracts.token, 'StubBridgedToken', 'balanceOf', [account.address])) as bigint;
    if (balance < depositUnit + reservationBond) return waits(`the account holds ${balance}, less than the unit and the bond`);
    const first = (await this.#read(contracts.desk, 'WithdrawalDesk', 'firstWaiting', [])) as bigint;
    if (first !== 0n && (await this.#withdrawal(first - 1n)).fee >= fee) return waits(`private request ${first - 1n} comes first`);
    const [headerTip, nodeTip] = [await this.#headerTip(), BigInt(await bitcoin.call<number>('getblockcount'))];
    if (headerTip !== nodeTip) return waits(`the header tip ${headerTip} is not the node's ${nodeTip}`);
    const hold = (await this.#read(contracts.portal, 'ChallengePortal', 'holdOf', [inputOrder(plan.deposit)])) as readonly [boolean, ...unknown[]];
    if (hold[0]) return waits(`deposit ${plan.deposit} is held`);
    const risk = await this.#depositAtRisk(plan.deposit);
    if (risk) return waits(risk);

    await this.#call(contracts.token, 'StubBridgedToken', 'approve', [contracts.desk, depositUnit + reservationBond]);
    const script: Hex = `0x${bytesToHex(this.wallet.script)}`;
    const hash = await this.#call(contracts.desk, 'WithdrawalDesk', 'requestWithdrawalAndReserve', [script, fee, inputOrder(plan.deposit)]);
    const receipt = await this.#o.evm.publicClient.getTransactionReceipt({ hash });
    const abi = loadArtifact('WithdrawalDesk').abi;
    const requested = receipt.logs
      .filter((l) => l.address.toLowerCase() === contracts.desk.toLowerCase())
      .flatMap((l) => {
        try {
          return [decodeEventLog({ abi, data: l.data, topics: l.topics })];
        } catch {
          return [];
        }
      })
      .find((e) => e.eventName === 'WithdrawalRequested')?.args as { id: bigint } | undefined;
    if (!requested) throw new Error(`The desk logged no request in ${hash}`);
    const withdrawal = String(requested.id);
    (this.#state.unwinds ??= {})[plan.deposit] = withdrawal;
    this.#state.reserved.push(withdrawal);
    this.#save();
    log('unwind-reserved', { withdrawal, deposit: plan.deposit, feeSats: fee, account: account.address });
    return withdrawal;
  }

  /**
   * Reserves a withdrawal by the rules of the operator's notes, naming the plan's deposit, once Bitcoin
   * shows nothing that may take the deposit (`#depositAtRisk`).
   */
  async #reserve(id: bigint, w: Withdrawal, plan: ServePlan): Promise<void> {
    const { contracts, bitcoin, account, log } = this.#o;
    const key = `withdrawal-${plan.withdrawal}`;
    const me = await this.#positionOf();
    if ((await this.#read(contracts.desk, 'WithdrawalDesk', 'blocked', [id, BigInt(me)])) as boolean) {
      return this.#note(key, 'reserve-blocked', { withdrawal: plan.withdrawal });
    }
    // A reservation that ran out holds its deposit until a call settles it, as this one does.
    const ranOut = w.reserved;
    if (ranOut && !(await this.#isAbandoned(id))) return this.#note(key, 'reserved-by-another', { withdrawal: plan.withdrawal, operator: w.operator });
    // The desk refuses a public request while a private one at its fee or a higher one waits.
    if (w.owner.toLowerCase() !== zeroAddress) {
      const first = (await this.#read(contracts.desk, 'WithdrawalDesk', 'firstWaiting', [])) as bigint;
      if (first !== 0n && (await this.#withdrawal(first - 1n)).fee >= w.fee) {
        return this.#note(key, 'reserve-waits', { withdrawal: plan.withdrawal, reason: `private request ${first - 1n} comes first` });
      }
    }
    const [headerTip, nodeTip] = [await this.#headerTip(), BigInt(await bitcoin.call<number>('getblockcount'))];
    if (headerTip !== nodeTip) return this.#note(key, 'reserve-waits', { withdrawal: plan.withdrawal, reason: `the header tip ${headerTip} is not the node's ${nodeTip}` });
    const hold = (await this.#read(contracts.portal, 'ChallengePortal', 'holdOf', [inputOrder(plan.deposit)])) as readonly [boolean, boolean, number, bigint];
    // The reservation that ran out frees its deposit in the same call.
    const freedNow = ranOut && w.deposit.toLowerCase() === inputOrder(plan.deposit).toLowerCase();
    if (hold[0] && !freedNow) return this.#note(key, 'reserve-waits', { withdrawal: plan.withdrawal, reason: `deposit ${plan.deposit} is held` });
    const risk = await this.#depositAtRisk(plan.deposit);
    if (risk) return this.#note(key, 'reserve-waits', { withdrawal: plan.withdrawal, reason: risk });
    const { reservationBond } = await this.#settingsOf();
    await this.#call(contracts.token, 'StubBridgedToken', 'approve', [contracts.desk, reservationBond]);
    await this.#call(contracts.desk, 'WithdrawalDesk', 'reserve', [id, inputOrder(plan.deposit)]);
    this.#state.reserved.push(plan.withdrawal);
    this.#save();
    const after = await this.#withdrawal(id);
    log('reserved', { withdrawal: plan.withdrawal, deposit: plan.deposit, deadline: after.deadlineHeight, account: account.address });
  }

  async #pay(id: bigint, w: Withdrawal, plan: ServePlan): Promise<void> {
    const { contracts, bitcoin, feeRate, log } = this.#o;
    const me = await this.#positionOf();
    const { depositUnit } = await this.#settingsOf();
    const tag = (await this.#read(contracts.desk, 'WithdrawalDesk', 'withdrawalTag', [id, BigInt(me)])) as Hex;
    const coins = (await this.#coinsOf()).filter((c) => !this.#spentCoins.has(`${c.txid}:${c.vout}`));
    const payment = this.wallet.pay(coins, { script: hexToBytes(w.script.slice(2)), amountSats: depositUnit - w.fee }, hexToBytes(tag.slice(2)), feeRate);
    for (const c of payment.inputs) this.#spentCoins.add(`${c.txid}:${c.vout}`);
    // Saved before it is sent, so an operator that stops in between sends this one again and never a
    // second one from other coins.
    this.#state.payments[plan.withdrawal] = sentPayment(payment, feeRate);
    this.#saveOrUndo(() => delete this.#state.payments[plan.withdrawal]);
    await bitcoin.call('sendrawtransaction', [bytesToHex(payment.raw)]);
    log('payment-sent', { withdrawal: plan.withdrawal, payment: payment.txid, sats: (depositUnit - w.fee).toString(), late: plan.payLate ?? false });
  }

  /** Whether a payment no block holds yet can still be relied on, by the higher of the node's tip and the header source's, and by the chain's clock. */
  async #canStillBeMined(w: Withdrawal): Promise<boolean> {
    const nodeTip = BigInt(await this.#o.bitcoin.call<number>('getblockcount'));
    const headerTip = await this.#headerTip();
    const { paymentConfirmations } = await this.#settingsOf();
    const now = (await this.#o.evm.publicClient.getBlock()).timestamp;
    return canStillBeMined(w, nodeTip > headerTip ? nodeTip : headerTip, now, paymentConfirmations);
  }

  async #standingOf(payment: SentPayment): Promise<PaymentStanding> {
    const { bitcoin } = this.#o;
    const tx = await txOf(bitcoin, payment.txid);
    if (tx?.height !== undefined) return { at: 'mined', height: BigInt(tx.height) };
    if (payment.withdrawnBy) {
      const back = await txOf(bitcoin, payment.withdrawnBy);
      if (back) return { at: 'taken-back', mined: back.height !== undefined };
    }
    if (tx) return { at: 'waiting' };
    for (const input of payment.inputs) if (await isSpent(bitcoin, input.txid, input.vout)) return { at: 'replaced' };
    return { at: 'dropped' };
  }

  /**
   * Finds the operator's own payment by its tag once something else spends the coins of the one it
   * last meant to send, and goes on with the version it finds: one in a block before one that waits.
   * A miner can take an earlier version after the operator has sent a replacement or the transaction
   * that takes its coins back, and the operator can stop between saving a version and sending it.
   * A version spends the same coins: anyone can put the tag in a transaction of their own.
   */
  async #findPayment(id: bigint, w: Withdrawal, payment: SentPayment): Promise<void> {
    const withdrawal = id.toString();
    const { depositUnit } = await this.#settingsOf();
    const tag = (await this.#read(this.#o.contracts.desk, 'WithdrawalDesk', 'withdrawalTag', [id, BigInt(await this.#positionOf())])) as Hex;
    const scanner = await this.#scannerOf();
    let found: { txid: string; hex: string; mined: boolean } | undefined;
    const coins = new Set(payment.inputs.map((c) => `${c.txid}:${c.vout}`));
    for (const txid of await scanner.find(hexToBytes(tag.slice(2)), hexToBytes(w.script.slice(2)), depositUnit - w.fee)) {
      const tx = await txOf(this.#o.bitcoin, txid);
      // The node holds neither a version that was replaced nor one that lost its coins to another.
      if (!tx || found?.mined) continue;
      const inputs = RawTx.decode(hexToBytes(tx.hex)).inputs.map((i) => `${bytesToHex(i.txid)}:${i.index}`);
      if (inputs.length !== coins.size || !inputs.every((i) => coins.has(i))) continue;
      found = { txid, hex: tx.hex, mined: tx.blockHash !== undefined };
    }
    if (!found) return this.#note(`withdrawal-${withdrawal}`, 'payment-coins-spent', { withdrawal, payment: payment.txid });
    this.#state.payments[withdrawal] = { ...payment, ...versionOf(payment, found.txid, hexToBytes(found.hex)) };
    this.#saveOrUndo(() => {
      this.#state.payments[withdrawal] = payment;
    });
    this.#o.log('payment-found', { withdrawal, payment: found.txid, insteadOf: payment.txid, mined: found.mined });
  }

  /** Sends a payment again that the node does not hold, with a higher fee when the node refuses it: its mempool takes none at the fee it has by now. */
  async #sendAgain(id: bigint, w: Withdrawal, payment: SentPayment): Promise<void> {
    try {
      await this.#o.bitcoin.call('sendrawtransaction', [payment.raw]);
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      return this.#raiseFee(id, w, payment);
    }
    this.#o.log('payment-resent', { withdrawal: id.toString(), payment: payment.txid });
  }

  /**
   * Raises the fee of a payment still unmined, at most once a block. The replacement pays for what
   * it evicts: the payment and any child the payee hung on it. An operator that takes its coins back
   * pays for that as well, and loses the reservation bond, so a raise costs at most the bond more.
   */
  async #raiseFee(id: bigint, w: Withdrawal, payment: SentPayment): Promise<void> {
    const { bitcoin, contracts, log } = this.#o;
    const me = await this.#positionOf();
    const tip = await bitcoin.call<number>('getblockcount');
    if (payment.raisedAt === tip) return;
    const { depositUnit, reservationBond } = await this.#settingsOf();
    const tag = (await this.#read(contracts.desk, 'WithdrawalDesk', 'withdrawalTag', [id, BigInt(me)])) as Hex;
    const evicted = await this.#evictedFees(payment.txid);
    // The same coins, so the new payment replaces the old one.
    const build = (rate: number): Payment =>
      this.wallet.pay(this.#feeCoins(payment), { script: hexToBytes(w.script.slice(2)), amountSats: depositUnit - w.fee }, hexToBytes(tag.slice(2)), rate);
    let feeRate = payment.feeRate * 2;
    let raised = build(feeRate);
    const owed = evicted + (await this.#incrementalFee(raised.vsize));
    if (raised.feeSats <= owed) {
      feeRate = (Number(owed) + 1) / raised.vsize;
      raised = build(feeRate);
    }
    const children = evicted > BigInt(payment.feeSats) ? evicted - BigInt(payment.feeSats) : 0n;
    if (raised.feeSats > reservationBond + children) return this.#note(`withdrawal-${id}`, 'fee-at-its-cap', { withdrawal: id.toString(), feeSats: payment.feeSats });
    const withdrawal = id.toString();
    this.#state.payments[withdrawal] = { ...sentPayment(raised, feeRate), raisedAt: tip };
    this.#saveOrUndo(() => {
      this.#state.payments[withdrawal] = payment;
    });
    await bitcoin.call('sendrawtransaction', [bytesToHex(raised.raw)]);
    log('payment-fee-raised', { withdrawal, payment: raised.txid, replaces: payment.txid, feeRate });
  }

  /**
   * Spends the coins of an unmined payment back to the wallet, with a fee above what the
   * replacement evicts, the payment and any child the payee hung on it, so the payment can never be
   * mined. Mined late, the payment would cost the whole unit, so the fee may go up to a tenth of it.
   */
  async #withdrawPayment(withdrawal: string, payment: SentPayment): Promise<void> {
    const sized = this.wallet.sweep(this.#feeCoins(payment), 0n);
    const evicted = await this.#evictedFees(payment.txid);
    const owed = (evicted > BigInt(payment.feeSats) ? evicted : BigInt(payment.feeSats)) + (await this.#incrementalFee(sized.vsize));
    const fee = BigInt(payment.feeSats) * 2n + 1_000n;
    await this.#sendTakeBack(withdrawal, payment, fee > owed ? fee : owed + 1n, 'payment-withdrawn');
  }

  /** Raises the fee of the transaction that takes a payment's coins back, once a block, until a block holds it. */
  async #raiseTakeBack(withdrawal: string, payment: SentPayment, mined: boolean): Promise<void> {
    if (mined || payment.withdrawnFeeSats === undefined) return;
    if (payment.withdrawnAt === (await this.#o.bitcoin.call<number>('getblockcount'))) return;
    await this.#sendTakeBack(withdrawal, payment, BigInt(payment.withdrawnFeeSats) * 2n, 'take-back-raised');
  }

  async #sendTakeBack(withdrawal: string, payment: SentPayment, feeSats: bigint, event: string): Promise<void> {
    const { depositUnit } = await this.#settingsOf();
    const cap = depositUnit / 10n;
    if (feeSats > cap) {
      if (payment.withdrawnFeeSats !== undefined) return this.#note(`withdrawal-${withdrawal}`, 'take-back-at-its-cap', { withdrawal, feeSats: payment.withdrawnFeeSats });
      feeSats = cap;
    }
    const sweep = this.wallet.sweep(this.#feeCoins(payment), feeSats);
    const before = { withdrawnBy: payment.withdrawnBy, withdrawnFeeSats: payment.withdrawnFeeSats, withdrawnAt: payment.withdrawnAt };
    Object.assign(payment, { withdrawnBy: sweep.txid, withdrawnFeeSats: feeSats.toString(), withdrawnAt: await this.#o.bitcoin.call<number>('getblockcount') });
    this.#saveOrUndo(() => Object.assign(payment, before));
    await this.#o.bitcoin.call('sendrawtransaction', [bytesToHex(sweep.raw)]);
    this.#o.log(event, { withdrawal, payment: payment.txid, sweep: sweep.txid, feeSats: feeSats.toString() });
  }

  /** What a replacement of a transaction evicts from the node's mempool: its fee and its descendants', or nothing when the node does not hold it. */
  async #evictedFees(txid: string): Promise<bigint> {
    type Entry = { fees: { base: number; descendant?: number }; spentby: string[] };
    const sats = (btc: number): bigint => BigInt(Math.round(btc * 1e8));
    const entryOf = async (id: string): Promise<Entry | undefined> => {
      try {
        return await this.#o.bitcoin.call<Entry>('getmempoolentry', [id]);
      } catch (err) {
        if (err instanceof RpcError) return undefined;
        throw err;
      }
    };
    const entry = await entryOf(txid);
    if (!entry) return 0n;
    if (entry.fees.descendant !== undefined) return sats(entry.fees.descendant);
    let total = sats(entry.fees.base);
    for (const child of entry.spentby) total += await this.#evictedFees(child);
    return total;
  }

  /** What a replacement of `vsize` vbytes pays for its own relay, on top of what it evicts. */
  async #incrementalFee(vsize: number): Promise<bigint> {
    this.#incrementalRate ??= (await this.#o.bitcoin.call<{ incrementalfee: number }>('getnetworkinfo')).incrementalfee;
    return BigInt(Math.ceil((this.#incrementalRate * 1e8 * vsize) / 1000));
  }

  /** Shows the desk that a payment is in a block, which gives its reservation the blocks its confirmations take. */
  async #showPayment(id: bigint, payment: SentPayment): Promise<void> {
    const { evm, contracts, bitcoin, log } = this.#o;
    const at = await provenInclusion(evm, contracts.headers, bitcoin, payment.txid, 1n);
    if (!at) return this.#note(`withdrawal-${id}`, 'show-waits', { withdrawal: id.toString(), reason: "the header source does not hold the payment's block yet" });
    await this.#call(contracts.desk, 'WithdrawalDesk', 'showPayment', [id, BigInt(await this.#positionOf()), `0x${payment.unsigned}`, at]);
    log('payment-shown', { withdrawal: id.toString(), payment: payment.txid, until: (await this.#withdrawal(id)).endHeight });
  }

  async #provePayment(id: bigint, payment: SentPayment): Promise<void> {
    const { evm, contracts, bitcoin, log } = this.#o;
    const { paymentConfirmations } = await this.#settingsOf();
    const at = await provenInclusion(evm, contracts.headers, bitcoin, payment.txid, paymentConfirmations);
    if (!at) return this.#note(`withdrawal-${id}`, 'proof-waits', { withdrawal: id.toString(), reason: 'the payment is not deep enough yet' });
    await this.#call(contracts.desk, 'WithdrawalDesk', 'provePayment', [id, BigInt(await this.#positionOf()), `0x${payment.unsigned}`, at]);
    const { deposit } = await this.#withdrawal(id);
    log('payment-proven', { withdrawal: id.toString(), payment: payment.txid, matched: (await this.#matchStands(deposit, id)) ? shownTxid(deposit) : null });
  }

  // -------------------- Claims --------------------

  async #claimServed(plan: ServePlan, deposit: string): Promise<void> {
    const s = this.#served.get(deposit);
    if (!s) return this.#note(`withdrawal-${plan.withdrawal}`, 'claim-waits', { deposit, reason: 'the deposit is not one the operator serves' });
    if (plan.loseSeed && deposit === plan.deposit && !this.#state.lostSeeds.includes(deposit)) {
      const p = s.places[s.place]!;
      this.#stock.loseSeed(p.number, p.position);
      this.#state.lostSeeds.push(deposit);
      this.#save();
      this.#o.log('seed-lost', { deposit, commit: p.number, position: p.position });
    }
    await this.#claim(s, { withdrawal: plan.withdrawal, answer: 'own-proof' });
  }

  async #falseClaim(plan: FalseClaimPlan): Promise<void> {
    if (this.#state.claims[plan.deposit]) return;
    const s = this.#served.get(plan.deposit);
    if (!s) return this.#note(`false-claim-${plan.deposit}`, 'claim-waits', { deposit: plan.deposit, reason: 'the deposit is not one the operator serves' });
    await this.#claim(s, { answer: plan.answer, proofOf: plan.proofOf });
  }

  /** Sends the operator's claim of a deposit, with a child that pays the fee of both. */
  async #claim(s: Served, how: { withdrawal?: string; answer: Answer; proofOf?: OtherCircuit }): Promise<void> {
    const { bitcoin, secret, feeRate, log } = this.#o;
    const claim = signedClaim(s.signed.set, s.params, s.place, secret);
    const child = anchorChild({ anchor: { txid: claim.txid, vout: CLAIM_ANCHOR_VOUT, amountSats: 0n }, vsize: claim.vsize }, [await this.#feeCoin(MIN_FEE_COIN_SATS)], this.wallet.script, feeRate);
    await submitPackage(bitcoin, claim.raw, child.raw);
    this.#state.claims[s.depositTxid] = { deposit: s.depositTxid, place: s.place, withdrawal: how.withdrawal, answer: how.answer, ...(how.proofOf ? { proofOf: how.proofOf } : {}), stage: 'sent' };
    this.#save();
    log('claim-sent', { deposit: s.depositTxid, place: s.place, claim: claim.txid, withdrawal: how.withdrawal ?? null, answer: how.answer });
  }

  /**
   * Follows the operator's claim of a deposit on Bitcoin. Every test here of an output spent in a
   * block is of an output of the claim, of the proof or of the deposit, and the node shows an output
   * of a transaction in no block as spent too. So the claim keeps the block its claim was seen in and
   * the one its proof was, and an output read as spent counts only while the block of its transaction
   * is still on the chain once the node has answered (`#spentInBlock`). The claim spends a ticket of
   * the deposit, so the deposit is in a block wherever the claim is.
   */
  async #followClaim(c: ClaimRecord): Promise<void> {
    const { bitcoin, log } = this.#o;
    const s = this.#served.get(c.deposit);
    if (!s || SETTLED_STAGES.includes(c.stage)) return;
    const op = s.signed.set.operators[s.place]!;
    const tip = await bitcoin.call<number>('getblockcount');
    const set = (stage: ClaimStage, event: string, details: Record<string, unknown> = {}): void => {
      c.stage = stage;
      this.#save();
      log(event, { deposit: c.deposit, place: c.place, ...details });
    };
    // A reorganization can take the claim, or the proof, out of the block it was seen in, and what was
    // mined after it with it. The claim then goes back to where it stood before that transaction was
    // mined, and the operator acts again from there: it waits for the transaction to be mined again,
    // and sends its proof or its payout again. The proof's deadline and the payouts' waits count from
    // the new block.
    const back = (stage: 'sent' | 'proof-sent'): void => {
      if (stage === 'sent') delete c.claimBlock;
      delete c.proofBlock;
      set(stage, stage === 'sent' ? 'claim-left-its-block' : 'proof-left-its-block');
    };
    if (c.stage !== 'sent' && (await this.#leftItsBlock(c, 'claimBlock', op.claim.txid))) return back('sent');
    if ((c.stage === 'slow-payout-sent' || c.proofBlock !== undefined) && (await this.#leftItsBlock(c, 'proofBlock', op.proof.txid))) return back('proof-sent');
    // The proof coins spent in a block by anything but the operator's own proof: a timeout. One that
    // only waits in the mempool can leave it unmined, and the proof can still take its place.
    const timedOut = async (): Promise<boolean | 'left'> => {
      for (let coin = 0; coin < PROOF_COINS; coin++) {
        const spent = await this.#spentInBlock(op.claim.txid, FIRST_PROOF_COIN_VOUT + coin, c.claimBlock);
        if (spent !== false) return spent;
      }
      return false;
    };
    // No payout can be mined once another operator's payout, or a theft, has spent the deposit in a
    // block, and none is sent then.
    const pay = async (kind: 'quick' | 'slow'): Promise<void> => {
      const taken = await this.#spentInBlock(c.deposit, DEPOSIT_VOUT, c.claimBlock);
      if (taken === 'left') return back('sent');
      if (taken) return set('deposit-taken', 'deposit-taken', { payout: kind });
      return this.#payout(s, c, kind);
    };
    if (c.stage === 'sent') {
      const claim = await txOf(bitcoin, op.claim.txid);
      if (!claim) return this.#note(`claim-${c.deposit}`, 'claim-missing', { deposit: c.deposit, claim: op.claim.txid });
      if (claim.height === undefined || claim.blockHash === undefined) return;
      if (c.claimBlock !== claim.blockHash) {
        c.claimBlock = claim.blockHash;
        this.#save();
      }
      // The operator's own quick payout spends the claim connector as a challenge does, and the
      // operator can stop between sending it and saving that it did.
      if (await txOf(bitcoin, op.quickPayout.txid)) {
        c.payoutTxid = op.quickPayout.txid;
        return set('quick-payout-sent', 'payout-found', { payout: c.payoutTxid });
      }
      // Spent in a block by anything else, the claim connector was challenged.
      const challenged = await this.#spentInBlock(op.claim.txid, CLAIM_CONNECTOR_VOUT, c.claimBlock);
      if (challenged === 'left') return;
      if (challenged) return set('challenged', 'claim-challenged');
      // A challenge that only waits in the mempool can leave it unmined, and the quick payout is then
      // due as before. It can also be mined late, close to the proof's deadline, so the proof is sent
      // now all the same, or its prover started. It spends only the proof coins, and stands beside the
      // quick payout.
      if (c.answer !== 'none' && (await isSpent(bitcoin, op.claim.txid, CLAIM_CONNECTOR_VOUT)) && !(await this.#proofOnChain(op.proof.txid, tip))) {
        await this.#sendProof(s, c).catch((err: unknown) => this.#note(`proof-${c.deposit}`, 'proof-failed', { deposit: c.deposit, reason: reason(err) }));
      }
      // The quick payout's connector input waits the first waiting period after the claim (BIP-68).
      if (tip + 1 < claim.height + s.params.firstWaitBlocks) return;
      if (c.withdrawal !== undefined && !(await this.#matchStands(inputOrder(c.deposit), BigInt(c.withdrawal)))) {
        return this.#note(`payout-${c.deposit}`, 'payout-waits', { deposit: c.deposit, reason: 'the match is not final' });
      }
      return pay('quick');
    }
    if (c.stage === 'challenged') {
      if (!(await this.#proofOnChain(op.proof.txid, tip))) {
        const ended = await timedOut();
        if (ended === 'left') return back('sent');
        if (ended) return set('timed-out', 'claim-timed-out');
        if (c.answer === 'none') return this.#note(`claim-${c.deposit}`, 'challenge-unanswered', { deposit: c.deposit, place: c.place });
        return this.#sendProof(s, c);
      }
      // A proof on its way already, sent while the challenge only waited in the mempool, or before a
      // reorganization put the claim back, is followed as sent.
      c.stage = 'proof-sent';
      this.#save();
    }
    if (c.stage === 'proof-sent') {
      const proof = await this.#proofOnChain(op.proof.txid, tip);
      if (!proof) {
        // A proof the node no longer holds lost its coins to a timeout, or was dropped and is sent again.
        const ended = await timedOut();
        if (ended === 'left') return back('sent');
        return ended ? set('timed-out', 'claim-timed-out') : this.#sendProof(s, c);
      }
      if (proof.height === undefined) return;
      if (proof.blockHash !== undefined && c.proofBlock !== proof.blockHash) {
        c.proofBlock = proof.blockHash;
        this.#save();
      }
      // The operator's own slow payout spends the proof connector as a cancel does.
      if (await txOf(bitcoin, op.slowPayout.txid)) {
        c.payoutTxid = op.slowPayout.txid;
        return set('slow-payout-sent', 'payout-found', { payout: c.payoutTxid });
      }
      // A cancel counts once it is in a block: one that only waits in the mempool can leave it unmined.
      const cancelled = await this.#spentInBlock(op.proof.txid, PROOF_CONNECTOR_VOUT, c.proofBlock);
      if (cancelled === 'left') return back('proof-sent');
      if (cancelled) return set('cancelled', 'claim-cancelled');
      if (tip + 1 < proof.height + s.params.secondWaitBlocks) return;
      return pay('slow');
    }
    // A payout sent: it is done once it confirms. Until then a challenge can still take the claim
    // connector from a quick payout, and a cancel the proof connector from a slow one, and either
    // counts once it is in a block. A payout the node holds nowhere, whose connector no block has
    // spent, is sent again: it left the mempool, or a spend that waits there took its place, which
    // keeps it out until that spend is mined or leaves the mempool too.
    const payout = await txOf(bitcoin, c.payoutTxid!);
    if (payout?.height !== undefined) return set('paid', 'payout-confirmed', { payout: c.payoutTxid, height: payout.height });
    if (payout) return;
    const quick = c.stage === 'quick-payout-sent';
    const stopped = quick
      ? await this.#spentInBlock(op.claim.txid, CLAIM_CONNECTOR_VOUT, c.claimBlock)
      : await this.#spentInBlock(op.proof.txid, PROOF_CONNECTOR_VOUT, c.proofBlock);
    if (stopped === 'left') return back(quick ? 'sent' : 'proof-sent');
    if (stopped) return quick ? set('challenged', 'claim-challenged') : set('cancelled', 'claim-cancelled');
    return pay(quick ? 'quick' : 'slow');
  }

  /**
   * Whether a transaction of the claim's that its stage has in a block, the claim or the proof, has
   * left the block `c[which]` notes for it: a reorganization took that block off the chain. With no
   * block noted, the block the node shows the transaction in is noted now, and a transaction the node
   * shows waiting in its mempool has left its block. One the node cannot find at all, as a node
   * without a transaction index cannot find an old one, is taken to be where it was.
   */
  async #leftItsBlock(c: ClaimRecord, which: 'claimBlock' | 'proofBlock', txid: string): Promise<boolean> {
    const noted = c[which];
    if (noted !== undefined) return leftChain(this.#o.bitcoin, noted);
    const tx = await txOf(this.#o.bitcoin, txid);
    if (tx?.blockHash === undefined) return tx !== undefined;
    c[which] = tx.blockHash;
    this.#save();
    return false;
  }

  /**
   * Whether a block spends output `vout` of `txid`, or `left` when `block` has left the chain: the
   * block the transaction was seen in, or one that holds a transaction spending one of its outputs,
   * which a block can hold only once the transaction is in a block. The node shows no coin for an
   * output of a transaction in no block, as it shows none for a spent one, so an output read as spent
   * counts only while that block is still on the chain once the node has answered. With no block
   * given, the answer stands as the node gives it.
   */
  async #spentInBlock(txid: string, vout: number, block: string | undefined): Promise<boolean | 'left'> {
    const { bitcoin } = this.#o;
    if (!(await isSpentInBlock(bitcoin, txid, vout))) return false;
    return block !== undefined && (await leftChain(bitcoin, block)) ? 'left' : true;
  }

  /**
   * The operator's proof transaction, from the node's index or mempool, or, once a node without an
   * index no longer finds the block of an old one, from its connector's coin while no block has spent
   * it: its height then comes from the coin's confirmations, and its block is not known. A cancel that
   * only waits in the mempool hides nothing here, since it can leave the mempool unmined.
   */
  async #proofOnChain(proofTxid: string, tip: number): Promise<{ height?: number; blockHash?: string } | undefined> {
    const proof = await txOf(this.#o.bitcoin, proofTxid);
    if (proof) return proof;
    const coin = await this.#o.bitcoin.call<{ confirmations?: number } | null>('gettxout', [proofTxid, PROOF_CONNECTOR_VOUT, false]);
    if (!coin) return undefined;
    return { height: coin.confirmations ? tip - coin.confirmations + 1 : undefined };
  }

  /** Whether the first waiting period of the operator's claim on a deposit is over. */
  async #firstWaitOver(deposit: string): Promise<boolean> {
    const s = this.#served.get(deposit);
    if (!s) return false;
    const claim = await txOf(this.#o.bitcoin, s.signed.set.operators[s.place]!.claim.txid);
    if (claim?.height === undefined) return false;
    return (await this.#o.bitcoin.call<number>('getblockcount')) + 1 >= claim.height + s.params.firstWaitBlocks;
  }

  /**
   * The proof transaction, from the circuit the operator's place holds. Its proof coins' reveal
   * scripts come from the circuit's locks, which only the operator holds, so the operator builds
   * the request's transactions again with them at its own place.
   */
  async #sendProof(s: Served, c: ClaimRecord): Promise<void> {
    const { evm, contracts, account, bitcoin, secret, tools, folder, feeRate, log } = this.#o;
    const p = s.places[s.place]!;
    const copy = this.#stock.copyAt(p.number, p.position);
    if (!copy || copy.seed === '' || !existsSync(copy.secretsFile)) {
      return this.#note(`claim-${c.deposit}`, 'proof-impossible', { deposit: c.deposit, place: c.place, reason: "the circuit's seed and secrets are lost" });
    }
    const own = placeOf({ chainId: BigInt(evm.chain.id), circuitCheck: contracts.circuitCheck, operator: account.address, number: p.number }, p.position);
    // A proof made for another circuit, which this circuit takes as invalid: the circuit the plan
    // named, or the next one of the operator's own commit.
    const other = c.proofOf
      ? placeOf({ chainId: BigInt(evm.chain.id), circuitCheck: contracts.circuitCheck, operator: c.proofOf.operator, number: BigInt(c.proofOf.number) }, c.proofOf.position)
      : { ...own, position: own.position + 1 };
    const proven = c.answer === 'other-proof' ? other : own;
    const work = join(folder, 'proofs');
    mkdirSync(work, { recursive: true });
    const proofFile = join(work, `${c.deposit}-${c.place}.proof`);
    try {
      await tools.statement.writeProof(tools.program, proven, proofFile);
    } catch (err) {
      // SP1's proof takes a GPU: the answer waits until someone puts it in the folder.
      if (err instanceof ProofNeeded) return this.#note(`claim-${c.deposit}`, 'proof-needed', { deposit: c.deposit, place: c.place, job: err.job, file: err.file });
      throw err;
    }
    const revealed = await revealProof(tools.program, copy.secretsFile, proofFile, join(work, `${c.deposit}-${c.place}-revealed.json`));
    const { tablesKey } = readSecrets(copy.secretsFile);
    const set = await this.#setWithOwnLocks(s, copy);
    const proof = signedProof(set, s.place, secret, revealed.labels, tablesKey);
    if (proof.txid !== s.signed.set.operators[s.place]!.proof.txid) throw new Error('The proof transaction built with the circuit\'s locks is not the one the committee signed for');
    // The proof transaction is version 2, so its child is too.
    const child = anchorChild({ anchor: { txid: proof.txid, vout: ANCHOR_VOUT, amountSats: 0n }, vsize: proof.vsize }, [await this.#feeCoin(BigInt(Math.ceil(proof.vsize * feeRate)) + MIN_FEE_COIN_SATS)], this.wallet.script, feeRate, 2);
    // Saved before it is sent: a proof the node took is never read as a timeout of its coins, and
    // one it never took is sent again. A proof sent while the challenge only waits in the mempool
    // leaves the claim at `sent`.
    const stage = c.stage;
    if (stage === 'challenged') {
      c.stage = 'proof-sent';
      this.#saveOrUndo(() => {
        c.stage = stage;
      });
    }
    try {
      await submitPackage(bitcoin, proof.raw, child.raw);
    } catch (err) {
      // The node can take the package and still answer with an error, as it does when a transaction
      // of it was known already: a proof it holds is sent.
      if (!(await txOf(bitcoin, proof.txid))) throw err;
    }
    log('proof-sent', { deposit: c.deposit, place: c.place, proof: proof.txid, vsize: proof.vsize, answer: c.answer, proofOf: c.answer === 'other-proof' ? (c.proofOf ?? null) : null });
  }

  /** The request's transactions with the operator's own circuit's locks at its place and the other circuits' hashes from their entries. */
  async #setWithOwnLocks(s: Served, copy: Copy): Promise<ChallengeSet> {
    const { evm, contracts } = this.#o;
    const view = await this.#viewOf();
    const locks: (CircuitLocks | CircuitHashes)[] = [];
    for (const [i, p] of s.places.entries()) {
      if (i === s.place) {
        locks.push(locksOf(copy));
        continue;
      }
      const operator = await view.roster.operator(p.operator);
      locks.push(circuitHashesOfEntry((await readEntries(evm, contracts.circuitCheck, operator.account, p.number))[p.position]!));
    }
    return buildChallengeSet(s.signed.signingCommittee, s.signed.request, s.signed.requestId, locks, s.params);
  }

  /**
   * A payout with the committee's signature, and a child that spends the payout's own output and pays
   * the fee of both. A payout sent again is the same transaction, and is reported as sent again.
   */
  async #payout(s: Served, c: ClaimRecord, kind: 'quick' | 'slow'): Promise<void> {
    const { bitcoin, secret, feeRate, log } = this.#o;
    const signature = s.signed.signatures[s.place * SIGNATURES_PER_OPERATOR + (kind === 'quick' ? 0 : 2)]!;
    const tx = kind === 'quick' ? signedQuickPayout(s.signed.set, s.place, signature, secret) : signedSlowPayout(s.signed.set, s.place, signature, secret);
    const connectorSats = kind === 'quick' ? s.params.coinSats : s.params.coinSats * BigInt(PROOF_COINS);
    const paid = s.params.depositUnitSats + connectorSats;
    const own: FeeCoin = { txid: tx.txid, vout: 0, amountSats: paid, script: this.wallet.script, secret };
    const child = anchorChild({ anchor: { txid: tx.txid, vout: ANCHOR_VOUT, amountSats: 0n }, vsize: tx.vsize }, [own], this.wallet.script, feeRate);
    await submitPackage(bitcoin, tx.raw, child.raw);
    const again = c.payoutTxid === tx.txid;
    c.stage = kind === 'quick' ? 'quick-payout-sent' : 'slow-payout-sent';
    c.payoutTxid = tx.txid;
    this.#save();
    log(again ? 'payout-resent' : `${kind}-payout-sent`, { deposit: c.deposit, place: c.place, payout: tx.txid, sats: paid.toString() });
  }

  // -------------------- Reads --------------------

  async #withdrawal(id: bigint): Promise<Withdrawal> {
    const w = (await this.#read(this.#o.contracts.desk, 'WithdrawalDesk', 'withdrawal', [id])) as Withdrawal;
    return { ...w, status: Number(w.status), operator: Number(w.operator) };
  }

  async #isAbandoned(id: bigint): Promise<boolean> {
    return (await this.#read(this.#o.contracts.desk, 'WithdrawalDesk', 'isAbandoned', [id])) as boolean;
  }

  /** Whether the portal holds the deposit, given in the byte order Bitcoin hashes it in, for a paid withdrawal's final match. */
  async #matchStands(deposit: Hex, id: bigint): Promise<boolean> {
    return (await this.#read(this.#o.contracts.portal, 'ChallengePortal', 'matchStands', [deposit, id])) as boolean;
  }

  /** Whether the portal has the deposit, given in the byte order Bitcoin hashes it in, as stolen. */
  async #isStolen(deposit: Hex): Promise<boolean> {
    const { status } = (await this.#read(this.#o.contracts.portal, 'ChallengePortal', 'depositOf', [deposit])) as { status: number };
    return Number(status) === DEPOSIT.stolen;
  }

  /**
   * Why `deposit` may be gone on Bitcoin, or undefined when nothing says so. The operator names a
   * deposit for a withdrawal it serves, and is repaid from it, but the portal learns of a spend or a
   * claim on Bitcoin only once someone shows it one. So Bitcoin is asked before the deposit is named:
   * its coin must be unspent, counting a spend that waits in the mempool, and no other operator of the
   * deposit may have a claim on it that can still pay out. Such a claim is one in a block whose
   * connector no challenge in a block has spent, since a challenge that only waits in the mempool can
   * be taken back, or one that waits in the mempool. The node shows the connector of the first as a
   * coin with no transaction index, however old the claim, and finds the second by its ID. The claims
   * are read from the deposit's signed set, so a deposit the operator does not serve yet is held off
   * as well.
   */
  async #depositAtRisk(deposit: string): Promise<string | undefined> {
    const { bitcoin } = this.#o;
    const s = this.#served.get(deposit);
    if (!s) return `deposit ${deposit} is not one the operator serves yet`;
    if (await isSpent(bitcoin, deposit, DEPOSIT_VOUT)) return `deposit ${deposit} is spent on Bitcoin, or is not on it`;
    for (const [place, op] of s.signed.set.operators.entries()) {
      if (place === s.place) continue;
      if (!(await isSpentInBlock(bitcoin, op.claim.txid, CLAIM_CONNECTOR_VOUT)) || (await this.#waiting(op.claim.txid))) {
        return `the claim of place ${place} on deposit ${deposit} can still pay out`;
      }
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

  /** The height of the header source's tip. */
  async #headerTip(): Promise<bigint> {
    const [height] = (await this.#read(this.#o.contracts.headers, 'StubHeaderSource', 'tip')) as readonly [bigint, number];
    return BigInt(height);
  }

  async #positionOf(): Promise<number> {
    if (this.#position === undefined) {
      const slot = (await this.#read(this.#o.contracts.challengeSet, 'ChallengeSet', 'operatorSlot', [this.#o.account.address])) as bigint;
      if (slot === 0n) throw new Error('The operator has not registered');
      this.#position = Number(slot) - 1;
    }
    return this.#position;
  }

  async #settingsOf(): Promise<Settings> {
    if (!this.#settings) {
      const { portal, desk } = this.#o.contracts;
      const [share, reservationBond, paymentConfirmations, depositUnit] = (await Promise.all([
        this.#read(portal, 'ChallengePortal', 'SHARE'),
        this.#read(desk, 'WithdrawalDesk', 'RESERVATION_BOND'),
        this.#read(desk, 'WithdrawalDesk', 'PAYMENT_CONFIRMATIONS'),
        this.#read(desk, 'WithdrawalDesk', 'DEPOSIT_UNIT'),
      ])) as bigint[];
      this.#settings = { share: share!, reservationBond: reservationBond!, paymentConfirmations: paymentConfirmations!, depositUnit: depositUnit! };
    }
    return this.#settings;
  }

  async #viewOf(): Promise<Stage2View> {
    this.#view ??= await readStage2(this.#o.evm, this.#o.contracts.challengeSet, this.#o.network);
    return this.#view;
  }

  async #scannerOf(): Promise<TagScanner> {
    // Payments are only made after the contracts are deployed, so the scan starts near the tip.
    this.#scanner ??= new TagScanner(this.#o.bitcoin, Math.max(0, (await this.#o.bitcoin.call<number>('getblockcount')) - 500));
    return this.#scanner;
  }

  /** The wallet's coins, but for those of a payment: the payment spends them, or the transaction that takes them back. */
  async #coinsOf(): Promise<FeeCoin[]> {
    this.#coins ??= await this.wallet.coins(this.#o.bitcoin);
    const paying = new Set(Object.values(this.#state.payments).flatMap((p) => p.inputs.map((c) => `${c.txid}:${c.vout}`)));
    return this.#coins.filter((c) => !paying.has(`${c.txid}:${c.vout}`));
  }

  /** The smallest confirmed coin of the wallet worth at least `minSats` that this look has not spent. Payments take the largest. */
  async #feeCoin(minSats: bigint): Promise<FeeCoin> {
    const coins = (await this.#coinsOf()).filter((c) => c.amountSats >= minSats && !this.#spentCoins.has(`${c.txid}:${c.vout}`));
    const coin = coins.at(-1);
    if (!coin) throw new Error(`The wallet ${this.wallet.address} has no confirmed coin of ${minSats} sats or more left`);
    this.#spentCoins.add(`${coin.txid}:${coin.vout}`);
    return coin;
  }

  /** A payment's coins, with the wallet's key to spend them. */
  #feeCoins(payment: SentPayment): FeeCoin[] {
    return payment.inputs.map((c) => ({ txid: c.txid, vout: c.vout, amountSats: BigInt(c.amountSats), script: hexToBytes(c.script), secret: this.#o.secret }));
  }

  /** Whether Aztec's outbox gave up the message at `proof`'s place already. Its leaf ID is the outbox's: 2^depth + index. */
  async #taken(proof: OutboxProof): Promise<boolean> {
    this.#outbox ??= (await this.#read(this.#o.contracts.gate!, 'AztecGate', 'OUTBOX')) as Address;
    const leafId = (1n << BigInt(proof.path.length)) + proof.leafIndex;
    return (await this.#o.evm.publicClient.readContract({
      address: this.#outbox,
      abi: loadArtifact('IAztecOutbox', 'IAztecMessages').abi,
      functionName: 'hasMessageBeenConsumedAtEpoch',
      args: [proof.epoch, leafId],
    })) as boolean;
  }

  /**
   * Sends a burn to the desk as a private withdrawal request, at its place in the waiting list, and
   * with `deposit` reserves it in the same call. It throws `BurnRefused`, and sends nothing, while the
   * gate's total is short of a unit, since the gate would refuse the burn. It also checks what
   * `#reserve` checks of the header tip and the deposit, on the chain and on Bitcoin, and throws while
   * the reservation would be refused or the deposit may be gone, so the burn waits for a later look
   * rather than reaching the desk unreserved. The reservation can still fail in the call, and the desk
   * then records the request open.
   */
  async #bringBurn(burn: LoggedBurn, proof: OutboxProof, deposit: string | undefined): Promise<void> {
    const { contracts, bitcoin, account, log } = this.#o;
    const onAztec = (await this.#read(contracts.gate!, 'AztecGate', 'onAztec')) as bigint;
    const { depositUnit } = await this.#settingsOf();
    if (onAztec < depositUnit) throw new BurnRefused(onAztec, depositUnit);
    const place = (await this.#read(contracts.desk, 'WithdrawalDesk', 'placeFor', [burn.fee])) as bigint;
    const request = [burn.script, burn.fee, burn.refundHash, burn.secretHash, proof, place];
    if (deposit === undefined) {
      await this.#call(contracts.desk, 'WithdrawalDesk', 'requestPrivateWithdrawal', request);
      return;
    }
    const [headerTip, nodeTip] = [await this.#headerTip(), BigInt(await bitcoin.call<number>('getblockcount'))];
    if (headerTip !== nodeTip) throw new Error(`the header tip ${headerTip} is not the node's ${nodeTip}`);
    const hold = (await this.#read(contracts.portal, 'ChallengePortal', 'holdOf', [inputOrder(deposit)])) as readonly [boolean, ...unknown[]];
    if (hold[0]) throw new Error(`deposit ${deposit} is held`);
    const risk = await this.#depositAtRisk(deposit);
    if (risk) throw new Error(risk);
    const { reservationBond } = await this.#settingsOf();
    await this.#call(contracts.token, 'StubBridgedToken', 'approve', [contracts.desk, reservationBond]);
    const hash = await this.#call(contracts.desk, 'WithdrawalDesk', 'requestPrivateWithdrawalAndReserve', [...request, inputOrder(deposit)]);
    const receipt = await this.#o.evm.publicClient.getTransactionReceipt({ hash });
    const events = receipt.logs
      .filter((l) => l.address.toLowerCase() === contracts.desk.toLowerCase())
      .flatMap((l) => {
        try {
          return [decodeEventLog({ abi: loadArtifact('WithdrawalDesk').abi, data: l.data, topics: l.topics })];
        } catch {
          return [];
        }
      });
    const requested = events.find((e) => e.eventName === 'PrivateWithdrawalRequested')?.args as { id: bigint } | undefined;
    if (!requested) throw new Error(`The desk logged no request in ${hash}`);
    const withdrawal = String(requested.id);
    if (!events.some((e) => e.eventName === 'WithdrawalReserved')) {
      const refused = events.find((e) => e.eventName === 'ReservationRefused')?.args as { reason: Hex } | undefined;
      log('reservation-refused', { withdrawal, deposit, reason: refused?.reason ?? 'none logged' });
      return;
    }
    this.#state.reserved.push(withdrawal);
    this.#save();
    const after = await this.#withdrawal(requested.id);
    log('reserved', { withdrawal, deposit, deadline: after.deadlineHeight, account: account.address, brought: true });
  }

  #read(address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> {
    return this.#o.evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
  }

  #call(address: Address, contract: string, functionName: string, args: unknown[]): Promise<Hex> {
    return sendCall(this.#o.evm, this.#o.account, { address, abi: loadArtifact(contract).abi, functionName, args });
  }

  #plan(): OperatorPlan {
    const path = this.#o.planPath;
    return path && existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as OperatorPlan) : {};
  }

  /** Runs one step of a look. A step that fails is reported, once for each reason, and tried again at the next look. */
  async #step(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      this.#note(name, 'step-failed', { step: name, reason: reason(err) });
    }
  }

  /** Reports what a step waits for or what it found, once until the step reports something else. */
  #note(step: string, event: string, details: Record<string, unknown>): void {
    const said = JSON.stringify({ event, details }, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    if (this.#noted.get(step) === said) return;
    this.#noted.set(step, said);
    this.#o.log(event, details);
  }

  #save(): void {
    replaceFileSync(this.#statePath, JSON.stringify(this.#state, null, 2));
  }

  /** Saves the state, or undoes the change it was saved for when the save fails, so the operator never sends what its state file does not hold. */
  #saveOrUndo(undo: () => void): void {
    try {
      this.#save();
    } catch (err) {
      undo();
      throw err;
    }
  }
}

function sentPayment(payment: Payment, feeRate: number): SentPayment {
  return {
    txid: payment.txid,
    raw: bytesToHex(payment.raw),
    unsigned: bytesToHex(payment.unsigned),
    feeSats: payment.feeSats.toString(),
    feeRate,
    inputs: payment.inputs.map((c) => ({ txid: c.txid, vout: c.vout, amountSats: c.amountSats.toString(), script: bytesToHex(c.script) })),
  };
}

/** What the state keeps of one version of a payment, read from the transaction itself. Every version spends the same coins. */
function versionOf(payment: SentPayment, txid: string, raw: Uint8Array): Pick<SentPayment, 'txid' | 'raw' | 'unsigned' | 'feeSats' | 'feeRate'> {
  const stripped = unsigned(raw).slice(2);
  const paid = RawTx.decode(raw).outputs.reduce((sum, o) => sum + o.amount, 0n);
  const fee = payment.inputs.reduce((sum, c) => sum + BigInt(c.amountSats), 0n) - paid;
  const vsize = Math.ceil((3 * (stripped.length / 2) + raw.length) / 4);
  return { txid, raw: bytesToHex(raw), unsigned: stripped, feeSats: fee.toString(), feeRate: Number(fee) / vsize };
}

/**
 * The hash a further solution of the operator's must be below to gain a place on an operator list of
 * `places`, beside `mine`, its solutions that hold places or are on their way to them, or 0 when none
 * can. Each solution that enters a full list pushes its last place off, so the operator gains a place
 * only while its solutions, held and new, are all among the list's best. `others` are the hashes of
 * the places other miners hold, lowest first. The contract orders a list by its solutions' prefixes,
 * which order them as their hashes do, but for two with one prefix, which it takes for one solution
 * (Selection._operatorPosition).
 */
function placeLimit(others: bigint[], mine: bigint[], places: number, target: bigint): bigint {
  // How many of the others' places may stay ahead of the operator's worst once one more of its own enters.
  const ahead = places - mine.length - 1;
  if (ahead < 0) return 0n;
  const worst = mine.reduce((a, b) => (a > b ? a : b), 0n);
  if (others.filter((o) => o < worst).length > ahead) return 0n;
  return ahead < others.length ? others[ahead]! : target;
}

function ascending(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hex(bytes: Uint8Array): Hex {
  return `0x${bytesToHex(bytes)}`;
}

/** A transaction ID as Bitcoin Core shows it, from the byte order Bitcoin hashes it in. */
function shownTxid(txid: Hex): string {
  return bytesToHex(hexToBytes(txid.slice(2)).reverse());
}

function decoded(abi: ReturnType<typeof loadArtifact>['abi'], entry: Log): { eventName: string; args: Record<string, unknown> } | undefined {
  try {
    return decodeEventLog({ abi, data: entry.data, topics: entry.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
  } catch {
    return undefined;
  }
}
