// Stage 2's testnet run (SPEC.md section 12, "Stage 2 build order", step 7): the cases of build
// order step 6, in rounds, with every party as a process of its own, on Sepolia or Hoodi, the public
// signet or testnet4, and Celestia's Mocha. The same rounds run as a dry run on a local chain, regtest and the stand-in
// for Celestia (src/stage2RoundsLocal.ts).
//
// Seven operators build their circuits and commit to them through the circuit check, with the
// faults of step 6 (src/stage2Step6.ts): the checker catches operator 2's bad copy, operator 5
// never posts its seeds, and operator 6 reports a false place, so their commits fail. The commits
// of operators 0, 1, 3 and 4 clear, operator 3's with bad copies the checker is told to leave
// alone. Each of their kept copies backs one request of one round.
//
// The cases then go in rounds, one after another, so that a round's coins have come back before
// the next round needs them:
//
//   honest      operators 0, 1 and 4. Operator 0 pays W_A and claims before its payment is proven,
//               so its claim is challenged. The run proves the payment as another party, and
//               operator 0 answers with a valid proof and is repaid by the slow payout. Operator 1
//               claims with no paid withdrawal and answers with operator 0's proof, which was made
//               for another circuit than its own, so its claim is cancelled.
//   grace       operators 0, 1 and 4. Operator 4 pays W_B after its reservation's deadline and
//               proves the payment in the grace period, which pays the reservation bond to the
//               user, and is repaid by the quick payout. Operator 1 claims with no paid withdrawal
//               and posts no proof, so its claim times out.
//   alarm-late  operators 0, 1 and 3, two deposits. Operator 3 claims the first with no paid
//               withdrawal and answers through its bad circuit, with the proof of the honest
//               round's claim. The circuit's tables cannot be read with the key it reveals, so
//               the evaluation fails whatever the proof, which is an alarm, and the slow payout is
//               a theft. Operator 1 claims the second
//               with no paid withdrawal, and the challenger is told to be too late: the quick
//               payout is a theft.
//   lost-seed   operators 0, 1 and 4, two deposits. Operator 0 pays W_C, proves the payment and
//               claims the first deposit, and a challenger told to challenges the honest claim all the
//               same. Operator 0 has lost the seed of its circuit, so its claim times out. It keeps
//               its share, since it had paid, and its payment, which had its one claim, gets no other
//               deposit.
//               Operator 0 also reserves W_D, naming the second deposit, and never pays it. Once that
//               reservation has run out and the first deposit is free, operator 4 reserves W_D naming
//               it, which pays half of operator 0's bond to the user and frees the second deposit, and
//               pays. Operator 1 then claims the first deposit with no paid withdrawal, and the
//               challenger is told to be too late: the quick payout is a theft. Operator 4 proves its
//               payment only after that, matches W_D to the second deposit, and is repaid by its quick
//               payout. The theft would let operator 0 match W_C again too, but no deposit is left.
//   late        operators 0, 1 and 3, one deposit, only in a run that sets aside the rounds whose
//               answers post proof transactions (RoundsKit.proofRounds), and after the others: the
//               late case of alarm-late, which posts none, on its own. Operator 1 claims with no
//               paid withdrawal, the challenger is told to be too late, and the quick payout is a
//               theft.
//   private     operators 0, 1 and 4, one private deposit, last, and only in a run with an Aztec
//               side (RoundsKit.aztec): the deposit mints zBTC on Aztec (build order step 7e). The
//               run's account on Aztec claims the unit, burns it, and cancels the burn's request on
//               Ethereum with its cancel key, then claims the refund and burns the unit again.
//               Operator 0 pays that withdrawal, W_E, from the private queue, and is repaid by the
//               quick payout. It runs last, since a waiting private request holds back every public
//               request at its fee or lower. With the user's tools (RoundsKit.tools), the
//               depositor command makes the deposit and claims its unit, and the withdrawal
//               command burns the unit for W_E, brings the burn to the desk and checks the
//               payment; the run still makes and cancels the first burn itself.
//
// A run can also make the private round alone (RoundsKit.privateOnly), with its three operators
// alone, each keeping the one circuit its request takes, and none of the faults. Or it can make the
// rounds whose answers post proof transactions alone, honest and alarm-late (RoundsKit.proofOnly), as
// step 7f does on testnet4: their four operators keep the circuits those rounds take, operator 3 its
// bad copies the checker leaves alone, and the operators whose commits fail are left out. Or it can
// make SHORT_ROUND alone (RoundsKit.short), the least that takes a deposit from its request to the
// payout that repays its operator.
//
// Each request has three operators, drawn from the operator credit of the credit window before its
// epoch. The operators' plans keep every operator but the round's three from mining operator places,
// and the run queues a round's requests in an epoch that can draw those three alone, so every request
// draws all three. Each hands out its kept circuits in order, so the circuit behind every claim of
// every round is known once the copies are drawn.
//
// The withdrawals pay the depositor's own address, so a round's coins come back to the
// depositor's wallet. Before each round the run pays out, in one transaction, a coin for each of
// the round's deposits and the coins the round's parties lack. It spends the depositor's coins and
// those of the operators no later round sends from, such as a payout that repaid an operator.
//
// What a challenged claim is answered with follows the deployment's judge. Where it checks SP1's
// proofs, as on a public testnet, its key is the reduced proof program's, and the run has that
// program's settings (RoundsKit.withdrawalProof): the honest claim's answer is a proof of its paid
// withdrawal, which a GPU makes from the input the run gathers once the payment is deep enough.
// It is the one proof the rounds take. The two answers made with a proof for another circuit
// reveal it too, each through a circuit it was not made for. STUB: with the stand-in judge, as on a
// local chain, the operators make their proofs themselves. With SP1's judge the run lists the
// prover's jobs in proof-jobs.json in its folder, with every proof a client asked for, such as the
// checker's proof of a rebuild.
//
// A run can be stopped and started again. Its folder keeps where each round is, its requests,
// deposits and withdrawals, every event the processes reported and each client's state, so a run
// started again neither queues a request nor asks for a withdrawal twice.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { decodeEventLog, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { CeremonyClient } from './ceremonyClient.ts';
import type { ChallengerPlan } from './challenger.ts';
import { reason, replaceFileSync } from './clients/common.ts';
import { DepositorClient, type DepositResult } from './clients/depositorClient.ts';
import { Depositor } from './depositor.ts';
import { loadArtifact, sendCall, type Evm } from './evm.ts';
import type { AztecBurn, AztecSide } from './aztecSide.ts';
import { judgeOf, type Judge } from './judge.ts';
import { signerKeyFile } from './keyStore.ts';
import { challengerBitcoinKey, depositorBitcoinKey, operatorBitcoinKey, ROLES, type Deployment } from './network.ts';
import type { StockFault } from './operatorStock.ts';
import { OperatorWallet, spendCoins } from './operatorWallet.ts';
import { PortalClient } from './portalClient.ts';
import { Processes, type ClientEvent } from './processes.ts';
import { decodeRequest } from './requests.ts';
import type { BitcoinRpc } from './rpc.ts';
import { inputOrder, provenInclusion, txOf, unsigned, type ProvenInclusion } from './stage2Bitcoin.ts';
import { drawableOperators, placesOf, readStage2Contracts, rosterOf, type OpenedBatch, type Place, type Stage2Contracts } from './stage2Chain.ts';
import {
  buildRefusal,
  checkWithdrawalProgram,
  gatherWithdrawalProof,
  PAYMENT_CONFIRMATIONS,
  programBuildFor,
  runWithdrawalProgram,
  stubFinalityAddress,
  type Vouch,
} from './withdrawalProof.ts';
import type { CircuitProgram } from './circuitProgram.ts';
import type { OperatorPlan, OtherCircuit } from './stage2OperatorClient.ts';

/** ChallengePortal.DepositStatus. */
const DEPOSIT = { spent: 2, stolen: 3 } as const;
/** CircuitCheck.Status. */
const COMMIT_NONE = 0;
const COMMIT_CLEARED = 2;
const COMMIT_VOID = 3;
const COMMIT_FAILED = 4;
/** WithdrawalDesk.Status. */
const WITHDRAWAL_OPEN = 1;
const WITHDRAWAL_PAID = 2;
/**
 * The number of each operator's first commit. Commit numbers count up from one. An operator with a
 * fault makes no other, as a failed commit is not replaced; the others' cleared commit is found on
 * chain (#standingCommit).
 */
const FIRST_COMMIT = 1n;
/** Each operator's epoch bond, in shares. */
const BOND_SHARES = 8n;
/** Signer clients. Each is one miner address. */
export const MINERS = 3;
/** What a withdrawal leaves its operator, in satoshis. */
const WITHDRAWAL_FEE_SATS = 10_000n;
/**
 * How long the run waits for an operator to bring a burn to the desk, once its message can be taken
 * from Aztec's outbox, before it brings the burn itself. An operator reads zBTC's logs about once a
 * minute (src/burnBringer.ts).
 */
const OPERATOR_BRING_MS = 10 * 60_000;
/** More than a proof transaction's size, in vbytes. It reveals the proof bit by bit, and is the largest transaction an operator sends. */
const PROOF_VSIZE = 50_000;

/** A failure that waiting longer cannot mend. */
class RunFailure extends Error {}

/**
 * The transaction that pays out a round's coins: the deposit coins of the requests still to be
 * queued, from output 0 on, then what each party lacks, from the depositor and the idle operators.
 */
type TopUp = { raw: Uint8Array; txid: string; unrequested: DepositCase[]; outputs: number; sats: bigint; swept: string[] };

export type RoundsOperator = {
  /** Copies in its one commit. The draw keeps a third of them. */
  copies: number;
  fault?: StockFault;
  /** Whether the checker leaves its commit alone. */
  unchecked?: boolean;
};

/** The run's operators, by number. Operators 0, 1, 3 and 4 keep a circuit for each request the rounds draw them for. */
export const ROUNDS_OPERATORS: readonly RoundsOperator[] = [
  { copies: 21 },
  { copies: 21 },
  { copies: 3, fault: 'bad-copies' },
  { copies: 6, fault: 'bad-copies', unchecked: true },
  { copies: 15 },
  { copies: 3, fault: 'silent-seeds' },
  { copies: 3, fault: 'false-place' },
];
/** The operators whose commits clear. */
const CLEARING = [0, 1, 3, 4];
/** The operators whose commits fail: a bad copy the checker catches, seeds never posted, and a false place. */
export const FAILING = { caught: 2, silent: 5, falsePlace: 6 } as const;

export type DepositCase = 'honest' | 'grace' | 'alarm' | 'late' | 'lostSeed' | 'rematch' | 'private';
export type WithdrawalKey = 'A' | 'B' | 'C' | 'D' | 'E';

/** The coins a party sends from in a round: payments of withdrawals, the fees of proof transactions, and other fees. */
export type CoinNeeds = { payments?: number; proofFees?: number; fees?: number };

export type RoundSpec = {
  name: 'honest' | 'grace' | 'alarm-late' | 'lost-seed' | 'late' | 'private' | 'proven' | 'short';
  /** The three operators the round's requests draw: the only ones that mine operator places before it. */
  operators: readonly [number, number, number];
  /** The deposits, by the case each serves, in the order their requests are queued. */
  cases: readonly DepositCase[];
  /** The withdrawals the depositor asks for once the deposits have minted. */
  withdrawals: readonly WithdrawalKey[];
  /** The claims whose challenge is answered with a proof: the operator's own, of its paid withdrawal, or that same proof where it was made for another circuit than the one the place holds. */
  proofs: readonly { case: DepositCase; operator: number; answer: 'own-proof' | 'other-proof' }[];
  /** What each operator of the round sends from, by its number, and how many coins the challenger sends from. */
  coins: { operators: Readonly<Record<number, CoinNeeds>>; challenger: number };
};

