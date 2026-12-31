// End-to-end check of build step 2: a mined committee on the local EVM chain signs a real
// Bitcoin payout on regtest.
// Start the nodes first (npm run regtest:up) and build the contracts (make build in contracts/).
import { beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_SELECTION, makeConfig } from '../../src/config.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { connectAnvil } from '../../src/evm.ts';
import { runStep2 } from '../../src/step2.ts';

describe('step 2 on regtest and a local EVM chain', () => {
  beforeAll(async () => {
    const config = makeConfig();
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    await connectAnvil(config.evm);
  });

  it('mines a committee, signs with it, and mines the next epoch meanwhile', async () => {
    const config = makeConfig({ selection: LOCAL_SELECTION });
    const report = await runStep2(config);
    const places = config.seats + config.standbys;
    const [first, second, third] = report.epochs;

    // Every place in both rankings is filled, by the competing miners between them.
    expect(first!.placesByMiner.reduce((a, b) => a + b, 0)).toBe(places);
    expect(second!.placesByMiner.reduce((a, b) => a + b, 0)).toBe(places);
    expect(first!.submissions).toBeGreaterThanOrEqual(places);

    // The difficulty moves between epochs, and never by more than 10%.
    expect(first!.difficulty).toBe(2_000n);
    for (const [before, after] of [
      [first!.difficulty, second!.difficulty],
      [second!.difficulty, third!.difficulty],
    ] as const) {
      expect(after).not.toBe(before);
      expect(after * 10n).toBeLessThanOrEqual(before * 11n);
      expect(after * 10n).toBeGreaterThanOrEqual(before * 9n);
    }

    // Each epoch's seed comes from a later block than the one before it, and the contract only
    // stored epoch 1's seed once a claim arrived.
    expect(second!.seedBlock).toBeGreaterThan(first!.seedBlock);
    expect(third!.seedBlock).toBeGreaterThan(second!.seedBlock);
    expect(report.seedFixedByFirstClaim).toBe(true);

    // The mined committee completed the step 1 flow on Bitcoin.
    expect(report.bitcoin.seats).toBe(config.seats);
    expect(report.bitcoin.operatorReceivedSats).toBe(1_000_000n + 330n);
    expect(report.bitcoin.minorityRejectReason).toMatch(/Invalid Schnorr signature/);
  }, 180_000);
});
