// A checker of operators' circuits (SPEC.md section 8, settled; section 12, "Stage 2 build order",
// steps 6 and 6a). It reads every commit from the circuit check's log. Once a commit's seeds are
// posted it checks each opened copy's seed against the hash its entry holds, then rebuilds the copy
// from its seed and compares the rebuild with the rest of the entry. A copy that fails either check
// is proven to the contract, which forfeits the operator's circuit bond and pays the checker a third
// of it. A commit whose seed deadline passed with its seeds or its draw missing is settled, which
// forfeits the bond wholly to the reserve. Checking needs no permission.
//
// A mismatch is proven to the circuit check's judge. With `Sp1MismatchJudge` the proof is SP1's
// proof of the rebuild, which takes a GPU: the checker asks for it with the prover's job and sends
// it once the file is in its folder (src/judge.ts), within the dispute window. STUB: with
// `StubMismatchJudge` the judge's relayer vouches for what the rebuild gives, and the checker is
// given that key.
import { sha256 } from '@noble/hashes/sha2.js';
import { decodeEventLog, type Address, type Hex, type Log } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { bytesToHex, equalBytes, hexToBytes } from './bytes.ts';
import { ENTRY_BYTES } from './challengeSet.ts';
import { checkRebuild, placeOf, type CopyTools } from './circuitCopies.ts';
import type { Rebuilt } from './circuitProgram.ts';
import { keptPositions } from './circuitStock.ts';
import { reason, type ClientLog } from './clients/common.ts';
import { loadArtifact, sendCall, type Evm } from './evm.ts';
import { ProofNeeded, rebuildProofIn, type Judge } from './judge.ts';
import { merkleProof, splitItems } from './merkle.ts';
import { COMMIT_STATUS } from './operatorStock.ts';

export type CheckerOptions = {
  evm: Evm;
  circuitCheck: Address;
  /** The checker's own account, which sends its calls and is named to be paid. */
  account: HDAccount;
  /** The circuit check's judge (src/judge.ts). */
  judge: Judge;
  /** STUB: the key the stand-in judge takes a rebuild's values from. Needed with that judge. */
  judgeRelayer?: HDAccount;
  /** The folder SP1's proofs of rebuilds are read from. Needed with SP1's judge. */
  proofs?: string;
  tools: Pick<CopyTools, 'program' | 'statement' | 'keyFile'>;
  /**
   * The x-only Bitcoin key of an operator, which its copies' reveal scripts carry: the transaction
   * set's register holds it.
   */
  operatorKey(operator: Address): Promise<Uint8Array>;
  /** Operators whose commits the checker leaves alone. A run sets it to stage a bad copy that is never caught. */
  ignore?: Address[];
  log: ClientLog;
};

/** A commit the checker has seen, and what it has done with it. */
type Seen = { operator: Address; number: bigint; entries: Uint8Array[]; done: boolean; found?: Mismatch };

/**
 * An opened copy that does not rebuild to its entry, kept while the checker waits for the proof of
 * it, and what the checker last said about that wait.
 */
type Mismatch = { copy: OpenedCopy; id: Uint8Array; seed: Uint8Array; operatorKey: Uint8Array; rebuilt: Omit<Rebuilt, 'publicValues'>; said?: string };

/** A posted seed (CircuitCheck.SEED_BYTES). */
const SEED_BYTES = 32;

/** What the contract reads of an opened copy in a dispute (CircuitCheck.OpenedCopy). */
type OpenedCopy = { position: number; entry: Hex; entryProof: Hex[]; seed: Hex; seedProof: Hex[] };

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

export class Checker {
  readonly #o: CheckerOptions;
  readonly #abi = loadArtifact('CircuitCheck').abi;
  readonly #seen = new Map<string, Seen>();
  #settings?: { seedWindow: bigint; disputeWindow: bigint };

  constructor(options: CheckerOptions) {
    const { judge, judgeRelayer, proofs } = options;
    if (judge.kind === 'sp1' && !proofs) throw new Error("A checker for SP1's judge needs a folder for its proofs");
    if (judge.kind === 'stand-in' && judgeRelayer?.address.toLowerCase() !== judge.relayer.toLowerCase()) {
      throw new Error(`The stand-in judge takes a rebuild's values from ${judge.relayer} only`);
    }
    this.#o = options;
  }