export const ROUNDS: readonly RoundSpec[] = [
  {
    name: 'honest',
    operators: [0, 1, 4],
    cases: ['honest'],
    withdrawals: ['A'],
    proofs: [
      { case: 'honest', operator: 0, answer: 'own-proof' },
      { case: 'honest', operator: 1, answer: 'other-proof' },
    ],
    coins: { operators: { 0: { payments: 1, proofFees: 1, fees: 2 }, 1: { proofFees: 1, fees: 2 } }, challenger: 4 },
  },
  {
    name: 'grace',
    operators: [0, 1, 4],
    cases: ['grace'],
    withdrawals: ['B'],
    proofs: [],
    coins: { operators: { 4: { payments: 1, fees: 2 }, 1: { fees: 2 } }, challenger: 3 },
  },
  {
    name: 'alarm-late',
    operators: [0, 1, 3],
    cases: ['alarm', 'late'],
    withdrawals: [],
    proofs: [{ case: 'alarm', operator: 3, answer: 'other-proof' }],
    coins: { operators: { 3: { proofFees: 1, fees: 2 }, 1: { fees: 2 } }, challenger: 3 },
  },
  {
    name: 'lost-seed',
    operators: [0, 1, 4],
    cases: ['lostSeed', 'rematch'],
    withdrawals: ['C', 'D'],
    proofs: [],
    coins: { operators: { 0: { payments: 1, fees: 2 }, 4: { payments: 1, fees: 2 }, 1: { fees: 2 } }, challenger: 3 },
  },
];

/**
 * The honest claim alone, answered with a real proof of the reduced proof program (SPEC.md section
 * 12, stage 2 build order step 7i), for a run with the program's settings
 * (RoundsKit.withdrawalProof). Operator 0 serves W_A, claims as soon as its payment is mined and is
 * challenged. The run proves the payment as another party would and, once the payment is eight blocks
 * deep on the header source, gathers the program's input, whose proof a GPU makes. Operator 0
 * answers its challenge with that proof, and the slow payout repays it. No other operator claims:
 * the honest round adds the false claim that is answered with this proof.
 */
export const PROVEN_ROUND: RoundSpec = {
  name: 'proven',
  operators: [0, 1, 4],
  cases: ['honest'],
  withdrawals: ['A'],
  proofs: [],
  coins: { operators: { 0: { payments: 1, proofFees: 1, fees: 2 } }, challenger: 2 },
};

/**
 * The late case of alarm-late on its own, for a run that sets aside the rounds whose answers post
 * proof transactions: it posts none. Its operators are alarm-late's, whose commits keep the
 * circuits that round would have taken. The challenger sends nothing on Bitcoin in it: it leaves the
 * claim alone and proves the payout on L1 as a theft.
 */
export const LATE_ROUND: RoundSpec = {
  name: 'late',
  operators: [0, 1, 3],
  cases: ['late'],
  withdrawals: [],
  proofs: [],
  coins: { operators: { 1: { fees: 2 } }, challenger: 0 },
};

/**
 * The private token's round, for a run with an Aztec side (RoundsKit.aztec). Its withdrawal, W_E, is
 * a burn of zBTC, which the run brings to the desk itself, so it is not among `withdrawals`.
 */
export const PRIVATE_ROUND: RoundSpec = {
  name: 'private',
  operators: [0, 1, 4],
  cases: ['private'],
  withdrawals: [],
  proofs: [],
  coins: { operators: { 0: { payments: 1, fees: 2 } }, challenger: 0 },
};

/**
 * One deposit, one withdrawal and one payout, for a run that shows the bridge's whole path in the least
 * time (RoundsKit.short). Operator 0 pays W_A, proves the payment itself, claims the deposit, and is
 * repaid by the quick payout. The claim has a paid withdrawal behind it, so nobody challenges it, and
 * the round takes no proof and no GPU on any network.
 */
export const SHORT_ROUND: RoundSpec = {
  name: 'short',
  operators: [0, 1, 4],
  cases: ['honest'],
  withdrawals: ['A'],
  proofs: [],
  coins: { operators: { 0: { payments: 1, fees: 2 } }, challenger: 0 },
};

/** The roles of the user's depositor and withdrawal commands in a run with the user's tools (RoundsKit.tools). */
export const TOOL_DEPOSITOR = 'depositor-private';
export const TOOL_WITHDRAWER = 'withdrawer-private';
/** The name zBTC's client keeps the burn of W_E under, when the withdrawal command makes it. */
const TOOL_BURN = 'private-pay';

/** Whether a round's answers post proof transactions: the round lists such answers, or it is PROVEN_ROUND, which lists none. */
const postsProofs = (spec: RoundSpec): boolean => spec.proofs.length > 0 || spec.name === PROVEN_ROUND.name;

/**
 * The rounds a run goes through: ROUNDS, LATE_ROUND after them when it sets the proof rounds aside
 * (RoundsKit.proofRounds), and PRIVATE_ROUND last when it has an Aztec side.
 */
export function roundsOf(proofRounds: boolean, privateToken = false): readonly RoundSpec[] {
  const rounds = proofRounds ? ROUNDS : [...ROUNDS, LATE_ROUND];
  return privateToken ? [...rounds, PRIVATE_ROUND] : rounds;
}

/**
 * What a run is made of: its rounds, the operators it starts, by number, the operators whose commits
 * must clear before its first round, and those whose commits must fail.
 */
export type RunShape = {
  rounds: readonly RoundSpec[];
  operators: ReadonlyMap<number, RoundsOperator>;
  clearing: readonly number[];
  failing: Readonly<Record<string, number>>;
};

/**
 * The shape of a run: every round of roundsOf with every operator, or, with `privateOnly`, the private
 * round alone with its three operators, each committing three copies so the draw keeps the one
 * circuit its request takes. With `withoutCaught` the whole run leaves out the operator whose bad
 * copy the checker catches, and that fault with it: under SP1's judge its mismatch is proven only
 * by a proof made on a GPU. With `short` it is SHORT_ROUND alone, with `proven` PROVEN_ROUND alone,
 * and with `proofOnly` the two rounds whose answers post proof transactions.
 */
export function shapeOf(proofRounds: boolean, privateToken: boolean, privateOnly: boolean, proofOnly = false, proven = false, withoutCaught = false, short = false): RunShape {
  if (short) return shapeFor([SHORT_ROUND]);
  if (proven) return shapeFor([PROVEN_ROUND]);
  if (proofOnly) return shapeFor(ROUNDS.filter((spec) => spec.proofs.length > 0));
  if (privateOnly) {
    return {
      rounds: [PRIVATE_ROUND],
      operators: new Map(PRIVATE_ROUND.operators.map((op) => [op, { copies: 3 }])),
      clearing: PRIVATE_ROUND.operators,
      failing: {},
    };
  }
  const operators = new Map(ROUNDS_OPERATORS.map((o, i) => [i, o]));
  const rounds = roundsOf(proofRounds, privateToken);
  if (!withoutCaught) return { rounds, operators, clearing: CLEARING, failing: FAILING };
  const { caught, ...failing } = FAILING;
  operators.delete(caught);
  return { rounds, operators, clearing: CLEARING, failing };
}

/** The draw keeps a third of each commit's copies. */
const COPIES_PER_KEPT = 3;

/**
 * The shape of a run of `rounds` alone: each of their operators commits three copies for each request
 * those rounds draw it for, so it keeps one circuit for each, and keeps its fault. No commit fails.
 */
function shapeFor(rounds: readonly RoundSpec[]): RunShape {
  const requests = new Map<number, number>();
  for (const spec of rounds) for (const op of spec.operators) requests.set(op, (requests.get(op) ?? 0) + spec.cases.length);
  const operators = new Map([...requests].map(([op, n]) => [op, { ...ROUNDS_OPERATORS[op]!, copies: n * COPIES_PER_KEPT }]));
  return { rounds, operators, clearing: [...requests.keys()].sort((a, b) => a - b), failing: {} };
}

export type CoinSizes = { payment: bigint; proofFee: bigint; fee: bigint; challenger: bigint };

/** The size of each kind of coin the run pays out, in satoshis. */
export function coinSizes(depositUnitSats: bigint, challengeBurnSats: bigint, feeRate: number): CoinSizes {
  return {
    // A payment sends the deposit unit less the withdrawal's fee, so a coin of one deposit unit
    // leaves that fee for the payment's own and its raises as the reservation's deadline nears. A
    // payout pays its operator more than the deposit unit, so an operator repaid for one
    // withdrawal pays the next from that coin.
    payment: depositUnitSats,
    proofFee: BigInt(Math.ceil(PROOF_VSIZE * feeRate)) + 10_000n,
    // A claim's fee and a payout's are paid by a child of a few hundred vbytes.
    fee: 10_000n,
    // A challenge burns a set amount; a cancel, a timeout or a proof of theft pays its fee alone.
    challenger: challengeBurnSats + 15_000n,
  };
}

/** The coins a party sends from in a round, largest first. */
export function coinsWanted(needs: CoinNeeds, sizes: CoinSizes): bigint[] {
  return [
    ...Array<bigint>(needs.payments ?? 0).fill(sizes.payment),
    ...Array<bigint>(needs.proofFees ?? 0).fill(sizes.proofFee),
    ...Array<bigint>(needs.fees ?? 0).fill(sizes.fee),
  ];
}

/**
 * The coins still to pay out to a party that holds coins of `held` sizes and sends from coins of
 * `wanted` sizes. Each wanted coin, largest first, takes the smallest held coin that covers it.
 */
export function coinsLacking(held: readonly bigint[], wanted: readonly bigint[]): bigint[] {
  const pool = [...held].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lacking: bigint[] = [];
  for (const want of [...wanted].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))) {
    const i = pool.findIndex((c) => c >= want);
    if (i < 0) lacking.push(want);
    else pool.splice(i, 1);
  }
  return lacking;
}

/** The positions a commit's kept bitmap sets, ascending. The first word holds positions 0 to 255. */
export function keptPositions(kept: readonly [bigint, bigint]): number[] {
  const positions: number[] = [];
  kept.forEach((word, w) => {
    for (let bit = 0; bit < 256; bit++) if ((word >> BigInt(bit)) & 1n) positions.push(w * 256 + bit);
  });
  return positions;
}

