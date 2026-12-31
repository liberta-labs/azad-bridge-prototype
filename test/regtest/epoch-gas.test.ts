// What a whole epoch costs, whoever pays it, at the design's sizes on a local EVM chain (SPEC.md
// section 12, stage 2 build order steps 7t, 7u and 7x): 20 seats, 10 standbys with a ready pool of 3,
// drawn with 40 picks, rankings of 10 places, operator lists of 5 and five operators to a request. Every
// pick is checked in for in a call of its own, and every live operator credit is another operator's
// unless AZAD_EPOCH_OPERATORS says how many operators there are. Each way an epoch is signed is run for a
// batch with no deposits, with one and full, and each batch once more with a committee that gives no word
// for it. Two deposits of a full batch mint, one of them worked out again by the portal first, and an
// operator makes the calls it pays outside an epoch. Every call's gas is read from its receipt
// (src/epochLedger.ts), and worked out at the prices of the Glamsterdam upgrade beside it
// (src/glamsterdam.ts). Start the nodes first (npm run regtest:up) and build the contracts (make build in
// contracts/). The chain must run a fork with blobs.
//
// Every measured epoch writes over what earlier ones stored, as on a chain long under way: the leading
// epochs go three times round the storage of the selection contract, and those after them, with a
// deposit and an on-chain round each, twice round that of the ceremony contract, which is kept short
// here by a mint window of minutes. A round on chain in storage no round has used before costs more:
// each post fills a word in place of writing over one. With AZAD_EPOCH_FIRST_TURN set the run measures
// a chain's first epochs in place of those, before any epoch takes storage an earlier one used: at the
// design's settings that is the first week.
//
// The credit window is 20 epochs, and the design's is a week's. A longer one changes the length of a
// key's path in a check-in, in the aggregation of a committee's key and in an accusation, which
// contracts/test/unit/EpochGasTest.t.sol measures at both lengths. It also leaves nearly no pick on a
// credit picked before. Here a few of the first thirty are, so a few later ones are checked in for, and a
// check-in looks at every pick before its own.
//
// The run takes hours and moves the chain's clock by days, so it runs only when MEASURE_EPOCHS is set.
// AZAD_EPOCH_BATCH sets the requests of a full batch, 60 by default, and AZAD_EPOCH_GAS_OUT the file
// its figures are written to, as JSON, again after each epoch. AZAD_EPOCH_CASES picks some of the
// plan's epochs, numbered from 0, as in 8-17, to take up a run that stopped, or as in 0,6,12.
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_SELECTION, makeConfig } from '../../src/config.ts';
import { ledgerTotal } from '../../src/epochLedger.ts';
import { connectAnvil } from '../../src/evm.ts';
import { CEREMONY_SIZE_PHASES, NO_WORD, runCeremonySize, SIGNING_CASES, wholeEpochPlan, type CeremonySizeReport, type EpochPlan, type MeasuredEpoch } from '../../src/stage2CeremonySize.ts';

const wanted = Boolean(process.env.MEASURE_EPOCHS);
const FULL = Number(process.env.AZAD_EPOCH_BATCH ?? 60);
const WHOLE_PLAN = wholeEpochPlan(FULL);
const PLAN = (process.env.AZAD_EPOCH_CASES ?? `0-${WHOLE_PLAN.length - 1}`).split(',').flatMap((range) => {
  const [first, last = first] = range.split('-').map(Number) as [number, number?];
  return WHOLE_PLAN.slice(first, last + 1);
});
const OUT = process.env.AZAD_EPOCH_GAS_OUT ?? join(tmpdir(), 'azad-epoch-gas.json');
const SEATS = 20;
const STANDBYS = 10;
const POOL = CEREMONY_SIZE_PHASES.readyPool;
const CREDIT_WINDOW = 20;
const FIRST_TURN = Boolean(process.env.AZAD_EPOCH_FIRST_TURN);
/** How many epochs the selection contract keeps: as few as its credit window allows, or more than the run has. */
const RING_EPOCHS = CREDIT_WINDOW + 3 + (FIRST_TURN ? PLAN.length : 0);
/** How many epochs the ceremony contract keeps the records of, and the mint window that asks for as many. */
const RECORD_EPOCHS = FIRST_TURN ? RING_EPOCHS : 4;
const MINT_WINDOW_SEC = BigInt((RECORD_EPOCHS - 2) * (LOCAL_SELECTION.minEpochTimeSec + LOCAL_SELECTION.revealWindowSec));
/**
 * The leading epochs: one more than three times what the selection contract keeps, since a check-in has a
 * word for each pick of each draw and a pick on a credit picked before leaves its word alone
 * (src/stage2CeremonySize.ts). Or the credit window's and the one that has no draw.
 */
const LEADING = FIRST_TURN ? CREDIT_WINDOW + 1 : 3 * RING_EPOCHS + 1;
/** An on-chain round that every seat and the pool post in, then one that calls standbys past the pool, in each of the records' slots. */
const WARM_UP: EpochPlan[] = (FIRST_TURN ? [] : ['one clean on-chain round', 'calls past the pool']).flatMap((name) =>
  Array.from({ length: RECORD_EPOCHS }, () => ({ ...SIGNING_CASES.find((c) => c.name === name)!, batch: 1 })),
);
const RANKED_PLACES = 10;
const OPERATOR_PLACES = 5;
/**
 * A list of 5 sees 8 solutions an epoch, each the next operator's, so with 8 operators for each epoch
 * of the window no two live operator credits are one operator's.
 */
