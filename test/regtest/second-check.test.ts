// End-to-end check of an epoch whose whole committee lied (src/secondCheckRun.ts): the second check finds
// what is wrong, the portal stops it, and the deposits that are right mint. Start the nodes first (npm
// run regtest:up) and build the contracts (make build in contracts/).
import { beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_SELECTION, makeConfig } from '../../src/config.ts';
import { connectAnvil } from '../../src/evm.ts';
import { RequestState } from '../../src/portalClient.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { BAD_SIGNATURE, runSecondCheck, type SecondCheckReport } from '../../src/secondCheckRun.ts';
import { STAGE2_STEP4_SETTINGS } from '../../src/stage2Step4.ts';

describe('the second check of an epoch whose whole committee lied', () => {
  const config = makeConfig({ selection: LOCAL_SELECTION });
  const lines: string[] = [];
  let report: SecondCheckReport;

  beforeAll(async () => {
    await connectAnvil(config.evm);
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    try {
      report = await runSecondCheck(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
  }, 600_000);

  it('finds the record that mints to somebody else and the signature that does not hold, and no other', () => {
    expect(report.wrong).toEqual([{ id: report.requests[0] }, { id: report.requests[1], badSignature: BAD_SIGNATURE }]);
  });

  it('mints nothing on the false record, in the check window or after it', () => {
    expect(report.falseRecordWaits).toBe(true);
    expect(report.falseRecordRefused).toBe(true);
    expect(report.stolenSats).toBe(0n);
  });

  it('mints both deposits that are right to the address their requests name', () => {
    expect(report.mintedSats).toBe(2n * STAGE2_STEP4_SETTINGS.depositUnitSats);
    expect(report.states).toEqual([RequestState.Minted, RequestState.Refused, RequestState.Minted]);
  });

  it('lets no depositor pay for a request with a signature that does not hold', () => {
    expect(report.badSignatureFound).toBe(true);
  });
});
