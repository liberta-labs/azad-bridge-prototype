// End-to-end check of stage 2, build order step 4: circuits clear through the circuit check, an
// epoch draws a request's operators and hands out their circuits, the committee signs over the
// circuits' hashes, the deposit mints, and the portal and the withdrawal desk settle a payout and a
// failed claim. Then the same with the private token, Aztec's inbox and outbox mocked: the deposit mints
// zBTC, two burns are cancelled, a third becomes a private withdrawal that is served and paid, and the
// gate refuses a burn beyond what it sent to Aztec. Start the nodes first (npm run regtest:up) and build
// the contracts (make build in contracts/).
import { beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_SELECTION, makeConfig } from '../../src/config.ts';
import { connectAnvil } from '../../src/evm.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { runStage2Step4, STAGE2_STEP4_SETTINGS, type Stage2Step4Report } from '../../src/stage2Step4.ts';

describe('stage 2 step 4 on regtest and a local EVM chain', () => {
  const config = makeConfig({ selection: LOCAL_SELECTION });
  const lines: string[] = [];
  let report: Stage2Step4Report;

  beforeAll(async () => {
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    await connectAnvil(config.evm);
    try {
      report = await runStage2Step4(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
  }, 900_000);

  it('draws three different operators for the request', () => {
    expect(new Set(report.operators).size).toBe(STAGE2_STEP4_SETTINGS.operatorsPerRequest);
  });

  it('mints the deposit once the committee signed over its circuits and it confirmed', () => {
    expect(report.minted).toBe(STAGE2_STEP4_SETTINGS.depositUnitSats);
  });

  it("pays the challenger the share of the operator whose claim failed", () => {
    expect(report.challengerPaid).toBe(STAGE2_STEP4_SETTINGS.shareSats);
  });

  it('settles the deposit as spent by the matched payout, with every share free', () => {
    expect(report.depositStatus).toBe(2);
    expect(report.lockedAtEnd.every((locked) => locked === 0n)).toBe(true);
  });

  it('writes the run log', () => {
    expect(lines.some((line) => line.includes('minted'))).toBe(true);
  });
});

describe('stage 2 step 4 with the private token, Aztec mocked', () => {
  const config = makeConfig({ selection: LOCAL_SELECTION });
  const lines: string[] = [];
  let report: Stage2Step4Report;

  beforeAll(async () => {
    await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    await connectAnvil(config.evm);
    try {
      report = await runStage2Step4(config, (line) => lines.push(line), { privateToken: true });
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
  }, 900_000);

  it("sends the mint message for one unit under the request's claim hash", () => {
    expect(report.private?.mintMessageSent).toBe(true);
    expect(report.minted).toBe(STAGE2_STEP4_SETTINGS.depositUnitSats);
  });

  it('serves and pays a burn as a private withdrawal, without burning the public token', () => {
    expect(report.private?.paidWithoutBurningTheToken).toBe(true);
  });

  it('cancels two burns by their cancel keys and sends each unit back to Aztec', () => {
    expect(report.private?.refundsSent).toBe(2);
  });

  it("refuses a burn once the deposit's unit has left Aztec, and leaves its message in the outbox", () => {
    expect(report.private?.burnBeyondTotalRefused).toBe(true);
  });

  it('settles the deposit as it does for the public token', () => {
    expect(report.challengerPaid).toBe(STAGE2_STEP4_SETTINGS.shareSats);
    expect(report.depositStatus).toBe(2);
    expect(report.lockedAtEnd.every((locked) => locked === 0n)).toBe(true);
  });
});
