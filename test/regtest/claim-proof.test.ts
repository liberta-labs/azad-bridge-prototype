// A challenged honest claim paid on a real SP1 proof of the reduced proof program, on regtest and a
// local EVM chain (src/claimProofRun.ts). Start the nodes first (npm run regtest:up), build the
// contracts (make build in contracts/), and set:
//   CIRCUIT_PROGRAM     rust/circuit (src/circuitProgram.ts)
//   WITHDRAWAL_KEY      the reduced program's key as SP1 gives it, for the build a GPU proves
//   CLAIM_PROOFS_DIR    the folder the run writes the program's input and its log into, and
//                       reads the prover's proof from
//   WITHDRAWAL_PROGRAM  optional: rust/circuit-check's `withdrawal`, to check the input in SP1's
//                       executor first
// The run waits for the proof: once the log in CLAIM_PROOFS_DIR says `proof-needed`, the prover's
// `withdrawal` job has to make it on a GPU and put it in that folder. Without the settings, the
// test is skipped.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { hexToBytes } from '../../src/bytes.ts';
import { circuitProgram } from '../../src/circuitProgram.ts';
import { LOCAL_SELECTION, makeConfig } from '../../src/config.ts';
import { connectAnvil } from '../../src/evm.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runClaimProof, type ClaimProofRunReport } from '../../src/claimProofRun.ts';
import { STAGE2_STEP4_SETTINGS } from '../../src/stage2Step4.ts';
import { withdrawalProgram } from '../../src/withdrawalProof.ts';

const proofs = process.env.CLAIM_PROOFS_DIR;
const key = process.env.WITHDRAWAL_KEY;
const ready = Boolean(process.env.CIRCUIT_PROGRAM && key && proofs);
/** The run waits for a GPU to make the proof. */
const RUN_MS = 5 * 3_600_000;

describe.skipIf(!ready)('a challenged honest claim paid on a proof of the reduced program', () => {
  const config = makeConfig({ selection: LOCAL_SELECTION });
  let report: ClaimProofRunReport;

  beforeAll(async () => {
    await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    await connectAnvil(config.evm);
    mkdirSync(proofs!, { recursive: true });
    const logFile = join(proofs!, 'run.log');
    const log = (line: string): void => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    report = await runClaimProof(
      config,
      {
        program: circuitProgram(),
        withdrawalKey: hexToBytes(key!.replace(/^0x/, '')),
        proofs: proofs!,
        ...(process.env.WITHDRAWAL_PROGRAM ? { withdrawalProgram: withdrawalProgram() } : {}),
      },
      log,
    );
    log(`Report: ${JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  }, RUN_MS);

  it("takes the proof as valid through the operator's circuit", () => {
    expect(report.outcome).toBe('valid');
  });

  it('pays the operator the deposit unit and its proof connector by the slow payout', () => {
    const s = STAGE2_STEP4_SETTINGS;
    expect(report.slowPayoutSats).toBe(s.depositUnitSats + 3n * s.coinSats);
  });
});
