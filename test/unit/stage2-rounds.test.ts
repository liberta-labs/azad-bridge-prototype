// The parts of stage 2's testnet run (src/stage2Rounds.ts) that need no chain: the rounds
// themselves, the coins each round pays out, and the answers the rounds make with a proof.
import { describe, expect, it } from 'vitest';
import {
  coinSizes,
  coinsLacking,
  coinsWanted,
  FAILING,
  keptPositions,
  LATE_ROUND,
  PRIVATE_ROUND,
  PROVEN_ROUND,
  SHORT_ROUND,
  ROUNDS,
  ROUNDS_OPERATORS,
  roundsOf,
  shapeOf,
} from '../../src/stage2Rounds.ts';
import { STAGE2_STEP6_SETTINGS } from '../../src/stage2Step6.ts';

describe('the rounds', () => {
  it('draws three operators for every round, never one whose commit fails', () => {
    for (const round of ROUNDS) {
      expect(new Set(round.operators).size).toBe(3);
      for (const op of Object.values(FAILING)) expect(round.operators).not.toContain(op);
    }
  });

  it('draws each operator for no more requests than its commit keeps circuits', () => {
    const drawn = new Map<number, number>();
    for (const round of ROUNDS) for (const op of round.operators) drawn.set(op, (drawn.get(op) ?? 0) + round.cases.length);
    for (const [op, requests] of drawn) {
      expect(requests).toBeLessThanOrEqual(Math.floor(ROUNDS_OPERATORS[op]!.copies / Number(STAGE2_STEP6_SETTINGS.copiesPerKept)));
    }
  });

  it("gives coins and answers to the round's own operators, about the round's own deposits", () => {
    for (const round of ROUNDS) {
      for (const op of Object.keys(round.coins.operators)) expect(round.operators).toContain(Number(op));
      for (const p of round.proofs) {
        expect(round.operators).toContain(p.operator);
        expect(round.cases).toContain(p.case);
      }
    }
  });

  it('serves every deposit case and asks for every withdrawal once', () => {
    expect(ROUNDS.flatMap((r) => r.cases).sort()).toEqual(['alarm', 'grace', 'honest', 'late', 'lostSeed', 'rematch']);
    expect(ROUNDS.flatMap((r) => r.withdrawals).sort()).toEqual(['A', 'B', 'C', 'D']);
  });

  it('runs the late case on its own after the others when the proof rounds are set aside', () => {
    expect(roundsOf(true)).toBe(ROUNDS);
    const rounds = roundsOf(false);
    expect(rounds.slice(0, ROUNDS.length)).toEqual(ROUNDS);
    expect(rounds.slice(ROUNDS.length)).toEqual([LATE_ROUND]);
    expect(LATE_ROUND.cases).toEqual(['late']);
    expect(LATE_ROUND.proofs).toEqual([]);
    for (const op of Object.keys(LATE_ROUND.coins.operators)) expect(LATE_ROUND.operators).toContain(Number(op));
    for (const op of Object.values(FAILING)) expect(LATE_ROUND.operators).not.toContain(op);
  });

  it('runs the private round last, and only in a run with an Aztec side', () => {
    expect(roundsOf(true, false)).toBe(ROUNDS);
    expect(roundsOf(true, true)).toEqual([...ROUNDS, PRIVATE_ROUND]);
    expect(roundsOf(false, true)).toEqual([...ROUNDS, LATE_ROUND, PRIVATE_ROUND]);
    expect(PRIVATE_ROUND.cases).toEqual(['private']);
    expect(PRIVATE_ROUND.proofs).toEqual([]);
    for (const op of Object.keys(PRIVATE_ROUND.coins.operators)) expect(PRIVATE_ROUND.operators).toContain(Number(op));
    for (const op of Object.values(FAILING)) expect(PRIVATE_ROUND.operators).not.toContain(op);
  });

  it("answers with one proof: operator 0's own in the honest round, and the same proof through other circuits", () => {
    const answers = ROUNDS.flatMap((round) => round.proofs.map((p) => [round.name, p.operator, p.answer]));
    expect(answers).toEqual([
      ['honest', 0, 'own-proof'],
      ['honest', 1, 'other-proof'],
      ['alarm-late', 3, 'other-proof'],
    ]);
    // The honest claim, whose proof the others reveal, comes before every answer that reveals it.
    expect(ROUNDS[0]!.name).toBe('honest');
    // The proven round is the honest claim alone: its one answer is operator 0's own, and it lists none to make ahead.
    expect(PROVEN_ROUND.cases).toEqual(['honest']);
    expect(PROVEN_ROUND.proofs).toEqual([]);
    expect(PROVEN_ROUND.coins.operators[0]).toEqual(ROUNDS[0]!.coins.operators[0]);
    expect(shapeOf(true, false, false, false, true).rounds).toEqual([PROVEN_ROUND]);
  });

  it('makes the private round alone with its three operators, each keeping a circuit for its one request', () => {
    const shape = shapeOf(true, true, true);
    expect(shape.rounds).toEqual([PRIVATE_ROUND]);
    expect([...shape.operators.keys()].sort()).toEqual([...PRIVATE_ROUND.operators].sort());
    for (const o of shape.operators.values()) {
      expect(o.fault).toBeUndefined();
      expect(Math.floor(o.copies / Number(STAGE2_STEP6_SETTINGS.copiesPerKept))).toBe(PRIVATE_ROUND.cases.length);
    }
    expect(shape.clearing).toEqual(PRIVATE_ROUND.operators);
    expect(shape.failing).toEqual({});
    // A full run keeps every operator and every round.
    expect(shapeOf(true, true, false).rounds).toEqual(roundsOf(true, true));
    expect(shapeOf(true, true, false).operators.size).toBe(ROUNDS_OPERATORS.length);
  });

  it('makes the short round alone with its three operators, no fault, no proof and nothing for the challenger to send', () => {
    const shape = shapeOf(false, true, false, false, false, false, true);
    expect(shape.rounds).toEqual([SHORT_ROUND]);
    expect([...shape.operators.keys()].sort()).toEqual([...SHORT_ROUND.operators].sort());
    for (const o of shape.operators.values()) {
      expect(o.fault).toBeUndefined();
      expect(Math.floor(o.copies / Number(STAGE2_STEP6_SETTINGS.copiesPerKept))).toBe(SHORT_ROUND.cases.length);
    }
    expect(shape.clearing).toEqual([...SHORT_ROUND.operators].sort());
    expect(shape.failing).toEqual({});
    expect(SHORT_ROUND.proofs).toEqual([]);
    expect(SHORT_ROUND.coins.challenger).toBe(0);
    for (const proofRounds of [true, false]) expect(roundsOf(proofRounds, true)).not.toContain(SHORT_ROUND);
  });

  it('leaves the operator whose bad copy the checker catches out of a full run, and that fault alone', () => {
    for (const proofRounds of [true, false]) {
      const full = shapeOf(proofRounds, true, false);
      const shape = shapeOf(proofRounds, true, false, false, false, true);
      expect(shape.rounds).toEqual(full.rounds);
      expect([...shape.operators.keys()]).toEqual([...full.operators.keys()].filter((op) => op !== FAILING.caught));
      for (const [op, o] of shape.operators) expect(o).toEqual(full.operators.get(op));
      expect(shape.clearing).toEqual(full.clearing);
      const { caught, ...rest } = FAILING;
      expect(shape.failing).toEqual(rest);
      for (const round of shape.rounds) expect(round.operators).not.toContain(caught);
    }
    // The other shapes take no notice of it.
    expect(shapeOf(true, true, true, false, false, true)).toEqual(shapeOf(true, true, true));
    expect(shapeOf(true, false, false, true, false, true)).toEqual(shapeOf(true, false, false, true));
  });

  it('keeps a circuit for each request of a run with the private round, with or without the proof rounds', () => {
    for (const proofRounds of [true, false]) {
      const drawn = new Map<number, number>();
      for (const [r, round] of roundsOf(proofRounds, true).entries()) {
        if (!proofRounds && r > 0 && round.proofs.length > 0) continue;
        for (const op of round.operators) drawn.set(op, (drawn.get(op) ?? 0) + round.cases.length);
      }
      for (const [op, requests] of drawn) {
        expect(requests).toBeLessThanOrEqual(Math.floor(ROUNDS_OPERATORS[op]!.copies / Number(STAGE2_STEP6_SETTINGS.copiesPerKept)));
      }
    }
  });

  it('keeps a circuit for each request of a run without proof rounds, the first round drawn before it was set aside included', () => {
    const drawn = new Map<number, number>();
    for (const [r, round] of roundsOf(false).entries()) {
      if (r > 0 && round.proofs.length > 0) continue;
      for (const op of round.operators) drawn.set(op, (drawn.get(op) ?? 0) + round.cases.length);
    }
    for (const [op, requests] of drawn) {
      expect(requests).toBeLessThanOrEqual(Math.floor(ROUNDS_OPERATORS[op]!.copies / Number(STAGE2_STEP6_SETTINGS.copiesPerKept)));
    }
  });
});

