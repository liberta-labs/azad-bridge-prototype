import { describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import { BurnRefused, type LoggedBurn, type OutboxProof } from '../../src/aztecSide.ts';
import { BURN_LOOK_MS, BurnBringer, type BurnPlan } from '../../src/burnBringer.ts';

const proof = (leafIndex: bigint): OutboxProof => ({ epoch: 4n, numCheckpointsInEpoch: 1n, leafIndex, path: [`0x${'00'.repeat(32)}`] });

const refundHashOf = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/** A burn in zBTC's logs, in block `block`, proven or not. */
const burn = (n: number, block: number, proven: boolean): LoggedBurn => ({
  txHash: `tx-${n}`,
  blockNumber: block,
  script: `0x0014${'11'.repeat(20)}`,
  fee: 2_000n,
  refundHash: refundHashOf(n),
  secretHash: `0x${(n + 100).toString(16).padStart(64, '0')}` as Hex,
  ...(proven ? { proof: proof(BigInt(n)) } : {}),
});

/**
 * A bringer over `logs` and `plan`, with the outbox's taken places, what it sent, and what it logged kept for a look. `refused`
 * has the gate refuse every burn while it is set.
 */
function bringerOver(logs: () => LoggedBurn[], plan: () => BurnPlan[], options: { takenAt?: bigint[]; failFirst?: number; refused?: () => boolean } = {}) {
  let clock = 0;
  const taken = new Set(options.takenAt ?? []);
  const sent: { txHash: string; deposit: string | undefined }[] = [];
  const said: string[] = [];
  let failures = options.failFirst ?? 0;
  const burnLogs = vi.fn(async (_from?: number) => logs());
  const bring = vi.fn(async (b: LoggedBurn, p: OutboxProof, deposit: string | undefined) => {
    if (options.refused?.()) throw new BurnRefused(0n, 5_000_000n);
    if (failures > 0) {
      failures--;
      throw new Error('the waiting list moved');
    }
    sent.push({ txHash: b.txHash, deposit });
    taken.add(p.leafIndex);
  });
  const bringer = new BurnBringer({
    aztec: { burnLogs },
    plan,
    taken: async (p) => taken.has(p.leafIndex),
    bring,
    now: () => clock,
    log: (event: string) => said.push(event),
  });
  return { bringer, burnLogs, bring, sent, said, taken, tick: (ms: number) => (clock += ms) };
}

describe("an operator's bringing of burns", () => {
  it('brings the burns its plan names, once, reserving each that has a deposit, and leaves the rest alone', async () => {
    const plan = [{ refundHash: refundHashOf(1), deposit: 'aa'.repeat(32) }, { refundHash: refundHashOf(2) }];
    const t = bringerOver(() => [burn(1, 10, true), burn(2, 11, true), burn(3, 12, true)], () => plan);
    expect(await t.bringer.look()).toBe(2);
    expect(t.sent).toEqual([
      { txHash: 'tx-1', deposit: 'aa'.repeat(32) },
      { txHash: 'tx-2', deposit: undefined },
    ]);
    t.tick(BURN_LOOK_MS);
    expect(await t.bringer.look()).toBe(0);
    expect(t.sent).toHaveLength(2);
  });

  it('reads nothing while its plan names no burn', async () => {
    const t = bringerOver(() => [burn(1, 10, true)], () => []);
    expect(await t.bringer.look()).toBe(0);
    expect(t.burnLogs).not.toHaveBeenCalled();
  });

  it('leaves a burn someone else brought or cancelled', async () => {
    const t = bringerOver(() => [burn(4, 10, true)], () => [{ refundHash: refundHashOf(4), deposit: 'bb'.repeat(32) }], { takenAt: [4n] });
    expect(await t.bringer.look()).toBe(0);
    expect(t.sent).toEqual([]);
  });

  it('waits for an unproven burn, saying so once, and reads again from its block', async () => {
    let logs = [burn(1, 10, true), burn(3, 12, false)];
    const t = bringerOver(() => logs, () => [{ refundHash: refundHashOf(3), deposit: 'cc'.repeat(32) }]);
    await t.bringer.look();
    t.tick(BURN_LOOK_MS);
    await t.bringer.look();
    expect(t.said).toEqual(['burn not brought']);
    t.tick(BURN_LOOK_MS);
    logs = [burn(3, 12, true)];
    expect(await t.bringer.look()).toBe(1);
    expect(t.burnLogs.mock.calls.map(([from]) => from)).toEqual([undefined, 10, 10]);
  });

  it('keeps an unplanned burn read, so a plan that names it later still finds it', async () => {
    let plan: BurnPlan[] = [{ refundHash: refundHashOf(9) }];
    const t = bringerOver(() => [burn(5, 20, true)], () => plan);
    expect(await t.bringer.look()).toBe(0);
    t.tick(BURN_LOOK_MS);
    plan = [{ refundHash: refundHashOf(5), deposit: 'dd'.repeat(32) }];
    expect(await t.bringer.look()).toBe(1);
    expect(t.burnLogs.mock.calls.at(-1)?.[0]).toBe(20);
  });

  it('tries a burn it failed to bring again at the next read', async () => {
    const t = bringerOver(() => [burn(5, 20, true)], () => [{ refundHash: refundHashOf(5), deposit: 'ee'.repeat(32) }], { failFirst: 1 });
    expect(await t.bringer.look()).toBe(0);
    t.tick(BURN_LOOK_MS);
    expect(await t.bringer.look()).toBe(1);
    expect(t.sent).toEqual([{ txHash: 'tx-5', deposit: 'ee'.repeat(32) }]);
  });

  it('drops a burn the gate refuses, says so once, and never brings it again', async () => {
    let refused = true;
    const t = bringerOver(() => [burn(6, 30, true), burn(7, 31, true)], () => [{ refundHash: refundHashOf(6), deposit: 'ff'.repeat(32) }, { refundHash: refundHashOf(7) }], {
      refused: () => refused,
    });
    expect(await t.bringer.look()).toBe(0);
    expect(t.said).toEqual(['burn refused', 'burn refused']);
    expect(t.bring).toHaveBeenCalledTimes(2);

    // The gate's total has risen since, but what was refused stays refused for this bringer.
    refused = false;
    for (let i = 0; i < 3; i++) {
      t.tick(BURN_LOOK_MS);
      expect(await t.bringer.look()).toBe(0);
    }
    expect(t.bring).toHaveBeenCalledTimes(2);
    expect(t.sent).toEqual([]);
    expect(t.said).toEqual(['burn refused', 'burn refused']);
  });

  it('reads the logs at most once in its look interval', async () => {
    const t = bringerOver(() => [], () => [{ refundHash: refundHashOf(1) }]);
    await t.bringer.look();
    t.tick(BURN_LOOK_MS - 1);
    await t.bringer.look();
    expect(t.burnLogs).toHaveBeenCalledTimes(1);
    t.tick(1);
    await t.bringer.look();
    expect(t.burnLogs).toHaveBeenCalledTimes(2);
  });
});
