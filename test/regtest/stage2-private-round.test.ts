// End-to-end check of stage 2's testnet run making the private round alone (RoundsKit.privateOnly),
// as a dry run on a local chain (src/stage2RoundsLocal.ts) with Aztec's inbox and outbox mocked: the
// round's three operators clear one circuit each, the private deposit mints a message to Aztec, its
// unit is burned and the burn cancelled by its cancel key, the refund is claimed, and the next burn
// is paid by operator 0 and repaid by the quick payout. Start the nodes first (npm run regtest:up),
// build the contracts, and set CIRCUIT_PROGRAM and CELESTIA_STAND_IN as for the full dry run
// (test/regtest/stage2-rounds.test.ts). Without either program, the test is skipped.
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeEventLog, zeroAddress, type Address } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { connectEvm, loadArtifact, type Evm } from '../../src/evm.ts';
import type { ClientEvent } from '../../src/processes.ts';
import { inputOrder } from '../../src/stage2Bitcoin.ts';
import { PRIVATE_ROUND } from '../../src/stage2Rounds.ts';
import { PUBLIC_RUN_CREDIT, runStage2RoundsLocal, type RoundsLocalReport } from '../../src/stage2RoundsLocal.ts';
import { STAGE2_STEP6_SETTINGS } from '../../src/stage2Step6.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM && process.env.CELESTIA_STAND_IN);
/** Where the run's log is written as it goes. */
const LOG_FILE = join(tmpdir(), 'azad-stage2-private-round.log');
const SHOWN_LINES = 300;

/** ChallengePortal.DepositStatus and WithdrawalDesk.Status. */
const DEPOSIT_SPENT = 2;
const WITHDRAWAL_PAID = 2;
const WITHDRAWAL_CANCELLED = 3;

describe.skipIf(!ready)("stage 2's testnet run making the private round alone, as a dry run on a local chain", () => {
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
        { privateOnly: true },
      );
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- last ${SHOWN_LINES} lines of the log, all of it in ${LOG_FILE} ---\n${lines.slice(-SHOWN_LINES).join('\n')}`);
    }
    evm = await connectEvm({ url: config.evm.url, fromBlock: report.fromBlock });
  }, 3_600_000);

  const eventsOf = (role: string, event: string): ClientEvent[] => report.events.filter((e) => e.role === role && e.event === event);
  const read = (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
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

  it('makes the private round alone, with its three operators and none of the others', () => {
    expect(report.state.rounds.map((r) => r.settledAt !== undefined)).toEqual([true]);
    expect(report.state.doneAt).toBeDefined();
    const operators = report.processes.filter((p) => p.startsWith('operator-')).map((p) => Number(p.slice('operator-'.length)));
    expect([...new Set(operators)].sort()).toEqual([...PRIVATE_ROUND.operators].sort());
    expect(eventsOf('depositor', 'request queued')).toHaveLength(1);
    // The helper read each batch's blob for its second check through a beacon node's API.
    expect(report.beaconBlobReads).toBeGreaterThan(0);
  });

  it('mints the deposit as a message to Aztec, cancels one burn by its cancel key, and pays the next', async () => {
    const txid = report.deposits.private.txid;
    const minted = await contractEvents(report.contracts.portal, 'ChallengePortal', 'Minted');
    expect(minted.map((m) => [m.depositTxid, m.recipient])).toEqual([[inputOrder(txid), zeroAddress]]);
    expect(eventsOf('run', 'private-cancelled')).toHaveLength(1);
    expect(eventsOf('run', 'private-refund-claimed')).toHaveLength(1);
    const cancelled = BigInt(report.state.rounds[0]!.private!.cancelRequest!);
    expect(Number(((await read(report.contracts.desk, 'WithdrawalDesk', 'withdrawal', [cancelled])) as { status: number }).status)).toBe(WITHDRAWAL_CANCELLED);
    const refunds = await contractEvents(report.contracts.desk, 'WithdrawalDesk', 'RefundSent');
    expect(refunds.map((r) => r.amount)).toEqual([STAGE2_STEP6_SETTINGS.depositUnitSats]);
    const paid = (await read(report.contracts.desk, 'WithdrawalDesk', 'withdrawal', [report.withdrawals.E])) as { status: number; operator: number; deposit: string };
    expect(Number(paid.status)).toBe(WITHDRAWAL_PAID);
    expect(Number(paid.operator)).toBe(report.positions[0]);
    expect(paid.deposit).toBe(inputOrder(txid));
    const deposit = (await read(report.contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(txid)])) as { status: number };
    expect(Number(deposit.status)).toBe(DEPOSIT_SPENT);
  });
});
