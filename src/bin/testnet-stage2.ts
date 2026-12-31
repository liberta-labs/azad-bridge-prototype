// Stage 2's testnet run (SPEC.md section 12, "Stage 2 build order", steps 7 and 7f) as a command:
// the rounds of src/stage2Rounds.ts on Sepolia or Hoodi, a public Bitcoin test network and Celestia's Mocha.
// The Bitcoin network is the public signet, or testnet4 when AZAD_BITCOIN_NETWORK says so.
//
//   npm run testnet:stage2 -- init     name the Celestia relayer in .env, and show the run's
//                                      accounts and the steps before a run
//   npm run testnet:stage2 -- fund     hand ETH from the funder to the run's accounts, and gather
//                                      the coins of the depositor's faucet addresses into its
//                                      wallet
//   npm run testnet:stage2 -- status   show the deployment, the balances on the three networks
//                                      and where the run stands
//   npm run testnet:stage2 -- run      run the rounds, or go on with them from where the run's
//                                      folder says they stand
//   npm run testnet:stage2 -- jobs     show the SP1 proofs the run waits on, and where each goes
//
// It reads .env, which "npm run testnet -- init" makes, and the stage 2 deployment record that
// "make deploy-stage2-testnet-run" writes in contracts/. The seed phrase is never printed.
// Testnets only.
//
//   AZAD_CELESTIA_RPC      the Mocha node's JSON-RPC URL. Default http://127.0.0.1:26658, the node
//                          "npm run mocha:up" starts. STUB: its key pays for every operator's
//                          blobs.
//   AZAD_BITCOIN_NETWORK   "signet", the default, or "testnet4", with the node AZAD_RPC_URL names
//                          on it. A run keeps to the network it started on.
//   AZAD_FUND_DIVISOR      what "fund" and "status" divide each account's ETH target by, a whole
//                          number of 1 or more. Default 20 on Sepolia, whose fees have been a small
//                          fraction of Hoodi's, and 1 on Hoodi (src/funding.ts).
//   AZAD_FEE_RATE          the fee rate of the run's Bitcoin transactions, in sat/vB. Default 2.
//   AZAD_DEPOSIT_FEE_SATS  the fee of each deposit transaction, in satoshis. Default 1000.
//   CIRCUIT_PROGRAM        the circuit program (src/circuitProgram.ts), in .env or the shell.
//                          "run" needs it.
//   CELESTIA_STAND_IN      the program built from rust/celestia-stand-in (src/celestiaStandIn.ts),
//                          in .env or the shell. "run" needs it: the challenger's proof of a false
//                          place runs it on the block the place is in.
//   AZAD_ZBTC_CLIENT       the command that runs zBTC's client (aztec/scripts/client.sh) on Aztec's
//                          public testnet, in .env or the shell. .env.example has its form in the run
//                          image and through WSL. With it, and a deployment with a gate to Aztec, the
//                          run adds the private round (SPEC.md section 12, stage 2 build order step 7e).
//   AZAD_ROUNDS            "all", the default; "private": the private round alone, with its three
//                          operators and none of the faults, which needs AZAD_ZBTC_CLIENT; or
//                          "proof": the rounds whose answers post proof transactions alone, with
//                          their four operators, as step 7f runs them on testnet4; or "proven": the
//                          honest claim alone (step 7i). Where proof transactions are mined, the
//                          honest claim's answer is a real proof of the reduced proof program, whose
//                          key every public testnet's judge takes, and the other answers reveal the
//                          same proof. Such a run needs DEPLOYER_ADDRESS, and checks the program's
//                          input in SP1's executor when WITHDRAWAL_PROGRAM names rust/circuit-check's
//                          `withdrawal` built for the deployment's deposit unit. "run" stops at once
//                          where the deployment's judge takes another program than the pinned build
//                          for its unit, or WITHDRAWAL_PROGRAM names a build for another unit, and
//                          "status" says so. Or "short": one deposit, one withdrawal and the payout
//                          that repays its operator, with three operators and no fault. It takes no
//                          GPU on any network, and a deployment made with one of the short settings
//                          files is the quickest for it (docs/settings.md).
//   AZAD_BLOBSTREAM_EVERY  the least time between two of the Celestia relayer's ranges, in seconds.
//                          Default 600. The operators' copies wait for a range before they count, and
//                          each range costs gas.
//   AZAD_WITHOUT_CAUGHT    "1" leaves operator 2, whose bad copy the checker catches, out of a run of
//                          every round, with its fault: SP1's judge takes that mismatch only with a
//                          proof made on a GPU. The run's last check then covers the other two faults.
//   AZAD_ENV_FILE          the settings file in place of .env, relative to the project root: a
//                          run on testnet4 keeps its own (.env.testnet4), with its own
//                          AZAD_DEPLOYMENT, the record "make deploy-stage2-testnet4-run" writes.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, formatEther, getAddress, http, parseEther, type Address } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { hoodi, sepolia } from 'viem/chains';
import { clientAztecSide } from '../aztecSide.ts';
import { bytesToHex } from '../bytes.ts';
import { CelestiaLightNode, MAX_LAG } from '../celestiaLightNode.ts';
import { requireBeaconNode } from '../ceremonyClient.ts';
import { reason, redactUrls, stopSignal } from '../clients/common.ts';
import { SIGNET, TAPROOT_DUST_SATS } from '../config.ts';
import { ANVIL_CHAIN_ID, connectEvm, loadArtifact, type Evm } from '../evm.ts';
import { funderShort, targetWei } from '../funding.ts';
import { proverCommands } from '../gpuRental.ts';
import { judgeOf, type Judge } from '../judge.ts';
import {
  bitcoinNetworkOf,
  challengerBitcoinKey,
  connectBitcoin,
  connectClient,
  depositorKeyOf,
  envFilePath,
  howToStart,
  loadEnvFile,
  operatorBitcoinKey,
  publicBitcoinNetwork,
  readDeployment,
  ROLES,
  type BitcoinNetworkName,
  type ClientNetwork,
  type Deployment,
} from '../network.ts';
import { OperatorWallet, scanFor, spendCoins } from '../operatorWallet.ts';
import { readStage2Contracts, type Stage2Contracts } from '../stage2Chain.ts';
import { MINERS, provenRefusal, readRoundsState, runRounds, shapeOf, type ProofJob, type RoundsKit, type RunShape } from '../stage2Rounds.ts';
import { buildRefusal, programBuild, stubFinalityAddress, vouchForStateRoot, withdrawalProgram } from '../withdrawalProof.ts';

