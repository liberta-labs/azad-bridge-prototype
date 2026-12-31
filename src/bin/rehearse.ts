// A rehearsal of stage 2's testnet run on local chains, with the figures of a settings file
// (src/stage2RoundsLocal.ts): regtest, a local Ethereum node, and stand-ins (STUB) for Celestia, for the
// beacon node, for the circuit check's judge and for Aztec's inbox and outbox. Every party runs as a
// process of its own, as on a public network, and no coin, key or endpoint is needed.
//
//   npm run rehearse -- [--settings <file>] [--rounds <which>] [--ethereum-block <sec>] [--bitcoin-block <sec>]
//
//   --settings        the settings file, relative to the project root. Default settings/local.toml.
//                     The one a public deployment is to be made with shows here what it does.
//   --rounds          "short", the default: one deposit, one withdrawal and one payout. "private": a
//                     private deposit, a burn cancelled and refunded, and a burn paid. "proof": the
//                     rounds whose answers post proof transactions. "all": every round, with every
//                     fault. The last two need waits as long as settings/local.toml's or longer.
//   --ethereum-block  seconds between the local Ethereum node's blocks. Default 2.
//   --bitcoin-block   seconds between regtest's blocks. Default 10.
//
// It needs the two local nodes, the built contracts, CIRCUIT_PROGRAM and CELESTIA_STAND_IN, all of which
// the run image has (docker/run/). A file's waits in blocks pass at the pace of the blocks here, and its
// waits in seconds as they would on a public network.
import { redactUrls } from '../clients/common.ts';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../config.ts';
import { readSettings, withSettings } from '../settingsFile.ts';
import { runStage2RoundsLocal, type RoundsLocalOptions } from '../stage2RoundsLocal.ts';
import { STAGE2_STEP6_SETTINGS } from '../stage2Step6.ts';

const DEFAULT_SETTINGS = 'settings/local.toml';
const ETHEREUM_BLOCK_SEC = 2;
const BITCOIN_BLOCK_SEC = 10;
const ROUNDS: Readonly<Record<string, RoundsLocalOptions>> = {
  short: { short: true },
  private: { privateOnly: true },
  proof: { proofOnly: true },
  all: { privateToken: true },
};

type Arguments = { settings: string; rounds: string; ethereum: number; bitcoin: number };

function readArguments(argv: readonly string[]): Arguments {
  const args: Arguments = { settings: DEFAULT_SETTINGS, rounds: 'short', ethereum: ETHEREUM_BLOCK_SEC, bitcoin: BITCOIN_BLOCK_SEC };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i]!, argv[i + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === '--settings') args.settings = value;
    else if (flag === '--rounds') args.rounds = value;
    else if (flag === '--ethereum-block' || flag === '--bitcoin-block') {
      if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(`${flag} must be a whole number of seconds, not "${value}"`);
      if (flag === '--ethereum-block') args.ethereum = Number(value);
      else args.bitcoin = Number(value);
    } else throw new Error(`There is no option ${flag}`);
  }
  if (!Object.hasOwn(ROUNDS, args.rounds)) throw new Error(`--rounds must be one of ${Object.keys(ROUNDS).join(', ')}, not "${args.rounds}"`);
  return args;
}

/** The lines shown as the run goes: the run's own and the depositor's, and a process that ends. The rest are shown when the run fails. */
function shown(line: string): boolean {
  return /^\[(run|depositor)\]/.test(line) || !line.startsWith('[') || /exited|stderr:/.test(line);
}
/** How many of the processes' last lines a failed run shows. */
const LINES_ON_FAILURE = 40;

const started = Date.now();
const lines: string[] = [];
const elapsed = (): string => {
  const sec = Math.round((Date.now() - started) / 1000);
  return `${String(Math.floor(sec / 60)).padStart(3)}:${String(sec % 60).padStart(2, '0')}`;
};

try {
  const args = readArguments(process.argv.slice(2));
  const { config, stage2 } = withSettings(
    { config: makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY }), stage2: STAGE2_STEP6_SETTINGS },
    readSettings(args.settings),
  );
  console.log(`Rehearsing the ${args.rounds} run with ${args.settings}: an Ethereum block every ${args.ethereum} s, a Bitcoin block every ${args.bitcoin} s.`);
  const report = await runStage2RoundsLocal(
    makeConfig(config),
    (line) => {
      const at = `${elapsed()} ${redactUrls(line)}`;
      lines.push(at);
      if (shown(line)) console.log(at);
    },
    { ...ROUNDS[args.rounds]!, settings: stage2, blockSec: { ethereum: args.ethereum, bitcoin: args.bitcoin } },
  );
  console.log(`\nThe rehearsal passed in ${elapsed().trim()} (minutes:seconds), with ${report.processes.length} processes:`);
  for (const [name, deposit] of Object.entries(report.deposits)) console.log(`  ${name.padEnd(9)} deposit ${deposit.txid}, operators ${deposit.operators.join(', ')}`);
  for (const [key, id] of Object.entries(report.withdrawals)) console.log(`  W_${key}       withdrawal ${id}`);
} catch (err) {
  if (lines.length > 0) console.error(`\nThe last lines of every process:\n${lines.slice(-LINES_ON_FAILURE).join('\n')}`);
  console.error(`\nFailed after ${elapsed().trim()}: ${redactUrls((err as Error).message)}`);
  process.exitCode = 1;
}
