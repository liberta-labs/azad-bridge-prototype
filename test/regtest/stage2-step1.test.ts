// End-to-end check of stage 2 build step 1 against the local regtest node.
// Start the node first: npm run regtest:up
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig } from '../../src/config.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runStage2Step1 } from '../../src/stage2Step1.ts';

describe('stage 2 step 1 on regtest', () => {
  beforeAll(async () => {
    try {
      await new BitcoinRpc(makeConfig().rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
  });

  it('runs a dispute to each of its endings, and an unchallenged claim to its quick payout', async () => {
    const report = await runStage2Step1(makeConfig());
    expect(report.operators).toBe(3);
    // Three messages per operator: each payout's deposit input, and the challenge.
    expect(report.committeeMessages).toBe(9);

    // Each waiting period is a rule of Bitcoin: a payout or a timeout sent early is not final yet.
    expect(report.refusals.quickPayoutBeforeFirstWait).toMatch(/non-BIP68-final/);
    expect(report.refusals.slowPayoutBeforeSecondWait).toMatch(/non-BIP68-final/);
    expect(report.refusals.timeoutBeforeDeadline).toMatch(/non-BIP68-final/);
    // A challenge, a cancel and a timeout each take away the coin the next transaction needs.
    expect(report.refusals.quickPayoutAfterChallenge).toMatch(/missingorspent/);
    expect(report.refusals.slowPayoutAfterCancel).toMatch(/missingorspent/);
    expect(report.refusals.proofAfterTimeout).toMatch(/missingorspent/);
    // The scripts hold: a label has to match one of its bit's hashes, and a cancel needs the secret.
    expect(report.refusals.proofWithWrongLabel).toMatch(/script-verify-flag-failed \(Script failed an OP_VERIFY operation\)/);
    expect(report.refusals.cancelWithWrongSecret).toMatch(/script-verify-flag-failed/);

    // The slow payout pays the deposit and the proof connector, the quick one the deposit and the claim connector.
    expect(report.slowPayoutSats).toBe(1_000_000n + 990n);
    expect(report.quickPayoutSats).toBe(1_000_000n + 330n);

    // The proof is too large for a version 3 transaction, and well inside what nodes relay.
    expect(report.labelHash).toBe('sha256');
    expect(report.vsizes.proof).toBeGreaterThan(42_000);
    expect(report.vsizes.proof).toBeLessThan(48_000);
    expect(report.vsizes.challenge).toBeLessThan(260);
  }, 300_000);

  it('runs with 20-byte label hashes too, at a smaller proof', async () => {
    const report = await runStage2Step1(makeConfig(), () => {}, { labelHash: 'hash160' });
    expect(report.vsizes.proof).toBeGreaterThan(30_000);
    expect(report.vsizes.proof).toBeLessThan(36_000);
    expect(report.slowPayoutSats).toBe(1_000_000n + 990n);
  }, 300_000);
});