/** The depositor's faucet addresses: the indices of its key after its wallet's (network.ts). */
const FAUCET_INDICES = [1, 2, 3];
/**
 * What each account is topped up to, in ETH, when it holds less than half of it, divided for the chain
 * and by AZAD_FUND_DIVISOR as src/funding.ts says. A run takes a day
 * or more of epochs, and the accounts that send in every one need the most: the helper opens each
 * epoch, posts the committee's signatures and claims the rewards of the epoch's places, and every
 * miner submits each place it mines. An operator that is drawn stands in the epochs of its rounds, while one whose commit
 * fails sends a few calls in all. The relayers post every few minutes, and the rest send a few calls
 * a round. `status` marks an account that runs low, and `fund` can be run again during a run.
 */
const TARGET_ETH = {
  helper: '0.3',
  depositor: '0.03',
  headerRelayer: '0.05',
  celestiaRelayer: '0.05',
  miner: '0.2',
  drawnOperator: '0.06',
  failingOperator: '0.02',
  challenger: '0.03',
  checker: '0.02',
  deployer: '0.1',
} as const;
/** What the funder keeps after the top-ups: the run proves a payment as another party from its account. It is divided as the targets are (targetWei). */
const FUNDER_KEEPS_ETH = '0.05';
/** How long one start of the run may take. Its rounds take a day or more of Bitcoin blocks. */
const RUN_TIMEOUT_MS = 48 * 60 * 60 * 1000;
/** How long after a process exits it starts again: a run of a day outlives a node that is away for a while. */
const RESTART_MS = 30_000;
/** The least time left before mining for an epoch closes, in seconds, for the run to queue a round's requests in it. Each request is one transaction on the L1. */
const QUEUE_MARGIN_SEC = 120n;
/**
 * Whether the rounds whose answers post proof transactions run on a network. A proof transaction
 * pays no fee and is version 2. Public signet's miner runs a Bitcoin Core release that does not
 * take such a parent with the child that pays for it (SPEC.md section 12, stage 2's build order
 * step 7), so on signet the run sets those rounds aside, and runs their one case that posts none,
 * the late challenger, on its own after the others. Testnet4's miners take it (step 7f).
 */
function proofRoundsOn(network: BitcoinNetworkName): boolean {
  return network !== 'signet';
}
/** The least time between two of the Celestia relayer's ranges, in seconds, where AZAD_BLOBSTREAM_EVERY sets none. Each range costs gas on the L1. */
const BLOBSTREAM_EVERY_SEC = 600;
/**
 * How many blocks under testnet4's tip the challenger's scan for claims starts when its folder keeps none,
 * where the settings do not say (AZAD_SCAN_BACK_BLOCKS): eight times the 1008 of a week at Bitcoin's pace.
 * Most testnet4 blocks are mined at difficulty 1, so a week there is more blocks than that, and the run's
 * deployment counts every window in Bitcoin blocks eight times over for the same reason
 * (`_testnet4RunFigures` in contracts/script/HelperConfigStage2.s.sol).
 */
const TESTNET4_SCAN_BACK_BLOCKS = 8 * 1008;
const DEFAULT_CELESTIA_RPC = 'http://127.0.0.1:26658';
/**
 * A claim's first wait this long, a day of ten-minute blocks, marks a deployment with the spec's
 * starting figures, under which the rounds would take weeks.
 */
const LONG_WAIT_BLOCKS = 144;
/** The slot time of Hoodi and Sepolia, in seconds. The circuit check's windows are counted in their blocks. */
const ETH_BLOCK_SEC = 12;
const ROLE_WIDTH = 24;

const print = (line = ''): void => console.log(line);
const bigints = (_: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v);
const tia = (utia: bigint): string => (Number(utia) / 1e6).toFixed(3);

/** A warning for a Mocha node too far behind the network to send blobs (CelestiaLightNode.submit). */
const lagNote = (head: bigint, network: bigint): string =>
  network - head > MAX_LAG ? ` (${network - head} blocks behind: it sends no blob until it catches up)` : '';

function seedPhrase(): string {
  loadEnvFile();
  const seed = process.env.AZAD_SEED_PHRASE;
  if (!seed) throw new Error('.env has no AZAD_SEED_PHRASE. Run "npm run testnet -- init" first.');
  return seed;
}

/**
 * What a run needs to make the reduced proof program's input for its honest claim: the word of the finality key
 * the program names (STUB: a key whose secret is public), the deployer that created the contracts,
 * and, when WITHDRAWAL_PROGRAM is set, the program to check the input in.
 */
function withdrawalProofKit(): NonNullable<RoundsKit['withdrawalProof']> {
  const deployer = process.env.DEPLOYER_ADDRESS?.trim();
  if (!deployer) throw new Error("A run whose answers post proofs needs DEPLOYER_ADDRESS: the reduced proof program finds the contracts it reads from the deployer");
  return {
    vouch: (chainId, blockNumber, stateRoot) => vouchForStateRoot(chainId, blockNumber, stateRoot),
    deployer: getAddress(deployer),
    ...(process.env.WITHDRAWAL_PROGRAM ? { program: withdrawalProgram() } : {}),
  };
}

