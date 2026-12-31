// End-to-end check of stage 2's testnet run (src/stage2Rounds.ts) as a dry run on a local chain
// (src/stage2RoundsLocal.ts): the cases of build order step 6 in four rounds, and the private
// token's round after them with Aztec's inbox and outbox mocked, with every party as a process of its
// own, and the run stopped once and started again. Start the nodes first (npm run
// regtest:up), build the contracts (make build in contracts/), rust/circuit and
// rust/celestia-stand-in, and set CIRCUIT_PROGRAM to the circuit program (src/circuitProgram.ts)
// and CELESTIA_STAND_IN to the stand-in's program (src/celestiaStandIn.ts). Without either
// program, the test is skipped.
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeEventLog, zeroAddress, type Address, type Hex } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { connectEvm, loadArtifact, type Evm } from '../../src/evm.ts';
import { ROLES } from '../../src/network.ts';
import type { ClientEvent } from '../../src/processes.ts';
import { inputOrder } from '../../src/stage2Bitcoin.ts';
import { roundsOf, type DepositCase, type WithdrawalKey } from '../../src/stage2Rounds.ts';
import { PUBLIC_RUN_CREDIT, runStage2RoundsLocal, type RoundsLocalReport } from '../../src/stage2RoundsLocal.ts';
import { STAGE2_STEP6_SETTINGS } from '../../src/stage2Step6.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM && process.env.CELESTIA_STAND_IN);
/** Where the run's log is written as it goes. */
const LOG_FILE = join(tmpdir(), 'azad-stage2-rounds.log');
/** The last lines of the run's log a failure shows. */
const SHOWN_LINES = 300;

/** Prints a figure the run measured, and keeps it in the log. */
const show = (line: string): void => {
  console.info(line);
  appendFileSync(LOG_FILE, `${line}\n`);
};

/** ChallengePortal.DepositStatus. */
const DEPOSIT = { spent: 2, stolen: 3 } as const;
/** WithdrawalDesk.Status. */
const WITHDRAWAL_PAID = 2;
/** CircuitCheck.Status. */
const COMMIT_FAILED = 4;
/** The number of each operator's one commit. */
const COMMIT = 1n;

