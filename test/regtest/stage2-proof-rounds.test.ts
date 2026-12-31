// End-to-end check of stage 2's testnet run making the rounds whose answers post proof transactions
// alone (RoundsKit.proofOnly), as step 7f runs them on testnet4, here as a dry run on a local chain
// (src/stage2RoundsLocal.ts): the honest round and the alarm-late round, with their four operators
// clearing the circuits those rounds take and none of the operators whose commits fail. The run
// gathers the reduced proof program's input for the honest claim, as a run on a public testnet does,
// and the two answers made with a proof for another circuit name the honest claim's circuit. The
// local chain's judge is the stand-in, so each operator makes the proof it reveals itself, where a
// public run's operators read the one proof a GPU made. Start the nodes first (npm run regtest:up),
// build the contracts, and set CIRCUIT_PROGRAM and CELESTIA_STAND_IN as for the full dry run
// (test/regtest/stage2-rounds.test.ts). With WITHDRAWAL_PROGRAM set to rust/circuit-check's
// `withdrawal` (its default build), the input is also run in SP1's executor. Without CIRCUIT_PROGRAM
// or CELESTIA_STAND_IN, the test is skipped.
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Address } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { connectEvm, loadArtifact, type Evm } from '../../src/evm.ts';
import type { ClientEvent } from '../../src/processes.ts';
import { inputOrder } from '../../src/stage2Bitcoin.ts';
import { ROUNDS, type DepositCase } from '../../src/stage2Rounds.ts';
import { PUBLIC_RUN_CREDIT, runStage2RoundsLocal, type RoundsLocalReport } from '../../src/stage2RoundsLocal.ts';
import { withdrawalProgram } from '../../src/withdrawalProof.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM && process.env.CELESTIA_STAND_IN);
const checked = Boolean(process.env.WITHDRAWAL_PROGRAM);
/** Where the run's log is written as it goes. */
const LOG_FILE = join(tmpdir(), 'azad-stage2-proof-rounds.log');
const SHOWN_LINES = 300;

/** ChallengePortal.DepositStatus and WithdrawalDesk.Status. */
const DEPOSIT = { spent: 2, stolen: 3 } as const;
const WITHDRAWAL_PAID = 2;

describe.skipIf(!ready)("stage 2's testnet run making the proof rounds alone, as a dry run on a local chain", () => {
  const config = makeConfig({ selection: { ...REAL_CLOCK_SELECTION, ...PUBLIC_RUN_CREDIT }, ceremony: REAL_CLOCK_CEREMONY });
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
        { proofOnly: true, gatherInput: checked ? { program: withdrawalProgram() } : {} },
      );
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- last ${SHOWN_LINES} lines of the log, all of it in ${LOG_FILE} ---\n${lines.slice(-SHOWN_LINES).join('\n')}`);
    }
    evm = await connectEvm({ url: config.evm.url, fromBlock: report.fromBlock });
  }, 3_600_000);

  const eventsOf = (role: string, event: string, match: (e: ClientEvent) => boolean = () => true): ClientEvent[] =>
    report.events.filter((e) => e.role === role && e.event === event && match(e));
  const read = (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
  const txid = (name: DepositCase): string => report.deposits[name].txid;
  const placeOf = (name: DepositCase, operator: number): number => report.deposits[name].operators.indexOf(operator);
  const at = (name: DepositCase, operator: number) => (e: ClientEvent) => e.deposit === txid(name) && e.place === placeOf(name, operator);
  /** Operator 0's circuit at the honest deposit, as the run noted it when the deposit's batch opened. */
  const honestCircuit = (): unknown => {
    const circuit = report.state.rounds[0]!.honestCircuit;
    expect(circuit?.operator).toBe(report.accounts[0]);
    return circuit;
  };
  const statusOf = async (name: DepositCase): Promise<number> =>
    Number(((await read(report.contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(txid(name))])) as { status: number }).status);

  it('makes the honest and alarm-late rounds alone, with their four operators', () => {
    expect(report.state.rounds.map((r) => r.settledAt !== undefined)).toEqual([true, true]);
    expect(report.state.doneAt).toBeDefined();
    const operators = report.processes.filter((p) => p.startsWith('operator-')).map((p) => Number(p.slice('operator-'.length)));
    const expected = [...new Set(ROUNDS.filter((r) => r.proofs.length > 0).flatMap((r) => r.operators))];
    expect([...new Set(operators)].sort()).toEqual(expected.sort());
    expect(eventsOf('depositor', 'request queued')).toHaveLength(3);
    // The helper read each batch's blob for its second check through a beacon node's API.
    expect(report.beaconBlobReads).toBeGreaterThan(0);
  });

  it('repays an honest claim answered with a valid proof by the slow payout, and cancels one answered with another circuit\'s proof', async () => {
    expect(eventsOf('challenger', 'claim-challenged', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('challenger', 'proof-valid', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('operator-0', 'slow-payout-sent', at('honest', 0))).toHaveLength(1);
    // Operator 1 reveals the proof of operator 0's circuit, which its own circuit takes as invalid.
    const copied = eventsOf('operator-1', 'proof-sent', (e) => at('honest', 1)(e) && e.answer === 'other-proof');
    expect(copied).toHaveLength(1);
    expect(copied[0]!.proofOf).toEqual(honestCircuit());
    expect(eventsOf('challenger', 'claim-cancelled', at('honest', 1))).toHaveLength(1);
    // The run gathered the reduced proof program's input for the honest claim, and the program gave that circuit's ID.
    expect(eventsOf('run', 'withdrawal-input')).toHaveLength(1);
    if (checked) expect(eventsOf('run', 'withdrawal-input-checked')).toHaveLength(1);
    const w = (await read(report.contracts.desk, 'WithdrawalDesk', 'withdrawal', [report.withdrawals.A])) as { status: number; operator: number };
    expect(Number(w.status)).toBe(WITHDRAWAL_PAID);
    expect(Number(w.operator)).toBe(report.positions[0]);
    expect(await statusOf('honest')).toBe(DEPOSIT.spent);
  });

  it('takes the alarm from a bad circuit the checker left alone, and the claim a challenger was too late for, as thefts', async () => {
    // Operator 3 reveals the honest claim's proof through its bad circuit, which fails on any proof.
    const revealed = eventsOf('operator-3', 'proof-sent', (e) => at('alarm', 3)(e) && e.answer === 'other-proof');
    expect(revealed).toHaveLength(1);
    expect(revealed[0]!.proofOf).toEqual(honestCircuit());
    expect(eventsOf('challenger', 'evaluation-failed', at('alarm', 3))).toHaveLength(1);
    expect(eventsOf('operator-3', 'slow-payout-sent', at('alarm', 3))).toHaveLength(1);
    expect(await statusOf('alarm')).toBe(DEPOSIT.stolen);
    expect(eventsOf('challenger', 'claim-left', at('late', 1))).toHaveLength(1);
    expect(await statusOf('late')).toBe(DEPOSIT.stolen);
  });
});
