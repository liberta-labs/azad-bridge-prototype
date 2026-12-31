// The reduced proof program (SPEC.md section 2.7, item 6; section 12, stage 2 build order step
// 7b), run inside SP1's executor on the CPU with no proof made: it takes a real paid withdrawal on
// regtest and a local chain, before and after the withdrawal is matched again, and refuses a wrong
// amount, script, tag, block or match.
//
// Start the nodes first (npm run regtest:up, or nodes of your own named by AZAD_RPC_URL and
// AZAD_EVM_URL), build the contracts (make build in contracts/), and set WITHDRAWAL_PROGRAM to
// rust/circuit-check's `withdrawal` binary (src/withdrawalProof.ts says how).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_SELECTION, makeConfig } from '../../src/config.ts';
import { connectAnvil } from '../../src/evm.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runWithdrawalProgram, withdrawalProgram } from '../../src/withdrawalProof.ts';
import { runWithdrawalProof, type WithdrawalProofCase, type WithdrawalProofRunReport } from '../../src/withdrawalProofRun.ts';

/** A run of the program inside the executor takes seconds to a minute on a laptop. */
const EXECUTION_MS = 300_000;

describe('the reduced proof program on regtest and a local EVM chain', () => {
  const config = makeConfig({ selection: LOCAL_SELECTION });
  const lines: string[] = [];
  let report: WithdrawalProofRunReport;

  beforeAll(async () => {
    withdrawalProgram();
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    await connectAnvil(config.evm);
    try {
      report = await runWithdrawalProof(config, mkdtempSync(join(tmpdir(), 'withdrawal-proof-')), (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
  }, 1_800_000);

  const caseOf = (name: string): WithdrawalProofCase => {
    const found = report.cases.find((c) => c.name === name);
    if (!found) throw new Error(`The run wrote no input named ${name}`);
    return found;
  };

  const takes = (name: string, what: string): void => {
    it(`takes ${what}, and gives the circuit's ID`, async () => {
      const c = caseOf(name);
      if (!('id' in c.expect)) throw new Error(`${name} is not an input the program takes`);
      const result = await runWithdrawalProgram(withdrawalProgram(), c.file);
      expect(result).toEqual({ id: c.expect.id, steps: expect.any(Number) });
    }, EXECUTION_MS);
  };

  const refuses = (name: string, what: string): void => {
    it(`refuses ${what}`, async () => {
      const c = caseOf(name);
      if (!('refusal' in c.expect)) throw new Error(`${name} is not an input the program refuses`);
      const result = await runWithdrawalProgram(withdrawalProgram(), c.file);
      expect(result).toEqual({ refused: expect.stringContaining(c.expect.refusal) });
    }, EXECUTION_MS);
  };

  takes('paid', 'a paid withdrawal whose match is final');
  refuses('payment-short', 'a payment a satoshi short');
  refuses('payment-otherScript', 'a payment to another script');
  refuses('payment-otherTag', "a payment with another operator's tag");
  refuses('blocks-tooFew', 'a payment with five blocks on top where six are asked');
  refuses('blocks-notTheChains', "blocks that are not the header source's at their height");
  refuses('blocks-notMined', 'a block whose hash is above its target');
  refuses('blocks-notInTheBlock', 'a Merkle branch for another position');
  refuses('match-unpaid', 'a withdrawal that is not paid');
  refuses('match-otherDeposit', "another deposit's transaction");
  refuses('match-otherAssignment', "another request's part of the batch's assignment");
  refuses('deployment-otherNonce', 'contracts other than the circuit check its deployer created beside it');
  refuses('finality-otherKey', 'a state root another key signed');
  takes('rematched-claimFailed', 'a withdrawal matched again after its claim on the first deposit failed');
  takes('rematched-depositSpent', "a withdrawal matched again, shown by another operator's payout of the first deposit");
  refuses('rematched-noHistory', 'a withdrawal matched again with its earlier match left out');
  refuses('rematched-endIsTheChallenge', 'a challenge given as the end of the failed claim');
  refuses('rematched-spendOfAnotherCoin', 'a spend that does not spend the earlier deposit');

  it('writes the run log', () => {
    expect(lines.some((line) => line.includes('payment was proven'))).toBe(true);
  });
});