  async look(): Promise<void> {
    const { evm, circuitCheck, log } = this.#o;
    const ignored = new Set((this.#o.ignore ?? []).map((a) => a.toLowerCase()));
    const logs = await evm.logs(circuitCheck);
    for (const entry of logs) {
      const event = this.#decoded(entry);
      if (event?.eventName !== 'Committed') continue;
      const operator = event.args.operator as Address;
      const number = event.args.number as bigint;
      const key = `${operator.toLowerCase()}/${number}`;
      if (this.#seen.has(key) || ignored.has(operator.toLowerCase())) continue;
      this.#seen.set(key, { operator, number, entries: splitItems(hexToBytes((event.args.entries as Hex).slice(2)), ENTRY_BYTES), done: false });
      log('commit-seen', { operator, number: number.toString() });
    }
    for (const seen of this.#seen.values()) {
      if (seen.done) continue;
      try {
        await this.#check(seen, logs);
      } catch (err) {
        log('check-failed', { operator: seen.operator, number: seen.number.toString(), reason: reason(err) });
      }
    }
  }

  async #check(seen: Seen, logs: Log[]): Promise<void> {
    const { evm, circuitCheck, account, log } = this.#o;
    const { seedWindow, disputeWindow } = await this.#settingsOf();
    const commit = (await evm.publicClient.readContract({ address: circuitCheck, abi: this.#abi, functionName: 'commitOf', args: [seen.operator, seen.number] })) as {
      random: Hex;
      kept: readonly [bigint, bigint];
      committedBlock: bigint;
      drawBlock: bigint;
      seedsBlock: bigint;
      reportBlock: bigint;
      copies: number;
      drawn: boolean;
      status: number;
    };
    const status = Number(commit.status);
    const tip = await evm.publicClient.getBlockNumber({ cacheTime: 0 });
    const call = (functionName: string, args: unknown[]): Promise<Hex> => sendCall(evm, account, { address: circuitCheck, abi: this.#abi, functionName, args });

    if (commit.seedsBlock === 0n) {
      if (status !== COMMIT_STATUS.pending) {
        seen.done = true;
        return;
      }
      // The deadline runs from the block the draw reads, whoever records the draw.
      if (tip <= commit.drawBlock + seedWindow) return;
      await call('settleDeadline', [seen.operator, seen.number]);
      seen.done = true;
      log('deadline-settled', { operator: seen.operator, number: seen.number.toString(), drawn: commit.drawn });
      return;
    }
    // A fault of the operator voided every commit it had made by then, and none of those can be
    // disputed any more: one fault takes one bond.
    const lastFault = (await evm.publicClient.readContract({ address: circuitCheck, abi: this.#abi, functionName: 'lastFault', args: [seen.operator] })) as bigint;
    if (commit.committedBlock <= lastFault) {
      seen.done = true;
      return;
    }
    const last = commit.seedsBlock > commit.reportBlock ? commit.seedsBlock : commit.reportBlock;
    const closed = tip > last + disputeWindow;
    if (closed || (status !== COMMIT_STATUS.pending && status !== COMMIT_STATUS.void)) {
      if (seen.found) {
        const why = closed ? 'the dispute window closed' : status === COMMIT_STATUS.failed ? 'the commit already failed' : 'the commit is cleared';
        log('mismatch-unproven', { operator: seen.operator, number: seen.number.toString(), position: seen.found.copy.position, reason: why });
      }
      seen.done = true;
      return;
    }
    if (seen.found) return this.#prove(seen, seen.found);

    const posted = logs
      .map((l) => this.#decoded(l))
      .find((e) => e?.eventName === 'SeedsPosted' && (e.args.operator as Address).toLowerCase() === seen.operator.toLowerCase() && e.args.number === seen.number);
    if (!posted) return;
    const seeds = splitItems(hexToBytes((posted.args.seeds as Hex).slice(2)), SEED_BYTES);
    const kept = new Set(keptPositions({ copies: Number(commit.copies), kept: commit.kept }));
    const opened = Array.from({ length: Number(commit.copies) }, (_, p) => p).filter((p) => !kept.has(p));
    const operatorKey = await this.#o.operatorKey(seen.operator);
    const started = Date.now();
    for (const [rank, position] of opened.entries()) {
      const entry = seen.entries[position]!;
      const seed = seeds[rank]!;
      const copy: OpenedCopy = {
        position,
        entry: hex(entry),
        entryProof: merkleProof(seen.entries, position).map(hex),
        seed: hex(seed),
        seedProof: merkleProof(seeds, rank).map(hex),
      };
      // The contract's check of a seed: its SHA-256 is the entry's first hash.
      if (!equalBytes(sha256(seed), entry.subarray(0, 32))) {
        await call('disputeSeed', [seen.operator, seen.number, copy, account.address]);
        seen.done = true;
        log('seed-disputed', { operator: seen.operator, number: seen.number.toString(), position });
        return;
      }
      const place = placeOf({ chainId: BigInt(evm.chain.id), circuitCheck, operator: seen.operator, number: seen.number }, position);
      const found = await checkRebuild(this.#o.tools, place, operatorKey, entry, seed);
      if (found.agrees) continue;
      log('mismatch-found', { operator: seen.operator, number: seen.number.toString(), position });
      const id = (await evm.publicClient.readContract({ address: circuitCheck, abi: this.#abi, functionName: 'circuitId', args: [seen.operator, seen.number, position] })) as Hex;
      seen.found = { copy, id: hexToBytes(id.slice(2)), seed, operatorKey, rebuilt: found.rebuilt };
      return this.#prove(seen, seen.found);
    }
    seen.done = true;
    log('commit-checked', { operator: seen.operator, number: seen.number.toString(), opened: opened.length, seconds: (Date.now() - started) / 1000 });
  }

  /**
   * Proves a mismatch to the contract once the judge's proof of it is at hand. While SP1's proof is
   * missing or refused, the checker says so once and tries again at its next look.
   */
  async #prove(seen: Seen, m: Mismatch): Promise<void> {
    const { evm, circuitCheck, account, judge, log } = this.#o;
    const about = { operator: seen.operator, number: seen.number.toString(), position: m.copy.position };
    const send = (proof: Hex): Promise<Hex> =>
      sendCall(evm, account, { address: circuitCheck, abi: this.#abi, functionName: 'proveMismatch', args: [seen.operator, seen.number, m.copy, proof, account.address] });
    if (judge.kind === 'sp1') {
      try {
        const statement = { claimKey: judge.claimKey, id: m.id, seed: m.seed, operatorKey: m.operatorKey, operator: hexToBytes(seen.operator.slice(2)) };
        await send(rebuildProofIn(this.#o.proofs!, judge, statement, m.rebuilt));
      } catch (err) {
        const [event, details] = err instanceof ProofNeeded ? ['proof-needed', { job: err.job, file: err.file }] : ['proof-refused', { reason: reason(err) }];
        const said = JSON.stringify([event, details]);
        if (m.said !== said) log(event, { ...about, ...details });
        m.said = said;
        return;
      }
    } else {
      await this.#vouch(m);
      await send('0x');
    }
    seen.done = true;
    log('mismatch-proven', about);
  }

  /** STUB: has the judge's relayer vouch for what the rebuild of an opened copy gives. */
  async #vouch(m: Mismatch): Promise<void> {
    const { evm, judge, judgeRelayer } = this.#o;
    const r = m.rebuilt;
    await sendCall(evm, judgeRelayer!, {
      address: judge.address,
      abi: loadArtifact('StubMismatchJudge').abi,
      functionName: 'vouch',
      args: [hex(m.id), hex(m.seed), { tables: hex(r.tables), commitments: hex(r.commitments), proofInputs: r.proofInputs.map(hex), cancel: hex(r.cancel) }],
    });
  }

  async #settingsOf(): Promise<{ seedWindow: bigint; disputeWindow: bigint }> {
    if (!this.#settings) {
      const read = (functionName: string): Promise<unknown> =>
        this.#o.evm.publicClient.readContract({ address: this.#o.circuitCheck, abi: this.#abi, functionName, args: [] });
      const [seedWindow, disputeWindow] = await Promise.all([read('SEED_WINDOW'), read('DISPUTE_WINDOW')]);
      this.#settings = { seedWindow: seedWindow as bigint, disputeWindow: disputeWindow as bigint };
    }
    return this.#settings;
  }

  #decoded(entry: Log): { eventName: string; args: Record<string, unknown> } | undefined {
    try {
      return decodeEventLog({ abi: this.#abi, data: entry.data, topics: entry.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
    } catch {
      return undefined;
    }
  }
}