function evmUrl(): string {
  loadEnvFile();
  const url = process.env.AZAD_EVM_URL;
  if (!url) throw new Error('Set AZAD_EVM_URL in .env to a Sepolia or Hoodi RPC URL.');
  return url;
}

const celestiaRpc = (): string => process.env.AZAD_CELESTIA_RPC || DEFAULT_CELESTIA_RPC;

function feeRate(): number {
  const rate = Number(process.env.AZAD_FEE_RATE ?? 2);
  if (!(rate > 0)) throw new Error('Set AZAD_FEE_RATE to a fee rate in sat/vB above zero');
  return rate;
}

/** Where the deploy script records the stage 2 contracts of a chain. */
function recordPath(chainId: number): string {
  return fileURLToPath(new URL(`../../contracts/deployments/${chainId}-stage2.json`, import.meta.url));
}

/** The run's folder for a deployment: its state, its events, its log, each client's folder and the SP1 proofs. */
function runFolder(deployment: Deployment): string {
  return fileURLToPath(new URL(`../../.state/${deployment.chainId}-${deployment.portal.toLowerCase()}-rounds`, import.meta.url));
}

/** Which rounds the run makes (AZAD_ROUNDS): all of them, the private round alone, the proof rounds alone, the honest claim with a real proof alone, or the short round alone. */
function roundsSetting(): 'all' | 'private' | 'proof' | 'proven' | 'short' {
  const rounds = process.env.AZAD_ROUNDS?.trim() || 'all';
  if (rounds !== 'all' && rounds !== 'private' && rounds !== 'proof' && rounds !== 'proven' && rounds !== 'short') {
    throw new Error(`AZAD_ROUNDS must be "all", "private", "proof", "proven" or "short", not "${rounds}"`);
  }
  if (rounds === 'private' && !process.env.AZAD_ZBTC_CLIENT) throw new Error('AZAD_ROUNDS=private needs AZAD_ZBTC_CLIENT');
  return rounds;
}

/** Whether the run makes the private round alone (AZAD_ROUNDS). */
function privateOnly(): boolean {
  return roundsSetting() === 'private';
}

/** Whether the run makes the rounds whose answers post proof transactions alone (AZAD_ROUNDS). */
function proofOnly(): boolean {
  return roundsSetting() === 'proof';
}

/** Whether a run of every round leaves out the operator whose bad copy the checker catches (AZAD_WITHOUT_CAUGHT). */
function withoutCaught(): boolean {
  return process.env.AZAD_WITHOUT_CAUGHT?.trim() === '1';
}

/** Whether the run makes the honest round alone, answered with a real proof of the reduced proof program (AZAD_ROUNDS). */
function provenOnly(): boolean {
  return roundsSetting() === 'proven';
}

/** Whether the run makes the short round alone (AZAD_ROUNDS). */
function shortOnly(): boolean {
  return roundsSetting() === 'short';
}

/**
 * Whether the run makes a round whose answers post proofs, and so takes the reduced proof program's
 * settings (RoundsKit.withdrawalProof): the honest claim alone on any network, which then has to be one
 * whose miners take proof transactions, or the proof rounds or every round on such a network.
 */
function provesWithdrawals(network: BitcoinNetworkName): boolean {
  const rounds = roundsSetting();
  return rounds === 'proven' || ((rounds === 'all' || rounds === 'proof') && proofRoundsOn(network));
}

/**
 * The make command that deploys for this run on chain `chainId`: a run on testnet4 has a target and a
 * settings file of its own, and the short round is quickest with the short figures of its network. The Makefile's gas limits leave room for Sepolia's price of deployed
 * code, and on Hoodi the largest contracts' limits would pass its block gas limit, so a deploy there
 * takes forge's own figure (contracts/Makefile, GAS_MULTIPLIER).
 */
function deployCommand(chainId: number): string {
  const command =
    provenOnly() || proofOnly()
      ? 'make deploy-stage2-testnet4-run ENV_FILE=../.env.testnet4'
      : shortOnly()
        ? publicBitcoinNetwork() === 'testnet4'
          ? 'make deploy-stage2-testnet4-run ENV_FILE=../.env.testnet4 SETTINGS=settings/short-testnet4.toml'
          : 'make deploy-stage2-testnet-run SETTINGS=settings/short-signet.toml'
        : 'make deploy-stage2-testnet-run';
  return chainId === hoodi.id ? `${command} GAS_MULTIPLIER=130` : command;
}

/**
 * Why the pinned build of the reduced proof program for the testnet4 run's deposit unit could answer no
 * challenge, as far as it shows before there is a deployment: none is pinned. The deploy refuses then too.
 */
function pinnedBuildRefusal(): string | undefined {
  const build = programBuild('withdrawalTestnet4');
  return buildRefusal(build, { claimKey: build.key, finality: stubFinalityAddress(), depositUnitSats: build.depositUnitSats });
}

/** The run's shape on `evm`'s Bitcoin network, by its settings (shapeOf). */
function runShape(evm: Evm): RunShape {
  const network = bitcoinNetworkOf(evm).name;
  return shapeOf(proofRoundsOn(network), process.env.AZAD_ZBTC_CLIENT !== undefined, privateOnly(), proofOnly(), provenOnly(), withoutCaught(), shortOnly());
}

