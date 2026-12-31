// Stage 2, build order step 6, on regtest and a local chain (SPEC.md section 12, "Stage 2 build
// order"): operators, a challenger and a checker, each a process of its own, through the step's
// dispute cases and withdrawal cases.
//
// Seven operators build their circuits and commit to them through the circuit check, and publish
// their kept copies on the stand-in for Celestia:
//   - operators 0 and 1 keep six circuits each, so they back every request of the batch;
//   - operator 2 builds bad copies. The draw opens two of its three, the checker rebuilds them and
//     proves the mismatch, and the operator's circuit bond is forfeited, a third of it to the
//     checker;
//   - operator 3 builds bad copies too, but the checker is told to leave its commit alone, so it
//     clears with three circuits that fail when a challenger evaluates them;
//   - operator 4 keeps three good circuits;
//   - operator 5 never posts its seeds. Once the seed deadline has passed, the checker settles its
//     commit, which forfeits its circuit bond wholly to the reserve;
//   - operator 6 reports its kept copy's first blob at the place of its second. The challenger
//     downloads the copy from its places, finds the first holds another blob, and proves it with
//     the block's paths, which forfeits the operator's circuit bond, a third of it to the
//     challenger.
// Each request draws its three operators from the operator credit of the last epochs. Operator 4
// mines no place on the operator list at first, so it has no credit, and the run queues three
// requests in an epoch that can draw operators 0, 1 and 3 alone (the "A" deposits). They take all of
// operator 3's circuits, so it can be drawn no more, whatever credit it has left. Operator 4 then
// mines, and the run queues three more in an epoch that can draw operators 0, 1 and 4 alone (the "B"
// deposits). Each deposit serves one case:
//
//   alarm     (A) operator 3 claims with no paid withdrawal and answers the challenge with a proof
//                 from its bad circuit. The evaluation fails, which is an alarm, and nothing stops
//                 the slow payout, which the portal counts as a theft.
//   late      (B) operator 4 reserves W_E naming the deposit and pays it. Operator 1 then claims the
//                 deposit with no paid withdrawal, and the challenger is too late: the quick payout
//                 takes the deposit, which the portal counts as a theft. Operator 4 proves its payment
//                 only after that, so no deposit is left for it, and matches W_E to the rematch deposit.
//   honest    (A) operator 0 pays withdrawal W_A and claims before its payment is proven, so the
//                 claim is challenged by a challenger told not to wait for the reservation behind
//                 it to end. Another party proves the payment, and operator 0 answers with
//                 a valid proof and is repaid by the slow payout. Operator 1 also claims with no paid
//                 withdrawal and answers with a proof made for another circuit, so its claim is
//                 cancelled.
//   grace     (B) operator 4 pays W_B after its reservation's deadline and proves the payment in the
//                 grace period, which pays the reservation bond to the user, and is repaid by the
//                 quick payout. Operator 1 also claims with no paid withdrawal and posts no proof, so
//                 its claim times out.
//   lostSeed  (A) operator 0 pays W_C, proves the payment and claims, and a challenger told to
//                 challenges the honest claim all the same. Operator 0 has lost the seed of the
//                 circuit its place holds, so it cannot answer and its claim times out. It keeps its
//                 share, since it had paid, and the challenger earns nothing. W_C had its one claim,
//                 so nothing repays operator 0.
//   rematch   (B) the quick payout of operator 4's claim repays W_E.
//
// W_D: operator 0 reserves W_D naming the rematch deposit and pays it, but the run keeps that
// payment out of blocks. Once the payment could no longer be proven in time, operator 0 spends its
// coins back to itself, and its reservation runs out. Operator 1 then waits for the lostSeed
// deposit, which operator 0's failed claim frees, and reserves W_D naming it. That pays half of
// operator 0's bond to the user and half to the reserve, and frees the rematch deposit for W_E.
// Operator 1 pays in the last blocks of its reservation's grace, where the payment's confirmations
// come too late. It shows the desk the payment in its block, which gives the reservation the blocks
// they take, then proves it, which pays its whole bond to the user, and is repaid by its quick
// payout.
//
// Each process finds the contracts from the deployment file. The operators and the challenger
// follow plan files that the run writes once the deposits have minted and the challenger has
// checked their circuits. STUB: the circuits check the stand-in statement, so an operator makes
// its proofs itself (src/stage2Step3.ts), and the mismatch judge takes a rebuild's values from one
// trusted key, the run's judge relayer. Bitcoin headers reach the contracts through the STUB
// header source: the header relayer vouches for each block. STUB: Celestia is the stand-in that
// lays out and extends blocks as Celestia does (src/celestiaStandIn.ts), and its data roots reach
// the contracts through the stub light client, which takes them from one trusted key, the run's
// Celestia relayer.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { replaceFileSync } from './clients/common.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr, randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { decodeEventLog, decodeFunctionData, parseEther, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { BLOB_PLACE_BYTES } from './celestia.ts';
import { CeremonyClient } from './ceremonyClient.ts';
import type { ChallengerPlan } from './challenger.ts';
import { TABLES_BYTES } from './circuitProgram.ts';
import { DepositorClient, type DepositResult } from './clients/depositorClient.ts';
import { DUST_LIMIT_SATS, stubOperatorSecret, TAPROOT_DUST_SATS, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { connectAnvil, loadArtifact, sendCall, type Evm } from './evm.ts';
import { challengerBitcoinKey, ROLES, writeDeployment } from './network.ts';
import type { StockFault } from './operatorStock.ts';
import { OperatorWallet } from './operatorWallet.ts';
import { PortalClient } from './portalClient.ts';
import { Processes, type ClientEvent } from './processes.ts';
import { mine, prepareRegtest, satsToBtcString, type Regtest } from './regtest.ts';
import { BitcoinRpc } from './rpc.ts';
import { inputOrder, provenInclusion, txOf, unsigned, type ProvenInclusion } from './stage2Bitcoin.ts';
import { assignedPlaces, drawableOperators, readBatch, type OpenedBatch } from './stage2Chain.ts';
import { deployStage2, type Stage2Addresses, type Stage2Settings } from './stage2Contracts.ts';
import type { OperatorPlan } from './stage2OperatorClient.ts';

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

/** Each operator's epoch bond, in shares. */
const BOND_SHARES = 8n;

/** Stage 2's settings for the run: the spec's starting figures, with waits short enough for regtest blocks every few seconds. */
export const STAGE2_STEP6_SETTINGS: Stage2Settings = {
  depositUnitSats: 5_000_000n,
  coinSats: TAPROOT_DUST_SATS,
  dustLimitSats: DUST_LIMIT_SATS,
  challengeBurnSats: 15_000n,
  // Long enough for the challenger to show a claim to the portal, which waits for its confirmations,
  // before it challenges the claim.
  firstWaitBlocks: 10,
  secondWaitBlocks: 6,
  proofDeadlineBlocks: 12,
  operatorsPerRequest: 3,
  circuitLifetimeEthBlocks: 86_400n,
  circuitBond: 1_000_000n,
  maxInFlight: 10n,
  copiesPerKept: 3n,
  drawDelayEthBlocks: 2n,
  // Time for every operator's kept copies to be published on the stand-in for Celestia, which takes
  // one table blob a block, before the places are reported.
  seedWindowEthBlocks: 900n,
  // Time for the checker to rebuild every opened copy of a commit, and for the challenger to
  // download every kept copy from its places and check it.
  disputeWindowEthBlocks: 240n,
  tablesBytes: BigInt(TABLES_BYTES),
  minConfirmations: 2n,
  // As on a public network, so a payment mined near the end of its reservation has to be shown.
  paymentConfirmations: 6n,
  // Far fewer than a public network needs, so the run's failed claims settle in minutes.
  failureConfirmations: 12n,
  mintWindowSec: 7n * 24n * 3600n,
  checkWindowSec: 30n,
  shareSats: 25_000n,
  reservationBondSats: 12_500n,
  // The local chain's clock runs ahead of regtest's after runs that warp it.
  staleTipSec: 30n * 24n * 3600n,
  // Room on regtest's fast blocks for an honest claim to be challenged before its payment is proven,
  // within the deadline.
  reservationBlocks: 20n,
  graceBlocks: 10n,
  minReservationSec: 30n,
  openGas: 8_000_000,
  // More places than the ranking has, so the operators' first target is easier than the signers'
  // and a solution for an operator place seldom takes a rank too.
  operatorPlaces: 20,
  // STUB: a circuit bond, an epoch bond of BOND_SHARES shares and four reservation bonds.
  firstBondsSats: 1_000_000n + BOND_SHARES * 25_000n + 4n * 12_500n,
};

type OperatorSetup = {
  /** Copies in its one commit. The draw keeps a third of them. */
  copies: number;
  fault?: StockFault;
  /** Whether the checker leaves its commit alone. */
  unchecked?: boolean;
  /** Coins its wallet starts with: one for each withdrawal it may pay, and coins for the fees of its claims and proofs. */
  paymentCoins: number;
  feeCoins: number;
};

/** The run's operators, by their number. */
export const STAGE2_STEP6_OPERATORS: OperatorSetup[] = [
  { copies: 18, paymentCoins: 3, feeCoins: 8 },
  { copies: 18, paymentCoins: 1, feeCoins: 8 },
  { copies: 3, fault: 'bad-copies', paymentCoins: 0, feeCoins: 0 },
  { copies: 9, fault: 'bad-copies', unchecked: true, paymentCoins: 0, feeCoins: 4 },
  { copies: 9, paymentCoins: 2, feeCoins: 4 },
  { copies: 3, fault: 'silent-seeds', paymentCoins: 0, feeCoins: 0 },
  { copies: 3, fault: 'false-place', paymentCoins: 0, feeCoins: 0 },
];

/** The operators that clear circuits. */
const STOCKED = [0, 1, 3, 4];
/** The operators each batch can draw, which are the operators of each of its requests. */
const BATCH_OPERATORS = [
  [0, 1, 3],
  [0, 1, 4],
] as const;
/** The operator that mines no place on the operator list until the first batch has opened. */
const HELD_BACK = 4;
/** The operator whose bad copy the checker catches. */
const CAUGHT = 2;
/** The operator that never posts its seeds. */
const SILENT = 5;
/** The operator that reports a false place. */
const FALSE_PLACE = 6;

/**
 * The deposits, by the case each serves, in the order their requests are queued. The first three are
 * the A deposits, the first batch, and the others the B deposits, the second.
 */
export const STAGE2_STEP6_CASES = ['alarm', 'honest', 'lostSeed', 'late', 'grace', 'rematch'] as const;
const CASES_A_BATCH = 3;
export type DepositCase = (typeof STAGE2_STEP6_CASES)[number];

const WITHDRAWALS = ['A', 'B', 'C', 'D', 'E'] as const;
export type WithdrawalKey = (typeof WITHDRAWALS)[number];

/** A coin that pays one withdrawal and its fee. */
const PAYMENT_COIN_SATS = STAGE2_STEP6_SETTINGS.depositUnitSats + 100_000n;
/** A coin for one fee. The largest is a proof transaction's, which reveals the proof bit by bit. */
const FEE_COIN_SATS = 200_000n;
const CHALLENGER_COINS = 10;
const CHALLENGER_COIN_SATS = 100_000n;
/** What a withdrawal leaves its operator, in satoshis. */
const WITHDRAWAL_FEE_SATS = 10_000n;
/** The fee rate of every transaction the clients send, in sat/vB. */
const FEE_RATE = 2;
/** Signer clients. Each is one miner address. */
const MINERS = 3;

const POLL_MS = 500;
/** The time between the stand-in's blocks while blobs wait, in milliseconds. */
const CELESTIA_BLOCK_MS = 1_000;
/** How often the run mines a regtest block, which makes none on its own. */
const REGTEST_BLOCK_MS = 3_000;
/** Seconds between blocks on the local chain. */
const LOCAL_BLOCK_TIME_SEC = 1;
const RUN_TIMEOUT_MS = 90 * 60_000;
/** The least time, in seconds, left before mining for an epoch closes for the run to queue its requests in that epoch. */
const QUEUE_MARGIN_SEC = 25n;
/**
 * The largest lead of the local chain's clock over the wall clock the run starts with, in
 * seconds. A reservation's deadline gives a block for every ten minutes of a header tip's age,
 * and regtest stamps its blocks with the wall clock, so a lead stretches every reservation.
 */
const MAX_CLOCK_LEAD_SEC = 10 * 3600;

export type Stage2Step6Report = {
  addresses: Stage2Addresses;
  /** The block the contracts were deployed in. Event logs are read from here. */
  fromBlock: bigint;
  /** The processes the run started, by role. */
  processes: string[];
  /** Each operator's Ethereum account, by its number. */
  accounts: Address[];
  /** Each operator's position in the transaction set's register, by its number. */
  positions: number[];
  /** Each deposit, as Bitcoin Core shows its ID, with its request and the operator at each of its places, by number. */
  deposits: Record<DepositCase, { txid: string; requestId: bigint; operators: number[] }>;
  /** The withdrawals' numbers at the desk, and the users who asked for them. */
  withdrawals: Record<WithdrawalKey, { id: bigint; user: Address }>;
  /** Gas each mint used. A mint works out its request's messages and checks the committee's signature for each. */
  mintGas: bigint[];
  /** Gas of each report of places, with the number of places it gave, and of each challenge of a place. */
  placeGas: { reports: { places: number; gas: bigint }[]; challenges: bigint[] };
  /** Every event the processes reported, and the run's own. */
  events: ClientEvent[];
  /** Seconds from the start until every stock cleared, each batch opened, every deposit minted, and every deposit settled. */
  timings: { stocks: number; batches: number[]; minted: number; settled: number };
};

/**
 * Deploys the stage 2 contracts on the local chain, funds the parties, and runs the cases with
 * every party as a process. Set CIRCUIT_PROGRAM and CELESTIA_STAND_IN first: the operators, the
 * challenger and the checker run the circuit program, and the stand-in for Celestia runs its own.
 * Its folder is removed when the run passes, and kept for a look when it fails.
 */
export async function runStage2Step6(config: Config, log: (line: string) => void = () => {}): Promise<Stage2Step6Report> {
  if (!process.env.CIRCUIT_PROGRAM) throw new Error('Set CIRCUIT_PROGRAM: the operators, the challenger and the checker run the circuit program');
  if (!process.env.CELESTIA_STAND_IN) throw new Error('Set CELESTIA_STAND_IN: the stand-in for Celestia runs its program');
  const s = STAGE2_STEP6_SETTINGS;
  const started = Date.now();
  const seconds = (): number => Math.round((Date.now() - started) / 1000);
  const evm = await connectAnvil(config.evm);
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const lead = Number((await evm.publicClient.getBlock()).timestamp) - Math.floor(Date.now() / 1000);
  if (lead > MAX_CLOCK_LEAD_SEC) {
    throw new Error(`The local chain's clock is ${lead} seconds ahead of the wall clock, which adds ${Math.ceil(lead / 600)} blocks to every reservation. Restart the anvil container first.`);
  }

  const deployer = evm.account(ROLES.funder);
  const addresses = await deployStage2(
    evm,
    deployer,
    config,
    s,
    evm.account(ROLES.headerRelayer).address,
    evm.account(ROLES.judgeRelayer).address,
    evm.account(ROLES.celestiaRelayer).address,
  );
  log(`Stage 2 deployed: portal ${addresses.portal}, desk ${addresses.desk}, circuit check ${addresses.circuitCheck}`);
  const ceremony = await CeremonyClient.attach(evm, addresses.ceremony);
  const portal = await PortalClient.attach(evm, addresses.portal);
  const read = (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
  const call = (from: HDAccount, address: Address, contract: string, functionName: string, args: unknown[]): Promise<Hex> =>
    sendCall(evm, from, { address, abi: loadArtifact(contract).abi, functionName, args });

  const dir = mkdtempSync(join(tmpdir(), 'azad-stage2-step6-'));
  log(`Run folder: ${dir}`);
  const deploymentFile = join(dir, 'deployment.json');
  writeDeployment(deploymentFile, { network: 'anvil', chainId: evm.chain.id, fromBlock: Number(evm.fromBlock), ceremony: addresses.ceremony, portal: addresses.portal });
  const celestiaDir = join(dir, 'celestia');
  const stateDir = (role: string): string => join(dir, role);
  const roles = ['checker', 'challenger', ...STAGE2_STEP6_OPERATORS.map((_, i) => `operator-${i}`)];
  for (const folder of [celestiaDir, ...roles.map(stateDir)]) mkdirSync(folder, { recursive: true });
  const planFile = (role: string): string => join(dir, `${role}-plan.json`);
  // A client reads its plan at every look, so the file is replaced whole, never written in place.
  const writePlan = (role: string, plan: OperatorPlan | ChallengerPlan): void => replaceFileSync(planFile(role), JSON.stringify(plan, null, 2));
  for (const role of roles.slice(1)) writePlan(role, role === `operator-${HELD_BACK}` ? { stand: false } : {});

  // Ether for every account the run adds to Anvil's funded ten, and coins on Bitcoin.
  const operatorAccounts = STAGE2_STEP6_OPERATORS.map((_, i) => evm.account(ROLES.firstOperator + i));
  const depositorAccounts = STAGE2_STEP6_CASES.map((_, i) => evm.account(ROLES.firstDepositor + i));
  const funded = [...operatorAccounts, ...depositorAccounts, ...[ROLES.challenger, ROLES.checker, ROLES.judgeRelayer, ROLES.celestiaRelayer].map((r) => evm.account(r))];
  for (const account of funded) {
    await evm.testClient!.setBalance({ address: account.address, value: parseEther('100') });
  }
  const processes = new Processes(log);
  /** Events of the parties that run in this process: the depositors, and the run itself. */
  const own: ClientEvent[] = [];
  const events = (): ClientEvent[] => [...processes.events, ...own];
  const depositors = depositorAccounts.map(
    (account, i) =>
      new DepositorClient({
        ceremony,
        portal,
        bitcoin: rt.node,
        network: config.network,
        depositor: new Depositor(),
        account,
        depositFeeSats: config.depositFeeSats,
        pollMs: POLL_MS,
        log: (event, details = {}) => {
          own.push({ ...details, role: `depositor-${i}`, event });
          log(`[depositor-${i}] ${event} ${JSON.stringify(details, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`);
        },
      }),
  );
  const wallets = STAGE2_STEP6_OPERATORS.map((_, i) => new OperatorWallet(stubOperatorSecret(i), config.network));
  const coins: { address: string; sats: bigint }[] = [];
  STAGE2_STEP6_OPERATORS.forEach((o, i) => {
    for (let k = 0; k < o.paymentCoins; k++) coins.push({ address: wallets[i]!.address, sats: PAYMENT_COIN_SATS });
    for (let k = 0; k < o.feeCoins; k++) coins.push({ address: wallets[i]!.address, sats: FEE_COIN_SATS });
  });
  const challengerAddress = new OperatorWallet(challengerBitcoinKey(evm), config.network).address;
  for (let k = 0; k < CHALLENGER_COINS; k++) coins.push({ address: challengerAddress, sats: CHALLENGER_COIN_SATS });
  const coinCost = await depositors[0]!.coinCost();
  for (const d of depositors) coins.push({ address: d.address, sats: coinCost });
  await fund(rt, coins);

  const endAt = started + RUN_TIMEOUT_MS;
  /** Waits for something, unless a process dies or the run's time runs out first. */
  const until = async (what: string, ready: () => boolean | Promise<boolean>): Promise<void> => {
    const poll = async (): Promise<void> => {
      while (!(await ready())) {
        if (Date.now() > endAt) throw new Error(`The run timed out waiting for ${what}`);
        await sleep(POLL_MS);
      }
    };
    await Promise.race([poll(), processes.failure]);
  };
  const has = (role: string, event: string, match: (e: ClientEvent) => boolean = () => true): boolean =>
    events().some((e) => e.role === role && e.event === event && match(e));

  let blocks: ReturnType<typeof setInterval> | undefined;
  /** What the run does before it mines each block: it keeps payments it has set aside out of the block. */
  let beforeBlock = (): Promise<void> => Promise.resolve();
  const mineBlocks = (): void => {
    blocks ??= setInterval(
      () =>
        void beforeBlock()
          .then(() => mine(rt))
          .catch(() => {}),
      REGTEST_BLOCK_MS,
    );
  };
  const pauseBlocks = (): void => {
    clearInterval(blocks);
    blocks = undefined;
  };
  const stopDeposits = new AbortController();
  let passed = false;
  await evm.testClient!.setIntervalMining({ interval: LOCAL_BLOCK_TIME_SEC });
  mineBlocks();
  try {
    void processes.start('relay', 'relay', { AZAD_RELAY_PORT: '0' });
    const relay = await Promise.race([processes.event('relay', 'listening', 50), processes.failure]);
    void processes.start('celestia', 'celestia-stand-in', { AZAD_CELESTIA_DIR: celestiaDir, AZAD_CELESTIA_PORT: '0', AZAD_CELESTIA_BLOCK_MS: String(CELESTIA_BLOCK_MS) });
    const celestia = await Promise.race([processes.event('celestia', 'listening', 50), processes.failure]);
    const env = {
      AZAD_EVM_URL: config.evm.url,
      AZAD_DEPLOYMENT: deploymentFile,
      AZAD_RPC_URL: config.rpc.url,
      AZAD_RPC_USER: config.rpc.user,
      AZAD_RPC_PASSWORD: config.rpc.password,
      AZAD_POLL_MS: String(POLL_MS),
      AZAD_RELAY_URL: String(relay.url),
      AZAD_FEE_RATE: String(FEE_RATE),
      // The chain makes a block every LOCAL_BLOCK_TIME_SEC, so a signer can time its first nonce post.
      AZAD_BLOCK_SECONDS: String(LOCAL_BLOCK_TIME_SEC),
    };
    for (let miner = 0; miner < MINERS; miner++) void processes.start(`signer-${miner}`, 'signer', { ...env, AZAD_MINER: String(miner) });
    void processes.start('helper', 'helper', env);
    void processes.start('header-relayer', 'header-relayer', env);
    void processes.start('blobstream-relayer', 'blobstream-relayer', { ...env, AZAD_CELESTIA_URL: String(celestia.url) });
    const unchecked = operatorAccounts.filter((_, i) => STAGE2_STEP6_OPERATORS[i]!.unchecked).map((a) => a.address);
    void processes.start('checker', 'checker', { ...env, AZAD_STATE_DIR: stateDir('checker'), AZAD_CHECKER_IGNORE: unchecked.join(',') });
    void processes.start('challenger', 'challenger', {
      ...env,
      AZAD_STATE_DIR: stateDir('challenger'),
      AZAD_CELESTIA_URL: String(celestia.url),
      AZAD_CHALLENGER_PLAN: planFile('challenger'),
    });
    STAGE2_STEP6_OPERATORS.forEach((o, i) => {
      void processes.start(`operator-${i}`, 'stage2-operator', {
        ...env,
        AZAD_OPERATOR: String(i),
        AZAD_STATE_DIR: stateDir(`operator-${i}`),
        AZAD_CELESTIA_URL: String(celestia.url),
        AZAD_OPERATOR_COPIES: String(o.copies),
        AZAD_OPERATOR_COMMITS: '1',
        AZAD_OPERATOR_FAULT: o.fault ?? '',
        AZAD_BOND_SHARES: String(BOND_SHARES),
        AZAD_OPERATOR_PLAN: planFile(`operator-${i}`),
      });
    });

    // 1. The stocks. The commits of operators 2, 5 and 6 fail on their own time and are checked at
    //    the end.
    await until('every good commit to clear', () => STOCKED.every((i) => has(`operator-${i}`, 'commit-cleared')));
    const stocksAt = seconds();
    log(`Every stock cleared after ${stocksAt} s`);

    // 2. Two batches of three requests, each queued in an epoch that can draw its three operators
    //    alone, early enough that the epoch's opening batches all three.
    const minted: Promise<DepositResult>[] = [];
    const requestIds: bigint[] = [];
    const drawn: number[][] = [];
    const batchesAt: number[] = [];
    const positions = async (): Promise<number[]> =>
      Promise.all(operatorAccounts.map(async (a) => Number((await read(addresses.challengeSet, 'ChallengeSet', 'operatorSlot', [a.address])) as bigint) - 1));
    for (const wanted of BATCH_OPERATORS) {
      if ((wanted as readonly number[]).includes(HELD_BACK)) writePlan(`operator-${HELD_BACK}`, {});
      const accounts = wanted.map((i) => operatorAccounts[i]!.address.toLowerCase());
      let epoch = 0n;
      await until(`an epoch that can draw operators ${wanted.join(', ')} alone, with time left to queue the requests`, async () => {
        const mining = await ceremony.selection.miningEpoch();
        const drawable = await drawableOperators(ceremony.selection, addresses.challengeSet, mining, BigInt(CASES_A_BATCH));
        if (drawable.size !== accounts.length || accounts.some((a) => drawable.get(a) !== BigInt(CASES_A_BATCH))) return false;
        const cutoff = (await read(addresses.selection, 'Selection', 'miningCutoff')) as bigint;
        const now = (await evm.publicClient.getBlock()).timestamp;
        if (cutoff === 0n || cutoff < now + QUEUE_MARGIN_SEC) return false;
        epoch = mining;
        return true;
      });
      log(`Queuing three requests while epoch ${epoch} is mined, which can draw operators ${wanted.join(', ')}`);
      const from = minted.length;
      for (let i = from; i < from + CASES_A_BATCH; i++) {
        const deposit = depositors[i]!.deposit({ signal: stopDeposits.signal });
        deposit.catch(() => {});
        minted.push(deposit);
        // One at a time: each request names the depositor's coin, which a scan of the node finds.
        await Promise.race([until(`depositor ${i}'s request`, () => has(`depositor-${i}`, 'request queued')), deposit]);
      }
      const queueId = BigInt(own.find((e) => e.role === `depositor-${from}` && e.event === 'request queued')!.queueId as bigint);
      // A request's ID comes with its batch, which keeps the depositors' order: the requests are all
      // public, so they share one queue.
      let first: bigint | undefined;
      await until(`the batch of depositor ${from}'s request`, async () => (first = (await ceremony.requests()).find((r) => r.queueId === queueId)?.id) !== undefined);
      let batch: OpenedBatch | undefined;
      await until(`the batch from request ${first}`, async () => {
        batch = await readBatch(evm, addresses.challengeSet, first!).catch(() => undefined);
        return batch !== undefined;
      });
      batchesAt.push(seconds());
      if (batch!.epoch !== epoch || batch!.count !== CASES_A_BATCH) {
        throw new Error(`Epoch ${batch!.epoch} batched ${batch!.count} requests from ${first}; the run needs all ${CASES_A_BATCH} in epoch ${epoch}`);
      }
      const at = await positions();
      for (let k = 0; k < CASES_A_BATCH; k++) {
        requestIds.push(first! + BigInt(k));
        drawn.push(assignedPlaces(batch!, k, s.operatorsPerRequest).map((p) => at.indexOf(p.operator)));
      }
      log(`The opening drew ${JSON.stringify(drawn.slice(from))}`);
    }
    const registered = await positions();

    const results = await Promise.race([Promise.all(minted), processes.failure]);
    const mintedAt = seconds();
    log(`Every deposit minted after ${mintedAt} s`);
    const deposits = Object.fromEntries(
      STAGE2_STEP6_CASES.map((name, i) => {
        const result = results.find((r) => r.requestId === requestIds[i])!;
        return [name, { txid: result.depositTxid, requestId: requestIds[i]!, operators: drawn[i]! }];
      }),
    ) as Stage2Step6Report['deposits'];
    const txid = (name: DepositCase): string => deposits[name].txid;
    const placeOf = (name: DepositCase, operator: number): number => deposits[name].operators.indexOf(operator);

    // 4. Five withdrawals, asked for by the first five depositors with the units they minted.
    const withdrawals = {} as Stage2Step6Report['withdrawals'];
    for (const [i, key] of WITHDRAWALS.entries()) {
      const user = depositorAccounts[i]!;
      const script = p2tr(pubSchnorr(randomPrivateKeyBytes()), undefined, config.network).script;
      await call(user, addresses.token, 'StubBridgedToken', 'approve', [addresses.desk, s.depositUnitSats]);
      const id = (await read(addresses.desk, 'WithdrawalDesk', 'withdrawalCount')) as bigint;
      await call(user, addresses.desk, 'WithdrawalDesk', 'requestWithdrawal', [hex(script), WITHDRAWAL_FEE_SATS]);
      withdrawals[key] = { id, user: user.address };
    }
    const W = Object.fromEntries(WITHDRAWALS.map((key) => [key, String(withdrawals[key].id)])) as Record<WithdrawalKey, string>;

    // 5. The plans, once the challenger has downloaded and checked every deposit's circuits. It
    // follows no claim while it checks a new deposit, which takes longer than the run's first
    // waiting period of a few blocks; on Bitcoin that period is two days. The challenger's plan
    // goes first, so it never challenges the claim it is late for.
    await until("the challenger's check of every deposit's circuits", () =>
      STAGE2_STEP6_CASES.every((name) => has('challenger', 'deposit-watched', (e) => e.deposit === txid(name))),
    );
    writePlan('challenger', {
      late: [`${txid('late')}/${placeOf('late', 1)}`],
      early: [`${txid('honest')}/${placeOf('honest', 0)}`],
      wrong: [`${txid('lostSeed')}/${placeOf('lostSeed', 0)}`],
    });
    const operator1: OperatorPlan = {
      falseClaims: [
        { deposit: txid('honest'), answer: 'other-proof' },
        { deposit: txid('grace'), answer: 'none' },
      ],
    };
    writePlan('operator-1', operator1);
    const operator0: OperatorPlan = {
      serve: [
        { withdrawal: W.A, deposit: txid('honest'), claimEarly: true, leaveProof: true },
        { withdrawal: W.C, deposit: txid('lostSeed'), loseSeed: true },
      ],
    };
    writePlan('operator-0', operator0);
    writePlan('operator-3', { falseClaims: [{ deposit: txid('alarm'), answer: 'own-proof' }] });
    writePlan('operator-4', {
      serve: [
        { withdrawal: W.B, deposit: txid('grace'), payLate: 'after-deadline' },
        { withdrawal: W.E, deposit: txid('late'), leaveProof: 'until-theft', rematch: txid('rematch') },
      ],
    });

    const paymentsOf = (operator: number, withdrawal: string): string[] => [
      ...new Set(
        events()
          .filter((e) => e.role === `operator-${operator}` && e.withdrawal === withdrawal && ['payment-sent', 'payment-fee-raised'].includes(e.event))
          .map((e) => e.payment as string),
      ),
    ];

    // 6a. W_A's payment, proven by a party other than its operator once the operator's claim is challenged.
    const proveByAnother = async (): Promise<void> => {
      await until("the challenge of operator 0's claim on the honest deposit", () =>
        has('challenger', 'claim-challenged', (e) => e.deposit === txid('honest') && e.place === placeOf('honest', 0)),
      );
      const confirmations = (await read(addresses.desk, 'WithdrawalDesk', 'PAYMENT_CONFIRMATIONS')) as bigint;
      let proven: { payment: string; at: ProvenInclusion } | undefined;
      await until(`a proof of operator 0's payment of withdrawal ${W.A}`, async () => {
        for (const payment of paymentsOf(0, W.A)) {
          const at = await provenInclusion(evm, addresses.headers, rt.node, payment, confirmations);
          if (at) proven = { payment, at };
        }
        return proven !== undefined;
      });
      const tx = await txOf(rt.node, proven!.payment);
      await call(deployer, addresses.desk, 'WithdrawalDesk', 'provePayment', [withdrawals.A.id, BigInt(registered[0]!), unsigned(hexToBytes(tx!.hex)), proven!.at]);
      own.push({ role: 'run', event: 'payment-proven-by-another', withdrawal: W.A, payment: proven!.payment });
      log(`Withdrawal ${W.A}: operator 0's payment proven by another party`);
    };

    // 6b. Operator 1 claims the late deposit only once operator 4's reservation of W_E names it: an
    //     operator reserves no deposit that another operator's claim can still take.
    const takeLate = async (): Promise<void> => {
      await until(`operator 4's reservation of withdrawal ${W.E}`, () => has('operator-4', 'reserved', (e) => e.withdrawal === W.E));
      operator1.falseClaims!.push({ deposit: txid('late'), answer: 'none' });
      writePlan('operator-1', operator1);
    };

    // 6c. W_D: operator 0 reserves and pays, but its payment is kept out of blocks. Its client raises
    //     the payment's fee each block near the deadline, so each new payment is set aside before
    //     the next block is mined, and takes the coins back once the payment cannot be proven in
    //     time. Operator 1 serves W_D once operator 0's reservation has run out.
    const keptOut = new Set<string>();
    const keepOutOfBlocks = async (): Promise<void> => {
      for (const payment of paymentsOf(0, W.D)) {
        if (keptOut.has(payment)) continue;
        await rt.node.call('prioritisetransaction', [payment, 0, -100_000_000]);
        keptOut.add(payment);
        log(`Withdrawal ${W.D}: operator 0's payment ${payment} is kept out of blocks`);
      }
    };
    beforeBlock = keepOutOfBlocks;
    const handOver = async (): Promise<void> => {
      pauseBlocks();
      try {
        writePlan('operator-0', { serve: [...operator0.serve!, { withdrawal: W.D, deposit: txid('rematch') }] });
        await until(`operator 0's payment of withdrawal ${W.D}`, () => paymentsOf(0, W.D).length > 0);
        await keepOutOfBlocks();
      } finally {
        mineBlocks();
      }
      await until(`operator 0's reservation of withdrawal ${W.D} to run out`, async () => (await read(addresses.desk, 'WithdrawalDesk', 'isAbandoned', [withdrawals.D.id])) as boolean);
      operator1.serve = [{ withdrawal: W.D, deposit: txid('lostSeed'), payLate: 'near-the-end' }];
      writePlan('operator-1', operator1);
    };

    // 7. Every deposit settled: paid out to an operator the portal allows, or stolen, with no share
    //    left locked behind it, so every claim the challenger stopped is proven failed too.
    const statusOf = async (name: DepositCase): Promise<number> =>
      Number(((await read(addresses.portal, 'ChallengePortal', 'depositOf', [inputOrder(txid(name))])) as { status: number }).status);
    const settled = async (): Promise<boolean> => {
      await keepOutOfBlocks();
      for (const name of STAGE2_STEP6_CASES) if ((await statusOf(name)) < 2) return false;
      for (const position of registered) {
        if (((await read(addresses.portal, 'ChallengePortal', 'lockedOf', [BigInt(position)])) as bigint) !== 0n) return false;
      }
      const aboutOperator = (i: number) => (e: ClientEvent) => String(e.operator).toLowerCase() === operatorAccounts[i]!.address.toLowerCase();
      return (
        has('operator-0', 'payment-withdrawn', (e) => e.withdrawal === W.D) &&
        has('checker', 'mismatch-proven', aboutOperator(CAUGHT)) &&
        has('checker', 'deadline-settled', aboutOperator(SILENT)) &&
        has('challenger', 'place-challenged', aboutOperator(FALSE_PLACE))
      );
    };
    await Promise.all([proveByAnother(), takeLate(), handOver(), until('every deposit to be settled', settled)]);
    const settledAt = seconds();
    log(`Every case settled after ${settledAt} s`);

    passed = true;
    return {
      addresses,
      fromBlock: evm.fromBlock,
      processes: processes.roles,
      accounts: operatorAccounts.map((a) => a.address),
      positions: registered,
      deposits,
      withdrawals,
      mintGas: await mintGasOf(evm, addresses.portal),
      placeGas: await placeGasOf(evm, addresses.circuitCheck),
      events: events(),
      timings: { stocks: stocksAt, batches: batchesAt, minted: mintedAt, settled: settledAt },
    };
  } finally {
    stopDeposits.abort();
    processes.stop();
    pauseBlocks();
    // When the chain itself has gone away, the error that ended the run is the one to report.
    await evm.testClient!.setAutomine(true).catch((err: unknown) => log(`Automine was not turned back on: ${(err as Error).message.split('\n')[0]}`));
    // A circuit program a stopped process started can still hold a file for a moment, and a folder
    // left behind is no reason to fail a run that passed.
    if (passed) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      } catch (err) {
        log(`The run folder ${dir} was not removed: ${(err as Error).message}`);
      }
    }
  }
}