const OPERATORS = Number(process.env.AZAD_EPOCH_OPERATORS ?? 8 * CREDIT_WINDOW);

describe.skipIf(!wanted)('whole epochs at the design sizes', () => {
  const config = makeConfig({
    seats: SEATS,
    standbys: STANDBYS,
    selection: {
      ...LOCAL_SELECTION,
      creditWindow: CREDIT_WINDOW,
      ringEpochs: RING_EPOCHS,
      rankedPlaces: RANKED_PLACES,
      // The difficulty stays put: the run mines each list in seconds, and would raise it every epoch.
      maxStepBps: 1,
      // The design's fifty epochs, or as few as the leading ones fill, so that the openings after them
      // write over the oldest epoch's power, as every opening does on a chain long under way.
      powerWindow: Math.min(50, LEADING - 1),
    },
    ceremony: { ...CEREMONY_SIZE_PHASES, batchCap: FULL },
  });
  const lines: string[] = [];
  let report: CeremonySizeReport;

  beforeAll(async () => {
    await connectAnvil(config.evm);
    const log = `${OUT}.log`;
    writeFileSync(log, '');
    const started = Date.now();
    const plain = (value: unknown): string =>
      JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Map ? Object.fromEntries(v) : v), 1);
    const epochs: MeasuredEpoch[] = [];
    try {
      report = await runCeremonySize(
        config,
        (line) => {
          const stamped = `[${((Date.now() - started) / 60_000).toFixed(1)} min] ${line}`;
          lines.push(stamped);
          appendFileSync(log, `${stamped}\n`);
        },
        {
          operatorsPerRequest: 5,
          warmUp: WARM_UP,
          plan: PLAN,
          mintWindowSec: MINT_WINDOW_SEC,
          leading: LEADING,
          operatorPlaces: OPERATOR_PLACES,
          operators: OPERATORS,
          // Operators that mine a tenth of what the signers do, at lists of 5 and 10 places.
          operatorDifficulty: LOCAL_SELECTION.initialDifficulty / 5n,
          mineOn: true,
          oneCheckInACall: true,
          onEpoch: (epoch, outside) => {
            epochs.push(epoch);
            writeFileSync(OUT, plain({ epochs, outside }));
          },
        },
      );
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log, also in ${log} ---\n${lines.join('\n')}`);
    }
    writeFileSync(OUT, plain(report));
  }, 12 * 3_600_000);

  const epochs = (name: string): MeasuredEpoch[] => report.epochs.filter((e) => e.name === name);

  it('signs every batch in every way', () => {
    expect(report.epochs).toHaveLength(PLAN.length);
    for (const e of report.epochs) expect(e.signatures).toBe(e.requests === 0 ? 1 : e.requests * 15);
  });

  it("checks in for one pick for each of a draw's places, and reveals a miner's solution for each claim", () => {
    for (const { ledger } of report.epochs) {
      expect(ledger.get('checkIn')!.count).toBe(SEATS + STANDBYS);
      expect(ledger.get('claim')!.count).toBe(ledger.get('reveal')!.count);
      expect(ledger.get('claim')!.count).toBeGreaterThanOrEqual(RANKED_PLACES);
      expect(ledger.get('advance')!.count).toBe(1);
      expect(ledger.get('claimRewards')!.count).toBe(1);
      expect(ledgerTotal(ledger)).toBeGreaterThan(0n);
    }
  });

  it("completes each epoch on its committee's word, but where it gives none", () => {
    for (const { name, requests, gas } of report.epochs) {
      const ended = { idle: gas.completeIdle.count, word: gas.completeBatch.count, checked: gas.submitFinal.count };
      expect(ended).toEqual({ idle: 0, word: 0, checked: 0, [name === NO_WORD ? 'checked' : requests === 0 ? 'idle' : 'word']: 1 });
    }
  });

  it('mints two deposits of a full batch, and works one of them out again', () => {
    if (!PLAN.some((p) => p.outsideCalls)) return;
    const counted = (call: string): number | undefined => report.outside.get(call)?.count;
    expect(counted('ChallengePortal.check')).toBe(1);
    expect(counted('ChallengePortal.mint')).toBe(2);
    expect(counted('ChallengePortal.retireShares')).toBe(1);
    for (const call of ['commit', 'recordDraw', 'postSeeds', 'reportPlaces', 'clear']) expect(counted(`CircuitCheck.${call}`)).toBe(1);
  });

  it('posts as many nonces and partial signatures as each way of signing takes', () => {
    const posts = (name: string): [number, number, number][] => epochs(name).map((e) => [e.round, e.gas.noncePost.count, e.gas.partialPost.count]);
    for (const p of [...posts('signed off-chain'), ...posts(NO_WORD)]) expect(p).toEqual([0, 0, 0]);
    for (const p of posts('one clean on-chain round')) expect(p).toEqual([1, SEATS + POOL, SEATS]);
    for (const p of posts('a missing seat filled from the pool')) expect(p).toEqual([1, SEATS + POOL - 1, SEATS]);
    // Four seats miss their nonces. The pool fills three, and a second phase calls one standby for
    // the last and three more for the pool.
    for (const p of posts('calls past the pool')) expect(p).toEqual([1, SEATS + POOL - 4 + 4, SEATS]);
    // In the second round the 19 members left post again, with the one standby that fills the pool.
    for (const p of posts('a round repeated after a bad partial signature')) expect(p).toEqual([2, SEATS + POOL + SEATS, 2 * SEATS]);
  });
});
