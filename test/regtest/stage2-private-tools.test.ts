// End-to-end check of the user's own tools for the private token, in stage 2's testnet run making the
// private round alone, as a dry run on a local chain (src/stage2RoundsLocal.ts) with Aztec's inbox and
// outbox mocked (RoundsKit.tools). The depositor command makes the private deposit through the mock of
// zBTC's client and claims its unit; the run makes and cancels a first burn itself; the withdrawal
// command burns the unit again, brings the burn to the desk, waits for operator 0's payment and checks
// it on its own Bitcoin node. Start the nodes first (npm run regtest:up), build the contracts, and set
// CIRCUIT_PROGRAM and CELESTIA_STAND_IN as for the full dry run (test/regtest/stage2-rounds.test.ts).
// Without either program, the test is skipped.
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zeroAddress, type Address } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { connectEvm, loadArtifact, type Evm } from '../../src/evm.ts';
import type { ClientEvent } from '../../src/processes.ts';
import { inputOrder } from '../../src/stage2Bitcoin.ts';
import { TOOL_DEPOSITOR, TOOL_WITHDRAWER } from '../../src/stage2Rounds.ts';
import { PUBLIC_RUN_CREDIT, runStage2RoundsLocal, type RoundsLocalReport } from '../../src/stage2RoundsLocal.ts';
import { STAGE2_STEP6_SETTINGS } from '../../src/stage2Step6.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM && process.env.CELESTIA_STAND_IN);
/** Where the run's log is written as it goes. */
const LOG_FILE = join(tmpdir(), 'azad-stage2-private-tools.log');
const SHOWN_LINES = 300;

/** ChallengePortal.DepositStatus and WithdrawalDesk.Status. */
const DEPOSIT_SPENT = 2;
const WITHDRAWAL_PAID = 2;

describe.skipIf(!ready)("the user's tools for the private token, in the private round as a dry run on a local chain", () => {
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
        { privateOnly: true, tools: true },
      );
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- last ${SHOWN_LINES} lines of the log, all of it in ${LOG_FILE} ---\n${lines.slice(-SHOWN_LINES).join('\n')}`);
    }
    evm = await connectEvm({ url: config.evm.url, fromBlock: report.fromBlock });
  }, 3_600_000);

  const eventsOf = (role: string, event: string): ClientEvent[] => report.events.filter((e) => e.role === role && e.event === event);
  const read = (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });

  it('settles the private round, with the deposit made by the depositor command and none by the run', () => {
    expect(report.state.rounds.map((r) => r.settledAt !== undefined)).toEqual([true]);
    expect(report.state.doneAt).toBeDefined();
    expect(eventsOf('depositor', 'request queued')).toHaveLength(0);
    expect(eventsOf(TOOL_DEPOSITOR, 'request queued')).toHaveLength(1);
    // The helper read each batch's blob for its second check through a beacon node's API.
    expect(report.beaconBlobReads).toBeGreaterThan(0);
  });

  it("makes the deposit's secret through zBTC's client, mints it as a message to Aztec, and claims the unit", async () => {
    const [claim] = eventsOf(TOOL_DEPOSITOR, 'claim made');
    const [minted] = eventsOf(TOOL_DEPOSITOR, 'minted');
    const [complete] = eventsOf(TOOL_DEPOSITOR, 'deposit complete');
    expect(claim?.claimHash).toMatch(/^0x00[0-9a-f]{62}$/);
    expect(minted?.mintMessage).toBeDefined();
    expect(eventsOf(TOOL_DEPOSITOR, 'claimed on Aztec')).toHaveLength(1);
    expect(complete?.depositTxid).toBe(report.deposits.private.txid);
    expect(complete?.recipient).toBe(zeroAddress);
    const deposit = (await read(report.contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(report.deposits.private.txid)])) as { status: number };
    expect(Number(deposit.status)).toBe(DEPOSIT_SPENT);
  });

  it('burns the unit through the withdrawal command, which brings the burn to the desk and checks the payment on Bitcoin', async () => {
    const [requested] = eventsOf(TOOL_WITHDRAWER, 'withdrawal requested');
    const [complete] = eventsOf(TOOL_WITHDRAWER, 'withdrawal complete');
    expect(eventsOf(TOOL_WITHDRAWER, 'burned on Aztec')).toHaveLength(1);
    expect(String(requested?.withdrawalId)).toBe(String(report.withdrawals.E));
    expect(complete?.owner).toBe(zeroAddress);
    expect(BigInt(String(complete?.receivedSats))).toBe(STAGE2_STEP6_SETTINGS.depositUnitSats - BigInt(String(complete?.feeSats)));
    expect(complete?.operator).toBe(report.positions[0]);

    const paid = (await read(report.contracts.desk, 'WithdrawalDesk', 'withdrawal', [report.withdrawals.E])) as { status: number; owner: string; operator: number; deposit: string };
    expect(Number(paid.status)).toBe(WITHDRAWAL_PAID);
    expect(paid.owner).toBe(zeroAddress);
    expect(Number(paid.operator)).toBe(report.positions[0]);
    expect(paid.deposit).toBe(inputOrder(report.deposits.private.txid));
    const deposit = (await read(report.contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(report.deposits.private.txid)])) as { status: number };
    expect(Number(deposit.status)).toBe(DEPOSIT_SPENT);
  });

  it("still makes the run's own burn and cancels it by its cancel key", () => {
    expect(eventsOf('run', 'private-cancelled')).toHaveLength(1);
    expect(eventsOf('run', 'private-refund-claimed')).toHaveLength(1);
  });
});