/** The run's EVM accounts but the funder's, with what `fund` tops each up to. `at` gives the address of the account at an index. */
function runAccounts(at: (index: number) => Address, shape: RunShape): { role: string; address: Address; target: string }[] {
  const accounts: { role: string; address: Address; target: string }[] = [
    { role: 'helper', address: at(ROLES.helper), target: TARGET_ETH.helper },
    // It sends the helper's calls while the committee's word waits in a call of the helper's own account.
    { role: "helper's second account", address: at(ROLES.helperSecond), target: TARGET_ETH.helper },
    { role: 'depositor', address: at(ROLES.depositor), target: TARGET_ETH.depositor },
    { role: 'header relayer (STUB)', address: at(ROLES.headerRelayer), target: TARGET_ETH.headerRelayer },
    { role: 'Celestia relayer (STUB)', address: at(ROLES.celestiaRelayer), target: TARGET_ETH.celestiaRelayer },
    ...Array.from({ length: MINERS }, (_, i) => ({ role: `miner ${i}`, address: at(ROLES.firstMiner + i), target: TARGET_ETH.miner })),
    ...[...shape.operators.keys()].map((i) => ({
      role: `operator ${i}`,
      address: at(ROLES.firstOperator + i),
      target: shape.rounds.some((r) => r.operators.includes(i)) ? TARGET_ETH.drawnOperator : TARGET_ETH.failingOperator,
    })),
    { role: 'challenger', address: at(ROLES.challenger), target: TARGET_ETH.challenger },
    { role: 'checker', address: at(ROLES.checker), target: TARGET_ETH.checker },
  ];
  const deployer = process.env.DEPLOYER_ADDRESS?.trim();
  if (!deployer) return accounts;
  const address = getAddress(deployer);
  // The deployer may be one of the run's own accounts, which is then topped up once, to the larger target.
  const same = accounts.find((a) => a.address.toLowerCase() === address.toLowerCase());
  if (!same) return [...accounts, { role: 'deployer', address, target: TARGET_ETH.deployer }];
  same.role = `${same.role} and deployer`;
  if (parseEther(TARGET_ETH.deployer) > parseEther(same.target)) same.target = TARGET_ETH.deployer;
  return accounts;
}

/** The run's Bitcoin wallets, by the part each plays. */
function bitcoinWallets(evm: Evm, seed: string): { role: string; wallet: OperatorWallet }[] {
  const network = bitcoinNetworkOf(evm).params;
  return [
    { role: 'depositor', wallet: new OperatorWallet(depositorKeyOf(seed), network) },
    ...FAUCET_INDICES.map((i) => ({ role: `faucet address ${i}`, wallet: new OperatorWallet(depositorKeyOf(seed, i), network) })),
    ...[...runShape(evm).operators.keys()].map((i) => ({ role: `operator ${i}`, wallet: new OperatorWallet(operatorBitcoinKey(evm, i), network) })),
    { role: 'challenger', wallet: new OperatorWallet(challengerBitcoinKey(evm), network) },
  ];
}

/** The chain .env names, and the stage 2 deployment recorded for it, when there is one. */
async function chainAndRecord(): Promise<{ evm: Evm; record: string; deployment?: Deployment }> {
  const evm = await connectEvm({ url: evmUrl(), seedPhrase: seedPhrase(), fromBlock: 0n });
  if (evm.chain.id === ANVIL_CHAIN_ID) throw new Error('AZAD_EVM_URL points at a local chain. The dry run of the rounds on one is test/regtest/stage2-rounds.test.ts.');
  const record = process.env.AZAD_DEPLOYMENT || recordPath(evm.chain.id);
  return { evm, record, deployment: existsSync(record) ? readDeployment(record) : undefined };
}

/** Connects as a client of the stage 2 deployment, as the run's processes do. */
async function connectStage2(): Promise<{ net: ClientNetwork; record: string; contracts: Stage2Contracts; folder: string }> {
  const { evm, record, deployment } = await chainAndRecord();
  if (!deployment) throw new Error(`No stage 2 deployment record at ${record}. Deploy first: "${deployCommand(evm.chain.id)}" in contracts/.`);
  // The processes the run starts read the same record.
  process.env.AZAD_DEPLOYMENT = record;
  const net = await connectClient();
  const contracts = await readStage2Contracts(net.evm, net.deployment.portal);
  return { net, record, contracts, folder: runFolder(deployment) };
}

type Stage2Settings = {
  judge: Judge['kind'];
  /** The one address the header source takes Bitcoin's headers from. */
  headerRelayer: Address;
  /** The one address the light client takes Celestia's data roots from. */
  celestiaRelayer: Address;
  firstWaitBlocks: number;
  secondWaitBlocks: number;
  reservationBlocks: bigint;
  seedWindow: bigint;
  disputeWindow: bigint;
};

async function settingsOf(evm: Evm, c: Stage2Contracts): Promise<Stage2Settings> {
  const read = (address: Address, contract: string, functionName: string): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName });
  return {
    judge: (await judgeOf(evm, c.circuitCheck)).kind,
    headerRelayer: (await read(c.headers, 'StubHeaderSource', 'RELAYER')) as Address,
    celestiaRelayer: (await read(c.lightClient, 'StubBlobstream', 'RELAYER')) as Address,
    firstWaitBlocks: Number(await read(c.challengeSet, 'ChallengeSet', 'FIRST_WAIT_BLOCKS')),
    secondWaitBlocks: Number(await read(c.challengeSet, 'ChallengeSet', 'SECOND_WAIT_BLOCKS')),
    reservationBlocks: (await read(c.desk, 'WithdrawalDesk', 'RESERVATION_BLOCKS')) as bigint,
    seedWindow: (await read(c.circuitCheck, 'CircuitCheck', 'SEED_WINDOW')) as bigint,
    disputeWindow: (await read(c.circuitCheck, 'CircuitCheck', 'DISPUTE_WINDOW')) as bigint,
  };
}

/** How long a place's credit counts on a deployment, how long its operators' list is, and the shortest an epoch can be, in seconds. */
async function creditOf(evm: Evm, ceremony: Address): Promise<{ window: number; operatorPlaces: number; epochSec: number }> {
  const read = (address: Address, contract: string, functionName: string): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName });
  const selection = (await read(ceremony, 'Ceremony', 'SELECTION')) as Address;
  const [window, operatorPlaces, mining, reveals] = await Promise.all(
    ['CREDIT_WINDOW', 'OPERATOR_PLACES', 'MIN_EPOCH_TIME', 'REVEAL_WINDOW'].map((name) => read(selection, 'Selection', name)),
  );
  return { window: Number(window), operatorPlaces: Number(operatorPlaces), epochSec: Number(mining) + Number(reveals) };
}

