// Stage 2's testnet run (src/stage2Rounds.ts) as a dry run on a local chain: Anvil, regtest and the
// stand-in for Celestia (STUB), with the short waits of build order step 6, so the rounds take
// minutes, not hours. The judge is the stand-in mismatch judge (STUB), so the operators make their
// proofs of the stand-in statement themselves. The operators' list and the credit window are a public
// testnet's, so the run waits for its first deposits as a public run does, and its processes read the
// chain's blobs from a beacon node's API, which a stand-in in front of the chain answers
// (src/beaconStandIn.ts).
//
// The dry run can stop the run once and start it again, as a stop by hand would, to check that a
// run started again goes on from its folder. The stand-in for Celestia keeps its blocks in memory
// only, so it runs outside the run and outlives the stop.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEther, type Address } from 'viem';
import type { Config } from './config.ts';
import { deployMockAztec, mockAztecSide, MOCK_ZBTC } from './aztecSide.ts';
import { startBeaconStandIn } from './beaconStandIn.ts';
import { connectAnvil } from './evm.ts';
import { depositorBitcoinKey, ROLES, writeDeployment, type Deployment } from './network.ts';
import { OperatorWallet } from './operatorWallet.ts';
import { Processes, type ClientEvent } from './processes.ts';
import { mine, prepareRegtest, satsToBtcString } from './regtest.ts';
import { BitcoinRpc } from './rpc.ts';
import { deployStage2, type Stage2Settings } from './stage2Contracts.ts';
import { ROUNDS_OPERATORS, runRounds, type RoundsKit, type RoundsReport } from './stage2Rounds.ts';
import { STAGE2_STEP6_SETTINGS } from './stage2Step6.ts';
import { vouchForStateRoot } from './withdrawalProof.ts';
import type { CircuitProgram } from './circuitProgram.ts';

/** The fee rate of every transaction, in sat/vB. */
const FEE_RATE = 2;
const POLL_MS = 500;
/** The time between the stand-in's blocks while blobs wait, in milliseconds. */
const CELESTIA_BLOCK_MS = 1_000;
/** How often the run mines a regtest block, which makes none on its own, where the options do not say. */
const REGTEST_BLOCK_SEC = 3;
/** Seconds between blocks on the local chain, where the options do not say. */
const LOCAL_BLOCK_TIME_SEC = 1;
/** How long each start of the run may take. */
const RUN_TIMEOUT_MS = 120 * 60_000;
/** The least time, in seconds, left before mining for an epoch closes for the run to queue a round's requests in that epoch. */
const QUEUE_MARGIN_SEC = 25n;
/** What the depositor's wallet starts with. Each round pays out the coins of its parties from it. */
const DEPOSITOR_SATS = 100_000_000n;
/**
 * The largest lead of the local chain's clock over the wall clock the run starts with, in
 * seconds. A reservation's deadline gives a block for every ten minutes of a header tip's age,
 * and regtest stamps its blocks with the wall clock, so a lead stretches every reservation.
 */
const MAX_CLOCK_LEAD_SEC = 10 * 3600;

export type RoundsLocalOptions = {
  /** The run's own event, with the round it names, after which the run is stopped and started again. */
  restartAfter?: { event: string; round: number };
  /** Runs the private round too, with Aztec's inbox and outbox as TEST ONLY mocks beside the bridge. */
  privateToken?: boolean;
  /** Runs the private round alone (RoundsKit.privateOnly). Implies `privateToken`. */
  privateOnly?: boolean;
  /**
   * Makes the private round's deposit and paid withdrawal with the user's depositor and withdrawal
   * commands (RoundsKit.tools), which reach the mocks through the TEST ONLY mock of zBTC's client
   * (src/bin/mock-zbtc-client.ts). Needs `privateToken` or `privateOnly`.
   */
  tools?: boolean;
  /** Runs the rounds whose answers post proof transactions alone, honest and alarm-late (RoundsKit.proofOnly), as step 7f does. */
  proofOnly?: boolean;
  /**
   * Has the run gather the reduced proof program's input for the honest claim of the honest round
   * (RoundsKit.withdrawalProof), as a run on a public testnet does, and check it in SP1's executor
   * when `program` is given. The stand-in judge's operators still make their own proofs.
   */
  gatherInput?: { program?: CircuitProgram };
  /**
   * Runs PROVEN_ROUND alone (RoundsKit.provenOnly), as step 7i does, with the STUB finality key the
   * reduced proof program names. The stand-in judge's operators answer with proofs of the stand-in
   * statement, so the run gathers the program's input, and checks it in SP1's
   * executor when `program` is given, beside an answer that does not wait for its proof.
   */
  proven?: { program?: CircuitProgram };
  /** Runs SHORT_ROUND alone (RoundsKit.short): one deposit, one withdrawal and one payout. */
  short?: boolean;
  /** Stage 2's settings for the deployment, in place of step 6's with a public testnet's operator list. */
  settings?: Stage2Settings;
  /** Seconds between blocks: of the local chain (default 1) and of regtest (default 3). */
  blockSec?: { ethereum?: number; bitcoin?: number };
};