/** What a run takes from the networks it runs on. A dry run on a local chain and a testnet run differ in this alone. */
export type RoundsKit = {
  evm: Evm;
  bitcoin: BitcoinRpc;
  network: BTC_NETWORK;
  deployment: Deployment;
  /** The run's folder: its state, the events, the plans, each client's folder and the SP1 proofs. */
  folder: string;
  /** Settings every process gets besides those of this process's environment: the deployment record and how often to look. */
  env: Record<string, string>;
  /** The fee rate of every transaction the clients and the run send, in sat/vB. */
  feeRate: number;
  /** The deposit transaction's fee, in satoshis. */
  depositFeeSats: bigint;
  /** The least time, in seconds, left before mining for an epoch closes for the run to queue a round's requests in it. A third of the least time mining stays open is enough where that is shorter. */
  queueMarginSec: bigint;
  /**
   * Whether the rounds whose answers post proof transactions run. A proof transaction pays no fee
   * and is version 2, and Bitcoin Core takes such a parent with the child that pays for it only
   * from release 31.0 (SPEC.md section 12, stage 2's build order step 7). Where the miners run an
   * earlier release a proof never confirms, so the run sets those rounds aside, one it had started
   * included, and leaves their deposits as they stand. It then runs LATE_ROUND after the others.
   */
  proofRounds: boolean;
  /** The port the relay listens on. Zero lets it pick one. */
  relayPort: number;
  /** When set, a process that exits starts again this many milliseconds later, as a run of many hours needs. Otherwise any exit fails the run. */
  restartMs?: number;
  pollMs: number;
  /** How long this start of the run may take, in milliseconds. */
  timeoutMs: number;
  /** Starts what the run needs to reach Celestia, and gives the settings of the processes that reach it, and the Blobstream relayer's own. */
  celestia(processes: Processes): Promise<{ env: Record<string, string>; relayer: Record<string, string> }>;
  /** Called with each event, of the processes or of the run itself, as the run keeps it. */
  onEvent?: (event: ClientEvent) => void;
  /** zBTC on Aztec, for the private round. A run without it leaves that round out. */
  aztec?: AztecSide;
  /** Makes the private round alone, with its three operators (shapeOf). Needs `aztec`. */
  privateOnly?: boolean;
  /**
   * The user's own tools for the private round. With it, the round's deposit and its paid
   * withdrawal go through the depositor and withdrawal commands (`client:deposit` and
   * `client:withdraw`), each a process of its own and private by default, as a user runs them, in
   * place of the run's own calls. `zbtcClient` is the command they reach zBTC's client with, and
   * `env` is added to their settings. The run still makes the burn it cancels itself.
   */
  tools?: { zbtcClient: string; env?: Record<string, string> };
  /**
   * How the operators reach zBTC's client, to read zBTC's public logs and bring burns to the desk: the
   * command, and settings added to theirs. Without it, an operator brings burns only when its own
   * settings name zBTC's client (AZAD_ZBTC_CLIENT), as on a public testnet, where every process gets
   * the run's settings.
   */
  operatorZbtc?: { zbtcClient: string; env?: Record<string, string> };
  /** Makes the rounds whose answers post proof transactions alone, honest and alarm-late, with their operators (shapeOf). */
  proofOnly?: boolean;
  /** Makes SHORT_ROUND alone, with its three operators (shapeOf). */
  short?: boolean;
  /**
   * Leaves the operator whose bad copy the checker catches out of a run of every round, and its fault
   * with it (shapeOf), for a run where nobody makes the checker's proof on a GPU.
   */
  withoutCaught?: boolean;
  /**
   * The reduced proof program's settings, for a deployment whose judge takes that program's key. With
   * them the honest claim, of the honest round or of PROVEN_ROUND, is answered with a proof of its
   * paid withdrawal, which the run has made from the input it gathers. `vouch` signs the state root the
   * program reads (STUB: the finality key the program names), `deployer` created the contracts, and
   * `program`, when given, runs the gathered input in SP1's executor before its proof is asked for.
   */
  withdrawalProof?: {
    vouch: Vouch;
    deployer: Address;
    program?: CircuitProgram;
  };
  /** Makes PROVEN_ROUND alone, with its three operators (shapeOf). Needs `withdrawalProof`. */
  provenOnly?: boolean;
  /** Whether each signer client keeps its signing keys in a file of its own in the run's folder (AZAD_KEY_FILE), so one that is restarted signs on for the places it mined. */
  keepSignerKeys?: boolean;
};

type RoundState = {
  startedAt?: string;
  /** The transaction that pays out the round's coins, kept before it is sent. */
  topUp?: { txid: string; raw: string };
  /** The coin each deposit's request names, as `txid:vout`. */
  coins: Partial<Record<DepositCase, string>>;
  /** The epoch the requests were queued in. */
  epoch?: string;
  /** Each deposit's request, by its queue ID. Its batch gives it the ID the portal knows it by. */
  requests: Partial<Record<DepositCase, string>>;
  /** The operator at each of a deposit's places, by number. */
  drawn: Partial<Record<DepositCase, number[]>>;
  /** Each deposit's transaction, as Bitcoin Core shows its ID. */
  deposits: Partial<Record<DepositCase, string>>;
  /** The desk's count of withdrawals before the round's were asked for. */
  withdrawalsFrom?: string;
  withdrawals: Partial<Record<WithdrawalKey, string>>;
  /** Whether the round's cases are in the plans: the deposits had minted and the challenger had checked them. */
  planned?: boolean;
  /** Whether operator 4 has W_D in its plan, which it gets once operator 0's reservation of it runs out. */
  handedOver?: boolean;
  /** Whether operator 1 has its false claim on the lost-seed deposit in its plan, which it gets once operator 4's reservation of W_D names that deposit. */
  falseClaim?: boolean;
  /** The file in the proofs folder that holds the reduced proof program's input for W_A, once gathered. */
  withdrawalInput?: string;
  /** Operator 0's circuit at the round's honest deposit, which the proof of its paid withdrawal is made for. */
  honestCircuit?: OtherCircuit;
  /** The private round's steps on Aztec and at the desk, as each is done. */
  private?: {
    claimed?: boolean;
    cancelRequest?: string;
    cancelled?: boolean;
    refundClaimed?: boolean;
    /** The refund hash of the burn that becomes W_E, which operator 0's plan names for it to bring and reserve. */
    payRefundHash?: string;
  };
  settledAt?: string;
};

export type RoundsState = { startedAt: string; stocksAt?: string; rounds: RoundState[]; doneAt?: string };

/**
 * A job of the SP1 prover the run waits on, as proof-jobs.json in the run's folder lists it: what
 * the proof is for, the prover's job, and where its file goes.
 */
export type ProofJob = { for: string[]; job: string[]; file: string };

export type RoundsReport = {
  contracts: Stage2Contracts;
  judge: Judge['kind'];
  /** The processes of this start of the run, by role. */
  processes: string[];
  /** Each operator's Ethereum account and its position in the register, by its number. */
  accounts: Address[];
  positions: number[];
  /** Each deposit, as Bitcoin Core shows its ID, with its request and the operator at each of its places, by number. */
  deposits: Record<DepositCase, { txid: string; requestId: bigint; operators: number[] }>;
  /** The withdrawals' numbers at the desk. */
  withdrawals: Record<WithdrawalKey, bigint>;
  /** When the stocks cleared and each round started and settled. */
  state: RoundsState;
  /** Every event the processes reported, in every start of the run, and the run's own. */
  events: ClientEvent[];
};

/**
 * Runs the rounds, or goes on with them from where the run's folder says they stand. Aborting
 * `signal` stops the run and every process it started, as a stop by hand does, and the run can be
 * started again. It resolves or fails once every process has exited.
 */
export async function runRounds(kit: RoundsKit, log: (line: string) => void, signal?: AbortSignal): Promise<RoundsReport> {
  signal?.throwIfAborted();
  const run = await RoundsRun.open(kit, log);
  const stop = (): void => void run.stop();
  signal?.addEventListener('abort', stop);
  try {
    return await run.run();
  } finally {
    signal?.removeEventListener('abort', stop);
    await run.stop();
  }
}

/**
 * Why the honest claim's answer could not be proven on a deployment, or undefined where it can. With SP1's
 * judge, the reduced proof program's build that its answer is proven with is the one the deployment and
 * the run take: the build for the deployment's deposit unit (programBuildFor), whose pinned key is the
 * judge's claim key, and which takes Ethereum's state roots from the STUB finality key the run vouches
 * with. And the program the run checks its input in, where `proving` names one, takes the same key's
 * word and is built for the same unit (checkWithdrawalProgram): another build refuses every input the
 * run gathers. With the stand-in judge (STUB) the round's answer takes no proof the judge checks.
 */
export async function provenRefusal(evm: Evm, contracts: Stage2Contracts, judge: Judge, proving: RoundsKit['withdrawalProof']): Promise<string | undefined> {
  if (judge.kind !== 'sp1') return undefined;
  const depositUnitSats = (await evm.publicClient.readContract({ address: contracts.challengeSet, abi: loadArtifact('ChallengeSet').abi, functionName: 'DEPOSIT_UNIT' })) as bigint;
  const refused = buildRefusal(programBuildFor(depositUnitSats), { claimKey: `0x${bytesToHex(judge.claimKey)}`, finality: stubFinalityAddress(), depositUnitSats });
  if (refused) return refused;
  return proving?.program ? checkWithdrawalProgram(proving.program, proving.vouch, depositUnitSats) : undefined;
}

/** Where a run stands, from its folder, without starting it. */
export function readRoundsState(folder: string): RoundsState | undefined {
  const path = join(folder, 'rounds.json');
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as RoundsState) : undefined;
}

const bigints = (_: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v);

class RoundsRun {
  readonly #kit: RoundsKit;
  /** The rounds this run goes through, in order, and the operators it starts (shapeOf). */
  readonly #rounds: readonly RoundSpec[];
  readonly #shape: RunShape;
  readonly #log: (line: string) => void;
  readonly #contracts: Stage2Contracts;
  readonly #judge: Judge;
  readonly #ceremony: CeremonyClient;
  readonly #owner: Depositor;
  /** The depositor's wallet as coins that each sign with their own key, so a top-up can spend them with operators' coins. */
  readonly #wallet: OperatorWallet;
  readonly #depositorAccount: HDAccount;
  readonly #depositor: DepositorClient;
  readonly #accounts: HDAccount[];
  readonly #processes: Processes;
  readonly #state: RoundsState;
  /** Events of earlier starts of the run. */
  readonly #past: ClientEvent[];
  /** Events of the parties that run in this process: the depositor and the run itself. */
  readonly #own: ClientEvent[] = [];
  readonly #minting = new Map<DepositCase, Promise<DepositResult>>();
  /** The exits of the user's tools this start of the run started (RoundsKit.tools), by role. */
  readonly #tools = new Map<string, Promise<number>>();
  readonly #stopped = new AbortController();
  readonly #timeout: Promise<never>;
  #positions?: number[];
  /** Each operator's cleared commit, by operator (#standingCommit). */
  readonly #standing = new Map<number, bigint>();
  #jobs = '';

