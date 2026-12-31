// Runs the prototype against the local test nodes, printing each step.
//   npm run demo -- --seats 20 --operators 3      build step 1: a fixed list of signers
//   npm run demo:mined                             build step 2: the signers are mined
//   npm run demo:ceremony                          build step 3: the ceremony contract runs the epochs
//   npm run demo:clients                           build step 4: every party is its own process, on a real clock
//   npm run demo:clients -- --deployed             the same, against what "make deploy-anvil" deployed
//   npm run demo:withdrawals                       build step 5: the operator cases, every party its own process
import { redactUrls } from './clients/common.ts';
import {
  LOCAL_SELECTION,
  REAL_CLOCK_CEREMONY,
  REAL_CLOCK_SELECTION,
  REGTEST,
  makeConfig,
  stubOperatorScripts,
  type Config,
} from './config.ts';
import { ANVIL_CHAIN_ID } from './evm.ts';
import { deploymentPath, readDeployment } from './network.ts';
import { runStep1 } from './step1.ts';
import { runStep2 } from './step2.ts';
import { runStep3, STEP3_SELECTION, type Step3Report } from './step3.ts';
import { runStep4Local } from './step4.ts';
import { runStep5Local, step5Summary } from './step5.ts';

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const mined = process.argv.includes('--mined');
const ceremony = process.argv.includes('--ceremony');
const clients = process.argv.includes('--clients');
const withdrawals = process.argv.includes('--withdrawals');
const seats = argValue('seats');
const operators = argValue('operators');
const overrides: Partial<Config> = {};
if (seats) overrides.seats = Number(seats);
// STUB: stand-in operator addresses with publicly known keys. Regtest only.
if (operators) overrides.operatorScripts = stubOperatorScripts(Number(operators), REGTEST);
// A low difficulty. The run moves the chain's clock past each deadline itself.
if (mined) overrides.selection = LOCAL_SELECTION;
if (ceremony) overrides.selection = STEP3_SELECTION;
// Short times, which every client waits out for real.
if (clients || withdrawals) {
  overrides.selection = REAL_CLOCK_SELECTION;
  overrides.ceremony = REAL_CLOCK_CEREMONY;
}

const log = (line: string) => console.log(line);

/** Gas per kind of transaction, as the range seen over the run. */
function printGas(report: Step3Report): void {
  const kinds = ['noncePost', 'partialPost', 'aggregateKey', 'completeIdle', 'completeBatch', 'submitFinal', 'accusation'] as const;
  console.log('\nGas used on the local chain, lowest to highest per transaction:');
  for (const kind of kinds) {
    const all = report.epochs.flatMap((e) => e.outcome.gas[kind]);
    if (all.length === 0) continue;
    const sorted = [...all].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    console.log(`  ${kind.padEnd(13)} ${all.length} sent, ${sorted[0]} to ${sorted[sorted.length - 1]}`);
  }
}

try {
  const config = makeConfig(overrides);
  if (withdrawals) {
    const report = await runStep5Local(config, log);
    console.log();
    for (const line of step5Summary(report)) console.log(line);
    console.log(`\nStep 5 ran ${report.processes.length} processes: ${report.withdrawals.length} withdrawals paid, ${report.repaid.length} payouts, ${report.cancelled.length} claims cancelled.`);
  } else if (clients) {
    const deployed = process.argv.includes('--deployed') ? readDeployment(deploymentPath(ANVIL_CHAIN_ID)) : undefined;
    const report = await runStep4Local(config, log, deployed);
    console.log();
    for (const e of report.epochs) {
      const how = !e.completed ? 'FAILED' : e.round === 0 ? 'signed off-chain' : `signed on-chain in round ${e.round}`;
      const removed = e.removed.length > 0 ? `, removed ${e.removed.join(', ')}` : '';
      console.log(`Epoch ${e.epoch}: ${e.title}. ${how}, committee ranks ${e.committee.join(', ')}${removed}`);
    }
    for (const d of report.deposits) {
      console.log(`Request ${d.requestId}: deposit ${d.depositTxid} confirmed, ${d.mintedSats} sats of the test token minted to ${d.recipient}`);
    }
    const completed = report.epochs.filter((e) => e.completed).length;
    console.log(`\nStep 4 ran ${report.processes.length} processes: ${completed} of ${report.epochs.length} epochs completed, ${report.deposits.length} deposits minted.`);
    if (completed !== report.epochs.length) process.exitCode = 1;
  } else if (ceremony) {
    const report = await runStep3(config, log);
    printGas(report);
    const completed = report.epochs.filter((e) => e.outcome.completed).length;
    console.log(
      `\nStep 3 passed: ${completed} of ${report.epochs.length} epochs completed, ` +
        `${report.deposits.length} deposits made and spent on regtest.`,
    );
  } else if (mined) {
    const report = await runStep2(config, log);
    console.log(`\nStep 2 passed: a committee mined by ${report.miners} miners signed with ${report.bitcoin.seats} seats.`);
  } else {
    const report = await runStep1(config, log);
    console.log(`\nStep 1 passed with ${report.seats} signers and ${report.operators} operators.`);
  }
} catch (err) {
  console.error(`\nFailed: ${redactUrls((err as Error).message)}`);
  process.exitCode = 1;
}
