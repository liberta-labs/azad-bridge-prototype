// End-to-end check of build step 5: the two operator cases on a real clock, with the relay,
// each signer client, the helper, the STUB header relayer, the STUB verifier, each depositor,
// each STUB operator and each withdrawer running as its own process.
// Start the nodes first (npm run regtest:up) and build the contracts (make build in contracts/).
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runStep5Local, STEP5_OPERATORS, type Step5Report } from '../../src/step5.ts';

describe('step 5 on regtest and a local EVM chain, on a real clock', () => {
  const config = makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY });
  const lines: string[] = [];
  let report: Step5Report;
  const fee = 2_000n;

  beforeAll(async () => {
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    try {
      report = await runStep5Local(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
  }, 960_000);

  it('runs every party as its own process', () => {
    expect(report.processes).toEqual(
      expect.arrayContaining(['relay', 'helper', 'header-relayer', 'verifier', 'depositor-0', 'depositor-1', 'operator-0', 'operator-1', 'operator-2', 'withdrawer-0', 'withdrawer-1']),
    );
  });

  it('mints both deposits', () => {
    expect(report.deposits).toHaveLength(2);
    for (const deposit of report.deposits) expect(deposit.mintedSats).toBe(config.depositUnitSats);
  });

  it('serves the withdrawal the offline operator let run out, and blocks that operator from it', () => {
    const first = report.withdrawals[0]!;
    expect(first.operator).toBe(STEP5_OPERATORS.honest);
    expect(first.blocked).toEqual([STEP5_OPERATORS.offline]);
    expect(first.receivedSats).toBe(config.depositUnitSats - fee);
  });

  it('serves the second withdrawal straight away', () => {
    const second = report.withdrawals[1]!;
    expect(second.operator).toBe(STEP5_OPERATORS.honest);
    expect(second.blocked).toEqual([]);
    expect(second.receivedSats).toBe(config.depositUnitSats - fee);
  });

  it('cancels every claim the portal holds no match for, so its payout can never be mined', () => {
    expect(report.cancelled).toHaveLength(2);
    for (const cancel of report.cancelled) expect(cancel.operator).toBe(STEP5_OPERATORS.claimsWithoutPaying);
    expect(new Set(report.cancelled.map((c) => c.depositTxid))).toEqual(new Set(report.deposits.map((d) => d.depositTxid)));
    expect(report.refusedPayouts).toHaveLength(2);
    for (const refused of report.refusedPayouts) expect(refused.reason).toMatch(/missing-inputs|missingorspent|non-BIP68-final|conflict/);
  });

  it('repays the honest operator from the same deposits', () => {
    expect(report.repaid).toHaveLength(2);
    for (const payout of report.repaid) expect(payout.operator).toBe(STEP5_OPERATORS.honest);
    expect(new Set(report.repaid.map((r) => r.depositTxid))).toEqual(new Set(report.deposits.map((d) => d.depositTxid)));
  });

  it('burns the tokens of both withdrawals', () => {
    expect(report.tokenSupply).toBe(0n);
  });
});
