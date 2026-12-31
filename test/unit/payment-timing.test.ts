import { describe, expect, it } from 'vitest';
import { canStillBeMined, needsShowing, SPARE_BLOCKS } from '../../src/paymentTiming.ts';

/** A moment long after every reservation's earliest end by the clock, so only blocks count. */
const LATER = 1_000_000_000n;

describe("when an operator can still rely on a payment", () => {
  it('has every call it needs reach the desk in time, each up to SPARE_BLOCKS late, for any payment it still relied on', () => {
    for (const confirmations of [1n, 2n, 6n, 10n]) {
      for (const endHeight of [5n, 18n, 30n]) {
        // Whether the reservation's one showing is used already, by the operator or by anyone else.
        for (const paymentShown of [false, true]) {
          const reservation = { endHeight, minTime: 0n, paymentShown };
          for (let tip = 0n; canStillBeMined(reservation, tip, LATER, confirmations); tip++) {
            const minedAt = tip + 1n;
            const deepAt = minedAt + confirmations - 1n;
            let end = endHeight;
            if (needsShowing(reservation, minedAt, minedAt, confirmations)) {
              for (let late = 0n; late <= SPARE_BLOCKS; late++) expect(minedAt + late).toBeLessThanOrEqual(endHeight);
              // The desk counts the blocks it gives from the end, or from a tip past it (WithdrawalDesk.showPayment).
              end = endHeight + confirmations;
            }
            for (let late = 0n; late <= SPARE_BLOCKS; late++) expect(deepAt + late).toBeLessThanOrEqual(end);
          }
        }
      }
    }
  });

  it('gives a payment up only when showing it SPARE_BLOCKS late would come after the reservation', () => {
    const reservation = { endHeight: 18n, minTime: 0n, paymentShown: false };
    const last = [...Array(30).keys()].map(BigInt).filter((tip) => canStillBeMined(reservation, tip, LATER, 6n)).at(-1)!;
    expect(last + 1n + SPARE_BLOCKS).toBe(reservation.endHeight);
  });

  it('gives it up sooner once the showing is used: then it must have its confirmations with SPARE_BLOCKS left', () => {
    const reservation = { endHeight: 24n, minTime: 0n, paymentShown: true };
    const last = [...Array(30).keys()].map(BigInt).filter((tip) => canStillBeMined(reservation, tip, LATER, 6n)).at(-1)!;
    expect(last + 6n + SPARE_BLOCKS).toBe(reservation.endHeight);
  });

  it('gives the figures of the public settings: a deadline of 12 blocks, 6 of grace and 6 confirmations', () => {
    const reservation = { endHeight: 1_018n, minTime: 0n, paymentShown: false };
    // Relied on until block 16, and taken back once block 15 has gone by without it and the next.
    expect(canStillBeMined(reservation, 1_015n, LATER, 6n)).toBe(true);
    expect(canStillBeMined(reservation, 1_016n, LATER, 6n)).toBe(false);
    // Mined by block 11, it is proven without being shown.
    expect(needsShowing(reservation, 1_011n, 1_011n, 6n)).toBe(false);
    expect(needsShowing(reservation, 1_012n, 1_012n, 6n)).toBe(true);
  });

  it('shows a payment once, and none that has its confirmations', () => {
    const reservation = { endHeight: 18n, minTime: 0n, paymentShown: false };
    expect(needsShowing(reservation, 17n, 17n, 6n)).toBe(true);
    expect(needsShowing({ ...reservation, endHeight: 24n, paymentShown: true }, 17n, 17n, 6n)).toBe(false);
    expect(needsShowing(reservation, 13n, 17n, 6n)).toBe(true);
    expect(needsShowing(reservation, 13n, 18n, 6n)).toBe(false);
  });

  it('goes by the clock where blocks came so fast that only the clock still keeps the reservation', () => {
    const reservation = { endHeight: 18n, minTime: 3_600n, paymentShown: false };
    expect(canStillBeMined(reservation, 40n, 3_600n - (1n + SPARE_BLOCKS) * 600n, 6n)).toBe(true);
    expect(canStillBeMined(reservation, 40n, 3_601n - (1n + SPARE_BLOCKS) * 600n, 6n)).toBe(false);
  });
});
