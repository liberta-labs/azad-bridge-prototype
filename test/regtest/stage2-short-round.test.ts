// End-to-end check of stage 2's testnet run making the short round alone (RoundsKit.short), on the
// figures of a settings file (settings/local.toml), as a dry run on a local chain
// (src/stage2RoundsLocal.ts): one deposit is signed for, sent and minted, its unit is withdrawn and paid
// out by operator 0, and the quick payout repays that operator. The run is stopped once its request is to
// be queued and started again, and its signers go on with the keys their files kept. Start the nodes
// first (npm run regtest:up), build the contracts, and set CIRCUIT_PROGRAM and CELESTIA_STAND_IN as for
// the full dry run (test/regtest/stage2-rounds.test.ts). Without either program, the test is skipped.
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { connectEvm, loadArtifact, type Evm } from '../../src/evm.ts';
import { readSettings, withSettings } from '../../src/settingsFile.ts';
import { inputOrder } from '../../src/stage2Bitcoin.ts';
import type { Stage2Contracts } from '../../src/stage2Chain.ts';
import { SHORT_ROUND } from '../../src/stage2Rounds.ts';
import { runStage2RoundsLocal, type RoundsLocalReport } from '../../src/stage2RoundsLocal.ts';
import { STAGE2_STEP6_SETTINGS } from '../../src/stage2Step6.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM && process.env.CELESTIA_STAND_IN);
const SHOWN_LINES = 200;
const SIGNERS = 3;

/** ChallengePortal.DepositStatus and WithdrawalDesk.Status. */
const DEPOSIT_SPENT = 2;
const WITHDRAWAL_PAID = 2;

describe.skipIf(!ready)("stage 2's testnet run making the short round alone on a settings file's figures, as a dry run on a local chain", () => {
  const settings = withSettings(
    { config: makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY }), stage2: STAGE2_STEP6_SETTINGS },
    readSettings('settings/local.toml'),
  );
  const config = makeConfig(settings.config);
  let report: RoundsLocalReport;
  let evm: Evm;
  let contracts: Stage2Contracts;

  beforeAll(async () => {
    const lines: string[] = [];
    try {
      report = await runStage2RoundsLocal(config, (line) => lines.push(line), {
        short: true,
        settings: settings.stage2,
        blockSec: { ethereum: 2, bitcoin: 10 },
        restartAfter: { event: 'requests-queuing', round: 1 },
      });
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- the log's last ${SHOWN_LINES} lines ---\n${lines.slice(-SHOWN_LINES).join('\n')}`);
    }
    evm = await connectEvm({ url: config.evm.url, fromBlock: report.fromBlock });
    contracts = report.contracts;
  }, 3_600_000);

  const read = (address: `0x${string}`, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });

  it('deploys with the figures of the file', async () => {
    expect(await read(contracts.challengeSet, 'ChallengeSet', 'FIRST_WAIT_BLOCKS')).toBe(settings.stage2.firstWaitBlocks);
    expect(await read(contracts.circuitCheck, 'CircuitCheck', 'DISPUTE_WINDOW')).toBe(settings.stage2.disputeWindowEthBlocks);
    expect(settings.stage2.disputeWindowEthBlocks).not.toBe(STAGE2_STEP6_SETTINGS.disputeWindowEthBlocks);
  });

  it('takes one deposit from its request to the payout that repays its operator', async () => {
    const deposit = report.deposits.honest!;
    expect([...deposit.operators].sort()).toEqual([...SHORT_ROUND.operators].sort());
    const kept = (await read(contracts.portal, 'ChallengePortal', 'depositOf', [inputOrder(deposit.txid)])) as { status: number };
    expect(kept.status).toBe(DEPOSIT_SPENT);
    const withdrawal = (await read(contracts.desk, 'WithdrawalDesk', 'withdrawal', [BigInt(report.withdrawals.A!)])) as { status: number };
    expect(withdrawal.status).toBe(WITHDRAWAL_PAID);
    // Nobody challenges a claim with a paid withdrawal behind it.
    expect(report.events.filter((e) => e.role === 'challenger' && e.event === 'claim-challenged')).toEqual([]);
  });

  it('goes on after a stop with the signing keys its signers kept', () => {
    expect(report.starts).toBe(2);
    for (let miner = 0; miner < SIGNERS; miner++) {
      const starts = report.events.filter((e) => e.role === `signer-${miner}` && e.event === 'started');
      expect(starts.length).toBeGreaterThanOrEqual(2);
      expect(starts[0]!.listsKept).toBe(0);
      expect(starts[1]!.listsKept).toBeGreaterThan(0);
    }
  });
});
