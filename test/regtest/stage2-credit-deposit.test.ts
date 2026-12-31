// Stage 2 with its committees drawn from credit and its operators drawn from operator credit, with
// each party as its own process, on a real clock (src/stage2CreditRun.ts): epoch 1 has no draw,
// epoch 2 signs the first window's heartbeat, and in epoch 3 one deposit is signed off-chain, sent
// on regtest and minted. AZAD_OPERATORS_PER_REQUEST sets how many operators each request draws: 3
// by default, the deploy setting, or 5 (SPEC.md section 12, stage 2 build order step 7l). Start the
// nodes first (npm run regtest:up) and build the contracts (make build in contracts/). The figures
// the run measured are written to azad-stage2-credit-<operators>.json in the system's temp folder.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { decodeEventLog, type Address, type Hex } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { bytesToHex } from '../../src/bytes.ts';
import { CeremonyClient } from '../../src/ceremonyClient.ts';
import { SIGNATURES_PER_OPERATOR, ticketOutput, ticketSats } from '../../src/challengeSet.ts';
import { makeConfig, REAL_CLOCK_CEREMONY, REAL_CLOCK_SELECTION, stubOperatorSecret } from '../../src/config.ts';
import { connectEvm, loadArtifact, type Evm } from '../../src/evm.ts';
import { BitcoinRpc } from '../../src/rpc.ts';
import { assignedPlaces, readBatch } from '../../src/stage2Chain.ts';
import { runStage2Credit, stage2CreditSettings, STAGE2_CREDIT_OPERATORS, type Stage2CreditReport } from '../../src/stage2CreditRun.ts';

const OPERATORS_PER_REQUEST = Number(process.env.AZAD_OPERATORS_PER_REQUEST ?? 3);
/**
 * The most requests a batch holds: the 900 messages of a full batch, 100 requests at three operators and
 * 60 at five. The ceremony contract is deployed only where a full batch's final signatures fit one
 * transaction.
 */
const BATCH_CAP = Math.floor(900 / (SIGNATURES_PER_OPERATOR * OPERATORS_PER_REQUEST));
const FIGURES_FILE = join(tmpdir(), `azad-stage2-credit-${OPERATORS_PER_REQUEST}.json`);
/** The epoch whose committee signs the deposit: the first after the credit window. */
const DEPOSIT_EPOCH = 3n;

type RawTx = { txid: string; size: number; vsize: number; weight: number; vout: { value: number; scriptPubKey: { hex: string } }[] };