describe('the coins a round pays out', () => {
  const sizes = coinSizes(5_000_000n, 15_000n, 2);

  it('makes a payment coin of one deposit unit, so a payout that repaid an operator covers its next payment', () => {
    expect(sizes.payment).toBe(5_000_000n);
  });

  it('makes a coin for the fee of a proof transaction larger than that fee at the fee rate', () => {
    // A proof transaction is under 48,000 vbytes, and the operator keeps 2,000 sats over its fee.
    expect(sizes.proofFee).toBeGreaterThan(48_000n * 2n + 2_000n);
    expect(coinSizes(5_000_000n, 15_000n, 4).proofFee).toBeGreaterThan(48_000n * 4n + 2_000n);
  });

  it("makes the challenger's coins larger than a challenge's burn", () => {
    expect(sizes.challenger).toBeGreaterThan(15_000n);
  });

  it('lists the coins of a party largest first', () => {
    expect(coinsWanted({ payments: 1, proofFees: 1, fees: 2 }, sizes)).toEqual([sizes.payment, sizes.proofFee, sizes.fee, sizes.fee]);
    expect(coinsWanted({}, sizes)).toEqual([]);
  });

  it('pays out only the coins a party lacks, each wanted coin taking the smallest held coin that covers it', () => {
    // A payout of the deposit unit and its connector covers a payment.
    expect(coinsLacking([5_000_330n], [5_000_000n, 10_000n, 10_000n])).toEqual([10_000n, 10_000n]);
    // The large coin is kept for the payment, and the small one covers a fee.
    expect(coinsLacking([12_000n, 5_000_330n], [5_000_000n, 10_000n, 10_000n])).toEqual([10_000n]);
    expect(coinsLacking([4_999_999n], [5_000_000n])).toEqual([5_000_000n]);
    expect(coinsLacking([], [10_000n])).toEqual([10_000n]);
    expect(coinsLacking([10_000n, 10_000n], [])).toEqual([]);
  });
});

