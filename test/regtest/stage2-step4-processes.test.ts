// End-to-end check of stage 2, build order step 4, with each party as its own process: the relay,
// each signer client, the helper, the STUB header relayer and each depositor run step 4's plan
// against the stage 2 contracts, on a real clock, after the first credit window. Start the nodes first (npm run regtest:up) and
// build the contracts (make build in contracts/).
import { zeroHash, type Hex } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { BatchSource } from '../../src/batchSource.ts';
import { bytesToHex } from '../../src/bytes.ts';
import { CeremonyClient } from '../../src/ceremonyClient.ts';
import { committeeOf } from '../../src/ceremonyParts.ts';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION } from '../../src/config.ts';
import { connectEvm, loadArtifact, type Evm } from '../../src/evm.ts';
import { FINAL_ITEM_SIZE } from '../../src/hints.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { assignedPlaces, readBatch } from '../../src/stage2Chain.ts';
import { STAGE2_STEP4_SETTINGS } from '../../src/stage2Step4.ts';
import { runStage2Step4Processes, STAGE2_PROCESS_OPERATORS, type Stage2ProcessesReport } from '../../src/stage2Step4Processes.ts';

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

describe('stage 2 step 4 with each party as its own process, on a real clock', () => {
  const config = makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: REAL_CLOCK_CEREMONY });
  const s = STAGE2_STEP4_SETTINGS;
  const lines: string[] = [];
  let report: Stage2ProcessesReport;
  let evm: Evm;
  let ceremony: CeremonyClient;

  beforeAll(async () => {
    try {
      await new BitcoinRpc(config.rpc).call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    try {
      report = await runStage2Step4Processes(config, (line) => lines.push(line));
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
    evm = await connectEvm({ url: config.evm.url, fromBlock: report.fromBlock });
    ceremony = await CeremonyClient.attach(evm, report.ceremony);
  }, 1_200_000);

  const epoch = (n: number) => report.epochs[n - 1]!;
  /** The first epoch after the credit window, which takes the first deposit. */
  const first = config.selection.creditWindow + 1;
  const read = (address: Hex, contract: string, functionName: string, args: unknown[]): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });

  it('runs every party as its own process', () => {
    expect(report.processes).toEqual(
      expect.arrayContaining(['relay', 'signer-0', 'signer-1', 'signer-2', 'helper', 'header-relayer', ...[0, 1, 2].map((i) => `depositor-${first + i}`)]),
    );
  });

  it('completes all four epochs', () => {
    expect(report.epochs.map((e) => e.epoch)).toEqual([first, first + 1, first + 2, first + 3]);
    expect(report.epochs.map((e) => e.completed)).toEqual([true, true, true, true]);
  });

  it('signs the first request off-chain, with nothing posted by the signers', () => {
    const first = epoch(1);
    expect(first.batch).toEqual([0]);
    expect(first.round).toBe(0);
    expect(first.removed).toEqual([]);
    expect(first.noncePosts).toBe(0);
    expect(first.partialPosts).toBe(0);
  });

  it('signs the second request in the on-chain round, with a standby seated for the silent seat', () => {
    const second = epoch(2);
    expect(second.batch).toEqual([1]);
    expect(second.round).toBe(1);
    expect(second.removed).toEqual([1]);
    expect(second.committee).toEqual([0, 2, 3, 4, 5]);
    expect(second.noncePosts).toBe(6);
    expect(second.partialPosts).toBe(5);
  });

  it('signs the third request off-chain, and has the contract check every signature when a seat keeps back its word', async () => {
    const third = epoch(3);
    expect(third.batch).toEqual([2]);
    expect(third.round).toBe(0);
    // Nobody was removed for a fault. As this epoch opened, the credit of the epoch before's silent seat was
    // cancelled, and where this draw had picked it too, its last place is nobody's and counts as removed.
    expect(third.removed.filter((rank) => rank < third.places)).toEqual([]);
    const items = await ceremony.finalItems(BigInt(third.epoch));
    expect(items).toHaveLength(FINAL_ITEM_SIZE * (await ceremony.protocol()).signaturesPerRequest);
    expect((await ceremony.signedBatch(BigInt(third.epoch))).root).toBe(zeroHash);
  });

  it("ends the first two epochs on their committee's word, whose records the helper finds right", async () => {
    for (const n of [1, 2]) {
      const { root, blobHash, count } = await ceremony.signedBatch(BigInt(epoch(n).epoch));
      expect(count).toBe(1);
      expect(root).not.toBe(zeroHash);
      expect(blobHash.slice(0, 4)).toBe('0x01');
    }
    expect(report.recordsChecked).toEqual([first, first + 1]);
    // The helper read each word's blob, and the signers the posts of the on-chain round, through a
    // beacon node's API.
    expect(report.beaconBlobReads).toBeGreaterThan(2);
  });

  it("ends the empty epoch on its miners' heartbeat signatures", async () => {
    const fourth = epoch(4);
    expect(fourth.heartbeat).toBe(true);
    expect(fourth.batch).toEqual([]);
    expect(fourth.round).toBe(0);
    // No key was aggregated and no signature of one checked.
    expect((await ceremony.signedBatch(BigInt(fourth.epoch))).outputKeyX).toBe(zeroHash);
  });

  it('mints one deposit unit through the stage 2 portal for each deposit', async () => {
    expect(report.deposits.map((d) => d.epoch)).toEqual([first, first + 1, first + 2]);
    for (const deposit of report.deposits) {
      expect(deposit.mintedSats).toBe(s.depositUnitSats);
      // 1: minted.
      expect(await read(report.portal, 'ChallengePortal', 'requestState', [BigInt(deposit.requestId)])).toBe(1);
    }
    // STUB: each stand-in operator also took its first bonds from the token's stand-in mint.
    expect(report.tokenSupply).toBe(3n * s.depositUnitSats + BigInt(STAGE2_PROCESS_OPERATORS) * s.firstBondsSats);
  });

  it("locks a bond share of each of a request's three operators until its deposit is settled", async () => {
    for (const deposit of report.deposits) {
      // Each batch holds one request, so it is kept under that request's ID.
      const batch = await readBatch(evm, report.addresses.challengeSet, BigInt(deposit.requestId));
      const operators = assignedPlaces(batch, 0, s.operatorsPerRequest).map((p) => p.operator);
      expect(new Set(operators).size).toBe(s.operatorsPerRequest);
    }
    let locked = 0n;
    for (let operator = 0n; operator < BigInt(STAGE2_PROCESS_OPERATORS); operator++) {
      locked += (await read(report.portal, 'ChallengePortal', 'lockedOf', [operator])) as bigint;
    }
    expect(locked).toBe(3n * BigInt(s.operatorsPerRequest) * s.shareSats);
  });

  it('gives an accusation of each message of a stage 2 request the context the transaction set works it out from', async () => {
    const at = BigInt(epoch(2).epoch);
    const state = await ceremony.stateOf(at);
    const ranked = committeeOf(await ceremony.selection.drawn(at), state.members);
    const source = new BatchSource(ceremony, config.network);
    const messages = await source.messages(at, state, ranked.committee);
    const { signaturesPerRequest } = await ceremony.protocol();
    expect(messages).toHaveLength(state.batchCount * signaturesPerRequest);
    const { outputKeyX } = await ceremony.signedBatch(at);
    const queued = await ceremony.requests();
    for (const [index, message] of messages.entries()) {
      const request = queued.find((r) => r.id === BigInt(state.batchStart + Math.floor(index / signaturesPerRequest)))!;
      const context = await source.accusationContext(state, ranked.committee, index);
      const args = [outputKeyX, request.id, request.claim, hex(request.data), hex(context), BigInt(index % signaturesPerRequest)];
      expect(await read(ceremony.transactions, 'ChallengeSet', 'message', args)).toBe(hex(message));
    }
  });
});
