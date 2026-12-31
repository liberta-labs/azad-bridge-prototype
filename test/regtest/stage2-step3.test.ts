// End-to-end check of stage 2 build step 3 against the local regtest node: real garbled circuits
// on Bitcoin. Start the node first (npm run regtest:up), build rust/circuit, and set
// CIRCUIT_PROGRAM to the program (see src/circuitProgram.ts). Without it, the test is skipped.
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig } from '../../src/config.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runStage2Step3 } from '../../src/stage2Step3.ts';

const haveCircuits = Boolean(process.env.CIRCUIT_PROGRAM);

describe.skipIf(!haveCircuits)('stage 2 step 3 on regtest', () => {
  beforeAll(async () => {
    try {
      await new BitcoinRpc(makeConfig().rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
  });

  it('pays an honest challenged claim and cancels a false one with the secret its circuit gives up', async () => {
    const report = await runStage2Step3(makeConfig());
    expect(report.operators).toBe(3);
    expect(report.committeeMessages).toBe(9);
    expect(report.entryBytes).toBe(224);

    // The challenger's evaluation: nothing from the honest proof, the secret from the false one,
    // and that secret is the one the cancel locks on.
    expect(report.outcomes).toEqual({ honest: 'valid', falseClaim: 'invalid' });
    expect(report.secretOpensTheCancel).toBe(true);

    // The scripts hold with real circuits: a label has to match one of its bit's hashes, a cancel
    // needs the secret, and a cancelled claim never pays.
    expect(report.refusals.proofWithWrongLabel).toMatch(/script-verify-flag-failed \(Script failed an OP_VERIFY operation\)/);
    expect(report.refusals.cancelWithWrongSecret).toMatch(/script-verify-flag-failed/);
    expect(report.refusals.slowPayoutAfterCancel).toMatch(/missingorspent/);
    expect(report.slowPayoutSats).toBe(1_000_000n + 990n);

    // Real labels make a proof transaction of the size measured with stand-ins.
    expect(report.vsizes.proof).toBeGreaterThan(42_000);
    expect(report.vsizes.proof).toBeLessThan(48_000);
  }, 600_000);
});