/** Gas each mint used, from the receipts of the transactions that logged the portal's `Minted`. */
async function mintGasOf(evm: Evm, portal: Address): Promise<bigint[]> {
  const abi = loadArtifact('ChallengePortal').abi;
  const mints = (await evm.logs(portal)).filter((log) => {
    try {
      return decodeEventLog({ abi, data: log.data, topics: log.topics }).eventName === 'Minted';
    } catch {
      return false;
    }
  });
  return Promise.all(mints.map(async (log) => (await evm.publicClient.getTransactionReceipt({ hash: log.transactionHash! })).gasUsed));
}

/**
 * Gas of each report of places and of each challenge of a place, from the receipts of the
 * transactions that logged the circuit check's `PlacesReported`, and of those that called
 * `challengePlace` and logged its `BondForfeited`.
 */
async function placeGasOf(evm: Evm, circuitCheck: Address): Promise<Stage2Step6Report['placeGas']> {
  const abi = loadArtifact('CircuitCheck').abi;
  const gasOf = async (hash: Hex): Promise<bigint> => (await evm.publicClient.getTransactionReceipt({ hash })).gasUsed;
  const found: Stage2Step6Report['placeGas'] = { reports: [], challenges: [] };
  for (const log of await evm.logs(circuitCheck)) {
    let event: { eventName: string; args: Record<string, unknown> };
    try {
      event = decodeEventLog({ abi, data: log.data, topics: log.topics }) as unknown as typeof event;
    } catch {
      continue;
    }
    const hash = log.transactionHash!;
    if (event.eventName === 'PlacesReported') {
      found.reports.push({ places: (((event.args.places as Hex).length - 2) / 2) / BLOB_PLACE_BYTES, gas: await gasOf(hash) });
    } else if (event.eventName === 'BondForfeited') {
      const tx = await evm.publicClient.getTransaction({ hash });
      if (decodeFunctionData({ abi, data: tx.input }).functionName === 'challengePlace') found.challenges.push(await gasOf(hash));
    }
  }
  return found;
}

/**
 * Sends each payment from the harness wallet and confirms them all. A wallet send takes each
 * address once, so the payments go out in rounds, a block apiece.
 */
async function fund(rt: Regtest, payments: { address: string; sats: bigint }[]): Promise<void> {
  const rounds: Map<string, bigint>[] = [];
  for (const p of payments) {
    let round = rounds.find((r) => !r.has(p.address));
    if (!round) rounds.push((round = new Map()));
    round.set(p.address, p.sats);
  }
  for (const round of rounds) {
    await rt.wallet.call('sendmany', ['', Object.fromEntries([...round].map(([address, sats]) => [address, satsToBtcString(sats)]))]);
    await mine(rt);
  }
}
