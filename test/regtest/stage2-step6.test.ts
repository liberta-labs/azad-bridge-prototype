// End-to-end check of stage 2, build order step 6 (SPEC.md section 12): operators, a challenger and
// a checker, each a process of its own, through the dispute cases and the withdrawal cases
// (src/stage2Step6.ts). Start the nodes first (npm run regtest:up), build the contracts (make build
// in contracts/), rust/circuit and rust/celestia-stand-in, and set CIRCUIT_PROGRAM to the circuit
// program (src/circuitProgram.ts) and CELESTIA_STAND_IN to the stand-in's program
// (src/celestiaStandIn.ts). Without either program, the test is skipped. With AZAD_STEP6_CREDIT=1
// the credit window is the credit run's two epochs, and the test rebuilds the draw of each batch's
// committee from the seed and the check-ins.
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeEventLog, zeroAddress, type Address, type Hex } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { CeremonyClient } from '../../src/ceremonyClient.ts';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { CREDIT_RUN_SELECTION } from '../../src/creditRun.ts';
import { connectEvm, loadArtifact, type Evm } from '../../src/evm.ts';
import { ROLES } from '../../src/network.ts';
import type { ClientEvent } from '../../src/processes.ts';
import { verifyDraw } from '../../src/ranking.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { inputOrder, txOf } from '../../src/stage2Bitcoin.ts';
import { runStage2Step6, STAGE2_STEP6_SETTINGS, type DepositCase, type Stage2Step6Report, type WithdrawalKey } from '../../src/stage2Step6.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM && process.env.CELESTIA_STAND_IN);
/** Whether the run has the credit run's window of two epochs. */
const credit = process.env.AZAD_STEP6_CREDIT === '1';
/** Where the run's log is written as it goes. */
const LOG_FILE = join(tmpdir(), 'azad-stage2-step6.log');
/** The last lines of the run's log a failure shows. */
const SHOWN_LINES = 300;

/** Prints a figure the run measured, and keeps it in the log. */
const show = (line: string): void => {
  console.info(line);
  appendFileSync(LOG_FILE, `${line}\n`);
};

/** ChallengePortal.DepositStatus. */
const DEPOSIT = { minted: 1, spent: 2, stolen: 3 } as const;
/** WithdrawalDesk.Status. */
const WITHDRAWAL_PAID = 2;
/** CircuitCheck.Status. */
const COMMIT_FAILED = 4;