/** What keeps the run from using a deployment: anything not made for the testnet run with this seed phrase's relayers. */
function problemsOf(s: Stage2Settings, evm: Evm): string[] {
  const problems: string[] = [];
  const same = (a: Address, b: Address): boolean => a.toLowerCase() === b.toLowerCase();
  const headerRelayer = evm.account(ROLES.headerRelayer).address;
  if (!same(s.headerRelayer, headerRelayer)) {
    problems.push(`The header source trusts ${s.headerRelayer}, not this seed phrase's header relayer ${headerRelayer}. Redeploy with HEADER_RELAYER from .env.`);
  }
  const celestiaRelayer = evm.account(ROLES.celestiaRelayer).address;
  if (!same(s.celestiaRelayer, celestiaRelayer)) {
    problems.push(`The light client takes data roots from ${s.celestiaRelayer}, not this seed phrase's Celestia relayer ${celestiaRelayer}. Run "npm run testnet:stage2 -- init", then redeploy.`);
  }
  if (s.judge !== 'sp1') problems.push('The circuit check\'s judge is the stand-in (STUB), and the testnet run is made for SP1\'s. Redeploy with "make deploy-stage2-testnet-run".');
  if (s.firstWaitBlocks >= LONG_WAIT_BLOCKS) {
    problems.push(`A claim's first wait is ${s.firstWaitBlocks} Bitcoin blocks: the spec's starting figures, not the testnet run's. Redeploy with "make deploy-stage2-testnet-run".`);
  }
  return problems;
}

/** Names this seed phrase's Celestia relayer in .env, for the deploy script, and shows the run's accounts and next steps. */
function init(): void {
  const path = envFilePath();
  if (!existsSync(path)) throw new Error('There is no .env. Run "npm run testnet -- init" first: it makes the seed phrase the run\'s accounts come from.');
  const seed = seedPhrase();
  const relayer = mnemonicToAccount(seed, { addressIndex: ROLES.celestiaRelayer }).address;
  const text = readFileSync(path, 'utf8');
  const named = /^CELESTIA_RELAYER=(.*)$/m.exec(text)?.[1]?.trim();
  if (named?.toLowerCase() === relayer.toLowerCase()) {
    print('.env names the Celestia relayer already.');
  } else {
    const entry = `CELESTIA_RELAYER=${relayer}`;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    // The line is replaced where it stands, or added at the end.
    writeFileSync(path, named !== undefined ? text.replace(/^CELESTIA_RELAYER=.*$/m, entry) : `${text}${text === '' || text.endsWith('\n') ? '' : eol}${entry}${eol}`);
    print(named ? `.env named ${named} as the Celestia relayer. It now names this seed phrase's, ${relayer}.` : `Added ${entry} to .env.`);
  }
  const at = (index: number): Address => mnemonicToAccount(seed, { addressIndex: index }).address;
  print();
  print('The run\'s accounts, the same on Hoodi and Sepolia. "fund" tops the others up from the funder:');
  print(`  ${'funder'.padEnd(ROLE_WIDTH)} ${at(ROLES.funder)}`);
  // Which rounds take proof transactions does not change which accounts the run has, and neither does
  // which program their proofs are of.
  const shape = shapeOf(true, process.env.AZAD_ZBTC_CLIENT !== undefined, privateOnly(), proofOnly(), provenOnly(), withoutCaught(), shortOnly());
  for (const a of runAccounts(at, shape)) print(`  ${a.role.padEnd(ROLE_WIDTH)} ${a.address}`);
  print();
  print('Bitcoin, signet or testnet4. The depositor\'s wallet pays out each round\'s coins, and "fund" gathers the faucet addresses\' coins into it:');
  for (const i of [0, ...FAUCET_INDICES]) print(`  ${(i === 0 ? 'depositor' : `faucet address ${i}`).padEnd(ROLE_WIDTH)} ${new OperatorWallet(depositorKeyOf(seed, i), SIGNET).address}`);
  print();
  print('Next:');
  print('  1. npm run testnet:stage2 -- fund. It sends the deployer its ETH too when DEPLOYER_ADDRESS is set in .env.');
  print(`  2. In contracts/, run "${deployCommand(sepolia.id)}". It asks for the keystore password.`);
  const network = publicBitcoinNetwork();
  print(`  3. Start the ${network} node (AZAD_BITCOIN_NETWORK in .env chooses signet or testnet4) and the Mocha node, if they are not running.`);
  print(`     ${howToStart(network, 'mocha')}`);
  print('  4. npm run testnet:stage2 -- status, and fix each line it marks.');
  print('  5. Set CIRCUIT_PROGRAM, then npm run testnet:stage2 -- run. Stop it with Ctrl-C at any time, and run it again to go on.');
}