describe(`stage 2 drawn from credit: one deposit with ${OPERATORS_PER_REQUEST} operators, with each party as its own process`, () => {
  const config = makeConfig({ selection: REAL_CLOCK_SELECTION, ceremony: { ...REAL_CLOCK_CEREMONY, batchCap: BATCH_CAP } });
  const s = stage2CreditSettings(OPERATORS_PER_REQUEST);
  const rpc = new BitcoinRpc(config.rpc);
  const lines: string[] = [];
  const figures: Record<string, unknown> = { operatorsPerRequest: OPERATORS_PER_REQUEST };
  let report: Stage2CreditReport;
  let evm: Evm;

  beforeAll(async () => {
    try {
      await rpc.call('getblockchaininfo');
    } catch (err) {
      throw new Error(`Regtest node is not reachable; run "npm run regtest:up" first. (${(err as Error).message})`);
    }
    try {
      report = await runStage2Credit(config, (line) => lines.push(line), OPERATORS_PER_REQUEST);
    } catch (err) {
      throw new Error(`${(err as Error).stack}\n--- log ---\n${lines.join('\n')}`);
    }
    evm = await connectEvm({ url: config.evm.url, fromBlock: report.fromBlock });
  }, 1_500_000);

  const read = (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
  /** The transactions that emitted `name` from `address`, each with the event's arguments, in the order they were mined. */
  const eventsOf = async (address: Address, contract: string, name: string): Promise<{ hash: Hex; args: Record<string, unknown> }[]> => {
    const abi = loadArtifact(contract).abi;
    return (await evm.logs(address)).flatMap((log) => {
      try {
        const event = decodeEventLog({ abi, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
        return event.eventName === name ? [{ hash: log.transactionHash!, args: event.args }] : [];
      } catch {
        return [];
      }
    });
  };
  const gasOf = async (hash: Hex): Promise<bigint> => (await evm.publicClient.getTransactionReceipt({ hash })).gasUsed;
  const deposit = () => report.deposits[0]!;
  /** The request's operators, by their position in the transaction set. */
  const drawnOperators = async (): Promise<number[]> => {
    const batch = await readBatch(evm, report.addresses.challengeSet, BigInt(deposit().requestId));
    return assignedPlaces(batch, 0, OPERATORS_PER_REQUEST).map((p) => p.operator);
  };

  it('runs every party as its own process', () => {
    expect(report.processes).toEqual(expect.arrayContaining(['relay', 'signer-0', 'signer-1', 'signer-2', 'helper', 'header-relayer', 'depositor-3']));
  });

  it("fails epoch 1 as it opens, signs the first window's heartbeat in epoch 2, and the deposit off-chain in epoch 3", () => {
    expect(report.epochs.map((e) => e.status)).toEqual(['failed', 'complete', 'complete']);
    expect(report.epochs[1]!.heartbeat).toBe(true);
    const third = report.epochs[2]!;
    expect(third.batch).toEqual([deposit().requestId]);
    expect(third.round).toBe(0);
    expect(deposit().epoch).toBe(Number(DEPOSIT_EPOCH));
  });

  it("draws the deposit epoch's committee from credit, as the depositor's tool rebuilds it", () => {
    expect(report.drawsVerified).toEqual(expect.arrayContaining([2, Number(DEPOSIT_EPOCH)]));
  });

  it("draws the request's operators from the operator credit of the window, whose owners claimed nothing", async () => {
    const operators = await drawnOperators();
    expect(new Set(operators).size).toBe(OPERATORS_PER_REQUEST);
    const selection = (await CeremonyClient.attach(evm, report.addresses.ceremony)).selection;
    const window = BigInt(await selection.creditWindow());
    const mined = (await eventsOf(report.addresses.selection, 'Selection', 'OperatorRanked')).filter(
      (e) => (e.args.epoch as bigint) >= DEPOSIT_EPOCH - window && (e.args.epoch as bigint) < DEPOSIT_EPOCH,
    );
    const miners = new Set(mined.map((e) => String(e.args.miner).toLowerCase()));
    // Every stand-in operator shared the places of the window's lists.
    expect(miners.size).toBe(STAGE2_CREDIT_OPERATORS);
    for (const position of operators) expect(miners).toContain(report.operators[position]!.toLowerCase());
    figures.drawnOperators = operators;
  });

  it("sends a deposit that pays each of the request's operators its ticket", async () => {
    const tx = await rpc.call<RawTx>('getrawtransaction', [deposit().depositTxid, true]);
    const operators = await drawnOperators();
    const scripts = operators.map((position) => bytesToHex(ticketOutput(pubSchnorr(stubOperatorSecret(position))).script));
    const tickets = tx.vout.filter((o) => scripts.includes(o.scriptPubKey.hex));
    expect(tickets).toHaveLength(OPERATORS_PER_REQUEST);
    const each = ticketSats({ coinSats: s.coinSats });
    for (const t of tickets) expect(BigInt(Math.round(t.value * 1e8))).toBe(each);
    figures.depositTx = {
      txid: tx.txid,
      size: tx.size,
      vsize: tx.vsize,
      weight: tx.weight,
      outputs: tx.vout.length,
      ticketEachSats: each.toString(),
      ticketsSats: (each * BigInt(tickets.length)).toString(),
    };
  });

  it('mints the deposit unit through the stage 2 portal', async () => {
    expect(deposit().mintedSats).toBe(s.depositUnitSats);
    // 1: minted.
    expect(await read(report.portal, 'ChallengePortal', 'requestState', [BigInt(deposit().requestId)])).toBe(1);
    const minted = await eventsOf(report.portal, 'ChallengePortal', 'Minted');
    expect(minted).toHaveLength(1);
    figures.mintGas = (await gasOf(minted[0]!.hash)).toString();
  });

  it("measures the deposit epoch's opening and the call that ended it on its committee's word, and writes the figures", async () => {
    const openings = await eventsOf(report.ceremony, 'Ceremony', 'EpochOpened');
    const opening = openings.find((e) => e.args.epoch === DEPOSIT_EPOCH);
    const ended = (await eventsOf(report.ceremony, 'Ceremony', 'BatchSigned')).find((e) => e.args.epoch === DEPOSIT_EPOCH);
    expect(opening).toBeDefined();
    expect(ended).toBeDefined();
    figures.openingGas = (await gasOf(opening!.hash)).toString();
    figures.committeesWordGas = (await gasOf(ended!.hash)).toString();
    figures.standInOperators = STAGE2_CREDIT_OPERATORS;
    figures.gas = report.gas;
    writeFileSync(FIGURES_FILE, JSON.stringify(figures, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value), 2));
    console.info(`Figures, also in ${FIGURES_FILE}: ${JSON.stringify(figures, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))}`);
  });
});