describe.skipIf(!ready)('stage 2 step 6: the dispute and withdrawal cases, with every party as its own process', () => {
  const config = makeConfig({ selection: credit ? CREDIT_RUN_SELECTION : REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY });
  const s = STAGE2_STEP6_SETTINGS;
  const lines: string[] = [];
  let report: Stage2Step6Report;
  let evm: Evm;
  const rpc = new BitcoinRpc(config.rpc);

  beforeAll(async () => {
    try {
      await rpc.call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    writeFileSync(LOG_FILE, '');
    try {
      report = await runStage2Step6(config, (line) => {
        lines.push(line);
        appendFileSync(LOG_FILE, `${line}\n`);
      });
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- last ${SHOWN_LINES} lines of the log, all of it in ${LOG_FILE} ---\n${lines.slice(-SHOWN_LINES).join('\n')}`);
    }
    evm = await connectEvm({ url: config.evm.url, fromBlock: report.fromBlock });
    show(`Stage 2 step 6 timings, in seconds from the start: ${JSON.stringify(report.timings)}`);
  }, 5_400_000);

  const read = (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
  const eventsOf = (role: string, event: string, match: (e: ClientEvent) => boolean = () => true): ClientEvent[] =>
    report.events.filter((e) => e.role === role && e.event === event && match(e));
  const txid = (name: DepositCase): string => report.deposits[name].txid;
  /** The place of an operator, by its number, among a deposit's operators. */
  const placeOf = (name: DepositCase, operator: number): number => report.deposits[name].operators.indexOf(operator);
  const at = (name: DepositCase, operator: number) => (e: ClientEvent) => e.deposit === txid(name) && e.place === placeOf(name, operator);
  const depositOf = async (name: DepositCase): Promise<{ status: number; failed: number }> => {
    const r = (await read(report.addresses.portal, 'ChallengePortal', 'depositOf', [inputOrder(txid(name))])) as { status: number; failed: number };
    return { status: Number(r.status), failed: Number(r.failed) };
  };
  const withdrawalOf = async (key: WithdrawalKey): Promise<{ status: number; operator: number; deposit: Hex }> => {
    const w = (await read(report.addresses.desk, 'WithdrawalDesk', 'withdrawal', [report.withdrawals[key].id])) as { status: number; operator: number; deposit: Hex };
    return { status: Number(w.status), operator: Number(w.operator), deposit: w.deposit };
  };
  const balanceOf = async (address: Address): Promise<bigint> => (await read(report.addresses.token, 'StubBridgedToken', 'balanceOf', [address])) as bigint;
  const loggedEvents = async (address: Address, contract: string, name: string): Promise<{ args: Record<string, unknown>; hash: Hex }[]> => {
    const abi = loadArtifact(contract).abi;
    return (await evm.logs(address)).flatMap((log) => {
      try {
        const event = decodeEventLog({ abi, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
        return event.eventName === name ? [{ args: event.args, hash: log.transactionHash! }] : [];
      } catch {
        return [];
      }
    });
  };
  const contractEvents = async (address: Address, contract: string, name: string): Promise<Record<string, unknown>[]> =>
    (await loggedEvents(address, contract, name)).map((event) => event.args);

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
  });

  it.skipIf(!credit)("draws each batch's committee from credit, after the first window, as the depositor's tool rebuilds it", async () => {
    const selection = (await CeremonyClient.attach(evm, report.addresses.ceremony)).selection;
    const window = await selection.creditWindow();
    expect(window).toBe(CREDIT_RUN_SELECTION.creditWindow);
    const batches = await contractEvents(report.addresses.challengeSet, 'ChallengeSet', 'BatchOpened');
    expect(batches).toHaveLength(2);
    for (const { epoch } of batches as { epoch: bigint }[]) {
      expect(epoch).toBeGreaterThan(BigInt(window));
      expect((await verifyDraw(selection, epoch)).credits.length).toBe(10);
    }
  });

  it("draws each batch's operators from the credit of the epochs before it, and none of them claims anything", async () => {
    const selection = (await CeremonyClient.attach(evm, report.addresses.ceremony)).selection;
    const window = BigInt(await selection.creditWindow());
    const batches = (await contractEvents(report.addresses.challengeSet, 'ChallengeSet', 'BatchOpened')) as { epoch: bigint; count: bigint }[];
    expect(batches.map((b) => b.count)).toEqual([3n, 3n]);
    // The miners of each epoch's operator list, by the operators' numbers, from the reveals.
    const ranked = await loggedEvents(report.addresses.selection, 'Selection', 'OperatorRanked');
    const minedIn = (from: bigint, to: bigint): number[] => [
      ...new Set(
        ranked
          .filter((e) => (e.args.epoch as bigint) >= from && (e.args.epoch as bigint) < to)
          .map((e) => report.accounts.findIndex((a) => a.toLowerCase() === String(e.args.miner).toLowerCase())),
      ),
    ].sort();
    const [a, b] = batches.map(({ epoch }) => minedIn(epoch - window, epoch));
    expect(a).toEqual([0, 1, 3]);
    // Operator 3 may still hold credit, but it has no circuit left, so no request of the second batch draws it.
    expect(b!.filter((i) => i !== 3)).toEqual([0, 1, 4]);
    // The gas of an operator place's reveal, and of each opening.
    const gasOf = async (hashes: Iterable<Hex>): Promise<string[]> =>
      Promise.all([...hashes].map(async (hash) => (await evm.publicClient.getTransactionReceipt({ hash })).gasUsed.toString()));
    const openings = (await loggedEvents(report.addresses.ceremony, 'Ceremony', 'EpochOpened')).map((event) => event.hash);
    show(`Operator place reveals, gas each: ${(await gasOf(new Set(ranked.map((event) => event.hash)))).join(', ')}`);
    show(`Openings, gas each: ${(await gasOf(openings)).join(', ')}`);
  });

  it('draws operators 0 and 1 for every deposit, and operator 3 or operator 4 for its third place', () => {
    for (const name of ['alarm', 'honest', 'lostSeed'] as const) expect([...report.deposits[name].operators].sort()).toEqual([0, 1, 3]);
    for (const name of ['late', 'grace', 'rematch'] as const) expect([...report.deposits[name].operators].sort()).toEqual([0, 1, 4]);
  });

  it("forfeits the circuit bond of an operator whose opened copy is bad, a third of it to the checker", async () => {
    const caught = report.accounts[2]!;
    const proven = eventsOf('checker', 'mismatch-proven', (e) => String(e.operator).toLowerCase() === caught.toLowerCase());
    expect(proven).toHaveLength(1);
    const number = BigInt(eventsOf('operator-2', 'committed')[0]!.number as string);
    const commit = (await read(report.addresses.circuitCheck, 'CircuitCheck', 'commitOf', [caught, number])) as { status: number };
    expect(Number(commit.status)).toBe(COMMIT_FAILED);
    expect(await read(report.addresses.circuitCheck, 'CircuitCheck', 'bondOf', [caught])).toBe(0n);
    expect(await balanceOf(evm.account(ROLES.checker).address)).toBe(s.circuitBond / 3n);
    // Its stock never cleared, so it never mined a place on an operator list.
    expect(eventsOf('operator-2', 'operator place mined')).toEqual([]);
  });

  it('forfeits wholly to the reserve the circuit bond of an operator that never posted its seeds', async () => {
    const silent = report.accounts[5]!;
    const settled = eventsOf('checker', 'deadline-settled', (e) => String(e.operator).toLowerCase() === silent.toLowerCase());
    expect(settled).toHaveLength(1);
    const number = BigInt(eventsOf('operator-5', 'committed')[0]!.number as string);
    const commit = (await read(report.addresses.circuitCheck, 'CircuitCheck', 'commitOf', [silent, number])) as { status: number; seedsBlock: bigint };
    expect(Number(commit.status)).toBe(COMMIT_FAILED);
    expect(commit.seedsBlock).toBe(0n);
    expect(await read(report.addresses.circuitCheck, 'CircuitCheck', 'bondOf', [silent])).toBe(0n);
    const forfeited = (await contractEvents(report.addresses.circuitCheck, 'CircuitCheck', 'BondForfeited')).filter(
      (e) => String(e.operator).toLowerCase() === silent.toLowerCase(),
    );
    expect(forfeited).toEqual([{ operator: silent, payee: zeroAddress, toPayee: 0n, toReserve: s.circuitBond }]);
    expect(eventsOf('operator-5', 'operator place mined')).toEqual([]);
  });

  it('forfeits the circuit bond of an operator that reports a false place, a third of it to the challenger', async () => {
    const falsePlace = report.accounts[6]!;
    const about = (e: Record<string, unknown>): boolean => String(e.operator).toLowerCase() === falsePlace.toLowerCase();
    expect(eventsOf('operator-6', 'places-reported')).toHaveLength(1);
    const challenged = eventsOf('challenger', 'place-challenged', about);
    expect(challenged).toHaveLength(1);
    expect(challenged[0]).toMatchObject({ fault: 'place', blob: 0 });
    const number = BigInt(eventsOf('operator-6', 'committed')[0]!.number as string);
    const commit = (await read(report.addresses.circuitCheck, 'CircuitCheck', 'commitOf', [falsePlace, number])) as { status: number };
    expect(Number(commit.status)).toBe(COMMIT_FAILED);
    expect(await read(report.addresses.circuitCheck, 'CircuitCheck', 'bondOf', [falsePlace])).toBe(0n);
    const forfeited = (await contractEvents(report.addresses.circuitCheck, 'CircuitCheck', 'BondForfeited')).filter(about);
    const toPayee = s.circuitBond / 3n;
    expect(forfeited).toEqual([{ operator: falsePlace, payee: evm.account(ROLES.challenger).address, toPayee, toReserve: s.circuitBond - toPayee }]);
    expect(eventsOf('operator-6', 'operator place mined')).toEqual([]);
  });

  it("finds every other report true: each stocked operator's kept copies download from their places", () => {
    for (const i of [0, 1, 3, 4]) {
      const checked = eventsOf('challenger', 'report-checked', (e) => String(e.operator).toLowerCase() === report.accounts[i]!.toLowerCase());
      expect(checked).toHaveLength(1);
      expect(checked[0]).toMatchObject({ unusable: 0 });
    }
    expect(eventsOf('challenger', 'place-challenged')).toHaveLength(1);
  });

  it('measures the gas of a report of places and of a challenge of one', () => {
    const { reports, challenges } = report.placeGas;
    expect(reports.length).toBeGreaterThanOrEqual(5);
    expect(challenges).toHaveLength(1);
    show(`Report gas, by the places each gave: ${reports.map((r) => `${r.places} places: ${r.gas}`).join(', ')}`);
    show(`Challenge of a place, gas: ${challenges.join(', ')}`);
  });

  it('clears a bad commit the checker leaves alone, and its circuit fails the evaluation: an alarm, and the slow payout is a theft', async () => {
    expect(eventsOf('operator-3', 'commit-cleared')).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-challenged', at('alarm', 3))).toHaveLength(1);
    expect(eventsOf('challenger', 'evaluation-failed', at('alarm', 3))).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-cancelled', at('alarm', 3))).toEqual([]);
    expect(eventsOf('operator-3', 'slow-payout-sent', at('alarm', 3))).toHaveLength(1);
    expect((await depositOf('alarm')).status).toBe(DEPOSIT.stolen);
    expect(eventsOf('challenger', 'theft-proven', (e) => e.deposit === txid('alarm'))).toHaveLength(1);
  });

  it('leaves a claim to a challenger that is too late, and the quick payout is a theft', async () => {
    expect(eventsOf('challenger', 'claim-left', at('late', 1))).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-challenged', at('late', 1))).toEqual([]);
    expect(eventsOf('operator-1', 'quick-payout-sent', at('late', 1))).toHaveLength(1);
    expect((await depositOf('late')).status).toBe(DEPOSIT.stolen);
  });

  it('matches a payment whose deposit was stolen before it was proven to another deposit, which repays it', async () => {
    const id = String(report.withdrawals.E.id);
    expect(eventsOf('operator-4', 'reserved', (e) => e.withdrawal === id).map((e) => e.deposit)).toEqual([txid('late')]);
    expect(eventsOf('operator-4', 'payment-proven', (e) => e.withdrawal === id).map((e) => e.matched)).toEqual([null]);
    expect(eventsOf('operator-4', 'rematched', (e) => e.withdrawal === id).map((e) => e.deposit)).toEqual([txid('rematch')]);
    const w = await withdrawalOf('E');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[4]);
    expect(w.deposit).toBe(inputOrder(txid('rematch')));
    expect(eventsOf('operator-4', 'quick-payout-sent', at('rematch', 4))).toHaveLength(1);
    expect((await depositOf('rematch')).status).toBe(DEPOSIT.spent);
  });

  it('repays an honest claim that was challenged with the slow payout, its payment proven by another party', async () => {
    expect(eventsOf('run', 'payment-proven-by-another', (e) => e.withdrawal === String(report.withdrawals.A.id))).toHaveLength(1);
    expect(eventsOf('operator-0', 'payment-proven', (e) => e.withdrawal === String(report.withdrawals.A.id))).toEqual([]);
    expect(eventsOf('challenger', 'claim-challenged', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('challenger', 'proof-valid', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('operator-0', 'slow-payout-sent', at('honest', 0))).toHaveLength(1);
    const w = await withdrawalOf('A');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[0]);
    expect(w.deposit).toBe(inputOrder(txid('honest')));
    expect((await depositOf('honest')).status).toBe(DEPOSIT.spent);
  });

  it('cancels a false claim answered with a proof made for another circuit', async () => {
    expect(eventsOf('operator-1', 'proof-sent', (e) => at('honest', 1)(e) && e.answer === 'other-proof')).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-cancelled', at('honest', 1))).toHaveLength(1);
    expect(eventsOf('challenger', 'failure-proven', at('honest', 1))).toHaveLength(1);
    expect(((await depositOf('honest')).failed >> placeOf('honest', 1)) & 1).toBe(1);
  });

  it('times out a challenged claim that posts no proof', async () => {
    expect(eventsOf('challenger', 'claim-challenged', at('grace', 1))).toHaveLength(1);
    expect(eventsOf('operator-1', 'proof-sent', at('grace', 1))).toEqual([]);
    expect(eventsOf('challenger', 'claim-timed-out', at('grace', 1))).toHaveLength(1);
    expect(eventsOf('challenger', 'failure-proven', at('grace', 1))).toHaveLength(1);
    expect(((await depositOf('grace')).failed >> placeOf('grace', 1)) & 1).toBe(1);
  });

  it("proves a payment made after its reservation's deadline in the grace period, which pays the bond to the user", async () => {
    expect(eventsOf('operator-4', 'payment-sent', (e) => e.withdrawal === String(report.withdrawals.B.id) && e.late === 'after-deadline')).toHaveLength(1);
    const w = await withdrawalOf('B');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[4]);
    expect(w.deposit).toBe(inputOrder(txid('grace')));
    // The user locked the unit it minted, and has the bond.
    expect(await balanceOf(report.withdrawals.B.user)).toBe(s.reservationBondSats);
    expect(eventsOf('operator-4', 'quick-payout-sent', at('grace', 4))).toHaveLength(1);
    expect((await depositOf('grace')).status).toBe(DEPOSIT.spent);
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

  it("pays the user half of an abandoned reservation's bond, and all of one whose payment came after its deadline", async () => {
    const id = report.withdrawals.D.id;
    const abandoned = await contractEvents(report.addresses.desk, 'WithdrawalDesk', 'ReservationAbandoned');
    expect(abandoned.map((a) => [a.id, a.operator])).toEqual([[id, BigInt(report.positions[0]!)]]);
    expect(await read(report.addresses.desk, 'WithdrawalDesk', 'blocked', [id, BigInt(report.positions[0]!)])).toBe(true);
    expect(await balanceOf(report.withdrawals.D.user)).toBe(s.reservationBondSats / 2n + s.reservationBondSats);
  });

  it('takes back the coins of a payment that could not be proven in time, and lets another operator serve the withdrawal', async () => {
    const id = String(report.withdrawals.D.id);
    expect(eventsOf('operator-0', 'reserved', (e) => e.withdrawal === id)).toHaveLength(1);
    expect(eventsOf('operator-0', 'payment-proven', (e) => e.withdrawal === id)).toEqual([]);
    // Operator 0's payment was never mined: its coins went back to the operator.
    const withdrawn = eventsOf('operator-0', 'payment-withdrawn', (e) => e.withdrawal === id);
    expect(withdrawn).toHaveLength(1);
    expect((await txOf(rpc, withdrawn[0]!.payment as string))?.blockHash).toBeUndefined();
    expect((await txOf(rpc, withdrawn[0]!.sweep as string))?.blockHash).toBeDefined();

    expect(eventsOf('operator-1', 'reserved', (e) => e.withdrawal === id)).toHaveLength(1);
    expect(eventsOf('operator-1', 'payment-proven', (e) => e.withdrawal === id)).toHaveLength(1);
    const w = await withdrawalOf('D');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[1]);
  });

  it('proves a payment mined too late for its confirmations, once the desk was shown it in its block', async () => {
    const id = report.withdrawals.D.id;
    const proven = eventsOf('operator-1', 'payment-proven', (e) => e.withdrawal === String(id));
    const payment = proven[0]!.payment as string;
    const shown = await contractEvents(report.addresses.desk, 'WithdrawalDesk', 'PaymentShown');
    const reserved = (await contractEvents(report.addresses.desk, 'WithdrawalDesk', 'WithdrawalReserved')).filter((e) => e.id === id && e.operator === BigInt(report.positions[1]!));
    expect(reserved).toHaveLength(1);
    const graceEnd = (reserved[0]!.deadlineHeight as bigint) + s.graceBlocks;
    expect(shown.map((e) => [e.id, e.operator, e.paymentTxid, e.endHeight])).toEqual([[id, BigInt(report.positions[1]!), inputOrder(payment), graceEnd + s.paymentConfirmations]]);
    // The payment was mined within the grace, and had its confirmations only after it.
    const minedAt = BigInt((await txOf(rpc, payment))!.height!);
    expect(minedAt).toBeLessThanOrEqual(graceEnd);
    expect(minedAt + s.paymentConfirmations - 1n).toBeGreaterThan(graceEnd);
  });

  it('times out the honest claim of an operator that lost its seed, which pays its challenger nothing and gets no other deposit', async () => {
    const id = String(report.withdrawals.C.id);
    // The payment was proven, and the deposit held for it, before the claim was made.
    expect(eventsOf('operator-0', 'payment-proven', (e) => e.withdrawal === id).map((e) => e.matched)).toEqual([txid('lostSeed')]);
    expect(eventsOf('operator-0', 'seed-lost', (e) => e.deposit === txid('lostSeed'))).toHaveLength(1);
    expect(eventsOf('challenger', 'claim-challenged', at('lostSeed', 0))).toHaveLength(1);
    expect(eventsOf('operator-0', 'proof-impossible', (e) => e.deposit === txid('lostSeed'))).not.toEqual([]);
    expect(eventsOf('challenger', 'claim-timed-out', at('lostSeed', 0))).toHaveLength(1);
    expect(eventsOf('challenger', 'failure-proven', at('lostSeed', 0)).map((e) => e.paid)).toEqual(['0']);
    const failed = await contractEvents(report.addresses.portal, 'ChallengePortal', 'ClaimFailed');
    expect(failed.filter((e) => e.depositTxid === inputOrder(txid('lostSeed'))).map((e) => [e.operator, e.payee])).toEqual([[BigInt(report.positions[0]!), zeroAddress]]);
    expect(eventsOf('operator-0', 'repayment-lost').map((e) => [e.withdrawal, e.deposit])).toEqual([[id, txid('lostSeed')]]);
    expect(eventsOf('operator-0', 'rematched')).toEqual([]);
    const w = await withdrawalOf('C');
    expect(w.status).toBe(WITHDRAWAL_PAID);
    expect(w.operator).toBe(report.positions[0]);
    expect(w.deposit).toBe(inputOrder(txid('lostSeed')));
  });

  it('serves another withdrawal from the deposit the failed claim freed, and repays it', async () => {
    expect((await withdrawalOf('D')).deposit).toBe(inputOrder(txid('lostSeed')));
    expect(eventsOf('operator-1', 'quick-payout-sent', at('lostSeed', 1))).toHaveLength(1);
    expect((await depositOf('lostSeed')).status).toBe(DEPOSIT.spent);
  });

  it('measures the gas of each mint, which checks every signature of its deposit', () => {
    expect(report.mintGas).toHaveLength(6);
    for (const gas of report.mintGas) expect(gas).toBeGreaterThan(0n);
    show(`Mint gas, one figure for each deposit: ${report.mintGas.join(', ')}`);
  });

  it('pays the challenger a share for each failed claim with no payment behind it and a third of the bond its place challenge forfeited, and frees every locked share', async () => {
    expect(await balanceOf(evm.account(ROLES.challenger).address)).toBe(2n * s.shareSats + s.circuitBond / 3n);
    for (const position of report.positions) {
      expect(await read(report.addresses.portal, 'ChallengePortal', 'lockedOf', [BigInt(position)])).toBe(0n);
    }
    // Each failed claim with no payment behind it and each theft takes a share of its operator's bond.
    const bonds = await Promise.all(report.positions.map((p) => read(report.addresses.portal, 'ChallengePortal', 'bondOf', [BigInt(p)])));
    expect(bonds).toEqual([8n, 5n, 8n, 7n, 8n, 8n, 8n].map((shares) => shares * s.shareSats));
  });
});
