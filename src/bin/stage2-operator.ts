// A stage 2 operator as its own process (SPEC.md section 12, "Stage 2 build order", step 6). It
// runs until it is stopped.
//
//   AZAD_OPERATOR          which of the run's operators it is: its account is the operator account
//                          of that number, and its Bitcoin key the operator key of that number
//                          (network.ts). Required.
//   AZAD_STATE_DIR         the folder it keeps its state, its copies and the backup of its seeds
//                          in. Required.
//   AZAD_CELESTIA_RPC      a Celestia node's JSON-RPC URL (src/celestiaLightNode.ts), whose key
//                          pays for the operator's blobs.
//   AZAD_BLOB_GAS_PRICE    the gas price of its blobs on that node, in utia. Default 0.004.
//   AZAD_CELESTIA_URL      STUB: the stand-in's URL (src/celestiaStandIn.ts), in place of a node.
//                          One of the two is required.
//   AZAD_OPERATOR_COPIES   copies in each commit. Default 9.
//   AZAD_OPERATOR_COMMITS  commits it makes, not counting one voided for want of a report, which
//                          it replaces. Default 1.
//   AZAD_OPERATOR_FAULT    bad-copies, silent-seeds or false-place (src/operatorStock.ts).
//   AZAD_BOND_SHARES       its epoch bond, in shares. Default 8.
//   AZAD_OPERATOR_PLAN     the plan file it reads at each look (src/stage2OperatorClient.ts).
//   AZAD_FEE_RATE          the fee rate of its transactions, in sat/vB. Default 2.
//   AZAD_ZBTC_CLIENT       the command that runs zBTC's client (src/aztecSide.ts). With it, the
//                          operator reads zBTC's public logs and brings the burns its plan names to
//                          the desk once their epoch is proven, reserving each with the plan's
//                          deposit in the same call (src/burnBringer.ts).
//   AZAD_BURN_LOOK_MS      how often it reads those logs, at most, in milliseconds. Default 60000.
//   AZAD_SP1_PROOFS        where the judge checks SP1's proofs, the folder it reads SP1's proofs of
//                          the judge's program from, in files named claim*.json. A proof it lacks
//                          to answer a challenge is logged as proof-needed, with the prover's job
//                          that makes it. Default: sp1-proofs in the state folder.
//   AZAD_OPERATOR_CHALLENGER  1 to run a challenger beside the operator, in this process
//                          (src/challenger.ts). Off unless set to 1. It looks in a loop of its own,
//                          as often as the operator does, and stops when the operator does; neither
//                          waits for the other's look. Its role in the log is this operator's with
//                          "-challenger" after it. Off a local chain the process refuses to start it
//                          without AZAD_BEACON_URL: until a deposit mints, the signature that
//                          challenges a claim on it can be in its batch's blob alone.
//                          It keeps its state, its scan of Bitcoin's blocks and the copies it
//                          downloads in the folder `challenger` in AZAD_STATE_DIR, and the blobs of
//                          batches in the folder its connection names (AZAD_BLOB_FOLDER) or else
//                          `blobs` there. It sends its calls from the operator's account, which each
//                          challenge names, so a share that a failed claim forfeits is paid to the
//                          operator. Its coins are those of a key of its own, the operator challenger
//                          key of this operator's number (network.ts), apart from the operator's
//                          wallet, whose coins the operator's payments keep, and from any challenger
//                          process. It takes AZAD_SCAN_BACK_BLOCKS, AZAD_SCAN_REORG_BLOCKS,
//                          AZAD_MINTS_PER_LOOK and AZAD_CHALLENGE_FEE_RATE_CAP as the challenger's own
//                          process does (src/bin/challenger.ts). It mints a deposit nobody has minted
//                          as its deadline nears only where AZAD_MINT_LEAD_SECONDS is set: that mint
//                          is paid with the operator's ETH, and anyone can send deposits that are
//                          never minted. It still mints a deposit before it challenges a claim on it.
//   CIRCUIT_PROGRAM        the circuit program (src/circuitProgram.ts). Required.
// The settings every client shares are described in network.ts.
import { join } from 'node:path';
import { clientAztecSide } from '../aztecSide.ts';
import { celestiaNodeFromEnv } from '../celestiaLightNode.ts';
import { CeremonyClient, requireBeaconNode } from '../ceremonyClient.ts';
import { Challenger } from '../challenger.ts';
import { circuitProgram } from '../circuitProgram.ts';
import { DEFAULT_FEE_RATE } from '../claims.ts';
import { jsonLog, reason, runLoop, stopSignal } from '../clients/common.ts';
import type { Evm } from '../evm.ts';
import { judgeOf, judgeTools } from '../judge.ts';
import { connectBitcoin, connectClient, operatorBitcoinKey, operatorChallengerBitcoinKey, ROLES } from '../network.ts';
import { STOCK_FAULTS, type StockFault } from '../operatorStock.ts';
import { readStage2Contracts } from '../stage2Chain.ts';
import { Stage2OperatorClient } from '../stage2OperatorClient.ts';

