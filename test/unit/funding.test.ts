// What the testnet runs' `fund` commands top accounts up to on each chain, and what they say when the
// funder holds too little (src/funding.ts).
import { parseEther } from 'viem';
import { hoodi, sepolia } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import { fundDivisor, funderShort, SEPOLIA_TARGET_DIVISOR, targetWei } from '../../src/funding.ts';

const FUNDER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

describe('the divisor of the ETH targets', () => {
  it('is Sepolia\'s own there and 1 on Hoodi, where the setting is unset or blank', () => {
    for (const env of [{}, { AZAD_FUND_DIVISOR: '' }, { AZAD_FUND_DIVISOR: '  ' }]) {
      expect(fundDivisor(sepolia.id, env)).toBe(SEPOLIA_TARGET_DIVISOR);
      expect(fundDivisor(hoodi.id, env)).toBe(1n);
    }
  });

  it('is what AZAD_FUND_DIVISOR says on either chain', () => {
    expect(fundDivisor(sepolia.id, { AZAD_FUND_DIVISOR: '1' })).toBe(1n);
    expect(fundDivisor(hoodi.id, { AZAD_FUND_DIVISOR: ' 5 ' })).toBe(5n);
  });

  it('refuses a setting that is not a whole number of 1 or more', () => {
    for (const AZAD_FUND_DIVISOR of ['0', '-2', '1.5', '0x10', 'twenty']) {
      expect(() => fundDivisor(sepolia.id, { AZAD_FUND_DIVISOR }), AZAD_FUND_DIVISOR).toThrow(/whole number of 1 or more/);
    }
  });
});

describe('an account\'s target', () => {
  it('is divided on Sepolia and whole on Hoodi', () => {
    expect(targetWei('0.05', sepolia.id, '0', {})).toBe(parseEther('0.0025'));
    expect(targetWei('0.05', hoodi.id, '0', {})).toBe(parseEther('0.05'));
  });

  it('is not divided below its least amount, unless the tester sets the divisor', () => {
    expect(targetWei('0.05', sepolia.id, '0.01', {})).toBe(parseEther('0.01'));
    expect(targetWei('0.05', hoodi.id, '0.01', {})).toBe(parseEther('0.05'));
    expect(targetWei('0.05', sepolia.id, '0.01', { AZAD_FUND_DIVISOR: '50' })).toBe(parseEther('0.001'));
  });
});

describe('a funder that holds too little', () => {
  it('is told about how much to send, rounded up, and to which address', () => {
    const lines = funderShort(FUNDER, 'Sepolia', parseEther('0.01'), parseEther('0.04123'), parseEther('0.0005'))!;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`The funder ${FUNDER} holds 0.01 ETH. The top-ups take 0.04123, and it keeps 0.0005.`);
    expect(lines[1]).toBe(`Send about 0.0318 ETH more to ${FUNDER} on Sepolia, and run this again.`);
  });

  it('is told nothing once it holds the top-ups and what it keeps', () => {
    expect(funderShort(FUNDER, 'Sepolia', 11n, 10n, 1n)).toBeUndefined();
    expect(funderShort(FUNDER, 'Sepolia', 10n, 10n, 1n)).toBeDefined();
  });
});