/** Tops up the run's accounts from the funder, and gathers the faucet addresses' coins into the depositor's wallet. */
async function fund(): Promise<void> {
  const { evm } = await chainAndRecord();
  const seed = seedPhrase();
  print('ETH, from the funder:');
  const wanted: { role: string; address: Address; target: string; value: bigint }[] = [];
  for (const a of runAccounts((i) => evm.account(i).address, runShape(evm))) {
    const balance = await evm.publicClient.getBalance({ address: a.address });
    const target = targetWei(a.target, evm.chain.id);
    if (balance >= target / 2n) print(`  ${a.role.padEnd(ROLE_WIDTH)} has ${formatEther(balance)} ETH`);
    else wanted.push({ ...a, target: formatEther(target), value: target - balance });
  }
  if (!process.env.DEPLOYER_ADDRESS?.trim()) print(`  ${'deployer'.padEnd(ROLE_WIDTH)} not topped up: DEPLOYER_ADDRESS is not set in .env`);
  const funder = evm.account(ROLES.funder);
  const total = wanted.reduce((sum, w) => sum + w.value, 0n);
  const held = await evm.publicClient.getBalance({ address: funder.address });
  const short = wanted.length > 0 ? funderShort(funder.address, evm.chain.name, held, total, targetWei(FUNDER_KEEPS_ETH, evm.chain.id)) : undefined;
  if (short) {
    for (const line of short) print(`  ${line}`);
  } else {
    const client = createWalletClient({ account: funder, chain: evm.chain, transport: http(evm.url) });
    for (const w of wanted) {
      const hash = await client.sendTransaction({ to: w.address, value: w.value });
      await evm.publicClient.waitForTransactionReceipt({ hash });
      print(`  ${w.role.padEnd(ROLE_WIDTH)} topped up to ${w.target} ETH`);
    }
  }

  print();
  const { name: networkName, params: network } = bitcoinNetworkOf(evm);
  print(`Coins on ${networkName}, from the depositor's faucet addresses:`);
  const bitcoin = await connectBitcoin(evm);
  const wallet = new OperatorWallet(depositorKeyOf(seed), network);
  const coins = [];
  for (const i of FAUCET_INDICES) coins.push(...(await new OperatorWallet(depositorKeyOf(seed, i), network).coins(bitcoin)));
  const sats = coins.reduce((sum, c) => sum + c.amountSats, 0n);
  // Key-path inputs and one Taproot output, in vbytes, and the transaction's own bytes.
  const fee = BigInt(Math.ceil((11 + 58 * coins.length + 43) * feeRate()));
  if (sats < fee + TAPROOT_DUST_SATS) {
    print(coins.length === 0 ? '  They hold no confirmed coins.' : `  They hold ${sats} sats, too few to pay a transaction's fee.`);
    return;
  }
  const { raw, txid } = spendCoins(coins, [], fee, wallet.script);
  await bitcoin.call<string>('sendrawtransaction', [bytesToHex(raw)]);
  print(`  Sent their ${coins.length} coin(s), ${sats - fee} sats after a fee of ${fee}, to the depositor's wallet ${wallet.address} in ${txid}.`);
  print('  It confirms in the next block that takes transactions. Check with "npm run testnet:stage2 -- status".');
}

/** Shows the deployment, the balances on the three networks and where the run stands. */
async function status(): Promise<void> {
  const { evm, record, deployment } = await chainAndRecord();
  const seed = seedPhrase();
  print(`${evm.chain.name}, chain ${evm.chain.id}. ETH:`);
  const funder = evm.account(ROLES.funder).address;
  print(`  ${'funder'.padEnd(ROLE_WIDTH)} ${funder}  ${formatEther(await evm.publicClient.getBalance({ address: funder }))}`);
  for (const a of runAccounts((i) => evm.account(i).address, runShape(evm))) {
    const held = await evm.publicClient.getBalance({ address: a.address });
    print(`  ${a.role.padEnd(ROLE_WIDTH)} ${a.address}  ${formatEther(held)}${held < targetWei(a.target, evm.chain.id) / 2n ? '  <-- low: npm run testnet:stage2 -- fund' : ''}`);
  }
  print();
  let folder: string | undefined;
  if (!deployment) {
    print(`No stage 2 deployment: ${record} is missing. Deploy with "${deployCommand(evm.chain.id)}" in contracts/.`);
    const refused = provenOnly() ? pinnedBuildRefusal() : undefined;
    if (refused) print(`  <-- ${refused}`);
  } else {
    const stage2 = await connectStage2();
    const c = stage2.contracts;
    const s = await settingsOf(stage2.net.evm, c);
    const hours = (blocks: bigint): string => ((Number(blocks) * ETH_BLOCK_SEC) / 3600).toFixed(1);
    print(`Stage 2, deployed in block ${deployment.fromBlock}:`);
    print(`  portal ${c.portal}, desk ${c.desk}, test token ${c.token}`);
    print(`  challenge set ${c.challengeSet}, circuit check ${c.circuitCheck}`);
    print(`  header source ${c.headers} and light client ${c.lightClient}, both STUB`);
    print(`  judge ${s.judge}. Claim waits of ${s.firstWaitBlocks} and ${s.secondWaitBlocks} Bitcoin blocks, reservations of ${s.reservationBlocks}.`);
    print(`  Seed window ${s.seedWindow} and dispute window ${s.disputeWindow} ${stage2.net.evm.chain.name} blocks, about ${hours(s.seedWindow)} h and ${hours(s.disputeWindow)} h.`);
    const credit = await creditOf(stage2.net.evm, deployment.ceremony);
    print(
      `  Credit counts in ${credit.window} draws, with ${credit.operatorPlaces} operator places an epoch: the first deposits come in epoch ${credit.window + 1}, ` +
        `at least ${((credit.window * credit.epochSec) / 3600).toFixed(1)} h after mining starts.`,
    );
    const problems = problemsOf(s, stage2.net.evm);
    if (provesWithdrawals(bitcoinNetworkOf(stage2.net.evm).name)) {
      try {
        const refused = await provenRefusal(stage2.net.evm, c, await judgeOf(stage2.net.evm, c.circuitCheck), withdrawalProofKit());
        if (refused) problems.push(refused);
      } catch (err) {
        problems.push(`The check of the reduced proof program failed: ${reason(err)}`);
      }
    }
    for (const p of problems) print(`  <-- ${p}`);
    if (problems.length === 0) print('  Made for the testnet run, with this seed phrase\'s relayers.');
    folder = stage2.folder;
  }

  print();
  try {
    const bitcoin = await connectBitcoin(evm);
    const info = await bitcoin.call<{ blocks: number; headers: number; initialblockdownload: boolean }>('getblockchaininfo');
    print(`The ${bitcoinNetworkOf(evm).name} node at block ${info.blocks} of ${info.headers}${info.initialblockdownload ? ', still syncing' : ''}. Confirmed coins:`);
    const wallets = bitcoinWallets(evm, seed);
    const unspents = await scanFor(bitcoin, wallets.map((w) => w.wallet.address));
    for (const { role, wallet } of wallets) {
      const script = bytesToHex(wallet.script);
      const held = unspents.filter((u) => u.scriptPubKey === script);
      const sats = held.reduce((sum, u) => sum + BigInt(Math.round(u.amount * 1e8)), 0n);
      print(`  ${role.padEnd(ROLE_WIDTH)} ${wallet.address}  ${held.length} coin(s), ${sats} sats`);
    }
  } catch (err) {
    const name = publicBitcoinNetwork();
    print(`Bitcoin, ${name}: ${reason(err)}. If the ${name} node is not running, start it.`);
    print(`  ${howToStart(name)}`);
  }

  print();
  const rpc = celestiaRpc();
  const node = new CelestiaLightNode(rpc);
  try {
    const [head, network, utia, address] = await Promise.all([node.head(), node.networkHead(), node.balance(), node.address()]);
    print(`Mocha node at block ${head} of ${network}${lagNote(head, network)}. The payer (STUB) ${address} holds ${tia(utia)} TIA.`);
  } catch (err) {
    print(`Mocha: the node at ${redactUrls(rpc)} does not answer (${reason(err)}). Start it.`);
    print(`  ${howToStart('mocha')}`);
  }

  if (!folder) return;
  print();
  const state = readRoundsState(folder);
  if (!state) {
    print('The run has not started.');
    return;
  }
  print(`The run, in ${folder}, started ${state.startedAt}:`);
  print(`  commits that clear: ${state.stocksAt ? `cleared ${state.stocksAt}` : 'not cleared yet'}`);
  const proofRounds = proofRoundsOn(bitcoinNetworkOf(evm).name);
  runShape(evm).rounds.forEach((spec, r) => {
    const rs = state.rounds[r];
    const setAside = !proofRounds && spec.proofs.length > 0 && !rs?.settledAt;
    print(`  round ${r + 1}, ${spec.name}: ${rs?.settledAt ? `settled ${rs.settledAt}` : setAside ? 'set aside: its answers post proof transactions' : rs?.startedAt ? `started ${rs.startedAt}` : 'not started'}`);
  });
  if (state.doneAt) print(`  done ${state.doneAt}`);
  const waiting = proofJobs(folder).length;
  print(`  SP1 proofs the run waits on: ${waiting}${waiting > 0 ? ' (npm run testnet:stage2 -- jobs)' : ''}`);
}

