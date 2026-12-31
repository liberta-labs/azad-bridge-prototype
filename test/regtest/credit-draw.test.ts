// Seats drawn from credit, end to end (SPEC.md section 8, settled; section 12, stage 2 build order
// steps 7j and 7x): six epochs on regtest and a local chain, on a real clock, with every party as its
// own process. Start the nodes first (npm run regtest:up) and build the contracts (make build in
// contracts/). The gas the run's transactions used is written to azad-credit-draw.json in the
// system's temp folder.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { CREDIT_RUN_PLAN, runCreditLocal, type CreditRunReport } from '../../src/creditRun.ts';
import { BitcoinRpc } from '../../src/rpc.ts';

const FIGURES_FILE = join(tmpdir(), 'azad-credit-draw.json');

describe('seats drawn from credit, with each party as its own process, on a real clock', () => {
  const config = makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY });
  const lines: string[] = [];
  let report: CreditRunReport;

  beforeAll(async () => {
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    try {
      report = await runCreditLocal(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
    writeFileSync(FIGURES_FILE, JSON.stringify(report, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value), 2));
  }, 1_500_000);

  const epoch = (n: number) => report.epochs[n - 1]!;

  it('runs every party as its own process', () => {
    expect(report.processes).toEqual(
      expect.arrayContaining(['relay', 'signer-0', 'signer-1', 'signer-2', 'helper', 'header-relayer', 'depositor-3', 'depositor-4']),
    );
    expect(report.window).toBe(2);
  });

  it('opens the first epoch with no draw, no committee and no batch', () => {
    expect(epoch(1).status).toBe('failed');
    expect(epoch(1).places).toEqual([]);
    expect(epoch(1).committee).toEqual([]);
    expect(epoch(1).batch).toEqual([]);
  });

  it('draws each later committee from the live credit, as the depositor rebuilds it', () => {
    // Draw 2 picks from ranking 1's credit alone, and each later draw from the two rankings before it.
    expect(epoch(2).places.every((place) => place.startsWith('1:'))).toBe(true);
    for (const n of [3, 4, 5, 6]) {
      expect(epoch(n).picks.length).toBeGreaterThanOrEqual(10);
      expect(epoch(n).places.every((place) => [n - 2, n - 1].includes(Number(place.split(':')[0])))).toBe(true);
    }
    for (const n of [3, 4]) expect(epoch(n).places.length).toBe(10);
    expect(report.drawsVerified).toEqual([2, 3, 4, 5, 6]);
  });

  it('gives the places to the first picks checked in for, and has a later pick wait', () => {
    for (const n of [2, 3, 4, 5, 6]) {
      const { places, picks, checkIns, takenOut } = epoch(n);
      const came = new Set(checkIns.map((c) => c.credit));
      const left = picks.map((p) => p.credit).filter((credit) => came.has(credit) && !takenOut.includes(credit));
      expect(places).toEqual(left.slice(0, 10));
      // Every signer that is there checks in for its picks among the first ten.
      const away = CREDIT_RUN_PLAN[n - 1]!.awaySigner;
      const first = picks.slice(0, 10);
      for (const p of first) expect(came.has(p.credit)).toBe(p.holder !== away);
      // A later pick comes in the window's second quarter at the earliest.
      const late = checkIns.filter((c) => !first.some((p) => p.credit === c.credit));
      for (const c of late) expect(c.afterSec).toBeGreaterThanOrEqual(REAL_CLOCK_SELECTION.checkInWindowSec / 4);
    }
  });

  it('fills the places that a signer away from the draw leaves with later picks', () => {
    const away = CREDIT_RUN_PLAN[5]!.awaySigner!;
    const { places, holders, picks, status } = epoch(6);
    expect(holders).not.toContain(away);
    // It owns part of the 16 credits live, so the others' are enough for the five seats at least.
    const there = picks.filter((p) => p.holder !== away);
    expect(places).toEqual(there.slice(0, 10).map((p) => p.credit));
    expect(status).toBe('complete');
  });

  it('takes no deposit in the first window, and signs its heartbeat', () => {
    expect(epoch(2).status).toBe('complete');
    expect(epoch(2).heartbeat).toBe(true);
  });

  it('signs and mints a deposit after the first window', () => {
    expect(epoch(3).status).toBe('complete');
    expect(epoch(3).round).toBe(0);
    expect(epoch(3).batch).toEqual([0]);
    const deposit = report.deposits.find((d) => d.epoch === 3)!;
    expect(deposit.mintedSats).toBeGreaterThan(0n);
  });

  it('leaves a silent seat out on-chain, and cancels the credit that held its place', () => {
    expect(epoch(4).status).toBe('complete');
    expect(epoch(4).round).toBeGreaterThanOrEqual(1);
    expect(epoch(4).removed).toContain(1);
    expect(epoch(4).committee).not.toContain(1);
    expect(report.deposits.find((d) => d.epoch === 4)!.mintedSats).toBeGreaterThan(0n);
    expect(report.silent).toMatchObject({ epoch: 4, rank: 1, cancelled: true });
    // The opening of epoch 5 cancelled the credit, so it holds no place there.
    expect(epoch(5).places).not.toContain(report.silent!.credit);
    expect(epoch(5).status).toBe('complete');
  });

  it('keeps a signer\'s keys through a restart, and it signs for credit it earned before', () => {
    expect(report.restart!.listsKept).toBeGreaterThan(0);
    expect(report.restart!.signedWithEarlierCredit.length).toBeGreaterThan(0);
  });

  it('measures the gas of a reveal, a header post, a check-in and an opening', () => {
    expect(report.gas.reveal.length).toBeGreaterThan(0);
    expect(report.gas.seed.length).toBeGreaterThanOrEqual(4);
    expect(report.gas.checkIns.length).toBeGreaterThan(0);
    expect(report.gas.opening.length).toBe(6);
  });
});
