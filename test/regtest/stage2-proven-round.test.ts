// End-to-end check of stage 2's testnet run making the proven round alone (RoundsKit.provenOnly),
// as step 7i runs it on testnet4, here as a dry run on a local chain (src/stage2RoundsLocal.ts): the
// honest case, in which the run gathers the reduced proof program's input once operator 0's payment
// is proven and deep enough. The local chain's judge is the stand-in, so operator 0 answers its
// challenge with a proof of the stand-in statement and does not wait for a proof of the reduced program; the
// testnet run's answer waits for that proof, from a GPU. Start the nodes first (npm run regtest:up),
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
import { ROLES } from '../../src/network.ts';
import { keptPositions, PROVEN_ROUND, type DepositCase } from '../../src/stage2Rounds.ts';
import { runStage2RoundsLocal, type RoundsLocalReport } from '../../src/stage2RoundsLocal.ts';
import { withdrawalProgram } from '../../src/withdrawalProof.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM && process.env.CELESTIA_STAND_IN);
const checked = Boolean(process.env.WITHDRAWAL_PROGRAM);
/** Where the run's log is written as it goes. */
const LOG_FILE = join(tmpdir(), 'azad-stage2-proven-round.log');
const SHOWN_LINES = 300;

/** ChallengePortal.DepositStatus and WithdrawalDesk.Status. */
const DEPOSIT = { spent: 2 } as const;
const WITHDRAWAL_PAID = 2;

describe.skipIf(!ready)("stage 2's testnet run making the proven round alone, as a dry run on a local chain", () => {
  const config = makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY });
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
        { proven: checked ? { program: withdrawalProgram() } : {} },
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

  it('makes the proven round alone, with its three operators', () => {
    expect(report.state.rounds.map((r) => r.settledAt !== undefined)).toEqual([true]);
    expect(report.state.doneAt).toBeDefined();
    const operators = report.processes.filter((p) => p.startsWith('operator-')).map((p) => Number(p.slice('operator-'.length)));
    expect([...new Set(operators)].sort()).toEqual([...PROVEN_ROUND.operators].sort());
    expect(eventsOf('depositor', 'request queued')).toHaveLength(1);
  });

  it('repays operator 0, whose claim was challenged and answered, by the slow payout, and no other operator claims', async () => {
    expect(eventsOf('challenger', 'claim-challenged', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('challenger', 'proof-valid', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('operator-0', 'slow-payout-sent', at('honest', 0))).toHaveLength(1);
    expect(eventsOf('operator-1', 'claim-sent')).toHaveLength(0);
    expect(eventsOf('operator-4', 'claim-sent')).toHaveLength(0);
    const w = (await read(report.contracts.desk, 'WithdrawalDesk', 'withdrawal', [report.withdrawals.A])) as { status: number; operator: number };
    expect(Number(w.status)).toBe(WITHDRAWAL_PAID);
    expect(Number(w.operator)).toBe(report.positions[0]);
    const deposit = (await read(report.contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(txid('honest'))])) as { status: number };
    expect(Number(deposit.status)).toBe(DEPOSIT.spent);
  });

  // The run's folder, with the input in it, is removed once the run passes, so these read its events.
  it("gathers the reduced proof program's input for W_A once its payment is proven and deep enough", async () => {
    const gathered = eventsOf('run', 'withdrawal-input');
    expect(gathered).toHaveLength(1);
    expect(gathered[0]!.withdrawal).toBe(String(report.withdrawals.A));
    expect(String(gathered[0]!.file)).toMatch(/withdrawal-input-\d+\.json$/);
    // Listed under operator 0's circuit for the deposit: the first its commit kept.
    const operator0 = evm.account(ROLES.firstOperator).address;
    const commit = (await read(report.contracts.circuitCheck, 'CircuitCheck', 'commitOf', [operator0, 1n])) as { kept: readonly [bigint, bigint] };
    const id = (await read(report.contracts.circuitCheck, 'CircuitCheck', 'circuitId', [operator0, 1n, BigInt(keptPositions(commit.kept)[0]!)])) as string;
    expect(gathered[0]!.id).toBe(id.slice(2).toLowerCase());
  });

  it.skipIf(!checked)("runs the input in SP1's executor, where the program gives operator 0's circuit's ID", () => {
    // The run stops when the executor gives another ID, so this event means the IDs matched.
    const ran = eventsOf('run', 'withdrawal-input-checked');
    expect(ran).toHaveLength(1);
    expect(Number(ran[0]!.steps)).toBeGreaterThan(0);
  });
});