function proofJobs(folder: string): ProofJob[] {
  const path = join(folder, 'proof-jobs.json');
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as ProofJob[]) : [];
}

/** Shows the SP1 proofs the run waits on, each with where its file goes and the commands that make it. */
async function jobs(): Promise<void> {
  const { record, deployment } = await chainAndRecord();
  if (!deployment) throw new Error(`No stage 2 deployment record at ${record}`);
  const folder = runFolder(deployment);
  const list = proofJobs(folder);
  print(`SP1 proofs go in ${join(folder, 'sp1-proofs')}, where the operators and the checker read them.`);
  if (list.length === 0) {
    print('The run waits on none.');
    return;
  }
  print('Each is made on a GPU by one of the commands under it, run from the project\'s folder, which writes its file there.');
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const proofs = relative(root, join(folder, 'sp1-proofs')).replaceAll('\\', '/');
  for (const j of list) {
    print();
    for (const f of j.for) print(`  for   ${f}`);
    print(`  file  ${j.file}`);
    for (const { where, command } of proverCommands(j.job, proofs)) {
      print(`  ${where}:`);
      print(`    ${command}`);
    }
  }
}

/**
 * Whether a line of the run is shown as well as kept in run.log: the run's own lines and the
 * depositor's, and each process's failures, exits, proofs it asks for and error output.
 */
function shown(line: string): boolean {
  return /^\[(run|depositor)\]/.test(line) || /failed|exited|proof-needed|proof-refused|mismatch-unproven|stderr:/.test(line);
}

