// Stage 2's ceremony at full size (SPEC.md section 12, "Stage 2 build order", steps 6 and 7t): 20
// seats and their standbys sign batches of up to 900 messages. Every signer runs in this one
// process, on a local chain whose clock the run moves past each phase itself.
//
// The run's options set how many operators each request draws, so the same 900 signatures can be
// measured as 100 requests with three operators each or as 60 with five, and the plan of its
// measured epochs: how many requests each one's batch holds, and what its signers do wrong. Signers
// post in blobs on the chain, so the local chain must run a fork that has them. Every epoch ends on its
// committee's word unless the plan says otherwise (epochCeremony.ts). Every epoch's committee comes
// from a draw, and each request's operators are
// drawn from operator credit as its epoch opens. The epochs of the first credit window take no
// deposit: epoch 1 has no draw and fails as it opens, and each epoch after it up to the window's end
// signs a heartbeat, once its draw fills the seats. The measured epochs follow them.
//
//   - `twoAccusationsPlan` is three epochs with a full batch: signed off-chain, where the seats swap
//     nonces and partial signatures through the relay and the committee's word goes on the chain in one
//     transaction; through the on-chain round, since one seat takes no part off-chain; and through that
//     round with two faults: a standby of the ready pool posts a nonce that is not a curve point, and a
//     seat posts a wrong partial signature for the batch's last message. Both are accused, and the
//     round that the second accusation voids is followed by another that completes.
//   - `wholeEpochPlan` is every way an epoch is signed, for a batch with no deposits, with one and
//     full, to set out what whole epochs cost (epochLedger.ts). After one full batch it has two of the
//     deposits mint, one of them worked out again by the portal first, and one operator take a commit
//     to its stock and move a share out of its bond and back, which is what is paid outside an epoch.
//
// A ceremony's time here is all of its signers' work done one after another on one machine, each
// signer's spread over the process's MuSig2 threads (src/musigPool.ts), and none of the phases'
// waiting. Signers on machines of their own make their nonces and partial signatures at the same
// time, so a real ceremony takes less, though each signer still checks every partial signature. The
// gas is what each transaction costs on any chain.
//
// Each request draws its operators from stand-ins, ten unless the options say, whose circuits are
// made up (src/circuitStock.ts): the messages have the size and shape of real ones without the
// circuit program. STUB: the operators' first bonds come from the test token's stand-in mint, backed
// by no bitcoin.
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { toFunctionSelector, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { BatchSource, stage2Batch } from './batchSource.ts';
import { blockHash, doubleSha256, fromShown, HEADER_SIZE, type Inclusion } from './bitcoinProof.ts';
import { blockHeaderRlp } from './blockHeader.ts';
import { bytesToHex, concatBytes } from './bytes.ts';
import { batchedRequest, CeremonyClient, ranksOf, Status } from './ceremonyClient.ts';
import { ticketSats, type ChallengeSetParams } from './challengeSet.ts';
import { buildCommittee } from './committee.ts';
import { DEFAULT_CONFIG, LOCAL_SELECTION, stubOperatorSecret, type CeremonyParams, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { messagesFor, RankedSigner, runEpochCeremony, type CeremonyEnv, type CeremonyOutcome, type Fault } from './epochCeremony.ts';
import { CircuitStock, madeUpEntry } from './circuitStock.ts';
import { EpochLedgers, NO_EPOCH, type EpochLedger } from './epochLedger.ts';
import { connectAnvil, loadArtifact, sendCall } from './evm.ts';
import { changedWords, type ChangedWords } from './glamsterdam.ts';
import { mine as mineSolution } from './miner.ts';
import { MusigPool } from './musigPool.ts';
import { ROLES } from './network.ts';
import { KeyStore } from './keyStore.ts';
import { PortalClient } from './portalClient.ts';
import { RelayChannel, RelayServer } from './relay.ts';
import { drawnSigners, fillingCheckIns } from './runDraws.ts';
import { encodeRequest } from './requests.ts';
import { readSignedStage2 } from './signedSet.ts';
import { requestsAnOperatorCanBack } from './stage2Chain.ts';
import { deployStage2, type Stage2Operator, type Stage2Settings } from './stage2Contracts.ts';
import { STAGE2_STEP4_SETTINGS, stockOperators } from './stage2Step4.ts';

/** Requests in a full batch of three operators each: the batch cap. */
export const FULL_BATCH = 100;
/** Stand-in operators, whom every request draws its own from, unless the options say. */
const OPERATORS = 10;
/** The places a full batch takes on the operators' circuits: 100 requests at three or 60 at five. */
const PLACES_OF_A_BATCH = 300;
/** Miner addresses that mine the ranked places, each solution with the next of them. */
const MINERS = 40;
/** The index of the first miner's account, past every account another role has. */
const FIRST_MINER = 1_000;

/** The settings of the measure: step 4's, with operators that can back two full batches between them. */
export const CEREMONY_SIZE_SETTINGS: Stage2Settings = {
  ...STAGE2_STEP4_SETTINGS,
  copiesPerKept: 2n,
  // Ten places for each of the measure's operators, far more than the ranking has, so that most
  // solutions for a place are over the signers' target (`firstOperatorDifficulty`). The stand-ins
  // pass over one that is under it, which would take a claim and a list of signing keys.
  operatorPlaces: 100,
  // As on the public testnets.
  openGas: 10_000_000,
};

/** One measured epoch: how many requests its batch holds, and what its signers do wrong. */
export type EpochPlan = {
  name: string;
  batch: number;
  /** What the signers of some ranks do wrong. Without any, the seats sign off-chain. */
  faults: [rank: number, Fault][];
  /** The committee signs the batch and then gives no word for it, so the contract checks every signature. */
  noWord?: boolean;
  /** Two of this epoch's deposits mint after it, so its batch has two at least. A plan with one of these also has an operator make the calls it pays outside an epoch. */
  outsideCalls?: boolean;
};

/** Rank 1 holds a seat and takes no part off-chain, which brings the on-chain round on. */
const STALL: [number, Fault] = [1, 'stallOffchain'];

/**
 * Three epochs of a full batch. In the last a standby posts a bad nonce: rank 22, the last of the
 * ready pool's three, so the committee still fills without it.
 */
export function twoAccusationsPlan(batch: number): EpochPlan[] {
  const accused: [number, Fault][] = [STALL, [2, 'badSignature'], [22, 'invalidNonce']];
  return [
    { name: 'off-chain', batch, faults: [] },
    { name: 'on-chain', batch, faults: [STALL] },
    { name: 'two accusations', batch, faults: accused },
  ];
}

/** The ways an epoch is signed, with the faults that bring each on at 20 seats and a pool of three. */
export const SIGNING_CASES: { name: string; faults: [number, Fault][] }[] = [
  { name: 'signed off-chain', faults: [] },
  { name: 'one clean on-chain round', faults: [STALL] },
  { name: 'a missing seat filled from the pool', faults: [STALL, [2, 'missNonce']] },
  { name: 'calls past the pool', faults: [STALL, [2, 'missNonce'], [3, 'missNonce'], [4, 'missNonce'], [5, 'missNonce']] },
  { name: 'a round repeated after a bad partial signature', faults: [STALL, [2, 'badSignature']] },
];

/** What a plan calls a batch that was signed off-chain by a committee that then gave no word for it. */
export const NO_WORD = 'signed off-chain, with no word given';

/** Every signing case for an empty batch, one deposit and a full batch, and a batch of each size whose committee gives no word. */
export function wholeEpochPlan(fullBatch: number): EpochPlan[] {
  return [0, 1, fullBatch].flatMap((batch) => [
    ...SIGNING_CASES.map(({ name, faults }) => ({ name, batch, faults, outsideCalls: batch === fullBatch && faults.length === 0 })),
    { name: NO_WORD, batch, faults: [], noWord: true },
  ]);
}

/** How the measure is run. */
export type CeremonySizeOptions = {
  /** How many operators each request draws. */
  operatorsPerRequest: number;
  /** The measured epochs, in order. */
  plan: EpochPlan[];
  /**
   * Epochs run before the plan's and as they are, and left out of the report. They write the storage an
   * epoch with deposits or an on-chain round takes and the leading ones, with neither, do not.
   */
  warmUp?: EpochPlan[];
  /** How long a deposit may mint, in seconds, which sets how many epochs the ceremony contract keeps the records of (`recordEpochsFor`). */
  mintWindowSec?: bigint;
  /**
   * Epochs run before the first measured one, at least the credit window, which takes no deposits.
   * With one more than the rankings' storage holds, every measured epoch writes over what an earlier
   * one stored, as an epoch of a chain long under way does. The word of a check-in is the exception,
   * since each belongs to one pick of a draw: in a leading epoch every pick is checked in for, but for
   * the few on a credit that an earlier one landed on, so it takes a few times round the storage for
   * nearly every one of those words to be written.
   */
  leading: number;
  /** How many places each epoch's operator list has, and its first difficulty. */
  operatorPlaces?: number;
  operatorDifficulty?: bigint;
  /** How many operators there are. They mine in turn, a solution each. */
  operators?: number;
  /**
   * Mines as a live epoch is mined. Solutions keep coming after the lists have filled, for the rest
   * of the epoch at the pace the difficulty aims at, and every one that would enter is sent, though
   * a better one may push it out again. Without it the run stops when the lists are full.
   */
  mineOn?: boolean;
  /** Each pick is checked in for in a call of its own, as if each credit had another owner. */
  oneCheckInACall?: boolean;
  /** Told of each measured epoch as it ends, with the calls so far that belong to no epoch. */
  onEpoch?: (epoch: MeasuredEpoch, outside: EpochLedger) => void;
};

/** The measure's settings for a run of `options` whose credit counts in `creditWindow` draws. */
export function ceremonySizeSettings(options: CeremonySizeOptions, creditWindow: number): Stage2Settings {
  return {
    ...CEREMONY_SIZE_SETTINGS,
    operatorsPerRequest: options.operatorsPerRequest,
    operatorPlaces: options.operatorPlaces ?? CEREMONY_SIZE_SETTINGS.operatorPlaces,
    ...(options.mintWindowSec === undefined ? {} : { mintWindowSec: options.mintWindowSec }),
    ...(options.operatorDifficulty === undefined ? {} : { operatorDifficulty: options.operatorDifficulty }),
    // STUB: a circuit bond and an epoch bond.
    firstBondsSats: STAGE2_STEP4_SETTINGS.circuitBond + bondShares(options, creditWindow) * STAGE2_STEP4_SETTINGS.shareSats,
  };
}

/**
 * Each operator's epoch bond, in shares, and the circuits it keeps: what the plan's batches take of each
 * operator whose credit is live at a time, were they shared out evenly among those, and a third more.
 * Most of them can then still serve in the last epoch, however unevenly the earlier draws fell. A batch
 * ends early where fewer than half of its picks land on an operator that can.
 */
function bondShares(options: CeremonySizeOptions, creditWindow: number): bigint {
  const taken = [...(options.warmUp ?? []), ...options.plan].reduce((sum, p) => sum + p.batch * options.operatorsPerRequest, 0);
  const live = Math.min(options.operators ?? OPERATORS, (options.operatorPlaces ?? CEREMONY_SIZE_SETTINGS.operatorPlaces) * creditWindow);
  return BigInt(Math.max(Math.ceil((taken * 4) / 3 / live), 4));
}

/**
 * Each phase's length: room for every signer's work done one after another in one process, even on
 * a machine that pages memory and runs it several times slower. The local chain's clock follows the
 * wall clock, so a phase shorter than that work ends before the work's transaction lands. The run
 * moves the clock past each phase that has to end, so the length is never waited out.
 */
const PHASE_SEC = 4 * 3600;

/** The ceremony's settings for the measure: the default ones with a full batch and long phases. */
export const CEREMONY_SIZE_PHASES: CeremonyParams = {
  ...DEFAULT_CONFIG.ceremony,
  offchainTimeSec: PHASE_SEC,
  nonceTimeSec: PHASE_SEC,
  signatureTimeSec: PHASE_SEC,
  // The longest finish window the ceremony contract takes with the local selection's times, which the
  // measures run with: the minimum epoch time and two reveal windows. Every round of the measure's plans
  // is signed and judged in its signature phase, so no signer's work waits on the window.
  finishTimeSec: LOCAL_SELECTION.minEpochTimeSec + 2 * LOCAL_SELECTION.revealWindowSec,
  batchCap: FULL_BATCH,
  // The full prototype's starting figure (SPEC.md section 8, settled).
  readyPool: 3,
};

/** The gas of one kind of transaction in a ceremony. */
export type GasOfKind = { count: number; max: bigint; total: bigint };

/** One epoch's ceremony. */
export type MeasuredEpoch = {
  requests: number;
  signatures: number;
  /** Gas of the call that closed the epoch's mining and opened its batch, the draw included. */
  openGas: bigint;
  /** Gas the transaction set's `openBatch` used within that call, out of the `openGas` setting the ceremony gives it. None for an empty queue. */
  openBatchGas: bigint;
  /** The storage words that `openBatch` changed. */
  openBatchWords: ChangedWords;
  /** What the run's plan calls the epoch, and its number on the chain. */
  name: string;
  epoch: number;
  /** Every call of the epoch to the selection and ceremony contracts, its mining and its draw included. */
  ledger: EpochLedger;
  /** Seconds this process took to work out the batch's messages once, from the batch and its circuits' entries. */
  messageSeconds: number;
  /** Seconds from the start of the ceremony to the call that completes it, without the phases' waits. */
  seconds: number;
  /** The on-chain round it ended in, or 0 for an off-chain signing. */
  round: number;
  /**
   * Each kind of transaction's execution gas. Every post of nonces or partial signatures, and the call
   * that gives a committee's word for a batch, carries one blob, which also uses 131,072 blob gas, priced
   * at the blob base fee. That is left out here.
   */
  gas: Record<keyof CeremonyOutcome['gas'], GasOfKind>;
  /** The accusations the contract upheld, in the order they were sent, with their gas. */
  accused: CeremonyOutcome['accused'];
};

export type CeremonySizeReport = {
  seats: number;
  standbys: number;
  operatorsPerRequest: number;
  /** The selection's credit window. */
  creditWindow: number;
  /** The measured epochs, in the plan's order. */
  epochs: MeasuredEpoch[];
  /** The calls that belong to no epoch: the deposit requests, and what `outsideCalls` has made. */
  outside: EpochLedger;
};

/** How many levels the Merkle tree of a block with some 4,000 transactions has, which a mint's proof goes up. */
const BLOCK_LEVELS = 12;

/**
 * Where a deposit would be in a block of Bitcoin, for a portal whose relayer vouches for the block:
 * the deposit and the hashes beside its path to the block's root are all that is made.
 */
function madeUpInclusion(depositTxid: string, height: number): Inclusion {
  const proof = Array.from({ length: BLOCK_LEVELS }, (_, level) => sha256(utf8ToBytes(`azad-btc/made-up-sibling/${level}`)));
  const root = proof.reduce((node, sibling) => doubleSha256(concatBytes(node, sibling)), fromShown(depositTxid));
  const header = new Uint8Array(HEADER_SIZE);
  header.set(root, 36);
  return { header, blockHash: blockHash(header), height, index: 0, proof };
}

/** The selector of the transaction set's `openBatch`, which an opening calls with the gas the ceremony gives it. */
const OPEN_BATCH = toFunctionSelector('openBatch(uint64,uint256,uint256)');

type CallFrame = { to?: string; input?: string; gasUsed?: Hex; calls?: CallFrame[] };

/** The gas the first call to `to` with `selector` used inside a mined transaction, read from the local chain's call trace. */
async function innerCallGas(evm: Awaited<ReturnType<typeof connectAnvil>>, hash: Hex, to: Address, selector: Hex): Promise<bigint> {
  const trace = (await evm.publicClient.request({ method: 'debug_traceTransaction', params: [hash, { tracer: 'callTracer' }] } as never)) as CallFrame;
  const find = (frame: CallFrame): CallFrame | undefined =>
    frame.to?.toLowerCase() === to.toLowerCase() && frame.input?.startsWith(selector) ? frame : (frame.calls ?? []).map(find).find((f) => f !== undefined);
  const frame = find(trace);
  if (!frame?.gasUsed) throw new Error(`Transaction ${hash} made no call to ${selector} at ${to}`);
  return BigInt(frame.gasUsed);
}

/** Runs the leading epochs and then the plan's, and measures each of the plan's. */
export async function runCeremonySize(config: Config, log: (line: string) => void, options: CeremonySizeOptions): Promise<CeremonySizeReport> {
  const s = ceremonySizeSettings(options, config.selection.creditWindow);
  const { leading } = options;
  const warmUp = options.warmUp ?? [];
  const plan = [...warmUp, ...options.plan];
  if (plan.some((p) => p.batch > config.ceremony.batchCap)) throw new Error(`The plan holds a batch over the cap of ${config.ceremony.batchCap}`);
  if (plan.some((p) => p.batch * options.operatorsPerRequest > PLACES_OF_A_BATCH)) throw new Error(`A batch takes at most ${PLACES_OF_A_BATCH} operator places`);
  if (leading < config.selection.creditWindow) throw new Error('The first credit window takes no deposits, so the leading epochs must cover it');
  const evm = await connectAnvil(config.evm);
  const relay = await RelayServer.start();
  const network = config.network;
  try {
    const deployer = evm.account(ROLES.funder);
    const watcher = evm.account(ROLES.helper);
    const depositorAccount = evm.account(ROLES.depositor);
    const miners = Array.from({ length: MINERS }, (_, i) => evm.account(FIRST_MINER + i));
    for (const miner of miners) await evm.testClient!.setBalance({ address: miner.address, value: 10n ** 20n });
    // STUB: stand-in operators whose Bitcoin keys come from public labels.
    const operators: Stage2Operator[] = Array.from({ length: options.operators ?? OPERATORS }, (_, i) => {
      const key = pubSchnorr(stubOperatorSecret(i));
      return { account: evm.account(ROLES.firstOperator + i), key, script: p2tr(key, undefined, network).script };
    });
    const params: Omit<ChallengeSetParams, 'operatorScripts' | 'operatorKeys'> = {
      depositUnitSats: s.depositUnitSats,
      coinSats: s.coinSats,
      firstWaitBlocks: s.firstWaitBlocks,
      secondWaitBlocks: s.secondWaitBlocks,
      proofDeadlineBlocks: s.proofDeadlineBlocks,
      challengeBurnSats: s.challengeBurnSats,
      labelHash: 'sha256',
      network,
    };
    const addresses = await deployStage2(evm, deployer, config, s, evm.account(ROLES.headerRelayer).address);
    const client = await CeremonyClient.attach(evm, addresses.ceremony);
    const selection = client.selection;
    log(`Stage 2 deployed with ${config.seats} seats, ${config.standbys} standbys, a batch cap of ${config.ceremony.batchCap}, ${s.operatorsPerRequest} operators to a request, and a credit window of ${config.selection.creditWindow}`);
    log(`The signers' MuSig2 work runs on ${MusigPool.shared().threads} threads`);
    // Each commit's draw keeps one of every two copies, a circuit for each share.
    const shares = bondShares(options, config.selection.creditWindow);
    await stockOperators(evm, addresses, operators, s, watcher, evm.account(ROLES.headerRelayer), log, { copies: 2 * Number(shares), bondShares: shares });

    // The committee signs for a deposit before anything is sent to Bitcoin, so the requests'
    // coins can be made up.
    const depositor = new Depositor();
    const wallet = bytesToHex(depositor.wallet(network).script);
    const coinSats = s.depositUnitSats + BigInt(s.operatorsPerRequest) * ticketSats(params) + config.depositFeeSats + 500_000n;
    let coinsMade = 0;
    /** The calls of the measured epochs, read every so often: the chain keeps the state of its latest blocks alone. */
    let ledgers: EpochLedgers | undefined;
    const queueBatch = async (batch: number): Promise<void> => {
      for (let q = 0; q < batch; q++) {
        const txid = bytesToHex(sha256(utf8ToBytes(`azad-btc/made-up-coin/${coinsMade++}`)));
        const request = depositor.makeRequest([{ txid, vout: 0, amountSats: coinSats.toString(), script: wallet }], config.depositFeeSats, network, depositorAccount.address);
        await client.request(depositorAccount, `0x${request.claim}`, encodeRequest(request));
      }
      if (batch > 0) log(`Queued requests ${coinsMade - batch} to ${coinsMade - 1}`);
      await ledgers?.read();
    };

    // The list of keys each miner registered with a revealed solution (rule 9).
    const keys = KeyStore.inMemory();
    const window = await selection.creditWindow();
    const nextNonce = new Map<string, bigint>();
    const places = config.selection.rankedPlaces;
    /** How many solutions a list of `size` places sees in an epoch: as many as fill it, or a live epoch's. */
    const arrivals = (size: number): number => (options.mineOn ? Math.round((size * config.selection.minEpochTimeSec) / config.selection.fillGoalSec) : size);
    /**
     * A leading epoch's ranking sees this many times a live one's solutions, so that it stores more
     * words than any measured epoch after it, which then writes over words stored before.
     */
    const LEADING_RANKING = 2.5;
    let minerTurn = 0;
    let operatorTurn = 0;
    /** The next solution of `miner` whose hash is below `below` and not below `from`. */
    const nextSolution = (miner: HDAccount, seed: Uint8Array, epoch: bigint, below: bigint, from: bigint): { miner: HDAccount; nonce: bigint; hash: bigint } => {
      for (;;) {
        const key = `${epoch}/${miner.address}`;
        const solution = mineSolution({ seed, epoch, payout: miner.address, target: below, fromNonce: nextNonce.get(key) ?? 0n });
        nextNonce.set(key, solution.nonce + 1n);
        if (solution.hash >= from) return { miner, ...solution };
      }
    };
    /** Mines both lists of an epoch: every solution that would enter its list where it stands is sent, in calls of its own. */
    const mineEpoch = async (epoch: bigint): Promise<void> => {
      const seed = await selection.seed(epoch);
      const target = await selection.target(epoch);
      const ranked: bigint[] = [];
      /** Whether a solution enters a list of `size` places that holds `list`, and the list with it in. */
      const enters = (list: bigint[], size: number, hash: bigint): boolean => {
        if (list.length >= size && hash >= list.at(-1)!) return false;
        list.push(hash);
        list.sort((x, y) => (x < y ? -1 : 1));
        if (list.length > size) list.pop();
        return true;
      };
      let sent = 0;
      const solutions = Math.round(arrivals(places) * (options.mineOn && epoch <= BigInt(leading) ? LEADING_RANKING : 1));
      for (let i = 0; i < solutions; i++) {
        const { miner, nonce, hash } = nextSolution(miners[minerTurn++ % miners.length]!, seed, epoch, target, 0n);
        if (!enters(ranked, places, hash)) continue;
        await selection.claimAndReveal(miner, epoch, nonce, keys.create(miner.address, epoch, window));
        await ledgers?.read();
        sent++;
      }
      const operatorTarget = await selection.operatorTarget(epoch);
      if (operatorTarget <= target) throw new Error(`Epoch ${epoch}'s operator target is the signers' own, so every place would also win a seat`);
      /** The next operator in turn that can back a request. */
      const nextOperator = async (): Promise<HDAccount> => {
        for (let tried = 0; tried < operators.length; tried++) {
          const { account } = operators[operatorTurn++ % operators.length]!;
          if ((await requestsAnOperatorCanBack(evm, addresses.challengeSet, account.address)) > 0n) return account;
        }
        throw new Error(`No operator holds the bond and the circuits to back a request as epoch ${epoch} is mined`);
      };
      const listed: bigint[] = [];
      let stood = 0;
      for (let i = 0; i < arrivals(s.operatorPlaces); i++) {
        const { miner, nonce, hash } = nextSolution(await nextOperator(), seed, epoch, operatorTarget, target);
        if (!enters(listed, s.operatorPlaces, hash)) continue;
        await selection.stand(miner, epoch, [nonce]);
        await ledgers?.read();
        stood++;
      }
      log(`Epoch ${epoch}: ${sent} solutions were sent for ${places} ranked places and ${stood} for ${s.operatorPlaces} operator places`);
    };
    // An epoch's places: its draw's.
    const rankedSigners = (epoch: bigint, faults: Map<number, Fault>): Promise<RankedSigner[]> =>
      drawnSigners(selection, epoch, keys, miners, (rank) => {
        const fault = faults.get(rank);
        return fault ? [fault] : [];
      });

    const env: CeremonyEnv = {
      client,
      channel: new RelayChannel(relay.url),
      config,
      chainId: BigInt(await evm.publicClient.getChainId()),
      watcher,
      log,
      // Each committee's messages for a batch are worked out once: every signer would work out the same ones.
      ...stage2Batch(new BatchSource(client, network)),
    };

    /**
     * Ends the epoch's mining, its reveals and its draw's check-ins, opens its batch, and returns
     * the gas that took.
     */
    const openAt = async (epoch: bigint): Promise<Hex> => {
      let at = await selection.revealsCloseAt(epoch);
      const draw = await selection.drawInfo(epoch);
      if (draw.seededAt !== 0n) {
        const checkInsClose = draw.seededAt + (await selection.checkInWindow());
        if (checkInsClose > at) at = checkInsClose;
      }
      await selection.warpTo(at);
      return client.advance(watcher);
    };
    type Opening = Pick<MeasuredEpoch, 'openGas' | 'openBatchGas' | 'openBatchWords'>;
    const open = async (epoch: bigint, batch: number): Promise<Opening> => {
      const hash = await openAt(epoch);
      const openGas = await client.gasUsed(hash);
      const opened = await client.stateOf(epoch);
      if (opened.batchCount !== batch) throw new Error(`Epoch ${epoch} opened with ${opened.batchCount} requests, not ${batch}`);
      // With nothing queued the ceremony asks the transaction set for no batch.
      const openBatchGas = batch === 0 ? 0n : await innerCallGas(evm, hash, addresses.challengeSet, OPEN_BATCH);
      // The ceremony and the selection contract write their own words. Every other is `openBatch`'s.
      const openBatchWords: ChangedWords = { fresh: 0, writtenOver: 0, cleared: 0 };
      for (const [holder, words] of await changedWords(evm.publicClient, hash)) {
        if (holder === client.address.toLowerCase() || holder === selection.selection.toLowerCase()) continue;
        openBatchWords.fresh += words.fresh;
        openBatchWords.writtenOver += words.writtenOver;
        openBatchWords.cleared += words.cleared;
      }
      log(
        `Epoch ${epoch} opened with ${opened.batchCount} requests, using ${openGas} gas, ${openBatchGas} of it in the transaction set's openBatch, ` +
          `which wrote ${openBatchWords.fresh} fresh storage words and wrote over ${openBatchWords.writtenOver}`,
      );
      return { openGas, openBatchGas, openBatchWords };
    };
    /**
     * Stores the seed of `epoch`'s draw from its seed block's header, and has the picks that fill its
     * places checked in for, passing over those on the credits in `skip`. A leading epoch has every
     * pick checked in for.
     */
    const drawFor = async (epoch: bigint, skip: ReadonlySet<bigint> = new Set()): Promise<void> => {
      const { seedBlock } = await selection.drawInfo(epoch);
      const tip = await evm.publicClient.getBlockNumber({ cacheTime: 0 });
      if (tip <= seedBlock) await evm.testClient!.mine({ blocks: Number(seedBlock - tip + 1n) });
      await selection.fixDrawSeed(watcher, await blockHeaderRlp(evm, seedBlock));
      const filling = await fillingCheckIns(selection, epoch, keys, skip, epoch <= BigInt(leading) ? config.selection.signerPicks : undefined);
      const byOwner = new Map<string, typeof filling>();
      for (const each of filling) byOwner.set(each.owner, [...(byOwner.get(each.owner) ?? []), each]);
      const calls = options.oneCheckInACall ? filling.map((each) => [each]) : [...byOwner.values()];
      for (const call of calls) {
        const owner = miners.find((m) => m.address.toLowerCase() === call[0]!.owner)!;
        await selection.checkIn(owner, epoch, call);
      }
      await ledgers?.read();
      log(`Draw ${epoch}: ${(await selection.drawnCredits(epoch)).length} seat and standby places filled, with picks ${filling.map((each) => each.pick).join(' ')}`);
    };
    const sign = async (epoch: bigint, opening: Opening, p: EpochPlan): Promise<Omit<MeasuredEpoch, 'ledger'>> => {
      const ranked = await rankedSigners(epoch, new Map(p.faults));
      const state = await client.stateOf(epoch);
      // The committee that opens the ceremony also signs in its on-chain round when nobody is removed.
      const committee = buildCommittee(ranksOf(state.members).map((rank) => ranked[rank]!.signer.publicKey));
      const workStarted = Date.now();
      const messages = await messagesFor(env, epoch, state, committee);
      const messageSeconds = (Date.now() - workStarted) / 1000;
      log(`Epoch ${epoch}: worked out the batch's ${messages.length} messages in ${messageSeconds} s`);
      const started = Date.now();
      const outcome = await runEpochCeremony(env, epoch, ranked, { noWord: p.noWord });
      const seconds = (Date.now() - started) / 1000;
      if (!outcome.completed) throw new Error(`Epoch ${epoch}'s ceremony did not complete`);
      keys.pass(epoch);
      log(`Epoch ${epoch} signed ${outcome.signedOffchain ? 'off-chain' : `in on-chain round ${outcome.round}`} in ${seconds} s`);
      const gas = Object.fromEntries(
        Object.entries(outcome.gas).map(([kind, used]) => [
          kind,
          { count: used.length, max: used.reduce((a, b) => (b > a ? b : a), 0n), total: used.reduce((a, b) => a + b, 0n) },
        ]),
      ) as MeasuredEpoch['gas'];
      return {
        name: p.name,
        epoch: Number(epoch),
        requests: state.batchCount,
        signatures: messages.length,
        ...opening,
        messageSeconds,
        seconds,
        round: outcome.round,
        gas,
        accused: outcome.accused,
      };
    };

    /** Pays every place of a completed epoch its reward, in one call. */
    const payRewards = async (epoch: bigint): Promise<void> => {
      const drawn = (await selection.drawnCredits(epoch)).length;
      await client.claimRewards(watcher, epoch, Array.from({ length: drawn }, (_, rank) => rank));
    };

    const operatorCall = (address: Address, contract: string, functionName: string, args: unknown[]): Promise<Hex> =>
      sendCall(evm, operators[0]!.account, { address, abi: loadArtifact(contract).abi, functionName, args });
    /** The first operator takes one more commit to its stock, and asks for a share of its bond back. */
    const restockOperator = async (): Promise<void> => {
      const copies = 2 * Number(shares);
      const entries = Array.from({ length: copies }, (_, c) => madeUpEntry('operator 0, commit 2', c));
      await new CircuitStock(evm, addresses.circuitCheck).commitAndClear(operators[0]!.account, 2n, entries, watcher);
      await operatorCall(addresses.portal, 'ChallengePortal', 'retireShares', [1n]);
      await ledgers!.read();
      log(`Operator 0 cleared a commit of ${copies} copies, and asked for a share of its bond back`);
    };
    /** The share leaves the bond, which it can once two openings have passed, and goes back in. */
    const returnShare = async (): Promise<void> => {
      await operatorCall(addresses.portal, 'ChallengePortal', 'withdrawBond', []);
      await operatorCall(addresses.token, 'StubBridgedToken', 'approve', [addresses.portal, s.shareSats]);
      await operatorCall(addresses.portal, 'ChallengePortal', 'postBond', [1n]);
      await ledgers!.read();
      log('Operator 0 took the share out and posted it again');
    };
    /**
     * Has the portal work the first deposit of an epoch's batch out again, and mints it and the second
     * one, on the committee's word. The deposits are made up, and so are Bitcoin's blocks that hold them.
     */
    const mintTwo = async (epoch: bigint): Promise<void> => {
      const portal = await PortalClient.attach(evm, addresses.portal);
      const relayer = evm.account(ROLES.headerRelayer);
      const queued = await client.requests();
      const { batchStart } = await client.stateOf(epoch);
      const deposits = await Promise.all([0, 1].map((i) => readSignedStage2(client, network, batchedRequest(queued, BigInt(batchStart + i))!, epoch)));
      const [first, second] = [deposits[0]!, deposits[1]!];
      const { depositor: from, claim, data } = batchedRequest(queued, first.requestId)!;
      await portal.check(watcher, { id: first.requestId, epoch, depositor: from, claim, data, signatures: first.items }, first.context);
      await selection.warpTo(await portal.mintOpens(second.requestId, epoch));
      const confirmations = await portal.minConfirmations();
      for (const [signed, proof, height] of [[first, [], 1_000], [second, second.proof!, 2_000]] as const) {
        const inclusion = madeUpInclusion(signed.set.depositTxid, height);
        await portal.vouch(relayer, inclusion.header, height);
        for (let above = 1; above < confirmations; above++) {
          const header = new Uint8Array(HEADER_SIZE);
          header[0] = above;
          await portal.vouch(relayer, header, height + above);
        }
        await portal.mintOnRecord(watcher, epoch, signed.record, [...proof], inclusion);
        await ledgers!.read();
      }
      log(`Deposits ${first.requestId} and ${second.requestId} minted, the first worked out again before`);
    };

    await client.start(deployer);
    // Epoch 1 has no draw: it fails as it opens and takes no batch. The leading epochs after it are
    // drawn but take no deposit inside the first window, and sign heartbeats, once their draws fill
    // the seats. Their rankings and operator lists are the credit the measured epochs draw from.
    const first = BigInt(leading) + 1n;
    await mineEpoch(1n);
    await openAt(1n);
    if ((await client.stateOf(1n)).status !== Status.Failed) throw new Error('Epoch 1 has no draw, so it should fail as it opens');
    log('Epoch 1 opened with no draw and failed');
    for (let epoch = 2n; epoch < first; epoch++) {
      await drawFor(epoch);
      await mineEpoch(epoch);
      await openAt(epoch);
      if ((await client.stateOf(epoch)).status === Status.Failed) {
        log(`Epoch ${epoch}'s draw was too short for the seats, and it failed as it opened`);
      } else {
        const outcome = await runEpochCeremony(env, epoch, await rankedSigners(epoch, new Map()));
        if (!outcome.completed || !outcome.heartbeat) throw new Error(`Epoch ${epoch} should sign a heartbeat, with no deposit queued`);
        await payRewards(epoch);
        log(`Epoch ${epoch} signed its heartbeat`);
      }
      // Every list passes its key for the epoch, which can then not be made again (rule 9).
      keys.pass(epoch);
    }
    ledgers = new EpochLedgers(client, (await evm.publicClient.getBlockNumber({ cacheTime: 0 })) + 1n, [
      { name: 'ChallengePortal', address: addresses.portal },
      { name: 'CircuitCheck', address: addresses.circuitCheck },
    ]);
    await drawFor(first);
    await queueBatch(plan[0]!.batch);
    await mineEpoch(first);
    // Each epoch opens once its mining closes. The next epoch is mined, and its batch queued, while
    // this one signs. Nobody checks in for the next draw with the credits of the signers this one will
    // remove, whose picks its opening would take out.
    const measured: Omit<MeasuredEpoch, 'ledger'>[] = [];
    for (const [i, p] of plan.entries()) {
      const epoch = first + BigInt(i);
      const opening = await open(epoch, p.batch);
      const next = plan[i + 1];
      if (next) {
        const drawn = await selection.drawnCredits(epoch);
        const faulted = p.faults.filter(([, fault]) => fault !== 'stallOffchain').map(([rank]) => drawn[rank]!);
        await drawFor(epoch + 1n, new Set(faulted));
        await queueBatch(next.batch);
        await mineEpoch(epoch + 1n);
      }
      measured.push(await sign(epoch, opening, p));
      await payRewards(epoch);
      if (p.outsideCalls) await mintTwo(epoch);
      await ledgers.read();
      if (plan.some((each) => each.outsideCalls)) {
        if (i === 0) await restockOperator();
        if (i === 2) await returnShare();
      }
      if (i >= warmUp.length) options.onEpoch?.({ ...measured.at(-1)!, ledger: ledgers.epochs.get(epoch)! }, ledgers.epochs.get(NO_EPOCH) ?? new Map());
    }
    return {
      seats: config.seats,
      standbys: config.standbys,
      operatorsPerRequest: s.operatorsPerRequest,
      creditWindow: config.selection.creditWindow,
      epochs: measured.slice(warmUp.length).map((m) => ({ ...m, ledger: ledgers.epochs.get(BigInt(m.epoch))! })),
      outside: ledgers.epochs.get(NO_EPOCH) ?? new Map(),
    };
  } finally {
    await relay.stop();
  }
}