describe.skipIf(!ready)("stage 2's testnet run as a dry run on a local chain: the cases in rounds, stopped once and started again", () => {
  const config = makeConfig({ selection: { ...REAL_CLOCK_SELECTION, ...PUBLIC_RUN_CREDIT }, ceremony: REAL_CLOCK_CEREMONY });
  const s = STAGE2_STEP6_SETTINGS;
  const lines: string[] = [];
  let report: RoundsLocalReport;
  let evm: Evm;

  beforeAll(async () => {
    writeFileSync(LOG_FILE, '');
    try {
      report = await runStage2RoundsLocal(
        config,
        (line) => {
          lines.push(line);
          appendFileSync(LOG_FILE, `${line}\n`);
        },
        { restartAfter: { event: 'round-planned', round: 1 }, privateToken: true },
      );
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- last ${SHOWN_LINES} lines of the log, all of it in ${LOG_FILE} ---\n${lines.slice(-SHOWN_LINES).join('\n')}`);
    }
    evm = await connectEvm({ url: config.evm.url, fromBlock: report.fromBlock });
    const start = Date.parse(report.state.startedAt);
    const at = (iso?: string): number => Math.round((Date.parse(iso!) - start) / 1000);
    show(`Stage 2 rounds, in seconds from the start: stocks ${at(report.state.stocksAt)}, ${report.state.rounds.map((r, i) => `${roundsOf(true, true)[i]!.name} ${at(r.startedAt)}-${at(r.settledAt)}`).join(', ')}`);
  }, 2 * 7_200_000);

  const read = (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
  const eventsOf = (role: string, event: string, match: (e: ClientEvent) => boolean = () => true): ClientEvent[] =>
    report.events.filter((e) => e.role === role && e.event === event && match(e));
  const txid = (name: DepositCase): string => report.deposits[name].txid;
  /** The place of an operator, by its number, among a deposit's operators. */
  const placeOf = (name: DepositCase, operator: number): number => report.deposits[name].operators.indexOf(operator);
  const at = (name: DepositCase, operator: number) => (e: ClientEvent) => e.deposit === txid(name) && e.place === placeOf(name, operator);
  const about = (operator: number) => (e: ClientEvent | Record<string, unknown>) => String(e.operator).toLowerCase() === report.accounts[operator]!.toLowerCase();
  const depositOf = async (name: DepositCase): Promise<{ status: number; failed: number }> => {
    const r = (await read(report.contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(txid(name))])) as { status: number; failed: number };
    return { status: Number(r.status), failed: Number(r.failed) };
  };
  const withdrawalOf = async (key: WithdrawalKey): Promise<{ status: number; operator: number; deposit: Hex }> => {
    const w = (await read(report.contracts.desk, 'WithdrawalDesk', 'withdrawal', [report.withdrawals[key]])) as { status: number; operator: number; deposit: Hex };
    return { status: Number(w.status), operator: Number(w.operator), deposit: w.deposit };
  };
  const balanceOf = async (address: Address): Promise<bigint> => (await read(report.contracts.token, 'StubBridgedToken', 'balanceOf', [address])) as bigint;
  const contractEvents = async (address: Address, contract: string, name: string): Promise<Record<string, unknown>[]> => {
    const abi = loadArtifact(contract).abi;
    return (await evm.logs(address)).flatMap((log) => {
      try {
        const event = decodeEventLog({ abi, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
        return event.eventName === name ? [event.args] : [];
      } catch {
        return [];
      }
    });
  };
  const ascending = (ops: readonly number[]): number[] => [...ops].sort((a, b) => a - b);

  it('runs every party as its own process', () => {
    expect(report.processes).toEqual(
      expect.arrayContaining([
        'relay',
        'celestia',
        'signer-0',
        'signer-1',
        'signer-2',
        'helper',
        'header-relayer',
        'blobstream-relayer',
        'checker',
        'challenger',
        ...Array.from({ length: 7 }, (_, i) => `operator-${i}`),
      ]),
    );
    // The helper read the blob of every batch's signatures for its second check, through a beacon node's API.
    expect(report.beaconBlobReads).toBeGreaterThan(0);
  });

  it('goes on from its folder once started again: it pays out, queues and asks for each thing once', async () => {
    expect(report.starts).toBe(2);
    expect(eventsOf('run', 'run-started')).toHaveLength(2);
    expect(report.state.doneAt).toBeDefined();
    expect(report.state.rounds.map((r) => r.settledAt !== undefined)).toEqual([true, true, true, true, true]);
    expect(eventsOf('run', 'coins-paid-out')).toHaveLength(5);
    expect(eventsOf('depositor', 'request queued')).toHaveLength(7);
    // The four public withdrawals, and the private round's two burns.
    expect(await read(report.contracts.desk, 'WithdrawalDesk', 'withdrawalCount')).toBe(6n);
    expect(eventsOf('run', 'payment-proven-by-another')).toHaveLength(1);
  });

  it("puts each round's three operators on every deposit of the round, the only ones its epoch could draw", async () => {
    const challengeSet = report.contracts.challengeSet;
    const selection = (await read(challengeSet, 'ChallengeSet', 'SELECTION')) as Address;
    const window = BigInt((await read(selection, 'Selection', 'CREDIT_WINDOW')) as number);
    const abi = loadArtifact('Selection').abi;
    const ranked = (await evm.logs(selection)).flatMap((log) => {
      try {
        const event = decodeEventLog({ abi, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: { epoch: bigint; miner: Address } };
        return event.eventName === 'OperatorRanked' ? [event.args] : [];
      } catch {
        return [];
      }
    });
    for (const [r, round] of roundsOf(true, true).entries()) {
      const epoch = BigInt(report.state.rounds[r]!.epoch!);
      const miners = ranked.filter((e) => e.epoch >= epoch - window && e.epoch < epoch).map((e) => report.accounts.findIndex((a) => a.toLowerCase() === e.miner.toLowerCase()));
      // Another operator's credit may still be live when all its circuits are handed out.
      for (const op of round.operators) expect(miners).toContain(op);
      for (const c of round.cases) expect(ascending(report.deposits[c].operators)).toEqual(ascending(round.operators));
    }
  });

  it('pays out each round in one transaction, with the coins of the operators no later round sends from', () => {
    const from = eventsOf('run', 'coins-paid-out').map((e) => e.from as string[]);
    // Operators 2, 5 and 6 never send, operator 3 sends nothing after the alarm round, and operators 1
    // and 4 nothing after the lost-seed round. Any of them may also hold coins that earlier tests left
    // at its address on the regtest chain, which the node keeps between tests, and those are spent too.
    const spendable = [[2, 5, 6], [2, 5, 6], [2, 5, 6], [2, 3, 5, 6], [1, 2, 3, 4, 5, 6]];
    for (const [r, names] of from.entries()) {
      expect(names[0]).toBe('depositor');
      for (const name of names.slice(1)) expect(spendable[r]!.map((i) => `operator-${i}`)).toContain(name);
    }
    // By then operators 3 and 4 hold coins from the rounds they served.
    expect(from[3]).toContain('operator-3');
    expect(from[4]).toContain('operator-4');
  });

  it('fails the commits of the operators with faults, and none of them ever mines an operator place', async () => {
    expect(eventsOf('checker', 'mismatch-proven', about(2))).toHaveLength(1);
    expect(eventsOf('checker', 'deadline-settled', about(5))).toHaveLength(1);
    expect(eventsOf('challenger', 'place-challenged', about(6))).toHaveLength(1);
    for (const i of [2, 5, 6]) {
      const commit = (await read(report.contracts.circuitCheck, 'CircuitCheck', 'commitOf', [report.accounts[i]!, COMMIT])) as { status: number };
      expect(Number(commit.status)).toBe(COMMIT_FAILED);
      expect(await read(report.contracts.circuitCheck, 'CircuitCheck', 'bondOf', [report.accounts[i]!])).toBe(0n);
      expect(eventsOf(`operator-${i}`, 'operator place mined')).toEqual([]);
    }
  });

  it('round 1: repays an honest claim that was challenged with the slow payout, its payment proven by another party', async () => {
    expect(eventsOf('operator-0', 'payment-proven', (e) => e.withdrawal === String(report.withdrawals.A))).toEqual([]);
    expect(eventsOf('challenger', 'claim-challenged', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('challenger', 'proof-valid', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('operator-0', 'slow-payout-sent', at('honest', 0))).toHaveLength(1);
    const w = await withdrawalOf('A');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[0]);
    expect(w.deposit).toBe(inputOrder(txid('honest')));
    expect((await depositOf('honest')).status).toBe(DEPOSIT.spent);
  });

  it('round 1: cancels a false claim answered with a proof made for another circuit', async () => {
    expect(eventsOf('operator-1', 'proof-sent', (e) => at('honest', 1)(e) && e.answer === 'other-proof')).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-cancelled', at('honest', 1))).toHaveLength(1);
    expect(eventsOf('challenger', 'failure-proven', at('honest', 1))).toHaveLength(1);
    expect(((await depositOf('honest')).failed >> placeOf('honest', 1)) & 1).toBe(1);
  });

  it("round 2: proves a payment made after its reservation's deadline in the grace period, and times out a claim with no proof", async () => {
    expect(eventsOf('operator-4', 'payment-sent', (e) => e.withdrawal === String(report.withdrawals.B) && e.late === 'after-deadline')).toHaveLength(1);
    const w = await withdrawalOf('B');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[4]);
    expect(w.deposit).toBe(inputOrder(txid('grace')));
    expect(eventsOf('operator-4', 'quick-payout-sent', at('grace', 4))).toHaveLength(1);
    expect((await depositOf('grace')).status).toBe(DEPOSIT.spent);
    expect(eventsOf('challenger', 'claim-challenged', at('grace', 1))).toHaveLength(1);
    expect(eventsOf('operator-1', 'proof-sent', at('grace', 1))).toEqual([]);
    expect(eventsOf('challenger', 'claim-timed-out', at('grace', 1))).toHaveLength(1);
    expect(eventsOf('challenger', 'failure-proven', at('grace', 1))).toHaveLength(1);
  });

  it('round 3: an alarm from a bad circuit the checker left alone, and a claim left to a challenger too late, are both thefts', async () => {
    expect(eventsOf('operator-3', 'commit-cleared')).toHaveLength(1);
    expect(eventsOf('challenger', 'evaluation-failed', at('alarm', 3))).toHaveLength(1);
    expect(eventsOf('operator-3', 'slow-payout-sent', at('alarm', 3))).toHaveLength(1);
    expect((await depositOf('alarm')).status).toBe(DEPOSIT.stolen);
    expect(eventsOf('challenger', 'theft-proven', (e) => e.deposit === txid('alarm'))).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-left', at('late', 1))).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-challenged', at('late', 1))).toEqual([]);
    expect(eventsOf('operator-1', 'quick-payout-sent', at('late', 1))).toHaveLength(1);
    expect((await depositOf('late')).status).toBe(DEPOSIT.stolen);
  });

  it('round 4: a reservation that runs out pays half its bond to the user, and another operator serves the withdrawal', async () => {
    const id = report.withdrawals.D;
    const abandoned = await contractEvents(report.contracts.desk, 'WithdrawalDesk', 'ReservationAbandoned');
    expect(abandoned.map((a) => [a.id, a.operator])).toEqual([[id, BigInt(report.positions[0]!)]]);
    expect(await read(report.contracts.desk, 'WithdrawalDesk', 'blocked', [id, BigInt(report.positions[0]!)])).toBe(true);
    // Operator 0 held the reservation and never paid.
    expect(eventsOf('operator-0', 'reserved', (e) => e.withdrawal === String(id))).toHaveLength(1);
    expect(eventsOf('operator-0', 'payment-sent', (e) => e.withdrawal === String(id))).toEqual([]);
    // Operator 4 serves it from the deposit operator 0's failed claim freed.
    expect(eventsOf('operator-4', 'reserved', (e) => e.withdrawal === String(id)).map((e) => e.deposit)).toEqual([txid('lostSeed')]);
    expect(eventsOf('operator-4', 'payment-proven', (e) => e.withdrawal === String(id))).toHaveLength(1);
    const w = await withdrawalOf('D');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[4]);
  });

  it('round 4: times out the honest claim of an operator that lost its seed, which pays its challenger nothing and gets no other deposit', async () => {
    const id = String(report.withdrawals.C);
    expect(eventsOf('operator-0', 'payment-proven', (e) => e.withdrawal === id).map((e) => e.matched)).toEqual([txid('lostSeed')]);
    expect(eventsOf('operator-0', 'seed-lost', (e) => e.deposit === txid('lostSeed'))).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-timed-out', at('lostSeed', 0))).toHaveLength(1);
    expect(eventsOf('challenger', 'failure-proven', at('lostSeed', 0)).map((e) => e.paid)).toEqual(['0']);
    expect(eventsOf('operator-0', 'repayment-lost').map((e) => [e.withdrawal, e.deposit])).toEqual([[id, txid('lostSeed')]]);
    expect(eventsOf('operator-0', 'rematched')).toEqual([]);
    expect((await withdrawalOf('C')).deposit).toBe(inputOrder(txid('lostSeed')));
  });

  it('round 4: matches a payment whose deposit was stolen before it was proven to another deposit, which repays it', async () => {
    const id = String(report.withdrawals.D);
    expect(eventsOf('challenger', 'claim-left', at('lostSeed', 1))).toHaveLength(1);
    expect(eventsOf('operator-1', 'quick-payout-sent', at('lostSeed', 1))).toHaveLength(1);
    expect((await depositOf('lostSeed')).status).toBe(DEPOSIT.stolen);
    expect(eventsOf('operator-4', 'payment-proven', (e) => e.withdrawal === id).map((e) => e.matched)).toEqual([null]);
    expect(eventsOf('operator-4', 'rematched', (e) => e.withdrawal === id).map((e) => e.deposit)).toEqual([txid('rematch')]);
    expect((await withdrawalOf('D')).deposit).toBe(inputOrder(txid('rematch')));
    expect(eventsOf('operator-4', 'quick-payout-sent', at('rematch', 4))).toHaveLength(1);
    expect((await depositOf('rematch')).status).toBe(DEPOSIT.spent);
  });

  it('round 5: mints a private deposit as a message to Aztec, cancels one burn of it by its cancel key, and pays the next from the private queue', async () => {
    expect(eventsOf('run', 'private-claimed')).toHaveLength(1);
    expect(eventsOf('run', 'private-cancelled')).toHaveLength(1);
    expect(eventsOf('run', 'private-refund-claimed')).toHaveLength(1);
    const minted = await contractEvents(report.contracts.portal, 'ChallengePortal', 'Minted');
    expect(minted.filter((m) => m.depositTxid === inputOrder(txid('private'))).map((m) => m.recipient)).toEqual([zeroAddress]);
    const refunds = await contractEvents(report.contracts.desk, 'WithdrawalDesk', 'RefundSent');
    expect(refunds.map((r) => r.amount)).toEqual([s.depositUnitSats]);
    const w = await withdrawalOf('E');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[0]);
    expect(w.deposit).toBe(inputOrder(txid('private')));
    expect(eventsOf('operator-0', 'quick-payout-sent', at('private', 0))).toHaveLength(1);
    expect((await depositOf('private')).status).toBe(DEPOSIT.spent);
  });

  it('shows every claim to the portal, before it challenges it unless it first got to the claim past half the first wait', () => {
    const events = report.events.filter((e) => e.role === 'challenger');
    const challenged = events.filter((e) => e.event === 'claim-challenged');
    expect(challenged.length).toBeGreaterThan(0);
    for (const c of challenged) {
      const shown = events.findIndex((e) => e.event === 'claim-shown' && e.deposit === c.deposit && e.place === c.place);
      expect(shown).toBeGreaterThanOrEqual(0);
      if (c.pastHalf !== true) expect(shown).toBeLessThan(events.indexOf(c));
    }
  });

  it("leaves the depositor the units of the stolen deposits and its part of two reservation bonds, pays the challenger, and frees every locked share", async () => {
    // Six units minted, four locked in withdrawals, the bond of the grace payment, and half the bond
    // of the reservation that ran out.
    expect(await balanceOf(evm.account(ROLES.depositor).address)).toBe(2n * s.depositUnitSats + s.reservationBondSats + s.reservationBondSats / 2n);
    expect(await balanceOf(evm.account(ROLES.challenger).address)).toBe(2n * s.shareSats + s.circuitBond / 3n);
    for (const position of report.positions) {
      expect(await read(report.contracts.portal, 'ChallengePortal', 'lockedOf', [BigInt(position)])).toBe(0n);
    }
    // Each failed claim with no payment behind it and each theft takes a share of its operator's bond.
    const bonds = await Promise.all(report.positions.map((p) => read(report.contracts.portal, 'ChallengePortal', 'bondOf', [BigInt(p)])));
    expect(bonds).toEqual([8n, 4n, 8n, 7n, 8n, 8n, 8n].map((shares) => shares * s.shareSats));
  });
});