/** Runs the rounds, or goes on with them from where the run's folder says they stand. */
async function run(): Promise<void> {
  loadEnvFile();
  if (!process.env.CIRCUIT_PROGRAM) throw new Error('Set CIRCUIT_PROGRAM, in .env or the shell, to the circuit program (src/circuitProgram.ts): the operators, the checker and the challenger run it.');
  // Only a false place needs this program, so without it a run would go on for hours and fail
  // only once a commit with a false place cleared unchallenged.
  if (!process.env.CELESTIA_STAND_IN) throw new Error('Set CELESTIA_STAND_IN, in .env or the shell, to the program built from rust/celestia-stand-in, or to "wsl -e <its path in WSL>": the challenger proves a false place with it.');
  if (process.env.AZAD_CELESTIA_URL) throw new Error('AZAD_CELESTIA_URL names the stand-in for Celestia (STUB). The testnet run uses the Mocha node: remove it.');
  const { net, record, contracts, folder } = await connectStage2();
  requireBeaconNode(net.evm, process.env.AZAD_BEACON_URL);
  const problems = problemsOf(await settingsOf(net.evm, contracts), net.evm);
  if (problems.length > 0) throw new Error(problems.join('\n'));
  const bitcoin = await connectBitcoin(net.evm);
  const networkName = bitcoinNetworkOf(net.evm).name;
  const { initialblockdownload } = await bitcoin.call<{ initialblockdownload: boolean }>('getblockchaininfo');
  if (initialblockdownload) throw new Error(`The ${networkName} node is still syncing. Check it with "npm run testnet:stage2 -- status".`);
  // A run's deposits, headers and coins are on one Bitcoin network, so it keeps to the one it started on.
  mkdirSync(folder, { recursive: true });
  const networkFile = join(folder, 'bitcoin-network');
  // A folder that holds a run but names no network is taken as a signet run's, so that run never
  // goes on on testnet4.
  const started = existsSync(networkFile) ? readFileSync(networkFile, 'utf8').trim() : readRoundsState(folder) ? 'signet' : undefined;
  if (started && started !== networkName) {
    throw new Error(`The run in ${folder} started on ${started}, and AZAD_BITCOIN_NETWORK names ${networkName}. A run on another network needs a deployment of its own.`);
  }
  if (!started) writeFileSync(networkFile, `${networkName}\n`);
  print(`Bitcoin network: ${networkName}. The rounds whose answers post proof transactions ${proofRoundsOn(networkName) ? 'run' : 'are set aside'}.`);
  const rpc = celestiaRpc();
  const node = new CelestiaLightNode(rpc);
  const head = await node.head().catch((err: unknown) => {
    throw new Error(`The Mocha node does not answer at ${redactUrls(rpc)} (${reason(err)}). Start it.\n${howToStart('mocha')}`);
  });
  // The Celestia relayer's first range starts at the node's head when the run first starts: the
  // node holds that block, and every blob of the run comes after it.
  mkdirSync(folder, { recursive: true });
  const fromFile = join(folder, 'blobstream-from');
  if (!existsSync(fromFile)) writeFileSync(fromFile, `${head}\n`);
  const from = readFileSync(fromFile, 'utf8').trim();
  const network = await node.networkHead();
  print(`Mocha node at block ${head} of ${network}${lagNote(head, network)}, and the payer (STUB) holds ${tia(await node.balance())} TIA. The Celestia relayer's ranges start at block ${from}.`);

  const logFile = join(folder, 'run.log');
  const lastShown = new Map<string, string>();
  const log = (line: string): void => {
    const safe = redactUrls(line);
    const at = new Date().toISOString();
    appendFileSync(logFile, `${at} ${safe}\n`);
    if (!shown(safe)) return;
    // A process that fails the same way at every look is shown once until it says something else.
    const role = /^\[([^\]]+)\]/.exec(safe)?.[1] ?? '';
    if (lastShown.get(role) === safe) return;
    lastShown.set(role, safe);
    print(`${at.slice(11, 19)} ${safe}`);
  };
  const kit: RoundsKit = {
    evm: net.evm,
    bitcoin,
    network: net.bitcoinNetwork,
    deployment: net.deployment,
    folder,
    env: {
      AZAD_DEPLOYMENT: record,
      AZAD_POLL_MS: String(net.pollMs),
      ...(networkName === 'testnet4' && !process.env.AZAD_SCAN_BACK_BLOCKS ? { AZAD_SCAN_BACK_BLOCKS: String(TESTNET4_SCAN_BACK_BLOCKS) } : {}),
    },
    feeRate: feeRate(),
    depositFeeSats: BigInt(process.env.AZAD_DEPOSIT_FEE_SATS ?? 1000),
    queueMarginSec: QUEUE_MARGIN_SEC,
    proofRounds: proofRoundsOn(networkName),
    privateOnly: privateOnly(),
    proofOnly: proofOnly(),
    short: shortOnly(),
    withoutCaught: withoutCaught(),
    ...(provenOnly() ? { provenOnly: true } : {}),
    ...(provesWithdrawals(networkName) ? { withdrawalProof: withdrawalProofKit() } : {}),
    keepSignerKeys: true,
    relayPort: 0,
    restartMs: RESTART_MS,
    pollMs: net.pollMs,
    timeoutMs: RUN_TIMEOUT_MS,
    celestia: () =>
      Promise.resolve({
        env: { AZAD_CELESTIA_RPC: rpc },
        relayer: { AZAD_BLOBSTREAM_FROM: from, AZAD_BLOBSTREAM_EVERY: process.env.AZAD_BLOBSTREAM_EVERY?.trim() || String(BLOBSTREAM_EVERY_SEC) },
      }),
    ...(process.env.AZAD_ZBTC_CLIENT && !shortOnly() ? { aztec: clientAztecSide(process.env.AZAD_ZBTC_CLIENT) } : {}),
  };
  if (kit.aztec) print("The private round runs last, through zBTC's client on Aztec's public testnet.");
  print(`The run's folder is ${folder}. Every line goes to run.log there. Stop with Ctrl-C, and run this again to go on.`);
  const signal = stopSignal();
  try {
    const report = await runRounds(kit, log, signal);
    writeFileSync(join(folder, 'report.json'), `${JSON.stringify(report, bigints, 2)}\n`);
    print();
    print('The run is done:');
    for (const [c, d] of Object.entries(report.deposits)) print(`  ${c.padEnd(9)} deposit ${d.txid}, request ${d.requestId}, operators ${d.operators.join(', ')}`);
    for (const [w, id] of Object.entries(report.withdrawals)) print(`  W_${w}       withdrawal ${id}`);
    print(`Its report is report.json in ${folder}.`);
  } catch (err) {
    if (!signal.aborted) throw err;
    print('Stopped. Run "npm run testnet:stage2 -- run" again to go on from where it stood.');
  }
}

const command = process.argv[2];
try {
  if (command === 'init') init();
  else if (command === 'fund') await fund();
  else if (command === 'status') await status();
  else if (command === 'run') await run();
  else if (command === 'jobs') await jobs();
  else {
    print('Usage: npm run testnet:stage2 -- init | fund | status | run | jobs');
    process.exitCode = 1;
  }
} catch (err) {
  // The whole message, with every URL cut down to its origin: a provider's URL carries its API key.
  console.error(`\nFailed: ${redactUrls((err as Error).message)}`);
  process.exitCode = 1;
}
