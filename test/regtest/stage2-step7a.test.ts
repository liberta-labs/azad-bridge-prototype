// Stage 2 step 7a on the local EVM chain (src/stage2Step7a.ts): one epoch is mined with claims
// and reveals, a copied solution, a place mined for a pool's payout address, a taken key and a
// reveal in the window, and its credit then signs the next epoch and is paid. It runs twice: once moving the chain's clock
// and making case 3's blocks itself, and once on a block a second with neither, the way it runs
// on Hoodi. Start the nodes first (npm run regtest:up) and build the contracts (make build in
// contracts/).
import { beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_SELECTION, makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION, type Config } from '../../src/config.ts';
import { connectAnvil } from '../../src/evm.ts';
import {
  runStage2Step7a,
  runStage2Step7aOn,
  stage2Step7aAnvilAccounts,
  stage2Step7aSummary,
  type Stage2Step7aReport,
} from '../../src/stage2Step7a.ts';

/** Seconds between blocks in the run that leaves the clock alone. */
const BLOCK_TIME_SEC = 1;

/** What both runs must show, from the report `run` gives once the run is done. */
function checkRun(config: Config, run: () => Stage2Step7aReport): void {
  it('gives a copied solution to the earlier claim, though that claim was revealed second', () => {
    const { copy } = run();
    expect(copy.finderClaim).toBeGreaterThan(0n);
    expect(copy.finderClaim).toBeLessThan(copy.copierClaim);
    expect(copy.heldAfterCopy).toBe(copy.copier);
    expect(copy.heldAfterFinder).toBe(copy.finder);
    expect(copy.displaced).toEqual({ miner: copy.copier, claimNumber: copy.copierClaim });
  });

  it("pays a place mined for a pool's address to its finder alone, which signs for it", () => {
    const report = run();
    const { pool } = report;
    expect(pool.miner).toBe(report.copy.finder);
    expect(pool.reward).toBeGreaterThan(0n);
    expect(pool.paidToPool).toBe(0n);
    const finder = report.earned.find((e) => e.address === pool.miner.toLowerCase());
    expect(finder?.actual).toBeGreaterThanOrEqual(pool.reward);
    expect(finder?.actual).toBe(finder?.expected);
    expect(report.outcome.completed).toBe(true);
    expect(report.outcome.committee.length).toBe(config.seats);
  });

  it('reveals its root whatever another miner copied from it, and keeps its place under it', () => {
    const { copiedRoot } = run();
    expect(copiedRoot.events).toEqual(['solutions claimed', 'solutions revealed']);
    expect(copiedRoot.reveal).toBe('accepted');
    expect(copiedRoot.copied).toBe(true);
    expect(copiedRoot.heldRoot).toBe(copiedRoot.root);
  });

  it('takes a reveal in the window after mining closes, and no new claim', () => {
    const { window } = run();
    expect(window.lateClaimRefused).toBe(true);
    expect(window.revealedHolds).toBe(true);
    expect(window.pushedOutGone).toBe(true);
  });

  it('rebuilds the ranking from the claims and reveals, and pays every address its split', () => {
    const report = run();
    expect(report.verified.claims).toBeGreaterThanOrEqual(report.verified.reveals);
    for (const { address, expected, actual } of report.earned) {
      expect({ address, actual }).toEqual({ address, actual: expected });
    }
    expect(report.earned.reduce((sum, e) => sum + e.actual, 0n)).toBeGreaterThan(0n);
  });

  it('marks every line of the summary the testnet command prints as held', () => {
    const summary = stage2Step7aSummary(run(), config);
    expect(summary.filter((s) => !s.held).map((s) => s.line)).toEqual([]);
  });
}

describe('stage 2 step 7a on a local EVM chain', () => {
  const config = makeConfig({ selection: LOCAL_SELECTION });
  const lines: string[] = [];
  let report: Stage2Step7aReport;

  beforeAll(async () => {
    await connectAnvil(config.evm);
    try {
      report = await runStage2Step7a(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
  }, 300_000);

  checkRun(config, () => report);

  it("takes the client's reveal in the block where the other miner's lands first", () => {
    expect(report.copiedRoot.reveal).toBe('accepted');
  });
});

describe('stage 2 step 7a on a local EVM chain with a clock and blocks of its own, as on Hoodi', () => {
  const config = makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY });
  const lines: string[] = [];
  let report: Stage2Step7aReport;

  beforeAll(async () => {
    const evm = await connectAnvil(config.evm, { blockTimeSec: BLOCK_TIME_SEC });
    try {
      // Without its test client, the run can neither move the clock nor make blocks.
      report = await runStage2Step7aOn({ ...evm, testClient: undefined }, stage2Step7aAnvilAccounts(evm), config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    } finally {
      await evm.testClient!.setAutomine(true);
    }
  }, 600_000);

  checkRun(config, () => report);
});
