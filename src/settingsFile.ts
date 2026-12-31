// The settings file (docs/settings.md) as the runs on local chains read it. On a public network the
// deploy scripts read the same file (contracts/script/HelperConfig.s.sol and HelperConfigStage2.s.sol),
// so a file tried in a rehearsal (src/bin/rehearse.ts) sets the same figures there.
//
// The file is TOML, of which this takes the part the deploy scripts' settings need: tables, keys that
// hold a whole number, bare or in quotes, and comments. It refuses anything else, with the line.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CeremonyParams, Config, SelectionParams } from './config.ts';
import type { Stage2Settings } from './stage2Contracts.ts';

/** A file's figures, by table and key, as `mining.min_epoch_time`. */
export type SettingsFigures = ReadonlyMap<string, bigint>;

/** What a run's settings are made of: the committee, mining and ceremony settings, and stage 2's own. */
export type RunSettings = { config: Pick<Config, 'seats' | 'standbys' | 'selection' | 'ceremony'>; stage2: Stage2Settings };

/** The bonds as parts of the deposit unit, as the deploy script works them out (HelperConfigStage2). */
const CIRCUIT_BOND_UNITS = 3n;
const SHARE_DIVISOR = 200n;
const RESERVATION_BOND_DIVISOR = 400n;
/** The reservation bonds the stand-in mint's first bonds cover (HelperConfigStage2._derivedFigures). */
const FIRST_RESERVATION_BONDS = 4n;

/** The mining keys, each with the setting it is. */
const MINING: Readonly<Record<string, keyof SelectionParams>> = {
  min_epoch_time: 'minEpochTimeSec',
  fill_goal: 'fillGoalSec',
  late_fill_tick: 'lateFillTickSec',
  reveal_window: 'revealWindowSec',
  power_window: 'powerWindow',
  max_step_bps: 'maxStepBps',
  initial_difficulty: 'initialDifficulty',
  credit_window: 'creditWindow',
  seed_distance: 'seedDistanceBlocks',
  signer_picks: 'signerPicks',
  check_in_window: 'checkInWindowSec',
  ring_epochs: 'ringEpochs',
  ranked_places: 'rankedPlaces',
};

/** The ceremony's keys, by table and key, each with the setting it is. */
const CEREMONY: Readonly<Record<string, keyof CeremonyParams>> = {
  'committee.ready_pool': 'readyPool',
  'ceremony.offchain_time': 'offchainTimeSec',
  'ceremony.nonce_time': 'nonceTimeSec',
  'ceremony.signature_time': 'signatureTimeSec',
  'ceremony.finish_time': 'finishTimeSec',
  'ceremony.batch_cap': 'batchCap',
  'ceremony.kept_share_bps': 'keptShareBps',
  'rewards.seat_reward': 'seatReward',
  'rewards.pool_reward': 'poolReward',
  'rewards.standby_reward': 'standbyReward',
};

/** Stage 2's keys, by table and key, each with the setting it is. */
const STAGE2: Readonly<Record<string, keyof Stage2Settings>> = {
  'ceremony.open_gas': 'openGas',
  'bitcoin.deposit_unit': 'depositUnitSats',
  'bitcoin.coin_value': 'coinSats',
  'bitcoin.challenge_burn': 'challengeBurnSats',
  'bitcoin.dust_limit': 'dustLimitSats',
  'bitcoin.min_confirmations': 'minConfirmations',
  'bitcoin.payment_confirmations': 'paymentConfirmations',
  'bitcoin.failure_confirmations': 'failureConfirmations',
  'bitcoin.first_wait_blocks': 'firstWaitBlocks',
  'bitcoin.second_wait_blocks': 'secondWaitBlocks',
  'bitcoin.proof_deadline_blocks': 'proofDeadlineBlocks',
  'bitcoin.reservation_blocks': 'reservationBlocks',
  'bitcoin.grace_blocks': 'graceBlocks',
  'operators.operators_per_request': 'operatorsPerRequest',
  'operators.operator_places': 'operatorPlaces',
  'operators.operator_difficulty': 'operatorDifficulty',
  'operators.circuit_lifetime': 'circuitLifetimeEthBlocks',
  'operators.max_in_flight': 'maxInFlight',
  'operators.copies_per_kept': 'copiesPerKept',
  'operators.circuit_bond': 'circuitBond',
  'operators.share': 'shareSats',
  'operators.reservation_bond': 'reservationBondSats',
  'operators.first_bonds': 'firstBondsSats',
  'circuit_check.draw_delay': 'drawDelayEthBlocks',
  'circuit_check.seed_window': 'seedWindowEthBlocks',
  'circuit_check.dispute_window': 'disputeWindowEthBlocks',
  'circuit_check.tables_bytes': 'tablesBytes',
  'portal.mint_window': 'mintWindowSec',
  'portal.check_window': 'checkWindowSec',
  'portal.stale_tip_time': 'staleTipSec',
  'portal.min_reservation_time': 'minReservationSec',
};

