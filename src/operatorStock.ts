// An operator's stock of checked circuits (SPEC.md section 8, settled; section 12, "Stage 2 build
// order", steps 6 and 6a). Each look moves every commit of the operator one stage on, as far as the
// chain allows: build the copies, commit to them, record the draw if nobody else has, post the
// opened copies' seeds, publish the kept copies on Celestia, report their places once the light
// client holds every block they landed in, and clear once the dispute window has passed. The kept
// copies of a cleared commit are the stock.
//
// The operator keeps its commits in a state file, and the seeds of its kept copies in a backup
// file of their own: a lost seed means it can never claim on the deposits those copies serve, and
// a leaked one lets anyone cancel its claims.
//
// Faults, for the cases of build order step 6:
// - 'bad-copies' builds every copy so that it fails the check (`buildCopy`).
// - 'silent-seeds' never posts the seeds of a commit, which forfeits the bond at the deadline.
// - 'false-place' reports the first kept copy's first blob at the place of its second, which holds
//   other data, so a challenger proves the place false and the bond is forfeited.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { blockHeaderRlp } from './blockHeader.ts';
import { bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import { BLOBS, encodeReport, type BlobPlace, type CelestiaNode } from './celestia.ts';
import { buildCopy, publishBlob, type Copy, type CopyTools } from './circuitCopies.ts';
import { keptPositions } from './circuitStock.ts';
import type { ClientLog } from './clients/common.ts';
import { loadArtifact, sendCall, type Evm } from './evm.ts';

export const STOCK_FAULTS = ['bad-copies', 'silent-seeds', 'false-place'] as const;
export type StockFault = (typeof STOCK_FAULTS)[number];

/** CircuitCheck.Status. */
export const COMMIT_STATUS = { none: 0, pending: 1, cleared: 2, void: 3, failed: 4 } as const;

type Stage = 'built' | 'committed' | 'drawn' | 'seeded' | 'published' | 'reported' | 'cleared' | 'void' | 'failed';

/** A blob's place as the state file keeps it. */
type StoredPlace = { height: string; start: number; commitment: string };

/**
 * One commit as the operator keeps it. `places` grows as the kept copies' blobs land, in the order
 * of the report: the kept copies in increasing order of position, and each copy's blobs in order.
 */
type StockCommit = { number: string; stage: Stage; copies: Copy[]; kept?: number[]; places?: StoredPlace[] };

/** A kept copy of a cleared commit. */
export type StockCopy = { number: bigint; copy: Copy };

type OnChain = {
  random: Hex;
  kept: readonly [bigint, bigint];
  drawBlock: bigint;
  seedsBlock: bigint;
  reportBlock: bigint;
  copies: number;
  reported: boolean;
  drawn: boolean;
  status: number;
};

export type StockOptions = {
  evm: Evm;
  circuitCheck: Address;
  account: HDAccount;
  /** The operator's x-only Bitcoin key, which its copies' reveal scripts carry. */
  operatorKey: Uint8Array;
  tools: CopyTools;
  /** The Celestia node the kept copies are published through. */
  celestia: CelestiaNode;
  /** Where the copies, the state file and the backup go. */
  folder: string;
  /** How many copies each commit holds. */
  copies: number;
  /** How many commits the operator makes in all, not counting a commit voided for want of a report, which the next number replaces. */
  commits: number;
  fault?: StockFault;
  log: ClientLog;
};

export class OperatorStock {
  readonly #o: StockOptions;
  readonly #abi = loadArtifact('CircuitCheck').abi;
  readonly #statePath: string;
  readonly #backupPath: string;
  #commits: StockCommit[];
  #windows?: { seed: bigint; dispute: bigint; lightClient: Address };

  constructor(options: StockOptions) {
    this.#o = options;
    mkdirSync(options.folder, { recursive: true });
    this.#statePath = join(options.folder, 'stock.json');
    this.#backupPath = join(options.folder, 'kept-seeds.json');
    this.#commits = existsSync(this.#statePath) ? (JSON.parse(readFileSync(this.#statePath, 'utf8')) as { commits: StockCommit[] }).commits : [];
  }

  /** The kept copies of every cleared commit, in the order the commits cleared and then of position. */
  stock(): StockCopy[] {
    return this.#commits
      .filter((c) => c.stage === 'cleared')
      .flatMap((c) => (c.kept ?? []).map((position) => ({ number: BigInt(c.number), copy: c.copies.find((copy) => copy.position === position)! })));
  }

  /** The kept copy at a place, if the operator holds it. */
  copyAt(number: bigint, position: number): Copy | undefined {
    return this.#commits.find((c) => BigInt(c.number) === number)?.copies.find((copy) => copy.position === position);
  }

  /**
   * Loses the seed of a kept copy, for the fault cases of build order step 6: it deletes the
   * copy's secrets file and drops its seed from the state file and the backup. The operator can
   * then make no proof for the copy's circuit.
   */
  loseSeed(number: bigint, position: number): void {
    const copy = this.copyAt(number, position);
    if (!copy) throw new Error(`No copy at position ${position} of commit ${number}`);
    rmSync(copy.secretsFile, { force: true });
    copy.seed = '';
    this.#save();
    if (!existsSync(this.#backupPath)) return;
    const backup = JSON.parse(readFileSync(this.#backupPath, 'utf8')) as Record<string, string>;
    delete backup[`${number}/${position}`];
    writeFileSync(this.#backupPath, JSON.stringify(backup, null, 2), { mode: 0o600 });
  }

  /** Whether every commit the operator makes has settled, one way or another. */
  settled(): boolean {
    return this.#counted() === this.#o.commits && this.#commits.every((c) => c.stage === 'cleared' || c.stage === 'void' || c.stage === 'failed');
  }

  /**
   * The commits that count towards `commits`. A void one does not: a report missing at the
   * deadline voids a commit at no cost, and the operator makes another in its place. A commit
   * voided by the operator's own fault gets a replacement too, which the contract refuses until
   * the operator bonds again, as the fault took the bond.
   */
  #counted(): number {
    return this.#commits.filter((c) => c.stage !== 'void').length;
  }

  /** Moves every commit on as far as the chain allows. A commit whose step fails is reported and tried again at the next look. */
  async look(): Promise<void> {
    const { log } = this.#o;
    if (this.#counted() < this.#o.commits && this.#commits.every((c) => c.stage !== 'built')) {
      // Commit numbers count up from one.
      const number = BigInt(this.#commits.length + 1);
      this.#commits.push(await this.#build(number));
      this.#save();
    }
    for (const c of this.#commits) {
      try {
        await this.#advance(c);
      } catch (err) {
        log('stock-step-failed', { number: c.number, stage: c.stage, reason: err instanceof Error ? err.message.split('\n')[0] : String(err) });
      }
    }
  }

  async #build(number: bigint): Promise<StockCommit> {
    const { evm, circuitCheck, account, operatorKey, tools, folder, copies, fault, log } = this.#o;
    const commit = { chainId: BigInt(evm.chain.id), circuitCheck, operator: account.address, number };
    const started = Date.now();
    const built: Copy[] = [];
    for (let position = 0; position < copies; position++) {
      built.push(await buildCopy(tools, commit, position, operatorKey, join(folder, `commit-${number}`, `copy-${position}`), fault === 'bad-copies'));
    }
    log('copies-built', { number: number.toString(), copies, seconds: (Date.now() - started) / 1000, bad: fault === 'bad-copies' });
    return { number: number.toString(), stage: 'built', copies: built };
  }

  async #advance(c: StockCommit): Promise<void> {
    const { evm, circuitCheck, account, log } = this.#o;
    const number = BigInt(c.number);
    const call = (functionName: string, args: unknown[]): Promise<Hex> => sendCall(evm, account, { address: circuitCheck, abi: this.#abi, functionName, args });
    if (c.stage === 'built') {
      // A commit whose receipt never came back, or one sent just before the operator stopped, is on
      // chain already: sent again, it would be refused for good, and its seeds never posted.
      if ((await this.#onChain(number)).status === COMMIT_STATUS.none) {
        await call('commit', [number, `0x${bytesToHex(concatBytes(...c.copies.map((copy) => hexToBytes(copy.entry))))}`]);
      }
      this.#set(c, 'committed');
      log('committed', { number: c.number, copies: c.copies.length });
      return;
    }
    if (c.stage === 'cleared' || c.stage === 'void' || c.stage === 'failed') return;

    const onChain = await this.#onChain(number);
    if (onChain.status === COMMIT_STATUS.failed || onChain.status === COMMIT_STATUS.void) {
      const failed = onChain.status === COMMIT_STATUS.failed;
      this.#set(c, failed ? 'failed' : 'void');
      log(failed ? 'commit-failed' : 'commit-voided', { number: c.number });
      return;
    }
    if (onChain.status === COMMIT_STATUS.cleared) return this.#cleared(c, onChain);
    const tip = await evm.publicClient.getBlockNumber({ cacheTime: 0 });
    const windows = await this.#windowsOf();

    if (c.stage === 'committed') {
      if (!onChain.drawn) {
        // The draw reads the random value of its block, which has to be in the past.
        if (tip <= onChain.drawBlock) return;
        await call('recordDraw', [account.address, number, `0x${bytesToHex(await blockHeaderRlp(evm, onChain.drawBlock))}`]);
        log('draw-recorded', { number: c.number });
      }
      // A public endpoint can answer from a node that has not seen the draw yet, so the kept copies are
      // taken only from a look that shows it, and the next look tries again.
      const drawn = await this.#onChain(number);
      if (!drawn.drawn) return;
      c.kept = keptPositions(drawn);
      this.#set(c, 'drawn');
      log('drawn', { number: c.number, kept: c.kept });
      return;
    }
    if (c.stage === 'drawn') {
      // A draw always keeps some copies, so none kept means a look that missed the draw, and the chain
      // is read again.
      if (c.kept!.length === 0) {
        if (!onChain.drawn) return;
        c.kept = keptPositions(onChain);
        this.#save();
      }
      if (this.#o.fault === 'silent-seeds') return;
      // Seeds a look posted without seeing them confirm are on chain already.
      if (onChain.seedsBlock !== 0n) {
        this.#set(c, 'seeded');
        return;
      }
      if (tip > onChain.drawBlock + windows.seed) return;
      const opened = c.copies.filter((copy) => !c.kept!.includes(copy.position)).sort((a, b) => a.position - b.position);
      await call('postSeeds', [number, `0x${bytesToHex(concatBytes(...opened.map((copy) => hexToBytes(copy.seed))))}`]);
      this.#set(c, 'seeded');
      log('seeds-posted', { number: c.number, opened: opened.length });
      return;
    }
    // A report missing at the deadline voids the commit at no cost. The operator settles that itself,
    // which ends the commit's time in flight; the bond stays locked until its dispute window ends.
    if ((c.stage === 'seeded' || c.stage === 'published') && !onChain.reported && tip > onChain.drawBlock + windows.seed) {
      await call('settleDeadline', [account.address, number]);
      log('commit-settled', { number: c.number, reason: 'no report by the deadline' });
      return;
    }
    if (c.stage === 'seeded') {
      const kept = c.copies.filter((copy) => c.kept!.includes(copy.position)).sort((a, b) => a.position - b.position);
      const started = Date.now();
      c.places ??= [];
      // One blob at a time, each saved as it lands, so a look that fails part way goes on from there.
      for (let index = c.places.length; index < kept.length * BLOBS; index++) {
        const place = await publishBlob(this.#o.celestia, account.address, kept[Math.floor(index / BLOBS)]!, index % BLOBS);
        c.places.push({ height: place.height.toString(), start: place.start, commitment: bytesToHex(place.commitment) });
        this.#save();
      }
      this.#set(c, 'published');
      log('copies-published', { number: c.number, kept: kept.length, blobs: c.places.length, seconds: (Date.now() - started) / 1000 });
      return;
    }
    if (c.stage === 'published' && onChain.reported) {
      // A report a look sent without seeing it confirm is on chain already.
      this.#set(c, 'reported');
      log('places-reported', { number: c.number, blobs: c.places!.length, falsePlace: this.#o.fault === 'false-place' });
      return;
    }
    if (c.stage === 'published') {
      // Every place must name a block whose data root the light client already holds.
      const latest = (await evm.publicClient.readContract({ address: windows.lightClient, abi: loadArtifact('StubBlobstream').abi, functionName: 'latestBlock', args: [] })) as bigint;
      const places: BlobPlace[] = c.places!.map((p) => ({ height: BigInt(p.height), start: p.start, commitment: hexToBytes(p.commitment) }));
      if (places.some((p) => p.height >= latest)) return;
      if (this.#o.fault === 'false-place') places[0] = { ...places[1]!, commitment: places[0]!.commitment };
      this.#backUp(c);
      await call('reportPlaces', [number, `0x${bytesToHex(encodeReport(places))}`]);
      this.#set(c, 'reported');
      log('places-reported', { number: c.number, blobs: places.length, falsePlace: this.#o.fault === 'false-place' });
      return;
    }
    if (c.stage === 'reported') {
      const last = onChain.seedsBlock > onChain.reportBlock ? onChain.seedsBlock : onChain.reportBlock;
      if (tip <= last + windows.dispute) return;
      await call('clear', [account.address, number]);
      const after = await this.#onChain(number);
      if (after.status === COMMIT_STATUS.cleared) return this.#cleared(c, after);
      this.#set(c, after.status === COMMIT_STATUS.failed ? 'failed' : 'void');
      log('commit-voided', { number: c.number });
    }
  }

  #cleared(c: StockCommit, onChain: OnChain): void {
    c.kept = keptPositions(onChain);
    this.#set(c, 'cleared');
    this.#o.log('commit-cleared', { number: c.number, kept: c.kept });
  }

  /** Writes the seeds of a commit's kept copies to the backup file, beside the seeds already there. */
  #backUp(c: StockCommit): void {
    const backup: Record<string, string> = existsSync(this.#backupPath) ? JSON.parse(readFileSync(this.#backupPath, 'utf8')) : {};
    for (const copy of c.copies.filter((copy) => c.kept!.includes(copy.position))) backup[`${c.number}/${copy.position}`] = copy.seed;
    writeFileSync(this.#backupPath, JSON.stringify(backup, null, 2), { mode: 0o600 });
  }

  async #onChain(number: bigint): Promise<OnChain> {
    const c = (await this.#o.evm.publicClient.readContract({
      address: this.#o.circuitCheck,
      abi: this.#abi,
      functionName: 'commitOf',
      args: [this.#o.account.address, number],
    })) as OnChain;
    return { ...c, copies: Number(c.copies), status: Number(c.status) };
  }

  async #windowsOf(): Promise<{ seed: bigint; dispute: bigint; lightClient: Address }> {
    if (!this.#windows) {
      const read = (functionName: string): Promise<unknown> =>
        this.#o.evm.publicClient.readContract({ address: this.#o.circuitCheck, abi: this.#abi, functionName, args: [] });
      const [seed, dispute, lightClient] = await Promise.all([read('SEED_WINDOW'), read('DISPUTE_WINDOW'), read('LIGHT_CLIENT')]);
      this.#windows = { seed: seed as bigint, dispute: dispute as bigint, lightClient: lightClient as Address };
    }
    return this.#windows;
  }

  #set(c: StockCommit, stage: Stage): void {
    c.stage = stage;
    this.#save();
  }

  #save(): void {
    writeFileSync(this.#statePath, JSON.stringify({ commits: this.#commits }, null, 2));
  }
}
