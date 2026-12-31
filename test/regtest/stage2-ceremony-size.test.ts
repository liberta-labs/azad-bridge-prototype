// Stage 2's ceremony with a full batch on a local EVM chain (src/stage2CeremonySize.ts): 20 seats
// and 10 standbys sign 100 requests' 900 messages, off-chain in one epoch, then through the
// on-chain round, where they post in blobs, then through that round with a bad nonce and a bad
// partial signature accused. Start the
// nodes first (npm run regtest:up) and build the contracts (make build in contracts/). The chain
// must run a fork with blobs. The run is long, because one process does every signer's work in
// turn, and it moves the chain's clock forward by hours, so it runs only when MEASURE_CEREMONY is
// set.
//
// AZAD_CEREMONY_OPERATORS sets how many operators each request draws (3 by default, the deploy
// setting), AZAD_CEREMONY_BATCH the requests in each batch (by default the 900 messages of a full
// batch: 100 requests at three operators, 60 at five), and AZAD_CEREMONY_CREDIT_WINDOW the window
// each committee is drawn from credit with, and each operator list from operator credit (1 by
// default). Five operators and 60 requests make the same 900 messages as three and 100 (SPEC.md
// section 12, stage 2 build order step 7l). The ceremony contract is deployed only where a full
// batch's final signatures fit one transaction.
//
// Keep a window of one. Each draw then comes from the ranking before it alone, so a credit that an
// accusation cancels holds no place in a later draw. With a longer window it can, and the places after
// its pick move up, which changes the last epoch's committee from the one the checks below expect.
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_SELECTION, makeConfig, type SelectionParams } from '../../src/config.ts';
import { connectAnvil } from '../../src/evm.ts';
import { SIGNATURES_PER_OPERATOR } from '../../src/challengeSet.ts';
import {
  CEREMONY_SIZE_PHASES,
  CEREMONY_SIZE_SETTINGS,
  FULL_BATCH,
  runCeremonySize,
  twoAccusationsPlan,
  type CeremonySizeReport,
  type MeasuredEpoch,
} from '../../src/stage2CeremonySize.ts';

const wanted = Boolean(process.env.MEASURE_CEREMONY);
const OPERATORS_PER_REQUEST = Number(process.env.AZAD_CEREMONY_OPERATORS ?? 3);
const BATCH = Number(process.env.AZAD_CEREMONY_BATCH ?? Math.floor((FULL_BATCH * 3) / OPERATORS_PER_REQUEST));
const CREDIT_WINDOW = Number(process.env.AZAD_CEREMONY_CREDIT_WINDOW ?? 1);
/** Where the run's log is written as it goes. */
const LOG_FILE = join(tmpdir(), `azad-stage2-ceremony-size-${OPERATORS_PER_REQUEST}x${BATCH}-credit${CREDIT_WINDOW}.log`);
/** The most gas one transaction may use (EIP-7825). */
const TRANSACTION_GAS_LIMIT = 1n << 24n;
const SEATS = 20;
const STANDBYS = 10;
/** Each request's messages: three for each of its operators. */
const SIGNATURES_PER_REQUEST = SIGNATURES_PER_OPERATOR * OPERATORS_PER_REQUEST;
/** The local settings with the run's window, and the rankings' storage holding two windows, or the window and three where that is more. */
const SELECTION: SelectionParams = {
  ...LOCAL_SELECTION,
  creditWindow: CREDIT_WINDOW,
  ringEpochs: Math.max(2 * CREDIT_WINDOW, CREDIT_WINDOW + 3),
  // A ranking twice as large as the draw, and picks enough for a window of one to fill every place all
  // but always.
  rankedPlaces: 2 * (SEATS + STANDBYS),
  signerPicks: 80,
};

/** Prints a figure the run measured, and keeps it in the log. */
const show = (line: string): void => {
  console.info(line);
  appendFileSync(LOG_FILE, `${line}\n`);
};

const summary = (e: MeasuredEpoch): string =>
  JSON.stringify(
    {
      openGas: e.openGas,
      openBatchGas: e.openBatchGas,
      messageSeconds: e.messageSeconds,
      seconds: e.seconds,
      round: e.round,
      gas: Object.fromEntries(Object.entries(e.gas).filter(([, g]) => g.count > 0)),
      accused: e.accused,
    },
    (_, value) => (typeof value === 'bigint' ? value.toString() : value),
  );