/**
 * Keys a file may hold that change nothing in a local run: stage 1's own, how long a public chain's
 * nodes keep a blob, and how many epochs the ceremony keeps records of, which a run works out from its
 * mint window (`recordEpochsFor`).
 */
const NO_EFFECT = ['bitcoin.ticket', 'bitcoin.waiting_blocks', 'bitcoin.reservation_time', 'portal.blob_kept_time', 'ceremony.record_epochs'] as const;

/** Every key a settings file may hold, by table and key. The deploy scripts know the same ones. */
export const SETTING_NAMES: ReadonlySet<string> = new Set([
  'committee.seats',
  'committee.standbys',
  ...Object.keys(MINING).map((key) => `mining.${key}`),
  ...Object.keys(CEREMONY),
  ...Object.keys(STAGE2),
  ...NO_EFFECT,
]);

/** The figures of a settings file's text. Throws on a line it cannot take, a key it does not know and a key given twice. */
export function parseSettings(text: string): SettingsFigures {
  const figures = new Map<string, bigint>();
  let table = '';
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const opened = /^\[([a-z0-9_]+)\]$/.exec(line);
    if (opened) {
      table = opened[1]!;
      if (![...SETTING_NAMES].some((name) => name.startsWith(`${table}.`))) throw new Error(`Line ${i + 1}: there is no table [${table}] of settings`);
      continue;
    }
    const pair = /^([a-z0-9_]+)\s*=\s*(?:"(\d+)"|(\d+(?:_\d+)*))$/.exec(line);
    if (!pair) throw new Error(`Line ${i + 1}: "${line}" is not a table or a key with a whole number`);
    const name = `${table}.${pair[1]}`;
    if (!SETTING_NAMES.has(name)) throw new Error(`Line ${i + 1}: there is no setting ${name}`);
    if (figures.has(name)) throw new Error(`Line ${i + 1}: ${name} is set twice`);
    figures.set(name, BigInt(pair[2] ?? pair[3]!.replaceAll('_', '')));
  }
  return figures;
}

/** The figures of the file at `path`, relative to the project root as the deploy targets take it. */
export function readSettings(path: string): SettingsFigures {
  const file = resolve(fileURLToPath(new URL('..', import.meta.url)), path);
  try {
    return parseSettings(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`The settings file ${path}: ${(err as Error).message}`);
  }
}

/** `target` with the figures `keys` names in place of its own, each as the kind of number the setting is. */
function put<T extends object>(target: T, keys: Readonly<Record<string, keyof T>>, figures: SettingsFigures, prefix = ''): T {
  const out = { ...target };
  for (const [key, field] of Object.entries(keys)) {
    const figure = figures.get(`${prefix}${key}`);
    if (figure === undefined) continue;
    // A setting with no value yet is the operators' first difficulty, a bigint.
    const wide = target[field] === undefined || typeof target[field] === 'bigint';
    if (!wide && figure > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${prefix}${key} is too large: ${figure}`);
    (out as Record<keyof T, unknown>)[field] = wide ? figure : Number(figure);
  }
  return out;
}

/**
 * `base` with a file's figures in place of its own. A file that sets the deposit unit moves the bonds
 * that follow it, unless it sets them too, and the first bonds follow the bonds and the batch, by the
 * deploy script's own rules (HelperConfigStage2._withSettingsFile).
 */
export function withSettings(base: RunSettings, figures: SettingsFigures): RunSettings {
  const ceremony = put(base.config.ceremony, CEREMONY, figures);
  const stage2 = put(base.stage2, STAGE2, figures);
  if (figures.has('bitcoin.deposit_unit')) {
    if (!figures.has('operators.circuit_bond')) stage2.circuitBond = CIRCUIT_BOND_UNITS * stage2.depositUnitSats;
    if (!figures.has('operators.share')) stage2.shareSats = stage2.depositUnitSats / SHARE_DIVISOR;
    if (!figures.has('operators.reservation_bond')) stage2.reservationBondSats = stage2.depositUnitSats / RESERVATION_BOND_DIVISOR;
  }
  if (!figures.has('operators.first_bonds')) {
    const needed = stage2.circuitBond + BigInt(ceremony.batchCap) * stage2.shareSats + FIRST_RESERVATION_BONDS * stage2.reservationBondSats;
    if (needed > stage2.firstBondsSats) stage2.firstBondsSats = needed;
  }
  return {
    config: {
      seats: Number(figures.get('committee.seats') ?? base.config.seats),
      standbys: Number(figures.get('committee.standbys') ?? base.config.standbys),
      selection: put(base.config.selection, MINING, figures, 'mining.'),
      ceremony,
    },
    stage2,
  };
}