export type RoundsLocalReport = RoundsReport & {
  /** The block the contracts were deployed in. Event logs are read from here. */
  fromBlock: bigint;
  /** The processes of the run's last start, by role, with the stand-in for Celestia. */
  processes: string[];
  /** How many times the run was started. */
  starts: number;
  /** How many times the run's processes asked the stand-in beacon node for a blob. */
  beaconBlobReads: number;
};

/**
 * A public testnet's credit (contracts/script/HelperConfigStage2.s.sol), which a dry run takes so that
 * it meets what a public run does: a place's credit counts in the 8 draws after it, in the fewest
 * epochs of storage that takes, so the first deposits come in the ninth epoch, and each draw makes 10
 * picks, two for each of the 5 seats, so an epoch can be short of standbys.
 */
export const PUBLIC_RUN_CREDIT = { creditWindow: 8, ringEpochs: 11, signerPicks: 10 } as const;
/** A public testnet's operator list: the design's 5 places an epoch. */
const PUBLIC_RUN_OPERATOR_PLACES = 5;

/**
 * TEST ONLY: the settings with which the user's tools and the operators reach the mocks of Aztec's
 * inbox and outbox, through the mock of zBTC's client, which shares the run's mock state file. The
 * command is split on spaces, so the checkout's path must have none.
 */
function mockTools(outbox: Address, gate: Address, stateFile: string, evmUrl: string): NonNullable<RoundsKit['tools']> {
  const client = fileURLToPath(new URL('./bin/mock-zbtc-client.ts', import.meta.url));
  if (/\s/.test(client)) throw new Error(`The mock of zBTC's client is at ${client}, a path with a space, which its command cannot hold`);
  return {
    zbtcClient: `node --import tsx ${client}`,
    env: { AZAD_EVM_URL: evmUrl, AZAD_MOCK_OUTBOX: outbox, AZAD_MOCK_GATE: gate, AZAD_MOCK_STATE: stateFile },
  };
}

/**
 * Deploys the stage 2 contracts on the local chain, funds the parties, and runs the rounds. Set
 * CIRCUIT_PROGRAM and CELESTIA_STAND_IN first: the operators, the challenger and the checker run
 * the circuit program, and the stand-in for Celestia runs its own. Its folder is removed when the
 * run passes, and kept for a look when it fails.
 */