  private constructor(kit: RoundsKit, log: (line: string) => void, contracts: Stage2Contracts, judge: Judge, ceremony: CeremonyClient, portal: PortalClient) {
    this.#kit = kit;
    if (kit.privateOnly && !kit.aztec) throw new Error('A run of the private round alone needs an Aztec side');
    if (kit.provenOnly && !kit.withdrawalProof) throw new Error("A run of the proven round alone needs the reduced proof program's settings");
    if ((kit.proofOnly || kit.provenOnly) && !kit.proofRounds) throw new Error("A run of the proof rounds alone needs a network whose miners take proof transactions");
    this.#shape = shapeOf(
      kit.proofRounds,
      kit.aztec !== undefined,
      kit.privateOnly === true,
      kit.proofOnly === true,
      kit.provenOnly === true,
      kit.withoutCaught === true,
      kit.short === true,
    );
    this.#rounds = this.#shape.rounds;
    this.#log = log;
    this.#contracts = contracts;
    this.#judge = judge;
    this.#ceremony = ceremony;
    const key = depositorBitcoinKey(kit.evm);
    this.#owner = new Depositor(key);
    this.#wallet = new OperatorWallet(key, kit.network);
    this.#depositorAccount = kit.evm.account(ROLES.depositor);
    this.#depositor = new DepositorClient({
      ceremony,
      portal,
      bitcoin: kit.bitcoin,
      network: kit.network,
      depositor: this.#owner,
      account: this.#depositorAccount,
      depositFeeSats: kit.depositFeeSats,
      pollMs: kit.pollMs,
      log: (event, details = {}) => this.#depositorEvent(event, details),
    });
    this.#accounts = ROUNDS_OPERATORS.map((_, i) => kit.evm.account(ROLES.firstOperator + i));
    const events = this.#path('events.jsonl');
    this.#past = existsSync(events)
      ? readFileSync(events, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as ClientEvent)
      : [];
    this.#processes = new Processes(log, (event) => this.#keep(event));
    this.#state = readRoundsState(kit.folder) ?? { startedAt: new Date().toISOString(), rounds: [] };
    this.#timeout = sleep(kit.timeoutMs, undefined, { signal: this.#stopped.signal }).then(() => {
      throw new Error(`This start of the run took longer than ${Math.round(kit.timeoutMs / 60_000)} minutes`);
    });
    this.#timeout.catch(() => {});
  }

  static async open(kit: RoundsKit, log: (line: string) => void): Promise<RoundsRun> {
    mkdirSync(kit.folder, { recursive: true });
    const contracts = await readStage2Contracts(kit.evm, kit.deployment.portal);
    const judge = await judgeOf(kit.evm, contracts.circuitCheck);
    // The run's depositor keeps the blob of each batch it mints from, as the depositor command does.
    const ceremony = await CeremonyClient.attach({ ...kit.evm, blobFolder: kit.evm.blobFolder ?? join(kit.folder, 'depositor', 'blobs') }, kit.deployment.ceremony);
    const portal = await PortalClient.attach(kit.evm, kit.deployment.portal);
    return new RoundsRun(kit, log, contracts, judge, ceremony, portal);
  }

  async run(): Promise<RoundsReport> {
    this.#save();
    this.#note('run-started', { judge: this.#judge.kind, folder: this.#kit.folder });
    for (const role of ['checker', 'challenger', ...[...this.#shape.operators.keys()].map((i) => `operator-${i}`)]) mkdirSync(this.#path(role), { recursive: true });
    mkdirSync(this.#proofs(), { recursive: true });
    // The plans of the first round still to run, so no process starts with a plan of an earlier round.
    const next = this.#rounds.findIndex((_, r) => !this.#state.rounds[r]?.settledAt && !this.#setAside(r));
    // Checked before any process starts and anything is sent: a run whose proofs would answer no challenge
    // stops now, not once its commits have cleared and its deposit is on Bitcoin.
    if (this.#rounds.some((spec, r) => postsProofs(spec) && !this.#state.rounds[r]?.settledAt && !this.#setAside(r))) {
      if (this.#judge.kind === 'sp1' && !this.#kit.withdrawalProof) {
        throw new RunFailure("Where the judge checks SP1's proofs, the rounds whose answers post proofs need the reduced proof program's settings (RoundsKit.withdrawalProof)");
      }
      const refused = await provenRefusal(this.#kit.evm, this.#contracts, this.#judge, this.#kit.withdrawalProof);
      if (refused) throw new RunFailure(refused);
    }
    // A round still to run means the run is not done, even when an earlier start ran all it had.
    if (next >= 0) delete this.#state.doneAt;
    this.#writePlans(next >= 0 ? next : this.#rounds.length - 1);
    // That round's coins, unless they are paid out already, are checked before any process starts:
    // a run that lacks them stops now, not hours later once the commits have cleared.
    if (next >= 0 && !this.#state.rounds[next]?.topUp) await this.#topUp(next);
    await this.#startProcesses();
    void this.#proofJobsLoop();
    await this.#stocks();
    for (let r = 0; r < this.#rounds.length; r++) {
      if (this.#setAside(r)) this.#note('round-set-aside', { round: r + 1, name: this.#rounds[r]!.name });
      else await this.#round(r);
    }
    await this.#faults();
    this.#state.doneAt ??= new Date().toISOString();
    this.#save();
    this.#note('run-done');
    return this.#report();
  }

  /** Stops the run's waits and its processes, and resolves once every process has exited. */
  stop(): Promise<void> {
    this.#stopped.abort();
    return this.#processes.stop();
  }

  // -------------------- Processes --------------------

  async #startProcesses(): Promise<void> {
    const kit = this.#kit;
    const start = (role: string, script: string, env: Record<string, string>): void => {
      if (kit.restartMs === undefined) void this.#processes.start(role, script, env);
      else this.#processes.keep(role, script, env, kit.restartMs);
    };
    start('relay', 'relay', { AZAD_RELAY_PORT: String(kit.relayPort) });
    const relay = await this.#race(this.#processes.event('relay', 'listening', 50));
    const celestia = await kit.celestia(this.#processes);
    const env = { ...kit.env, AZAD_RELAY_URL: String(relay.url), AZAD_FEE_RATE: String(kit.feeRate) };
    for (let miner = 0; miner < MINERS; miner++) {
      const role = `signer-${miner}`;
      if (kit.keepSignerKeys) mkdirSync(this.#path(role), { recursive: true });
      const keyFile: Record<string, string> = kit.keepSignerKeys ? { AZAD_KEY_FILE: signerKeyFile(this.#path(role), miner) } : {};
      start(role, 'signer', { ...env, ...keyFile, AZAD_MINER: String(miner) });
    }
    // The helper keeps the blob of each batch it checks, and sends from a second account while its own
    // holds the committee's word.
    start('helper', 'helper', { ...env, AZAD_BLOB_FOLDER: this.#path('helper', 'blobs'), AZAD_HELPER_SECOND_ACCOUNT: String(ROLES.helperSecond) });
    start('header-relayer', 'header-relayer', env);
    start('blobstream-relayer', 'blobstream-relayer', { ...env, ...celestia.env, ...celestia.relayer });
    const unchecked = [...this.#shape.operators].flatMap(([i, o]) => (o.unchecked ? [this.#accounts[i]!.address] : []));
    start('checker', 'checker', { ...env, AZAD_STATE_DIR: this.#path('checker'), AZAD_CHECKER_IGNORE: unchecked.join(','), AZAD_SP1_PROOFS: this.#proofs() });
    start('challenger', 'challenger', { ...env, ...celestia.env, AZAD_STATE_DIR: this.#path('challenger'), AZAD_CHALLENGER_PLAN: this.#planFile('challenger') });
    this.#shape.operators.forEach((o, i) => {
      start(`operator-${i}`, 'stage2-operator', {
        ...env,
        ...celestia.env,
        AZAD_OPERATOR: String(i),
        AZAD_STATE_DIR: this.#path(`operator-${i}`),
        AZAD_BLOB_FOLDER: this.#path(`operator-${i}`, 'blobs'),
        AZAD_OPERATOR_COPIES: String(o.copies),
        AZAD_OPERATOR_COMMITS: '1',
        AZAD_OPERATOR_FAULT: o.fault ?? '',
        AZAD_BOND_SHARES: String(BOND_SHARES),
        AZAD_OPERATOR_PLAN: this.#planFile(`operator-${i}`),
        AZAD_SP1_PROOFS: this.#proofs(),
        ...(kit.operatorZbtc ? { AZAD_ZBTC_CLIENT: kit.operatorZbtc.zbtcClient, ...kit.operatorZbtc.env } : {}),
      });
    });
  }

  // -------------------- The stocks --------------------

  async #stocks(): Promise<void> {
    if (this.#state.stocksAt) return;
    await this.#until(`the commits of operators ${this.#shape.clearing.join(', ')} to clear`, async () => {
      for (const i of this.#shape.clearing) {
        const number = await this.#standingCommit(i);
        if (number === undefined) return false;
        const commit = (await this.#read(this.#contracts.circuitCheck, 'CircuitCheck', 'commitOf', [this.#accounts[i]!.address, number])) as { status: number };
        if (Number(commit.status) !== COMMIT_CLEARED) return false;
      }
      return true;
    });
    this.#state.stocksAt = new Date().toISOString();
    this.#save();
    this.#note('stocks-cleared');
  }

  /**
   * Waits for the commits of the operators with faults to fail, as each fault makes them. A commit
   * that clears instead fails the run: with SP1's judge, the checker's proof of operator 2's bad
   * copy can come too late.
   */
  async #faults(): Promise<void> {
    const failing = this.#shape.failing;
    if (Object.keys(failing).length === 0) return;
    await this.#until(`the commits of operators ${Object.values(failing).join(', ')} to fail`, async () => {
      let failed = 0;
      for (const [fault, i] of Object.entries(failing)) {
        const commit = (await this.#read(this.#contracts.circuitCheck, 'CircuitCheck', 'commitOf', [this.#accounts[i]!.address, FIRST_COMMIT])) as { status: number };
        const status = Number(commit.status);
        if (status === COMMIT_FAILED) failed++;
        else if (status === COMMIT_CLEARED || status === COMMIT_VOID) throw new RunFailure(`Operator ${i}'s commit, the ${fault} fault, ended ${status === COMMIT_CLEARED ? 'cleared' : 'void'}`);
      }
      return failed === Object.keys(failing).length;
    });
  }

  // -------------------- A round --------------------

  /** Whether the run sets round `r` aside: it has not settled, and its answers post proof transactions that the miners do not take (RoundsKit.proofRounds). */
  #setAside(r: number): boolean {
    return !this.#kit.proofRounds && postsProofs(this.#rounds[r]!) && !this.#state.rounds[r]?.settledAt;
  }

  async #round(r: number): Promise<void> {
    const spec = this.#rounds[r]!;
    const rs = this.#roundState(r);
    if (rs.settledAt) return;
    if (!rs.startedAt) {
      rs.startedAt = new Date().toISOString();
      this.#save();
      this.#note('round-started', { round: r + 1, name: spec.name, operators: spec.operators });
    }
    this.#writePlans(r);
    await this.#coins(r);
    await this.#queue(r);
    await this.#drawn(r);
    await this.#minted(r);
    if (spec.name === 'private') await this.#privateWithdrawal(r);
    else await this.#withdrawals(r);
    // The challenger follows no claim while it checks a new deposit's circuits.
    await this.#until(`the challenger's check of round ${r + 1}'s deposits`, () =>
      spec.cases.every((c) => this.#has('challenger', 'deposit-watched', (e) => e.deposit === rs.deposits[c])),
    );
    if (!rs.planned) {
      rs.planned = true;
      this.#save();
      this.#writePlans(r);
      this.#note('round-planned', { round: r + 1, deposits: rs.deposits, withdrawals: rs.withdrawals });
    }
    await Promise.all([this.#side(r), this.#until(`round ${r + 1}, ${spec.name}, to settle`, () => this.#settled(r))]);
    rs.settledAt = new Date().toISOString();
    this.#save();
    this.#note('round-settled', { round: r + 1, name: spec.name });
  }

  /**
   * Pays out the round's coins in the transaction `#topUp` makes. The transaction is kept in the
   * state before it is sent, and sent again if the node drops it.
   */
  async #coins(r: number): Promise<void> {
    const rs = this.#roundState(r);
    const { bitcoin } = this.#kit;
    if (!rs.topUp) {
      // The wallets' coins are scanned while the clients run, so a scan can find the node busy
      // with one of theirs and is tried again. Coins that cannot pay for the round end the run.
      let made: TopUp | undefined;
      await this.#until(`round ${r + 1}'s coins to be worked out`, async () => {
        made = await this.#topUp(r);
        return true;
      });
      const { raw, txid, unrequested, outputs, sats, swept } = made!;
      const raw16 = bytesToHex(raw);
      const [check] = await bitcoin.call<{ allowed: boolean; 'reject-reason'?: string }[]>('testmempoolaccept', [[raw16]]);
      if (!check?.allowed) throw new Error(`The node refuses round ${r + 1}'s coins: ${check?.['reject-reason'] ?? 'no reason given'}`);
      rs.topUp = { txid, raw: raw16 };
      unrequested.forEach((c, vout) => (rs.coins[c] = `${txid}:${vout}`));
      this.#save();
      await bitcoin.call('sendrawtransaction', [raw16]);
      this.#note('coins-paid-out', { round: r + 1, txid, outputs, sats, from: ['depositor', ...swept] });
    }
    const topUp = rs.topUp;
    await this.#until(`round ${r + 1}'s coins to confirm`, async () => {
      const tx = await txOf(bitcoin, topUp.txid);
      if (!tx) await bitcoin.call('sendrawtransaction', [topUp.raw]);
      return tx?.blockHash !== undefined;
    });
  }

  /**
   * The transaction that pays out the round's coins from the wallets as they stand: a coin of one
   * deposit's cost for each request still to be queued, its outputs from 0 on, and the coins each
   * party of the round lacks. It spends the depositor's coins and the coins of the operators that
   * no round from this one on sends from, leaving out the rounds the run sets aside, such as an
   * operator's payout that repaid it, with the change to the depositor. Throws when those coins
   * cannot pay for it.
   */
  async #topUp(r: number): Promise<TopUp> {
    const spec = this.#rounds[r]!;
    const requested = this.#state.rounds[r]?.requests ?? {};
    const { bitcoin, feeRate } = this.#kit;
    const sizes = coinSizes(
      (await this.#read(this.#contracts.challengeSet, 'ChallengeSet', 'DEPOSIT_UNIT')) as bigint,
      (await this.#read(this.#contracts.challengeSet, 'ChallengeSet', 'CHALLENGE_BURN')) as bigint,
      feeRate,
    );
    const outputs: { script: Uint8Array; amountSats: bigint }[] = [];
    const unrequested = spec.cases.filter((c) => !requested[c]);
    const coinCost = await this.#depositor.coinCost();
    for (let i = 0; i < unrequested.length; i++) outputs.push({ script: this.#wallet.script, amountSats: coinCost });
    const payTo = async (wallet: OperatorWallet, wanted: bigint[]): Promise<void> => {
      const held = (await wallet.coins(bitcoin)).map((c) => c.amountSats);
      for (const amountSats of coinsLacking(held, wanted)) outputs.push({ script: wallet.script, amountSats });
    };
    for (const [op, needs] of Object.entries(spec.coins.operators)) await payTo(this.#operatorWallet(Number(op)), coinsWanted(needs, sizes));
    await payTo(this.#challengerWallet(), Array<bigint>(spec.coins.challenger).fill(sizes.challenger));
    const idle = [...this.#shape.operators.keys()].filter((i) => this.#rounds.every((s, k) => k < r || this.#setAside(k) || s.coins.operators[i] === undefined));
    const coins = [...(await this.#wallet.coins(bitcoin))];
    const swept: string[] = [];
    for (const i of idle) {
      const held = await this.#operatorWallet(i).coins(bitcoin);
      if (held.length > 0) swept.push(`operator-${i}`);
      coins.push(...held);
    }
    // A key-path input and a Taproot output, in vbytes, and the transaction's own bytes.
    const fee = BigInt(Math.ceil((11 + 58 * coins.length + 43 * (outputs.length + 1)) * feeRate));
    const held = coins.reduce((sum, c) => sum + c.amountSats, 0n);
    const wanted = outputs.reduce((sum, o) => sum + o.amountSats, 0n) + fee;
    if (held < wanted) {
      throw new RunFailure(
        `Round ${r + 1} pays out ${wanted} sats, and the depositor's wallet ${this.#wallet.address}${swept.length > 0 ? ` with ${swept.join(', ')}` : ''} holds ${held} sats in confirmed coins. Send the depositor coins, and start the run again once they have confirmed.`,
      );
    }
    const { raw, txid } = spendCoins(coins, outputs, fee, this.#wallet.script);
    return { raw, txid, unrequested, outputs: outputs.length, sats: wanted - fee, swept };
  }

  /** Queues each of the round's requests, one at a time, in an epoch that can draw the round's operators alone. */
  async #queue(r: number): Promise<void> {
    const spec = this.#rounds[r]!;
    const rs = this.#roundState(r);
    await this.#until(`round ${r + 1}'s requests already queued to be looked up`, async () => {
      await this.#findQueued(rs);
      return true;
    });
    if (spec.cases.every((c) => rs.requests[c])) return;
    const { challengeSet } = this.#contracts;
    const selection = this.#ceremony.selection.selection;
    let epoch = 0n;
    const wanted = spec.operators.map((op) => this.#accounts[op]!.address.toLowerCase());
    const requests = BigInt(spec.cases.length);
    // At most a third of the least time mining stays open, so a deployment with short epochs still has
    // time to queue in.
    const third = ((await this.#read(selection, 'Selection', 'MIN_EPOCH_TIME')) as bigint) / 3n;
    const margin = third < this.#kit.queueMarginSec ? third : this.#kit.queueMarginSec;
    await this.#until(`an epoch that can draw operators ${spec.operators.join(', ')} alone, with time left to queue round ${r + 1}'s requests`, async () => {
      const mining = await this.#ceremony.selection.miningEpoch();
      if (mining === 0n) return false;
      const drawable = await drawableOperators(this.#ceremony.selection, challengeSet, mining, requests);
      if (drawable.size !== wanted.length || wanted.some((operator) => drawable.get(operator) !== requests)) return false;
      const cutoff = (await this.#read(selection, 'Selection', 'miningCutoff')) as bigint;
      const now = (await this.#kit.evm.publicClient.getBlock()).timestamp;
      if (cutoff === 0n || cutoff < now + margin) return false;
      epoch = mining;
      return true;
    });
    rs.epoch = String(epoch);
    this.#save();
    this.#note('requests-queuing', { round: r + 1, epoch });
    for (const c of spec.cases) {
      if (rs.requests[c]) continue;
      if (c === 'private' && this.#kit.tools) {
        // The user's depositor command makes the private deposit, through zBTC's client. Its own
        // events say when its request is queued, and its result is the one it reports at the end,
        // once the unit is claimed on Aztec.
        const exit = this.#startTool(TOOL_DEPOSITOR, 'depositor', { AZAD_DEPOSIT_COIN: rs.coins[c]!, AZAD_DEPOSIT_FEE_SATS: String(this.#kit.depositFeeSats) });
        const done = this.#toolEvent(TOOL_DEPOSITOR, 'deposit complete', exit).then((e) => e as unknown as DepositResult);
        done.catch(() => {});
        this.#minting.set(c, done);
        await Promise.race([this.#until(`the request of the ${c} deposit`, () => rs.requests[c] !== undefined), done]);
        continue;
      }
      const [txid, vout] = rs.coins[c]!.split(':');
      // A private deposit's claim hash is made on the Aztec side, which keeps the secret behind it.
      const claimHash = c === 'private' ? await this.#aztec().newClaim('private-deposit') : undefined;
      const deposit = this.#depositor.deposit({ coin: { txid: txid!, vout: Number(vout) }, claimHash, signal: this.#stopped.signal });
      deposit.catch(() => {});
      this.#minting.set(c, deposit);
      // One at a time: each request names its own coin, which a scan of the node finds.
      await Promise.race([this.#until(`the request of the ${c} deposit`, () => rs.requests[c] !== undefined), deposit]);
    }
  }

  /** The ID the request with queue ID `queueId` was given by its batch, or undefined until its batch opens. */
  async #batchIdOf(queueId: bigint): Promise<bigint | undefined> {
    return (await this.#ceremony.requests()).find((q) => q.queueId === queueId)?.id;
  }

  /** Notes the requests of the depositor's that name the round's coins, which an earlier start of the run may have queued without noting. */
  async #findQueued(rs: RoundState): Promise<void> {
    const open = (Object.entries(rs.coins) as [DepositCase, string][]).filter(([c]) => !rs.requests[c]);
    if (open.length === 0) return;
    const ours = (await this.#ceremony.requests()).filter((q) => q.depositor.toLowerCase() === this.#depositorAccount.address.toLowerCase());
    for (const [c, coin] of open) {
      const found = ours.find((q) => decodeRequest(q.data, q.claim).fundingInputs.some((i) => `${i.txid}:${i.vout}` === coin));
      if (found) rs.requests[c] = String(found.queueId);
    }
    this.#save();
  }

  /**
   * Notes the operator the opening drew for each place of each of the round's deposits, which must
   * be the round's three, and operator 0's circuit at the honest deposit, where the round has one.
   * Neither is noted otherwise, so a run started again checks again.
   */
  async #drawn(r: number): Promise<void> {
    const spec = this.#rounds[r]!;
    const rs = this.#roundState(r);
    if (spec.cases.every((c) => rs.drawn[c]) && (!spec.cases.includes('honest') || rs.honestCircuit)) return;
    const perRequest = Number(await this.#read(this.#contracts.challengeSet, 'ChallengeSet', 'OPERATORS_PER_REQUEST'));
    const roster = rosterOf(this.#kit.evm, this.#contracts.challengeSet, perRequest);
    const positions = await this.#positionsOf();
    const places = new Map<DepositCase, Place[]>();
    for (const c of spec.cases) {
      const queueId = BigInt(rs.requests[c]!);
      let id: bigint | undefined;
      await this.#until(`the batch of request ${queueId} in its queue`, async () => (id = await this.#batchIdOf(queueId)) !== undefined);
      let batch: OpenedBatch | undefined;
      await this.#until(`the opening of the batch that holds request ${id}`, async () => (batch = await this.#batchHolding(id!)) !== undefined);
      places.set(c, await placesOf(roster, batch!, Number(id! - batch!.first)));
    }
    const drawn = new Map(spec.cases.map((c) => [c, places.get(c)!.map((p) => positions.indexOf(p.operator))]));
    const ascending = (ops: readonly number[]): string => [...ops].sort((a, b) => a - b).join();
    for (const [c, ops] of drawn) {
      if (ascending(ops) !== ascending(spec.operators)) {
        throw new RunFailure(`The draw put operators ${ops.join(', ')} on the ${c} deposit, and round ${r + 1} needs operators ${spec.operators.join(', ')}`);
      }
    }
    const honest = places.get('honest')?.find((place) => place.operator === positions[0]);
    if (honest) rs.honestCircuit = { operator: this.#accounts[0]!.address, number: String(honest.number), position: honest.position };
    for (const [c, ops] of drawn) rs.drawn[c] = ops;
    this.#save();
    this.#note('drawn', { round: r + 1, drawn: rs.drawn });
  }

  async #minted(r: number): Promise<void> {
    const spec = this.#rounds[r]!;
    const rs = this.#roundState(r);
    const waiting = spec.cases.filter((c) => !rs.deposits[c]);
    if (waiting.length === 0) return;
    const results = await this.#race(
      Promise.all(waiting.map((c) => this.#minting.get(c) ?? this.#depositor.resume(BigInt(rs.requests[c]!), this.#stopped.signal))),
    );
    waiting.forEach((c, i) => (rs.deposits[c] = results[i]!.depositTxid));
    this.#save();
    this.#note('minted', { round: r + 1, deposits: rs.deposits });
  }

  /** Asks for the round's withdrawals with the units the deposits minted, each paying the depositor's own address. */
  async #withdrawals(r: number): Promise<void> {
    const spec = this.#rounds[r]!;
    const rs = this.#roundState(r);
    const missing = spec.withdrawals.filter((k) => !rs.withdrawals[k]);
    if (missing.length === 0) return;
    const { desk, token, challengeSet } = this.#contracts;
    const count = async (): Promise<bigint> => (await this.#read(desk, 'WithdrawalDesk', 'withdrawalCount')) as bigint;
    if (rs.withdrawalsFrom === undefined) {
      rs.withdrawalsFrom = String(await count());
      this.#save();
    }
    // Withdrawals the depositor asked for that an earlier start of the run did not note.
    const noted = new Set(this.#state.rounds.flatMap((s) => Object.values(s.withdrawals)));
    for (let id = BigInt(rs.withdrawalsFrom), end = await count(); id < end && missing.length > 0; id++) {
      const w = (await this.#read(desk, 'WithdrawalDesk', 'withdrawal', [id])) as { owner: Address };
      if (w.owner.toLowerCase() === this.#depositorAccount.address.toLowerCase() && !noted.has(String(id))) rs.withdrawals[missing.shift()!] = String(id);
    }
    this.#save();
    const unit = (await this.#read(challengeSet, 'ChallengeSet', 'DEPOSIT_UNIT')) as bigint;
    const script: Hex = `0x${bytesToHex(this.#owner.wallet(this.#kit.network).script)}`;
    for (const key of missing) {
      await this.#call(this.#depositorAccount, token, 'StubBridgedToken', 'approve', [desk, unit]);
      const id = await count();
      await this.#call(this.#depositorAccount, desk, 'WithdrawalDesk', 'requestWithdrawal', [script, WITHDRAWAL_FEE_SATS]);
      rs.withdrawals[key] = String(id);
      this.#save();
    }
    this.#note('withdrawals-asked', { round: r + 1, withdrawals: rs.withdrawals });
  }

  // -------------------- The private round --------------------

  #aztec(): AztecSide {
    const aztec = this.#kit.aztec;
    if (!aztec) throw new Error('The private round needs an Aztec side');
    return aztec;
  }

  /**
   * The private round's withdrawal. The run's account on Aztec claims the unit the deposit minted,
   * burns it, and the run brings the burn to the desk itself and cancels its request with the cancel
   * key, which sends the unit back to Aztec. The account claims that refund and burns the unit again.
   * Operator 0's plan then names the second burn, which it brings to the desk and reserves in one call:
   * its request is W_E, which operator 0 serves. Each burn pays the depositor's own address, as the
   * public rounds' withdrawals do.
   */
  async #privateWithdrawal(r: number): Promise<void> {
    const rs = this.#roundState(r);
    const p = (rs.private ??= {});
    const aztec = this.#aztec();
    const gate = this.#contracts.gate;
    if (!gate) throw new Error('The deployment has no gate to Aztec');
    const { desk } = this.#contracts;
    const script: Hex = `0x${bytesToHex(this.#owner.wallet(this.#kit.network).script)}`;

    if (!p.claimed) {
      if (this.#kit.tools) {
        // The depositor command claimed the unit itself before it reported its deposit complete.
        await this.#until("the depositor command's claim on Aztec", () => this.#has(TOOL_DEPOSITOR, 'claimed on Aztec'));
      } else {
        const queued = (await this.#ceremony.requests()).find((q) => String(q.queueId) === rs.requests.private);
        if (!queued) throw new Error(`The private request ${rs.requests.private} is not in the log`);
        const sent = await this.#gateEvent('MintSent', (args) => String(args.claimHash).toLowerCase() === queued.claim.toLowerCase());
        await this.#onAztec('the claim of the private deposit on Aztec', () => aztec.claim('private-deposit', sent.index as bigint, sent.key as Hex));
      }
      p.claimed = true;
      this.#save();
      this.#note('private-claimed', { round: r + 1 });
    }
    const cancelled = await this.#onAztec('the first burn on Aztec', () => aztec.burn('private-cancel', script, WITHDRAWAL_FEE_SATS));
    if (!p.cancelled) {
      // No operator's plan names this burn, so the run brings it, by the call anyone may make.
      p.cancelRequest ??= String(await this.#bringBurn('private-cancel', cancelled, script, false));
      this.#save();
      const id = BigInt(p.cancelRequest);
      const w = (await this.#read(desk, 'WithdrawalDesk', 'withdrawal', [id])) as { status: number };
      if (Number(w.status) === WITHDRAWAL_OPEN) await this.#call(this.#depositorAccount, desk, 'WithdrawalDesk', 'cancelPrivateWithdrawal', [id, cancelled.cancelKey]);
      p.cancelled = true;
      this.#save();
      this.#note('private-cancelled', { round: r + 1, withdrawal: p.cancelRequest });
    }
    if (!p.refundClaimed) {
      const refund = await this.#gateEvent('RefundSent', (args) => String(args.secretHash).toLowerCase() === cancelled.secretHash.toLowerCase());
      await this.#onAztec('the claim of the refund on Aztec', () => aztec.claimRefund('private-cancel', refund.amount as bigint, refund.index as bigint, refund.key as Hex));
      p.refundClaimed = true;
      this.#save();
      this.#note('private-refund-claimed', { round: r + 1, amount: refund.amount });
    }
    if (this.#kit.tools) {
      // The user's withdrawal command burns the unit and waits for an operator to bring the burn to
      // the desk, then for operator 0's payment. The run finds the burn in zBTC's logs by the
      // transaction the command names, and plans it for operator 0. Under the same burn name, a command
      // started again by a later start of the run burns nothing more and carries the withdrawal on.
      if (!this.#tools.has(TOOL_WITHDRAWER) && !this.#has(TOOL_WITHDRAWER, 'withdrawal complete')) {
        const exit = this.#startTool(TOOL_WITHDRAWER, 'withdrawer', { AZAD_BURN_ID: TOOL_BURN, AZAD_WITHDRAWAL_FEE_SATS: String(WITHDRAWAL_FEE_SATS) });
        if (!p.payRefundHash) {
          const burned = await this.#race(this.#toolEvent(TOOL_WITHDRAWER, 'burned on Aztec', exit));
          const logged = await this.#onAztec("the withdrawal command's burn in zBTC's logs", async () => {
            const found = (await aztec.burnLogs()).find((b) => b.txHash === burned.txHash);
            if (!found) throw new Error(`burn ${String(burned.txHash)} is not in the logs yet`);
            return found;
          });
          this.#planPayBurn(r, logged.refundHash);
        }
        const requested = await this.#race(this.#toolEvent(TOOL_WITHDRAWER, 'withdrawal requested', exit));
        if (!rs.withdrawals.E) {
          rs.withdrawals.E = String(requested.withdrawalId);
          this.#save();
          this.#note('withdrawals-asked', { round: r + 1, withdrawals: rs.withdrawals });
        }
      }
    } else if (!rs.withdrawals.E) {
      const paid = await this.#onAztec('the second burn on Aztec', () => aztec.burn('private-pay', script, WITHDRAWAL_FEE_SATS));
      if (!p.payRefundHash) this.#planPayBurn(r, paid.refundHash);
      rs.withdrawals.E = String(await this.#bringBurn('private-pay', paid, script, true));
      this.#save();
      this.#note('withdrawals-asked', { round: r + 1, withdrawals: rs.withdrawals });
    }
  }

  /** Names the burn that becomes W_E in operator 0's plan, for it to bring and reserve with the round's deposit. */
  #planPayBurn(r: number, refundHash: Hex): void {
    const p = (this.#roundState(r).private ??= {});
    p.payRefundHash = refundHash;
    this.#save();
    this.#writePlans(r);
    this.#note('private-burn-planned', { round: r + 1, refundHash, operator: 0 });
  }

  /** Starts one of the user's tools as a process that runs to its end, with the run's settings and the tools' own. */
  #startTool(role: string, script: string, env: Record<string, string>): Promise<number> {
    const tools = this.#kit.tools!;
    const exit = this.#processes.start(role, script, { ...this.#kit.env, ...tools.env, AZAD_ZBTC_CLIENT: tools.zbtcClient, ...env }, true);
    this.#tools.set(role, exit);
    return exit;
  }

  /** The event `name` a tool's process reports, once it has. It fails when the process exits without it. */
  #toolEvent(role: string, name: string, exit: Promise<number>): Promise<ClientEvent> {
    const ended = exit.then((code) => {
      const found = this.#processes.all(role, name)[0];
      if (found) return found;
      throw new RunFailure(`The ${role} process exited with code ${code} before it reported ${name}`);
    });
    return Promise.race([this.#processes.event(role, name, this.#kit.pollMs), ended]);
  }

  /**
   * The private withdrawal request of burn `id`, once its message is at the desk, and its number. With
   * `byOperator`, an operator's plan names the burn, so the run waits for that operator to bring it,
   * and brings the burn itself, from the depositor's account, only if it has not `OPERATOR_BRING_MS`
   * after its message can be taken from Aztec's outbox. Otherwise the run brings it once it can be
   * taken. A request a start of the run saw before it stopped is found again by its refund hash.
   */
  async #bringBurn(id: string, burn: AztecBurn, script: Hex, byOperator: boolean): Promise<bigint> {
    const { desk } = this.#contracts;
    const abi = loadArtifact('WithdrawalDesk').abi;
    const brought = async (): Promise<bigint | undefined> => {
      for (const log of await this.#kit.evm.logs(desk)) {
        const e = (() => {
          try {
            return decodeEventLog({ abi, data: log.data, topics: log.topics });
          } catch {
            return undefined;
          }
        })();
        const args = e?.args as { id?: bigint; refundHash?: Hex } | undefined;
        if (e?.eventName === 'PrivateWithdrawalRequested' && args?.refundHash?.toLowerCase() === burn.refundHash.toLowerCase()) return args.id!;
      }
      return undefined;
    };
    const known = await brought();
    if (known !== undefined) return known;
    // The burn's epoch must be proven on Ethereum first, which can take hours on a public testnet.
    const proof = await this.#onAztec(`burn ${id}'s message in Aztec's outbox`, () => this.#aztec().outboxProof(id));
    if (byOperator) {
      const deadline = Date.now() + OPERATOR_BRING_MS;
      let found: bigint | undefined;
      await this.#until(`an operator to bring burn ${id} to the desk`, async () => {
        found = await brought();
        return found !== undefined || Date.now() >= deadline;
      });
      if (found !== undefined) {
        this.#note('burn-brought', { burn: id, withdrawal: found, by: 'an operator' });
        return found;
      }
    }
    this.#note('burn-brought', { burn: id, by: 'the run' });
    const place = (await this.#read(desk, 'WithdrawalDesk', 'placeFor', [WITHDRAWAL_FEE_SATS])) as bigint;
    const next = (await this.#read(desk, 'WithdrawalDesk', 'withdrawalCount')) as bigint;
    try {
      await this.#call(this.#depositorAccount, desk, 'WithdrawalDesk', 'requestPrivateWithdrawal', [script, WITHDRAWAL_FEE_SATS, burn.refundHash, burn.secretHash, proof, place]);
    } catch (err) {
      // An operator may have brought it after all, just before.
      const late = await brought();
      if (late === undefined) throw err;
      return late;
    }
    return next;
  }

  /** A call to the Aztec side, tried again until it succeeds: each one can be repeated, and gives what the first gave. */
  async #onAztec<T>(what: string, call: () => Promise<T>): Promise<T> {
    let result: T | undefined;
    await this.#until(what, async () => {
      result = await call();
      return true;
    });
    return result!;
  }

  /** The arguments of the first event of `eventName` the gate logged that `match` takes, once there is one. */
  async #gateEvent(eventName: string, match: (args: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const abi = loadArtifact('AztecGate').abi;
    let found: Record<string, unknown> | undefined;
    await this.#until(`the gate's ${eventName}`, async () => {
      for (const log of await this.#kit.evm.logs(this.#contracts.gate!)) {
        try {
          const e = decodeEventLog({ abi, data: log.data, topics: log.topics });
          const args = e.args as unknown as Record<string, unknown>;
          if (e.eventName === eventName && match(args)) found = args;
        } catch {
          continue;
        }
        if (found) return true;
      }
      return false;
    });
    return found!;
  }

  /** The plans of every operator and of the challenger while round `r` runs. */
  #plansOf(r: number): { operators: OperatorPlan[]; challenger: ChallengerPlan } {
    const spec = this.#rounds[r]!;
    const rs = this.#roundState(r);
    const operators: OperatorPlan[] = ROUNDS_OPERATORS.map((_, i) => ({ stand: spec.operators.includes(i) }));
    const challenger: ChallengerPlan = {};
    const txid = (c: DepositCase): string => rs.deposits[c]!;
    const w = (k: WithdrawalKey): string => rs.withdrawals[k]!;
    const add = (op: number, plan: OperatorPlan): void => {
      operators[op] = { ...operators[op], ...plan };
    };
    // Operator 0 brings the private round's second burn and reserves it with the round's deposit in
    // one call, as soon as the run has made the burn: before the round is planned.
    const payBurn = rs.private?.payRefundHash;
    if (spec.name === 'private' && payBurn && rs.deposits.private) {
      add(0, { burns: [{ refundHash: payBurn as Hex, deposit: rs.deposits.private }] });
    }
    if (!rs.planned) return { operators, challenger };
    // The circuit of the run's honest claim. An answer made with a proof for another circuit reveals
    // that claim's proof, through a circuit it was not made for.
    const proven = this.#state.rounds.find((state) => state?.honestCircuit)?.honestCircuit;
    const proofOf = proven ? { proofOf: proven } : {};
    switch (spec.name) {
      case 'honest':
        challenger.early = [`${txid('honest')}/${rs.drawn.honest!.indexOf(0)}`];
        add(0, { serve: [{ withdrawal: w('A'), deposit: txid('honest'), claimEarly: true, leaveProof: true }] });
        add(1, { falseClaims: [{ deposit: txid('honest'), answer: 'other-proof', ...proofOf }] });
        break;
      case 'proven':
        challenger.early = [`${txid('honest')}/${rs.drawn.honest!.indexOf(0)}`];
        add(0, { serve: [{ withdrawal: w('A'), deposit: txid('honest'), claimEarly: true, leaveProof: true }] });
        break;
      case 'short':
        add(0, { serve: [{ withdrawal: w('A'), deposit: txid('honest') }] });
        break;
      case 'grace':
        add(4, { serve: [{ withdrawal: w('B'), deposit: txid('grace'), payLate: 'after-deadline' }] });
        add(1, { falseClaims: [{ deposit: txid('grace'), answer: 'none' }] });
        break;
      case 'alarm-late':
        challenger.late = [`${txid('late')}/${rs.drawn.late!.indexOf(1)}`];
        add(3, { falseClaims: [{ deposit: txid('alarm'), answer: 'other-proof', ...proofOf }] });
        add(1, { falseClaims: [{ deposit: txid('late'), answer: 'none' }] });
        break;
      case 'lost-seed':
        challenger.wrong = [`${txid('lostSeed')}/${rs.drawn.lostSeed!.indexOf(0)}`];
        challenger.late = [`${txid('lostSeed')}/${rs.drawn.lostSeed!.indexOf(1)}`];
        add(0, {
          serve: [
            { withdrawal: w('C'), deposit: txid('lostSeed'), loseSeed: true },
            { withdrawal: w('D'), deposit: txid('rematch'), reserveOnly: true },
          ],
        });
        // Once operator 0's reservation has run out. It waits until operator 0's failed claim frees the deposit.
        if (rs.handedOver) add(4, { serve: [{ withdrawal: w('D'), deposit: txid('lostSeed'), leaveProof: 'until-theft', rematch: txid('rematch') }] });
        if (rs.falseClaim) add(1, { falseClaims: [{ deposit: txid('lostSeed'), answer: 'none' }] });
        break;
      case 'late':
        challenger.late = [`${txid('late')}/${rs.drawn.late!.indexOf(1)}`];
        add(1, { falseClaims: [{ deposit: txid('late'), answer: 'none' }] });
        break;
      case 'private':
        add(0, { serve: [{ withdrawal: w('E'), deposit: txid('private') }] });
        break;
    }
    return { operators, challenger };
  }

  #writePlans(r: number): void {
    const { operators, challenger } = this.#plansOf(r);
    // The challenger's goes first, so it never challenges a claim it is to be late for.
    this.#writePlan('challenger', challenger);
    operators.forEach((plan, i) => this.#writePlan(`operator-${i}`, plan));
  }

  /** What the run does itself while a round goes on. */
  async #side(r: number): Promise<void> {
    const spec = this.#rounds[r]!;
    if (spec.name === 'honest' || spec.name === 'proven') {
      await this.#proveByAnother(r);
      // With the reduced proof program's settings, the honest claim's answer is a proof of that program.
      if (spec.name === 'proven' || this.#kit.withdrawalProof) await this.#proveWithdrawal(r);
    }
    if (spec.name === 'lost-seed') {
      await this.#handOver(r);
      await this.#claimFalsely(r);
    }
  }

  /** Proves operator 0's payment of W_A as a party other than the operator, once the operator's claim is challenged. */
  async #proveByAnother(r: number): Promise<void> {
    const rs = this.#roundState(r);
    const { evm, bitcoin } = this.#kit;
    const { desk, headers } = this.#contracts;
    const id = BigInt(rs.withdrawals.A!);
    const paid = async (): Promise<boolean> => Number(((await this.#read(desk, 'WithdrawalDesk', 'withdrawal', [id])) as { status: number }).status) === WITHDRAWAL_PAID;
    if (await paid()) return;
    const place = rs.drawn.honest!.indexOf(0);
    await this.#until("the challenge of operator 0's claim on the honest deposit", () =>
      this.#has('challenger', 'claim-challenged', (e) => e.deposit === rs.deposits.honest && e.place === place),
    );
    const confirmations = (await this.#read(desk, 'WithdrawalDesk', 'PAYMENT_CONFIRMATIONS')) as bigint;
    let proven: { payment: string; at: ProvenInclusion } | undefined;
    await this.#until(`a proof of operator 0's payment of withdrawal ${id}`, async () => {
      for (const payment of this.#paymentsOf(0, String(id))) {
        const at = await provenInclusion(evm, headers, bitcoin, payment, confirmations);
        if (at) proven = { payment, at };
      }
      return proven !== undefined;
    });
    if (await paid()) return;
    const tx = await txOf(bitcoin, proven!.payment);
    const positions = await this.#positionsOf();
    await this.#call(evm.account(ROLES.funder), desk, 'WithdrawalDesk', 'provePayment', [id, BigInt(positions[0]!), unsigned(hexToBytes(tx!.hex)), proven!.at]);
    this.#note('payment-proven-by-another', { withdrawal: String(id), payment: proven!.payment });
  }

  /**
   * Once W_A's payment is proven and eight blocks deep on the header source, gathers the reduced
   * proof program's input for it, checks it in SP1's executor when the kit names the program, and
   * lists the prover's job (#writeProofJobs). Operator 0 answers its challenge with the proof once
   * the file is in the folder: a proof is listed under the circuit's ID, which the program gives.
   * The answers made with a proof for another circuit wait for the same file.
   */
  async #proveWithdrawal(r: number): Promise<void> {
    const proving = this.#kit.withdrawalProof;
    if (!proving) throw new RunFailure("A proof of the honest claim's withdrawal needs the reduced proof program's settings (RoundsKit.withdrawalProof)");
    const rs = this.#roundState(r);
    if (rs.withdrawalInput && existsSync(join(this.#proofs(), rs.withdrawalInput))) return;
    const { evm, bitcoin } = this.#kit;
    const { desk, headers, circuitCheck, challengeSet, portal } = this.#contracts;
    const id = BigInt(rs.withdrawals.A!);
    await this.#until(`withdrawal ${id} to be paid at the desk`, async () =>
      Number(((await this.#read(desk, 'WithdrawalDesk', 'withdrawal', [id])) as { status: number }).status) === WITHDRAWAL_PAID,
    );
    // The program reads the payment's block and the five on top of it, the last from the header
    // source, so the run waits for two more, as the regtest run does.
    const deep = BigInt(PAYMENT_CONFIRMATIONS + 2);
    await this.#until(`operator 0's payment of withdrawal ${id} to be ${deep} blocks deep on the header source`, async () => {
      for (const payment of this.#paymentsOf(0, String(id))) if (await provenInclusion(evm, headers, bitcoin, payment, deep)) return true;
      return false;
    });
    const circuit = rs.honestCircuit;
    if (!circuit) throw new RunFailure("Operator 0's circuit at the honest deposit was not noted when its batch opened");
    const circuitId = ((await this.#read(circuitCheck, 'CircuitCheck', 'circuitId', [circuit.operator, BigInt(circuit.number), BigInt(circuit.position)])) as Hex).slice(2).toLowerCase();
    const name = `withdrawal-input-${id}.json`;
    await this.#until(`the reduced proof program's input for withdrawal ${id}`, async () => {
      // A few blocks back, as a public endpoint may answer from a node a block behind.
      const latest = await evm.publicClient.getBlockNumber();
      const input = await gatherWithdrawalProof({ evm, bitcoin, contracts: { circuitCheck, headers, challengeSet, portal, desk }, deployer: proving.deployer }, id, {
        blockNumber: latest - 2n,
        vouch: proving.vouch,
      });
      const file = join(this.#proofs(), name);
      writeFileSync(file, JSON.stringify(input, null, 1));
      if (proving.program) {
        const ran = await runWithdrawalProgram(proving.program, file);
        // A difficulty-1 branch can replace a block the input read: gather again on the next look.
        if ('refused' in ran) throw new Error(`The program refused the input for withdrawal ${id}: ${ran.refused}`);
        if (ran.id.replace(/^0x/, '').toLowerCase() !== circuitId) throw new RunFailure(`In SP1's executor the program gave ID ${ran.id}, not operator 0's circuit's ${circuitId}`);
        this.#note('withdrawal-input-checked', { withdrawal: String(id), steps: ran.steps ?? null });
      }
      return true;
    });
    rs.withdrawalInput = name;
    this.#save();
    this.#note('withdrawal-input', { withdrawal: String(id), file: join(this.#proofs(), name), id: circuitId });
  }

  /** Gives operator 4 W_D to serve, once operator 0's reservation of it has run out. */
  async #handOver(r: number): Promise<void> {
    const rs = this.#roundState(r);
    if (rs.handedOver) return;
    const id = rs.withdrawals.D!;
    await this.#until(`operator 0's reservation of withdrawal ${id}`, () => this.#has('operator-0', 'reserved', (e) => e.withdrawal === id));
    await this.#until(`operator 0's reservation of withdrawal ${id} to run out`, async () =>
      (await this.#read(this.#contracts.desk, 'WithdrawalDesk', 'isAbandoned', [BigInt(id)])) as boolean,
    );
    rs.handedOver = true;
    this.#save();
    this.#writePlans(r);
    this.#note('handed-over', { withdrawal: id });
  }

  /**
   * Has operator 1 claim the lost-seed deposit with no paid withdrawal, once operator 4's reservation of
   * W_D names it: an operator reserves no deposit that another operator's claim can still take.
   */
  async #claimFalsely(r: number): Promise<void> {
    const rs = this.#roundState(r);
    if (rs.falseClaim) return;
    const id = rs.withdrawals.D!;
    await this.#until(`operator 4's reservation of withdrawal ${id}`, () => this.#has('operator-4', 'reserved', (e) => e.withdrawal === id));
    rs.falseClaim = true;
    this.#save();
    this.#writePlans(r);
    this.#note('false-claim-planned', { deposit: rs.deposits.lostSeed });
  }

  /** Whether every deposit of the round has gone where its case sends it, and the claims meant to fail have. */
  async #settled(r: number): Promise<boolean> {
    const spec = this.#rounds[r]!;
    const rs = this.#roundState(r);
    const status = async (c: DepositCase): Promise<number> =>
      Number(((await this.#read(this.#contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(rs.deposits[c]!)])) as { status: number }).status);
    const failed = (c: DepositCase, op: number): boolean =>
      this.#has('challenger', 'failure-proven', (e) => e.deposit === rs.deposits[c] && e.place === rs.drawn[c]!.indexOf(op));
    switch (spec.name) {
      case 'honest':
        return (await status('honest')) === DEPOSIT.spent && failed('honest', 1);
      case 'proven':
      case 'short':
        return (await status('honest')) === DEPOSIT.spent;
      case 'grace':
        return (await status('grace')) === DEPOSIT.spent && failed('grace', 1);
      case 'alarm-late':
        return (await status('alarm')) === DEPOSIT.stolen && (await status('late')) === DEPOSIT.stolen;
      case 'lost-seed':
        return (await status('lostSeed')) === DEPOSIT.stolen && (await status('rematch')) === DEPOSIT.spent && failed('lostSeed', 0);
      case 'late':
        return (await status('late')) === DEPOSIT.stolen;
      case 'private':
        return (
          (await status('private')) === DEPOSIT.spent &&
          rs.private?.refundClaimed === true &&
          // With the user's tools, the withdrawal command has also seen the payment on Bitcoin itself.
          (!this.#kit.tools || this.#has(TOOL_WITHDRAWER, 'withdrawal complete'))
        );
    }
  }

  // -------------------- SP1 proofs --------------------

  /**
   * The number of operator `op`'s standing commit: its latest that is not void, if it has one.
   * Each operator makes one commit, and replaces it with the next number if a report missing at
   * the deadline voids it (OperatorStock).
   */
  async #standingCommit(op: number): Promise<bigint | undefined> {
    const known = this.#standing.get(op);
    if (known !== undefined) return known;
    let standing: bigint | undefined;
    let status = COMMIT_NONE;
    for (let number = 1n; ; number++) {
      const commit = (await this.#read(this.#contracts.circuitCheck, 'CircuitCheck', 'commitOf', [this.#accounts[op]!.address, number])) as { status: number };
      const s = Number(commit.status);
      if (s === COMMIT_NONE) break;
      if (s !== COMMIT_VOID) [standing, status] = [number, s];
    }
    // A cleared commit stands for good.
    if (standing !== undefined && status === COMMIT_CLEARED) this.#standing.set(op, standing);
    return standing;
  }

  /** Keeps proof-jobs.json up to date while the run goes on. */
  async #proofJobsLoop(): Promise<void> {
    if (this.#judge.kind !== 'sp1') return;
    let failed = '';
    while (!this.#stopped.signal.aborted) {
      try {
        await this.#writeProofJobs();
        failed = '';
      } catch (err) {
        if (reason(err) !== failed) this.#log(`[run] The list of proof jobs was not brought up to date: ${(failed = reason(err))}`);
      }
      await sleep(this.#kit.pollMs, undefined, { signal: this.#stopped.signal }).catch(() => {});
    }
  }

  /**
   * Writes the prover's jobs the run still waits on: the proof of the reduced proof program for each
   * honest claim whose input is gathered, and each proof a client asked for that is not in the folder
   * yet. A client's own ask for a proof of that program is left out, since the run's job makes it.
   */
  async #writeProofJobs(): Promise<void> {
    const jobs: ProofJob[] = [];
    for (const [r, spec] of this.#rounds.entries()) {
      const rs = this.#state.rounds[r];
      const input = rs?.withdrawalInput;
      const name = `claim-withdrawal-${rs?.withdrawals.A}.json`;
      if (input && !existsSync(join(this.#proofs(), name))) {
        jobs.push({ for: [`round ${r + 1}, ${spec.name}: operator 0's answer on the honest deposit`], job: ['withdrawal', name, input], file: join(this.#proofs(), name) });
      }
    }
    const asked = new Map<string, ClientEvent>();
    for (const e of this.#events()) {
      if (e.event === 'proof-needed' && typeof e.file === 'string' && (e.job as string[])[0] !== 'withdrawal') asked.set(e.file, e);
    }
    for (const [file, e] of asked) {
      if (existsSync(file)) continue;
      jobs.push({ for: [`asked for by ${e.role}`], job: e.job as string[], file });
    }
    const text = JSON.stringify(jobs, null, 2);
    if (text === this.#jobs) return;
    this.#jobs = text;
    writeFileSync(this.#path('proof-jobs.json'), `${text}\n`);
    this.#note('proof-jobs', { jobs: jobs.map((j) => j.job[0]), file: this.#path('proof-jobs.json') });
  }

  // -------------------- Reads, events and the state --------------------

  #roundState(r: number): RoundState {
    const fresh = (): RoundState => ({ coins: {}, requests: {}, drawn: {}, deposits: {}, withdrawals: {} });
    // Every earlier round gets a state too, even one the run sets aside, so the saved list has no gaps.
    for (let k = this.#state.rounds.length; k < r; k++) this.#state.rounds[k] = fresh();
    return (this.#state.rounds[r] ??= fresh());
  }

  #operatorWallet(op: number): OperatorWallet {
    return new OperatorWallet(operatorBitcoinKey(this.#kit.evm, op), this.#kit.network);
  }

  #challengerWallet(): OperatorWallet {
    return new OperatorWallet(challengerBitcoinKey(this.#kit.evm), this.#kit.network);
  }

  /** Each operator's position in the transaction set's register, by its number, or -1 for one the run does not start. */
  async #positionsOf(): Promise<number[]> {
    if (this.#positions) return this.#positions;
    const positions = await Promise.all(
      this.#accounts.map(async (a) => Number((await this.#read(this.#contracts.challengeSet, 'ChallengeSet', 'operatorSlot', [a.address])) as bigint) - 1),
    );
    // An operator the run does not start never registers, and keeps -1.
    if ([...this.#shape.operators.keys()].some((i) => positions[i]! < 0)) throw new Error('Not every operator of the run has registered yet');
    return (this.#positions = positions);
  }

  /** The opened batch that holds a request. */
  async #batchHolding(id: bigint): Promise<OpenedBatch | undefined> {
    const abi = loadArtifact('ChallengeSet').abi;
    for (const entry of await this.#kit.evm.logs(this.#contracts.challengeSet)) {
      let event: { eventName: string; args: Record<string, unknown> };
      try {
        event = decodeEventLog({ abi, data: entry.data, topics: entry.topics }) as unknown as typeof event;
      } catch {
        continue;
      }
      if (event.eventName !== 'BatchOpened') continue;
      const first = event.args.first as bigint;
      const count = event.args.count as bigint;
      if (id < first || id >= first + count) continue;
      return { epoch: event.args.epoch as bigint, first, count: Number(count), root: event.args.root as Hex, assignment: hexToBytes((event.args.assignment as Hex).slice(2)) };
    }
    return undefined;
  }

  /** The payments an operator sent for a withdrawal, each fee raise among them. */
  #paymentsOf(op: number, withdrawal: string): string[] {
    return [
      ...new Set(
        this.#events()
          .filter((e) => e.role === `operator-${op}` && e.withdrawal === withdrawal && ['payment-sent', 'payment-fee-raised'].includes(e.event))
          .map((e) => e.payment as string),
      ),
    ];
  }

  #read(address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> {
    return this.#kit.evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
  }

  #call(from: HDAccount, address: Address, contract: string, functionName: string, args: unknown[]): Promise<Hex> {
    return sendCall(this.#kit.evm, from, { address, abi: loadArtifact(contract).abi, functionName, args });
  }

  #events(): ClientEvent[] {
    return [...this.#past, ...this.#processes.events, ...this.#own];
  }

  #has(role: string, event: string, match: (e: ClientEvent) => boolean = () => true): boolean {
    return this.#events().some((e) => e.role === role && e.event === event && match(e));
  }

  /** Keeps an event in the run's folder, so a run started again still knows it. */
  #keep(event: ClientEvent): void {
    appendFileSync(this.#path('events.jsonl'), `${JSON.stringify(event, bigints)}\n`);
    if (event.role === TOOL_DEPOSITOR && event.event === 'request queued') this.#noteRequest(event);
    this.#kit.onEvent?.(event);
  }

  #ownEvent(role: string, event: string, details: Record<string, unknown>): void {
    // Through JSON, as the events of the processes and of earlier starts are.
    const e = JSON.parse(JSON.stringify({ ...details, role, event }, bigints)) as ClientEvent;
    this.#own.push(e);
    this.#keep(e);
    this.#log(`[${role}] ${event} ${JSON.stringify(details, bigints)}`);
  }

  #note(event: string, details: Record<string, unknown> = {}): void {
    this.#ownEvent('run', event, details);
  }

  #depositorEvent(event: string, details: Record<string, unknown>): void {
    this.#ownEvent('depositor', event, details);
    if (event === 'request queued') this.#noteRequest(details);
  }

  /** Notes the queue ID of a request that names one of the rounds' coins, as a depositor reported it. */
  #noteRequest(details: Record<string, unknown>): void {
    for (const rs of this.#state.rounds) {
      for (const [c, coin] of Object.entries(rs.coins) as [DepositCase, string][]) {
        if (coin === details.coin && !rs.requests[c]) rs.requests[c] = String(details.queueId);
      }
    }
    this.#save();
  }

  /**
   * Waits for something, unless a process fails or this start of the run takes too long first. A
   * look that fails is tried again, unless it fails with a `RunFailure`.
   */
  async #until(what: string, ready: () => boolean | Promise<boolean>): Promise<void> {
    const poll = async (): Promise<void> => {
      let waiting = false;
      let failed = '';
      for (;;) {
        try {
          if (await ready()) return;
          failed = '';
        } catch (err) {
          if (err instanceof RunFailure) throw err;
          if (reason(err) !== failed) this.#log(`[run] A look while waiting for ${what} failed: ${(failed = reason(err))}`);
        }
        if (!waiting) {
          this.#log(`[run] Waiting for ${what}`);
          waiting = true;
        }
        // Ends with the run, so a wait the run gave up on does not keep the process alive.
        await sleep(this.#kit.pollMs, undefined, { signal: this.#stopped.signal });
      }
    };
    await this.#race(poll());
  }

  #race<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.#processes.failure, this.#timeout]);
  }

  #path(...parts: string[]): string {
    return join(this.#kit.folder, ...parts);
  }

  #planFile(role: string): string {
    return this.#path(`${role}-plan.json`);
  }

  /** Where the operators and the checker read SP1's proofs from. */
  #proofs(): string {
    return this.#path('sp1-proofs');
  }

  /** A client reads its plan at every look, so the file is replaced whole, never written in place. */
  #writePlan(role: string, plan: OperatorPlan | ChallengerPlan): void {
    replaceFileSync(this.#planFile(role), JSON.stringify(plan, null, 2));
  }

  #save(): void {
    replaceFileSync(this.#path('rounds.json'), JSON.stringify(this.#state, null, 2));
  }

  async #report(): Promise<RoundsReport> {
    const deposits = {} as RoundsReport['deposits'];
    const withdrawals = {} as RoundsReport['withdrawals'];
    for (const rs of this.#state.rounds) {
      for (const [c, txid] of Object.entries(rs.deposits) as [DepositCase, string][]) {
        deposits[c] = { txid, requestId: (await this.#batchIdOf(BigInt(rs.requests[c]!)))!, operators: rs.drawn[c]! };
      }
      for (const [k, id] of Object.entries(rs.withdrawals) as [WithdrawalKey, string][]) withdrawals[k] = BigInt(id);
    }
    return {
      contracts: this.#contracts,
      judge: this.#judge.kind,
      processes: this.#processes.roles,
      accounts: this.#accounts.map((a) => a.address),
      positions: await this.#positionsOf(),
      deposits,
      withdrawals,
      state: this.#state,
      events: this.#events(),
    };
  }
}
