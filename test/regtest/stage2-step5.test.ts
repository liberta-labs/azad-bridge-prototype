// End-to-end check of stage 2 build step 5 against the local regtest node: SP1 proofs through
// real garbled circuits on Bitcoin. Start the node first (npm run regtest:up), build rust/circuit,
// and set CIRCUIT_PROGRAM to the program (see src/circuitProgram.ts).
//
// The proofs come from a file, because making one takes a GPU: CLAIM_PROOFS names it, and without
// that it is rust/circuit-check/fixtures/claim-proofs.json. Without the program or the proofs,
// the test is skipped.
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig } from '../../src/config.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runStage2Step5 } from '../../src/stage2Step5.ts';

const proofsFile = process.env.CLAIM_PROOFS ?? 'rust/circuit-check/fixtures/claim-proofs.json';
const ready = Boolean(process.env.CIRCUIT_PROGRAM) && existsSync(proofsFile);

describe.skipIf(!ready)('stage 2 step 5 on regtest', () => {
  beforeAll(async () => {
    try {
      await new BitcoinRpc(makeConfig().rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
  });

  it("pays a challenged claim whose SP1 proof is its circuit's and cancels one whose proof is another's", async () => {
    const report = await runStage2Step5(makeConfig(), undefined, { proofsFile });
    expect(report.operators).toBe(3);
    expect(report.committeeMessages).toBe(9);
    expect(report.entryBytes).toBe(224);

    // The challenger's evaluation: nothing from the proof made for the circuit, the secret from
    // the proof made for another, and that secret is the one the cancel locks on.
    expect(report.outcomes).toEqual({ honest: 'valid', falseClaim: 'invalid' });
    expect(report.secretOpensTheCancel).toBe(true);

    expect(report.refusals.proofWithWrongLabel).toMatch(/script-verify-flag-failed \(Script failed an OP_VERIFY operation\)/);
    expect(report.refusals.cancelWithWrongSecret).toMatch(/script-verify-flag-failed/);
    expect(report.refusals.slowPayoutAfterCancel).toMatch(/missingorspent/);
    expect(report.slowPayoutSats).toBe(1_000_000n + 990n);

    // An SP1 proof is revealed in as many labels as any proof under a key of its kind.
    expect(report.vsizes.proof).toBeGreaterThan(42_000);
    expect(report.vsizes.proof).toBeLessThan(48_000);
  }, 600_000);
});