const index = Number(process.env.AZAD_OPERATOR);
const role = `operator-${process.env.AZAD_OPERATOR ?? '?'}`;
const log = jsonLog(role);
try {
  if (!process.env.AZAD_OPERATOR || !Number.isInteger(index) || index < 0) throw new Error("Set AZAD_OPERATOR to the operator's number");
  const stateDir = required('AZAD_STATE_DIR');
  const fault = process.env.AZAD_OPERATOR_FAULT || undefined;
  if (fault !== undefined && !(STOCK_FAULTS as readonly string[]).includes(fault)) throw new Error(`AZAD_OPERATOR_FAULT must be one of: ${STOCK_FAULTS.join(', ')}`);
  const withChallenger = flag('AZAD_OPERATOR_CHALLENGER');
  const net = await connectClient();
  if (withChallenger) requireBeaconNode(net.evm, process.env.AZAD_BEACON_URL);
  const ceremony = await CeremonyClient.attach(net.evm, net.deployment.ceremony);
  const contracts = await readStage2Contracts(net.evm, net.deployment.portal);
  // The circuits are built for the statement the circuit check's judge names.
  const judge = await judgeOf(net.evm, contracts.circuitCheck);
  const tools = await judgeTools(circuitProgram(), judge, stateDir, process.env.AZAD_SP1_PROOFS || join(stateDir, 'sp1-proofs'));
  const account = net.evm.account(ROLES.firstOperator + index);
  const bitcoin = await connectBitcoin(net.evm);
  const feeRate = Number(process.env.AZAD_FEE_RATE ?? DEFAULT_FEE_RATE);
  const client = new Stage2OperatorClient({
    evm: net.evm,
    ceremony,
    contracts,
    bitcoin,
    network: net.bitcoinNetwork,
    account,
    secret: operatorBitcoinKey(net.evm, index),
    bondShares: BigInt(process.env.AZAD_BOND_SHARES ?? 8),
    tools,
    celestia: celestiaNodeFromEnv(undefined, join(stateDir, 'celestia-sent.json')),
    folder: stateDir,
    copies: Number(process.env.AZAD_OPERATOR_COPIES ?? 9),
    commits: Number(process.env.AZAD_OPERATOR_COMMITS ?? 1),
    fault: fault as StockFault | undefined,
    planPath: process.env.AZAD_OPERATOR_PLAN || undefined,
    feeRate,
    ...(process.env.AZAD_ZBTC_CLIENT ? { aztec: clientAztecSide(process.env.AZAD_ZBTC_CLIENT) } : {}),
    ...(process.env.AZAD_BURN_LOOK_MS ? { burnLookMs: Number(process.env.AZAD_BURN_LOOK_MS) } : {}),
    log,
  });
  const challengerLog = jsonLog(`${role}-challenger`);
  let challenger: Challenger | undefined;
  if (withChallenger) {
    const folder = join(stateDir, 'challenger');
    // The ceremony client keeps a batch's blob in the folder of the connection it is given. Until a
    // deposit mints, the signature that challenges a claim on it can be in that blob alone.
    const evm: Evm = { ...net.evm, blobFolder: net.evm.blobFolder ?? join(folder, 'blobs') };
    challenger = new Challenger({
      evm,
      ceremony: await CeremonyClient.attach(evm, net.deployment.ceremony),
      portal: contracts.portal,
      circuitCheck: contracts.circuitCheck,
      bitcoin,
      network: net.bitcoinNetwork,
      account,
      secret: operatorChallengerBitcoinKey(net.evm, index),
      feeRate,
      tools,
      celestia: celestiaNodeFromEnv(join(folder, 'celestia')),
      folder,
      scanBackBlocks: wholeNumber('AZAD_SCAN_BACK_BLOCKS'),
      scanReorgBlocks: wholeNumber('AZAD_SCAN_REORG_BLOCKS'),
      // A mint as a deadline nears is paid with the operator's ETH, and anyone can send deposits
      // that are never minted, so it is made only where the setting asks for it.
      mintLeadSec: BigInt(wholeNumber('AZAD_MINT_LEAD_SECONDS') ?? 0),
      mintsPerLook: wholeNumber('AZAD_MINTS_PER_LOOK'),
      challengeFeeRateCap: wholeNumber('AZAD_CHALLENGE_FEE_RATE_CAP'),
      log: challengerLog,
    });
  }
  log('started', {
    account: account.address,
    wallet: client.wallet.address,
    fault: fault ?? 'none',
    judge: judge.kind,
    bringsBurns: Boolean(process.env.AZAD_ZBTC_CLIENT),
    challenger: challenger?.address ?? false,
  });
  // The operator and its challenger each look in a loop of their own, at the pace every client keeps,
  // and both stop on the same signal. A look of either can take minutes, the operator's to build
  // copies or wait for a receipt, the challenger's to download copies or evaluate a circuit, and each
  // has steps timed in blocks, so neither waits for the other.
  const stop = stopSignal();
  const watcher = challenger;
  await Promise.all([
    runLoop(() => client.look(), net.pollMs, stop, log),
    watcher && runLoop(() => watcher.look(), net.pollMs, stop, challengerLog),
  ]);
} catch (err) {
  log('operator failed', { reason: reason(err) });
  process.exitCode = 1;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

/** A setting that is 1 or 0, false where it is not set. */
function flag(name: string): boolean {
  const value = process.env[name]?.trim() ?? '';
  if (value !== '' && value !== '0' && value !== '1') throw new Error(`${name} must be 1 or 0, not "${value}"`);
  return value === '1';
}

/** A setting that is a whole number, or undefined where it is not set. */
function wholeNumber(name: string): number | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, not "${value}"`);
  return Number(value);
}
