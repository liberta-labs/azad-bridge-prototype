// One key at two places of a committee, end to end on a local chain with the signer and helper clients
// (src/repeatedKeyRun.ts; SPEC.md rule 9, and section 8, the lean epoch). Start the local chain first
// (npm run regtest:up) and build the contracts (make build in contracts/). What the run saw is written to
// azad-repeated-key.json in the system's temp folder.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_SELECTION, makeConfig } from '../../src/config.ts';
import { REPEATING, runRepeatedKey, SCENARIOS, type RepeatedKeyEpoch, type RepeatedKeyReport, type Scenario } from '../../src/repeatedKeyRun.ts';

const FIGURES_FILE = join(tmpdir(), 'azad-repeated-key.json');
const SEATS = 5;

describe('a committee that holds one key at two places', () => {
  const config = makeConfig({ selection: LOCAL_SELECTION });
  const lines: string[] = [];
  let report: RepeatedKeyReport;

  beforeAll(async () => {
    try {
      report = await runRepeatedKey(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
    writeFileSync(FIGURES_FILE, JSON.stringify(report, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value), 2));
  }, 1_200_000);

  const played = (scenario: Scenario): RepeatedKeyEpoch => report.epochs.find((e) => e.scenario === scenario)!;
  /** The places of an epoch that hold a key no other place holds. */
  const ownKeys = (e: RepeatedKeyEpoch): number[] => e.keys.flatMap((key, rank) => (e.keys.indexOf(key) === e.keys.lastIndexOf(key) ? [rank] : []));

  it('plays every case on two seats of one party that hold one key', () => {
    for (const scenario of SCENARIOS) {
      const e = played(scenario);
      expect(e, scenario).toBeDefined();
      const [a, b] = e.pair!;
      expect(a).toBeLessThan(b);
      expect(b).toBeLessThan(SEATS);
      expect(e.keys[a]).toBe(e.keys[b]);
      expect(e.holders[a]).toBe(REPEATING);
      expect(e.holders[b]).toBe(REPEATING);
      expect(e.batch).toBeGreaterThan(0);
    }
  });

  it('completes an epoch signed off-chain, with both places on the committee', () => {
    const e = played('offchain');
    expect(e.completed).toBe(true);
    expect(e.round).toBe(0);
    expect(e.committee).toEqual(expect.arrayContaining(e.pair!));
    expect(e.removed).toEqual([]);
  });

  it('completes an epoch with a round on chain, with both places on the committee', () => {
    const e = played('onchain');
    expect(e.completed).toBe(true);
    expect(e.round).toBe(1);
    expect(e.committee).toEqual(expect.arrayContaining(e.pair!));
    expect(e.removed).toEqual([]);
  });

  it('removes one of the two places that stays away, as any place, and the other signs on', () => {
    const e = played('silent');
    const other = e.pair!.find((rank) => rank !== e.guilty)!;
    expect(e.completed).toBe(true);
    expect(e.removed).toEqual([{ rank: e.guilty, fault: 'missed nonce' }]);
    expect(e.committee).toContain(other);
    expect(e.committee).not.toContain(e.guilty);
  });

  it('removes the place of the two whose partial signature does not hold, and no other', () => {
    const e = played('badSignature');
    const other = e.pair!.find((rank) => rank !== e.guilty)!;
    expect(e.completed).toBe(true);
    expect(e.round).toBe(2);
    expect(e.removed).toEqual([{ rank: e.guilty, fault: 'invalid partial signature' }]);
    expect(e.committee).toContain(other);
    expect(e.committee).not.toContain(e.guilty);
  });

  it('cancels the credit of the place at fault alone, and pays every other place of the committee', () => {
    // The first epoch has no draw yet, and fails as it opens.
    expect(report.epochs[0]!.keys).toEqual([]);
    for (const e of report.epochs.slice(1)) {
      expect(e.completed, `epoch ${e.epoch}`).toBe(true);
      expect(e.cancelled, `epoch ${e.epoch}`).toEqual(e.guilty === undefined ? [] : [e.guilty]);
      for (const rank of e.committee) expect(e.rewards[rank], `epoch ${e.epoch} rank ${rank}`).toBeGreaterThan(0n);
      if (e.guilty !== undefined) expect(e.rewards[e.guilty]).toBe(0n);
    }
  });

  it('accuses no honest member of anything, and every place beside the two signs', () => {
    for (const e of report.epochs) {
      for (const rank of ownKeys(e)) {
        if (rank >= SEATS) continue;
        expect(e.removed.map((r) => r.rank), `epoch ${e.epoch} rank ${rank}`).not.toContain(rank);
        expect(e.committee, `epoch ${e.epoch} rank ${rank}`).toContain(rank);
      }
    }
  });

  it('has the depositor\'s tool check every signature of every batch against the committee the chain shows', () => {
    for (const e of report.epochs.filter((each) => each.batch > 0)) expect(e.checkedSignatures, `epoch ${e.epoch}`).toBeGreaterThan(0);
  });

  it('uses no nonce twice, and no nonce for two signatures, also at the two places of one key', () => {
    expect(report.nonces.different).toBe(report.nonces.shown);
    expect(report.nonces.signedTwice).toBe(0);
    expect(report.nonces.signed).toBeGreaterThan(0);
    expect(report.nonces.ofSharedKeys).toBeGreaterThan(0);
  });

  it('keeps every list of keys that a live credit still signs with', () => {
    expect(report.withoutKey).toEqual([]);
  });
});
