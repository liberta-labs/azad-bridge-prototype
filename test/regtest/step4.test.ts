// End-to-end check of build step 4: three epochs on a real clock, after the first credit window,
// with the relay, each signer client, the helper, the STUB header relayer and each depositor running
// as its own process.
// The ready pool is 2 of the 5 standbys, so the on-chain round asks the seats and 2 standbys for
// nonces, and the other 3 post nothing unless they are called. Start the nodes first (npm run
// regtest:up) and build the contracts (make build in contracts/).
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runStep4Local, type Step4Report } from '../../src/step4.ts';

describe('step 4 on regtest and a local EVM chain, on a real clock', () => {
  const config = makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY });
  const lines: string[] = [];
  let report: Step4Report;

  beforeAll(async () => {
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    try {
      report = await runStep4Local(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
  }, 1_020_000);

  const epoch = (n: number) => report.epochs[n - 1]!;
  /** The first epoch after the credit window, which takes the first deposit. */
  const first = config.selection.creditWindow + 1;

  it('runs every party as its own process', () => {
    expect(report.processes).toEqual(
      expect.arrayContaining(['relay', 'signer-0', 'signer-1', 'signer-2', 'helper', 'header-relayer', `depositor-${first}`, `depositor-${first + 1}`]),
    );
  });

  it('takes no deposits in the first credit window: no draw in epoch 1, then heartbeats by drawn committees', () => {
    expect(report.leading.map((e) => e.epoch)).toEqual(Array.from({ length: first - 1 }, (_, i) => i + 1));
    expect(report.leading.map((e) => e.completed)).toEqual(report.leading.map((e) => e.epoch !== 1));
    for (const leading of report.leading.slice(1)) expect(leading.heartbeat).toBe(true);
  });

  it('completes all three epochs', () => {
    expect(report.epochs.map((e) => e.epoch)).toEqual([first, first + 1, first + 2]);
    expect(report.epochs.map((e) => e.completed)).toEqual([true, true, true]);
  });

  it('signs the first deposit off-chain, with nothing posted by the signers', () => {
    const first = epoch(1);
    expect(first.batch).toEqual([0]);
    expect(first.round).toBe(0);
    expect(first.committee).toEqual([0, 1, 2, 3, 4]);
    expect(first.removed).toEqual([]);
    expect(first.noncePosts).toBe(0);
    expect(first.partialPosts).toBe(0);
  });

  it('falls back to the on-chain round and seats a standby for the silent seat', () => {
    const second = epoch(2);
    expect(second.batch).toEqual([1]);
    expect(second.round).toBe(1);
    // Rank 1 posted no nonces. The pool's standby took its seat in the same round.
    expect(second.removed).toEqual([1]);
    expect(second.committee).toEqual([0, 2, 3, 4, 5]);
    // The seats left and the pool's two standbys posted nonces, and the five members posted
    // partial signatures. The three standbys outside the pool were never called.
    expect(second.noncePosts).toBe(6);
    expect(second.partialPosts).toBe(5);
    expect(second.called).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // The signers read each other's posts from their blobs, through a beacon node's API.
    expect(report.beaconBlobReads).toBeGreaterThan(0);
  });

  it('signs a heartbeat off-chain when the batch is empty', () => {
    const third = epoch(3);
    expect(third.heartbeat).toBe(true);
    expect(third.batch).toEqual([]);
    expect(third.round).toBe(0);
    expect(third.noncePosts).toBe(0);
  });

  it('mints one deposit unit of the test token for each confirmed deposit', () => {
    expect(report.deposits).toHaveLength(2);
    expect(report.deposits.map((d) => d.epoch)).toEqual([first, first + 1]);
    for (const deposit of report.deposits) expect(deposit.mintedSats).toBe(config.depositUnitSats);
    expect(report.tokenSupply).toBe(2n * config.depositUnitSats);
    // The second deposit went to the key of the committee with the standby, which is another address.
    expect(report.deposits[1]!.committee).toEqual([0, 2, 3, 4, 5]);
    expect(report.deposits[1]!.depositAddress).not.toBe(report.deposits[0]!.depositAddress);
  });

  it('pays the committees, and nothing for the helper\'s calls', () => {
    const { seatReward, poolReward, standbyReward, readyPool } = config.ceremony;
    // A completed epoch pays its five seats, and each other place of its draw as a standby unless it was
    // removed: at the pool's grade in the ready pool's places, and at the standbys' after. The second
    // planned epoch's silent signer is removed and gets nothing. Its credit, which the next opening
    // cancels, holds no place from then on.
    expect(epoch(2).removed).toContain(1);
    let paid = 0n;
    for (const e of [...report.leading, ...report.epochs]) {
      if (!e.completed) continue;
      expect(e.committee).toHaveLength(5);
      const standbys = Array.from({ length: e.places }, (_, rank) => rank).filter((rank) => !e.committee.includes(rank) && !e.removed.includes(rank));
      for (const rank of standbys) paid += rank < config.seats + readyPool ? poolReward : standbyReward;
      paid += 5n * seatReward;
    }
    expect(report.minerRewards).toBe(paid);
    // The helper opened each epoch and posted its final signatures, which earns nothing.
    expect(report.callerRewards).toBe(0n);
  });
});