describe('the circuits whose proofs the answers take', () => {
  it('reads the kept positions of a two-word bitmap, ascending', () => {
    expect(keptPositions([0b1010n, 0n])).toEqual([1, 3]);
    expect(keptPositions([1n << 255n, 1n])).toEqual([255, 256]);
    expect(keptPositions([0n, 0n])).toEqual([]);
  });

});

describe('the proof rounds alone, as step 7f runs them on testnet4', () => {
  const shape = shapeOf(true, false, false, true);

  it('takes the honest and alarm-late rounds, with their four operators and no failing commit', () => {
    expect(shape.rounds.map((r) => r.name)).toEqual(['honest', 'alarm-late']);
    expect(shape.clearing).toEqual([0, 1, 3, 4]);
    expect(shape.failing).toEqual({});
  });

  it('gives each operator the copies for one kept circuit per request the rounds draw it for, and keeps its fault', () => {
    const copies = Object.fromEntries([...shape.operators].map(([op, o]) => [op, o.copies]));
    expect(copies).toEqual({ 0: 9, 1: 9, 3: 6, 4: 3 });
    expect(shape.operators.get(3)).toMatchObject({ fault: 'bad-copies', unchecked: true });
    for (const [, o] of shape.operators) expect(o.copies % Number(STAGE2_STEP6_SETTINGS.copiesPerKept)).toBe(0);
  });
});
