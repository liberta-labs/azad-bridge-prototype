// The settings file as the local runs read it (src/settingsFile.ts), against the deploy scripts that
// read the same file on a public network (contracts/script/).
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { parseSettings, readSettings, SETTING_NAMES, withSettings, type RunSettings } from '../../src/settingsFile.ts';
import { STAGE2_STEP6_SETTINGS } from '../../src/stage2Step6.ts';

const base = (): RunSettings => ({ config: makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY }), stage2: STAGE2_STEP6_SETTINGS });

describe('a settings file', () => {
  it('holds the keys the deploy scripts know, and no others', () => {
    const script = readFileSync('contracts/script/HelperConfig.s.sol', 'utf8');
    const literal = /SETTING_NAMES =([\s\S]*?);/.exec(script)![1]!;
    const names = [...literal.matchAll(/"([^"]*)"/g)].map((m) => m[1]!).join('');
    expect([...SETTING_NAMES].sort()).toEqual(names.split('|').filter(Boolean).sort());
  });

  it('is read whole for each file in settings/, and gives settings a run can take', () => {
    const files = readdirSync('settings').filter((name) => name.endsWith('.toml'));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const { config } = withSettings(base(), readSettings(`settings/${name}`));
      expect(() => makeConfig(config), name).not.toThrow();
      expect(config.selection.signerPicks, name).toBeGreaterThanOrEqual(config.seats + config.standbys);
      expect(config.ceremony.finishTimeSec, name).toBeLessThanOrEqual(config.selection.minEpochTimeSec + 2 * config.selection.revealWindowSec);
    }
  });

  it('changes the figures it names, each as the kind of number the setting is, and leaves the rest', () => {
    const { config, stage2 } = withSettings(
      base(),
      parseSettings('[committee]\nseats = 7 # seven\n[mining]\ninitial_difficulty = 12_000\nmin_epoch_time = 90\n[bitcoin]\nfirst_wait_blocks = 2\nmin_confirmations = 1\n[rewards]\nseat_reward = "51000000000000000000"\n'),
    );
    expect(config.seats).toBe(7);
    expect(config.selection).toEqual({ ...REAL_CLOCK_SELECTION, initialDifficulty: 12_000n, minEpochTimeSec: 90 });
    expect(config.ceremony).toEqual({ ...REAL_CLOCK_CEREMONY, seatReward: 51n * 10n ** 18n });
    expect(stage2).toEqual({ ...STAGE2_STEP6_SETTINGS, firstWaitBlocks: 2, minConfirmations: 1n, firstBondsSats: 1_000_000n + 100n * 25_000n + 4n * 12_500n });
  });

  it('moves the bonds with the deposit unit, except those it sets itself', () => {
    const unit = withSettings(base(), parseSettings('[bitcoin]\ndeposit_unit = 200_000')).stage2;
    expect([unit.circuitBond, unit.shareSats, unit.reservationBondSats]).toEqual([600_000n, 1_000n, 500n]);
    const bond = withSettings(base(), parseSettings('[bitcoin]\ndeposit_unit = 200_000\n[operators]\ncircuit_bond = 5_000')).stage2;
    expect([bond.circuitBond, bond.shareSats, bond.reservationBondSats]).toEqual([5_000n, 1_000n, 500n]);
  });

  it('is refused for a table or a key there is not, a key set twice, and a value that is no whole number, with the line', () => {
    expect(() => parseSettings('[minning]')).toThrow('Line 1: there is no table [minning] of settings');
    expect(() => parseSettings('[mining]\n\nmin_epoch = 60')).toThrow('Line 3: there is no setting mining.min_epoch');
    expect(() => parseSettings('seats = 5')).toThrow('Line 1: there is no setting .seats');
    expect(() => parseSettings('[committee]\nseats = 5\nseats = 6')).toThrow('Line 3: committee.seats is set twice');
    for (const value of ['-1', '1.5', 'true', '"five"', '1__0', '']) {
      expect(() => parseSettings(`[committee]\nseats = ${value}`), value).toThrow(/^Line 2: /);
    }
  });
});
