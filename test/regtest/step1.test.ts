// End-to-end check of build step 1 against the local regtest node.
// Start the node first: npm run regtest:up
import { beforeAll, describe, expect, it } from 'vitest';
import { REGTEST, makeConfig, stubOperatorScripts } from '../../src/config.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runStep1 } from '../../src/step1.ts';

describe('step 1 on regtest', () => {
  beforeAll(async () => {
    try {
      await new BitcoinRpc(makeConfig().rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
  });

  it.each([5, 20])('completes with %i signers and 3 operators', async (seats) => {
    const report = await runStep1(makeConfig({ seats }));
    expect(report.seats).toBe(seats);
    expect(report.operators).toBe(3);
    // Seats and the 5 standbys all post nonces; only the committee signs.
    expect(report.standbys).toBe(5);
    // Three messages per operator: the payout's two inputs and the cancel.
    expect(report.nonces).toBe((seats + 5) * 9);
    expect(report.partialSignatures).toBe(seats * 9);
    expect(report.claimingOperator).toBe(2);
    // The payout pays the operator the deposit and its connector.
    expect(report.operatorReceivedSats).toBe(1_000_000n + 330n);
    expect(report.minorityRejectReason).toMatch(/Invalid Schnorr signature/);
    // The other two claimed too, and the stub verifier cancelled both claims.
    expect(report.cancelledOperators).toEqual([0, 1]);
    expect(report.otherPayoutRejectReasons).toHaveLength(2);
    for (const reason of report.otherPayoutRejectReasons) expect(reason).toMatch(/missing-inputs|missingorspent/);
  }, 120_000);

  it('completes with a single operator', async () => {
    const report = await runStep1(makeConfig({ operatorScripts: stubOperatorScripts(1, REGTEST) }));
    expect(report.operators).toBe(1);
    expect(report.claimingOperator).toBe(0);
    expect(report.cancelledOperators).toEqual([]);
    expect(report.otherPayoutRejectReasons).toEqual([]);
  }, 120_000);
});