describe.skipIf(!wanted)('stage 2 ceremony with a full batch', () => {
  const config = makeConfig({ seats: SEATS, standbys: STANDBYS, selection: SELECTION, ceremony: { ...CEREMONY_SIZE_PHASES, batchCap: BATCH } });
  const lines: string[] = [];
  let report: CeremonySizeReport;

  beforeAll(async () => {
    await connectAnvil(config.evm);
    writeFileSync(LOG_FILE, '');
    const started = Date.now();
    try {
      // Each line carries the minutes since the run began, to show where a long run spends them.
      report = await runCeremonySize(config, (line) => {
        const stamped = `[${((Date.now() - started) / 60_000).toFixed(1)} min] ${line}`;
        lines.push(stamped);
        appendFileSync(LOG_FILE, `${stamped}\n`);
      }, { operatorsPerRequest: OPERATORS_PER_REQUEST, plan: twoAccusationsPlan(BATCH), leading: CREDIT_WINDOW });
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log, also in ${LOG_FILE} ---\n${lines.join('\n')}`);
    }
    show(`${report.operatorsPerRequest} operators to a request, ${BATCH} requests to a batch, credit window ${report.creditWindow}`);
    for (const e of report.epochs) show(`${e.name}: ${summary(e)}`);
  }, 6 * 3_600_000);

  const epochs = (): MeasuredEpoch[] => report.epochs;
  const named = (...names: string[]): MeasuredEpoch[] => names.map((name) => report.epochs.find((e) => e.name === name)!);

  it('signs every message of a full batch in every epoch', () => {
    expect(report.operatorsPerRequest).toBe(OPERATORS_PER_REQUEST);
    expect(report.creditWindow).toBe(CREDIT_WINDOW);
    for (const e of epochs()) {
      expect(e.requests).toBe(BATCH);
      expect(e.signatures).toBe(BATCH * SIGNATURES_PER_REQUEST);
    }
  });

  it('opens each batch within the gas the ceremony gives the transaction set', () => {
    for (const e of epochs()) expect(e.openBatchGas).toBeLessThan(BigInt(CEREMONY_SIZE_SETTINGS.openGas));
  });

  it("signs off-chain with one transaction, the committee's word", () => {
    const [e] = named('off-chain') as [MeasuredEpoch];
    expect(e.round).toBe(0);
    expect(e.gas.completeBatch.count).toBe(1);
    expect(e.gas.submitFinal.count + e.gas.noncePost.count + e.gas.partialPost.count + e.gas.accusation.count).toBe(0);
  });

  it('signs in the first on-chain round when a seat stalls off-chain: the seats and the ready pool post nonces, the other standbys post nothing, and the committee posts partial signatures', () => {
    const [e] = named('on-chain') as [MeasuredEpoch];
    expect(e.round).toBe(1);
    expect(e.gas.noncePost.count).toBe(SEATS + config.ceremony.readyPool);
    expect(e.gas.partialPost.count).toBe(SEATS);
    expect(e.gas.completeBatch.count).toBe(1);
    expect(e.gas.submitFinal.count + e.gas.accusation.count).toBe(0);
  });

  it('accuses the bad nonce and the bad partial signature, and completes in the next round', () => {
    const [e] = named('two accusations') as [MeasuredEpoch];
    expect(e.round).toBe(2);
    expect(e.accused.map(({ rank, fault }) => ({ rank, fault }))).toEqual([
      { rank: 22, fault: 'invalid nonce' },
      { rank: 2, fault: 'invalid partial signature' },
    ]);
    expect(e.gas.accusation.count).toBe(2);
    // Round 1's posts, then round 2's: the 19 members who stay and the two standbys called to
    // fill the pool again post nonces, and the new committee posts partial signatures.
    expect(e.gas.noncePost.count).toBe(SEATS + config.ceremony.readyPool + SEATS - 1 + 2);
    expect(e.gas.partialPost.count).toBe(2 * SEATS);
    expect(e.gas.completeBatch.count).toBe(1);
  });

  it("keeps every transaction within one transaction's gas limit", () => {
    for (const e of epochs()) {
      expect(e.openGas).toBeLessThan(TRANSACTION_GAS_LIMIT);
      for (const g of Object.values(e.gas)) expect(g.max).toBeLessThan(TRANSACTION_GAS_LIMIT);
    }
  });
});
