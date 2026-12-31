// End-to-end check of build step 3: the ceremony contract runs the first credit window, then twelve
// scripted epochs on the local EVM chain, each signed by a committee drawn from credit, and every
// deposit it signs for is made and spent on Bitcoin regtest.
// Start the nodes first (npm run regtest:up) and build the contracts (make build in contracts/).
import { beforeAll, describe, expect, it } from 'vitest';
import { makeConfig } from '../../src/config.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { connectAnvil } from '../../src/evm.ts';
import { runStep3, STEP3_PLAN, STEP3_SELECTION, type Step3Report } from '../../src/step3.ts';

describe('step 3 on regtest and a local EVM chain', () => {
  const config = makeConfig({ selection: STEP3_SELECTION });
  const lines: string[] = [];
  let report: Step3Report;

  beforeAll(async () => {
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    await connectAnvil(config.evm);
    try {
      report = await runStep3(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
  }, 1_200_000);

  const epoch = (n: number) => report.epochs[n - 1]!;
  const seatReward = config.ceremony.seatReward;
  const poolReward = config.ceremony.poolReward;
  const standbyReward = config.ceremony.standbyReward;

  it('takes no deposits in the first credit window: no draw in epoch 1, then heartbeats by drawn committees', () => {
    expect(report.leading.map((e) => e.epoch)).toEqual(Array.from({ length: config.selection.creditWindow }, (_, i) => i + 1));
    expect(report.leading[0]!.outcome.completed).toBe(false);
    expect(report.leading[0]!.outcome.committee).toEqual([]);
    for (const leading of report.leading.slice(1)) {
      expect(leading.outcome.completed).toBe(true);
      expect(leading.outcome.heartbeat).toBe(true);
    }
    expect(epoch(1).epoch).toBe(config.selection.creditWindow + 1);
  });

  it('runs every scripted epoch', () => {
    expect(report.epochs).toHaveLength(STEP3_PLAN.length);
    expect(report.epochs.map((e) => e.outcome.completed)).toEqual([true, true, true, true, false, true, true, false, true, true, true, true]);
  });

  it('falls back to the on-chain round, replaces a missing signer, and catches a bad signature', () => {
    const { outcome, batch } = epoch(1);
    expect(batch).toEqual([0]);
    expect(outcome.signedOffchain).toBe(false);
    expect(outcome.heartbeat).toBe(false);
    // Rank 3 posted no nonce and rank 0 posted a bad partial signature. The pool's two standbys
    // stepped in, and the repeated phase called the next two standbys in rank order.
    expect(outcome.accused.map(({ rank, fault }) => ({ rank, fault }))).toEqual([{ rank: 0, fault: 'invalid partial signature' }]);
    expect(outcome.removed).toEqual([0, 3]);
    expect(outcome.committee).toEqual([1, 2, 4, 5, 6]);
    expect(outcome.round).toBe(2);
    expect(outcome.called).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(outcome.gas.accusation).toHaveLength(1);
    // Five members are paid as seats, and the three other standbys, two called and one never
    // called, as standbys. The two removed signers get nothing.
    expect(epoch(1).rewardsPaid).toBe(5n * seatReward + 3n * standbyReward);
  });

  it('signs a heartbeat off-chain when the batch is empty', () => {
    const { outcome, batch } = epoch(2);
    expect(batch).toEqual([]);
    expect(outcome.heartbeat).toBe(true);
    expect(outcome.signedOffchain).toBe(true);
    expect(outcome.round).toBe(0);
    expect(outcome.gas.noncePost).toHaveLength(0);
    expect(outcome.gas.partialPost).toHaveLength(0);
    // Standbys are paid in an epoch signed off-chain, although they posted nothing: the ready
    // pool's places at the pool's grade, and the places after them at the standbys'.
    const pool = BigInt(config.ceremony.readyPool);
    expect(epoch(2).rewardsPaid).toBe(5n * seatReward + pool * poolReward + (BigInt(config.standbys) - pool) * standbyReward);
  });

  it('completes a clean epoch with off-chain signing alone', () => {
    const { outcome, batch } = epoch(3);
    expect(batch).toEqual([1]);
    expect(outcome.signedOffchain).toBe(true);
    expect(outcome.committee).toEqual([0, 1, 2, 3, 4]);
    expect(outcome.gas.noncePost).toHaveLength(0);
    // One transaction completes it: the key is aggregated in the post of the final signatures.
    expect(outcome.gas.aggregateKey).toHaveLength(0);
    expect(outcome.gas.submitFinal).toHaveLength(1);
  });

  it('removes a standby for an invalid nonce and replaces a late signer', () => {
    const { outcome } = epoch(4);
    expect(outcome.signedOffchain).toBe(false);
    expect(outcome.accused.map(({ rank, fault }) => ({ rank, fault }))).toEqual([{ rank: 6, fault: 'invalid nonce' }]);
    expect(outcome.refusedLate).toEqual([4]);
    expect(outcome.removed).toEqual([4, 6]);
    expect(outcome.committee).toEqual([0, 1, 2, 3, 5]);
    expect(outcome.round).toBe(2);
  });

  it('fails an epoch whose finish window runs out, and signs its batch in the next epoch', () => {
    expect(epoch(5).batch).toEqual([3]);
    expect(epoch(5).outcome.completed).toBe(false);
    // Nobody is removed: the contract cannot tell whose fault it was.
    expect(epoch(5).outcome.removed).toEqual([]);
    expect(epoch(5).rewardsPaid).toBe(0n);
    // Only the seats and the ready pool were asked for nonces.
    expect(epoch(5).outcome.gas.noncePost).toHaveLength(config.seats + config.ceremony.readyPool);
    expect(epoch(6).batch).toEqual([3]);
    expect(epoch(6).outcome.signedOffchain).toBe(true);
  });

  it('keeps every other member, and starts the next round at once, when a bad nonce is only accused in the finish window', () => {
    const { outcome } = epoch(7);
    // Rank 2's nonce spoiled one message. The other members posted on time, with a blank for it, so
    // the finish window opened. The run throws if an accusation that holds does not end it.
    expect(outcome.accused.map(({ rank, fault, when }) => ({ rank, fault, when }))).toEqual([{ rank: 2, fault: 'invalid nonce', when: 'finish window' }]);
    expect(outcome.removed).toEqual([2]);
    expect(outcome.committee).toEqual([0, 1, 3, 4, 5]);
    expect(outcome.round).toBe(2);
    expect(outcome.completed).toBe(true);
  });

  it('fails the epoch when its finish window runs out on a bad partial signature, and still takes the proof after', () => {
    const { outcome } = epoch(8);
    expect(outcome.completed).toBe(false);
    // Every member posted, so nobody missed a deadline, and nobody accused anyone in time.
    expect(outcome.accused).toEqual([]);
    expect(outcome.removed).toEqual([]);
    // The helper found rank 2's bad post once the next epoch had opened, and the contract took the proof.
    expect(epoch(8).removedLate).toEqual([2]);
    expect(outcome.round).toBe(1);
    expect(outcome.gas.partialPost).toHaveLength(config.seats);
    expect(epoch(8).rewardsPaid).toBe(0n);
  });

  it('calls the standbys outside the pool in a second nonce phase when more seats miss their nonces than the pool holds', () => {
    const { outcome, batch } = epoch(9);
    expect(batch).toEqual([5]);
    expect(outcome.completed).toBe(true);
    expect(outcome.removed).toEqual([1, 2, 3]);
    // The pool's standbys filled two seats in the first phase. One more was missing, so the second
    // phase called it and the pool's size more: all three standbys left.
    expect(outcome.round).toBe(1);
    expect(outcome.committee).toEqual([0, 4, 5, 6, 7]);
    expect(outcome.called).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Four posts in the first phase, from the seats left and the pool, and three in the second.
    expect(outcome.gas.noncePost).toHaveLength(7);
    expect(epoch(9).rewardsPaid).toBe(5n * seatReward + 2n * standbyReward);
  });

  it('calls the standbys outside the pool in rank order to refill it, and pays the one never called', () => {
    const { outcome } = epoch(10);
    expect(outcome.completed).toBe(true);
    expect(outcome.removed).toEqual([2, 4]);
    // The pool's standbys took both seats, and the repeated phase called two standbys to fill the
    // pool again: ranks 7 and 8, the best ranks not called yet.
    expect(outcome.committee).toEqual([0, 1, 3, 5, 6]);
    expect(outcome.round).toBe(2);
    expect(outcome.called).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // The seats and the pool post in round 1, then the three members left and the two called.
    expect(outcome.gas.noncePost).toHaveLength(config.seats + config.ceremony.readyPool + 5);
    // Five members as seats, and ranks 7 and 8, which posted, and rank 9, never called, as
    // standbys.
    expect(epoch(10).rewardsPaid).toBe(5n * seatReward + 3n * standbyReward);
  });

  it('completes without the ready pool when every seat posts, and pays the standbys never called', () => {
    const { outcome } = epoch(11);
    expect(outcome.completed).toBe(true);
    expect(outcome.round).toBe(1);
    expect(outcome.committee).toEqual([0, 1, 2, 3, 4]);
    // The pool was asked and stayed silent, so it is out and unpaid.
    expect(outcome.removed).toEqual([5, 6]);
    expect(outcome.called).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(outcome.gas.noncePost).toHaveLength(config.seats);
    // The seats, and ranks 7 to 9, never called, as standbys.
    expect(epoch(11).rewardsPaid).toBe(5n * seatReward + 3n * standbyReward);
  });

  it('seats the next standby when one called past the pool posts no nonces, and pays the silent one nothing', () => {
    const { outcome } = epoch(12);
    expect(outcome.completed).toBe(true);
    expect(outcome.round).toBe(1);
    // Three seats missed their nonces. The second phase called ranks 7 to 9 in rank order, and
    // rank 7 posted none, so rank 8 took the last seat.
    expect(outcome.removed).toEqual([1, 2, 3, 7]);
    expect(outcome.committee).toEqual([0, 4, 5, 6, 8]);
    expect(outcome.called).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Four posts in the first phase, from the seats left and the pool, and two in the second.
    expect(outcome.gas.noncePost).toHaveLength(6);
    // Five members as seats, and rank 9, which posted and was not needed, as a standby.
    expect(epoch(12).rewardsPaid).toBe(5n * seatReward + standbyReward);
  });

  it('cancels the credit of every signer a fault removed, the one proven after its epoch failed among them', () => {
    for (const e of report.epochs.slice(0, -1)) expect(e.cancelled).toEqual(e.outcome.removed);
    expect(epoch(8).cancelled).toEqual([]);
    expect(epoch(8).cancelledLate).toEqual([2]);
  });

  it('makes and spends every deposit on Bitcoin, each against the committee that signed for it', () => {
    expect(report.deposits.map((d) => [d.requestId, d.epoch])).toEqual([
      [0, epoch(1).epoch],
      [1, epoch(3).epoch],
      [2, epoch(4).epoch],
      [3, epoch(6).epoch],
      [4, epoch(7).epoch],
      [5, epoch(9).epoch],
    ]);
    for (const deposit of report.deposits) {
      expect(deposit.depositAddress.startsWith('bcrt1p')).toBe(true);
      expect(deposit.operatorReceivedSats).toBe(config.depositUnitSats + config.ticketSats);
    }
  });

  it('mints one deposit unit of the test token for each deposit, once it has confirmed', () => {
    for (const deposit of report.deposits) {
      expect(deposit.mintedSats).toBe(config.depositUnitSats);
    }
    expect(report.tokenSupply).toBe(BigInt(report.deposits.length) * config.depositUnitSats);
    // Each committee has its own key, so each deposit has its own address.
    expect(new Set(report.deposits.map((d) => d.depositAddress)).size).toBe(report.deposits.length);
  });

  it('pays nothing for the transactions that moved epochs forward', () => {
    expect(report.callerRewards).toBe(0n);
  });
});