export async function runStage2RoundsLocal(config: Config, log: (line: string) => void = () => {}, options: RoundsLocalOptions = {}): Promise<RoundsLocalReport> {
  if (!process.env.CIRCUIT_PROGRAM) throw new Error('Set CIRCUIT_PROGRAM: the operators, the challenger and the checker run the circuit program');
  if (!process.env.CELESTIA_STAND_IN) throw new Error('Set CELESTIA_STAND_IN: the stand-in for Celestia runs its program');
  const ethereumBlockSec = options.blockSec?.ethereum ?? LOCAL_BLOCK_TIME_SEC;
  const bitcoinBlockSec = options.blockSec?.bitcoin ?? REGTEST_BLOCK_SEC;
  const evm = await connectAnvil(config.evm);
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const lead = Number((await evm.publicClient.getBlock()).timestamp) - Math.floor(Date.now() / 1000);
  if (lead > MAX_CLOCK_LEAD_SEC) {
    throw new Error(`The local chain's clock is ${lead} seconds ahead of the wall clock, which adds ${Math.ceil(lead / 600)} blocks to every reservation. Restart the anvil container first.`);
  }

  if (options.tools && !options.privateToken && !options.privateOnly) throw new Error('The user\'s tools make the private round, which needs privateToken or privateOnly');
  const mock = options.privateToken || options.privateOnly ? await deployMockAztec(evm, evm.account(ROLES.funder)) : undefined;
  const addresses = await deployStage2(
    evm,
    evm.account(ROLES.funder),
    config,
    options.settings ?? { ...STAGE2_STEP6_SETTINGS, operatorPlaces: PUBLIC_RUN_OPERATOR_PLACES },
    evm.account(ROLES.headerRelayer).address,
    evm.account(ROLES.judgeRelayer).address,
    evm.account(ROLES.celestiaRelayer).address,
    mock ? { rollup: mock.rollup, zbtc: MOCK_ZBTC } : undefined,
  );
  log(`Stage 2 deployed: portal ${addresses.portal}, desk ${addresses.desk}, circuit check ${addresses.circuitCheck}`);
  const dir = mkdtempSync(join(tmpdir(), 'azad-stage2-rounds-'));
  log(`Run folder: ${dir}`);
  const deploymentFile = join(dir, 'deployment.json');
  const deployment: Deployment = { network: 'anvil', chainId: evm.chain.id, fromBlock: Number(evm.fromBlock), ceremony: addresses.ceremony, portal: addresses.portal };
  writeDeployment(deploymentFile, deployment);

  // Ether for every account the run adds to Anvil's funded ten, and the depositor's coins.
  const roles = [
    ...ROUNDS_OPERATORS.map((_, i) => ROLES.firstOperator + i),
    ROLES.challenger,
    ROLES.checker,
    ROLES.judgeRelayer,
    ROLES.celestiaRelayer,
    ROLES.helperSecond,
  ];
  for (const role of roles) await evm.testClient!.setBalance({ address: evm.account(role).address, value: parseEther('100') });
  const depositor = new OperatorWallet(depositorBitcoinKey(evm), config.network);
  await rt.wallet.call('sendtoaddress', [depositor.address, satsToBtcString(DEPOSITOR_SATS)]);
  await mine(rt);

  const outside = new Processes(log);
  const celestiaDir = join(dir, 'celestia');
  mkdirSync(celestiaDir, { recursive: true });
  const blocks = setInterval(() => void mine(rt).catch(() => {}), bitcoinBlockSec * 1000);
  await evm.testClient!.setIntervalMining({ interval: ethereumBlockSec });
  let passed = false;
  const beacon = await startBeaconStandIn(config.evm.url);
  try {
    void outside.start('celestia', 'celestia-stand-in', { AZAD_CELESTIA_DIR: celestiaDir, AZAD_CELESTIA_PORT: '0', AZAD_CELESTIA_BLOCK_MS: String(CELESTIA_BLOCK_MS) });
    const celestia = await Promise.race([outside.event('celestia', 'listening', 50), outside.failure]);
    let stop = new AbortController();
    let restarted = options.restartAfter === undefined;
    // What a run that gathers the reduced proof program's input takes: the proven round's, or the honest round's.
    const proving = options.proven ?? options.gatherInput;
    const kit: RoundsKit = {
      evm,
      bitcoin: rt.node,
      network: config.network,
      deployment,
      folder: dir,
      env: {
        AZAD_EVM_URL: config.evm.url,
        AZAD_BEACON_URL: beacon.url,
        AZAD_DEPLOYMENT: deploymentFile,
        AZAD_RPC_URL: config.rpc.url,
        AZAD_RPC_USER: config.rpc.user,
        AZAD_RPC_PASSWORD: config.rpc.password,
        AZAD_POLL_MS: String(POLL_MS),
        // The chain makes a block at a steady pace, so a signer can time its first nonce post.
        AZAD_BLOCK_SECONDS: String(ethereumBlockSec),
      },
      feeRate: FEE_RATE,
      depositFeeSats: config.depositFeeSats,
      queueMarginSec: QUEUE_MARGIN_SEC,
      proofRounds: true,
      // As on a public network, so a run that is started again signs for the places it mined before.
      keepSignerKeys: true,
      relayPort: 0,
      pollMs: POLL_MS,
      timeoutMs: RUN_TIMEOUT_MS,
      celestia: () => Promise.resolve({ env: { AZAD_CELESTIA_URL: String(celestia.url) }, relayer: {} }),
      ...(mock ? { aztec: mockAztecSide(evm, evm.account(ROLES.funder), mock.outbox, addresses.gate!, join(dir, 'aztec-mock.json')) } : {}),
      // The operators read the mock's burns as they read zBTC's public logs, and bring them to the desk.
      ...(mock ? { operatorZbtc: mockTools(mock.outbox, addresses.gate!, join(dir, 'aztec-mock.json'), config.evm.url) } : {}),
      ...(mock && options.tools ? { tools: mockTools(mock.outbox, addresses.gate!, join(dir, 'aztec-mock.json'), config.evm.url) } : {}),
      ...(options.privateOnly ? { privateOnly: true } : {}),
      ...(options.proofOnly ? { proofOnly: true } : {}),
      ...(options.short ? { short: true } : {}),
      ...(options.proven ? { provenOnly: true } : {}),
      ...(proving
        ? {
            withdrawalProof: {
              vouch: (chainId: bigint, blockNumber: bigint, stateRoot: `0x${string}`) => vouchForStateRoot(chainId, blockNumber, stateRoot),
              deployer: evm.account(ROLES.funder).address,
              ...(proving.program ? { program: proving.program } : {}),
            },
          }
        : {}),
      onEvent: (e: ClientEvent) => {
        const at = options.restartAfter;
        if (restarted || !at || e.role !== 'run' || e.event !== at.event || e.round !== at.round) return;
        restarted = true;
        log(`[dry run] Stopping the run after ${at.event} of round ${at.round}, to start it again`);
        // Once the event is kept, not in the middle of keeping it.
        setImmediate(() => stop.abort());
      },
    };
    let starts = 0;
    let report: RoundsReport | undefined;
    while (!report) {
      starts++;
      try {
        report = await runRounds(kit, log, stop.signal);
      } catch (err) {
        if (!stop.signal.aborted) throw err;
        stop = new AbortController();
      }
    }
    passed = true;
    const beaconBlobReads = beacon.requests.filter((path) => path.startsWith('/eth/v1/beacon/blobs/')).length;
    return { ...report, fromBlock: evm.fromBlock, processes: [...report.processes, ...outside.roles], starts, beaconBlobReads };
  } finally {
    clearInterval(blocks);
    await beacon.close();
    await outside.stop();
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
