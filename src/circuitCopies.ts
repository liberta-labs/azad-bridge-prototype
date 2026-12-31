// Copies of garbled circuits on their way through the circuit check, and the checks others make of
// them (SPEC.md section 8, settled; section 12, "Stage 2 build order", steps 6 and 6a). An operator
// builds its copies here and publishes the kept ones on Celestia. A checker rebuilds an opened copy
// from its posted seed and compares it with the copy's entry. A challenger downloads a kept copy
// from the places its operator reported and checks it against its entry before it relies on it,
// and finds any place a challenge can prove false.
//
// The copies are built for the statement the circuit check's judge names (src/judge.ts): with SP1's
// judge, an SP1 proof that the program with the judge's claim key committed the copy's ID, which on a
// public testnet is the reduced proof program. STUB: with the stand-in judge, the stand-in statement
// under its test key (src/stage2Step3.ts).
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import type { Address } from 'viem';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from './bytes.ts';
import { blobLengths, blobOf, BLOBS, commitmentsHash, namespaceOf, shareCount, tableBlobs, type BlobPlace, type CelestiaNode } from './celestia.ts';
import { ENTRY_BYTES, type CircuitLocks } from './challengeSet.ts';
import { buildCircuit, commitmentsOf, rebuildFor, type CircuitPlace, type CircuitProgram, type Rebuilt } from './circuitProgram.ts';
import type { CircuitStatement } from './stage2Step3.ts';

/** Where a commit is: the chain, the circuit check, the operator and the commit's number, which a copy's ID is made from with its position. */
export type CommitPlace = { chainId: bigint; circuitCheck: Address; operator: Address; number: bigint };

export function placeOf(commit: CommitPlace, position: number): CircuitPlace {
  return {
    chainId: commit.chainId,
    contract: hexToBytes(commit.circuitCheck.slice(2)),
    operator: hexToBytes(commit.operator.slice(2)),
    commit: commit.number,
    position,
  };
}

/** What the files of a party that builds or checks copies are. */
export type CopyTools = {
  program: CircuitProgram;
  statement: CircuitStatement;
  /** The key file of the statement, which the party writes once. */
  keyFile: string;
};

/** A copy as its operator keeps it. Hex fields, so it can be written to a state file. */
export type Copy = {
  position: number;
  /** The seed its entry's first hash is of: posted when the copy is opened, never otherwise. */
  seed: string;
  entry: string;
  /** The encrypted tables published when the copy is kept. */
  tablesFile: string;
  /** Celestia's commitments to the three blobs the published tables are cut into. */
  blobCommitments: string[];
  /** What only the builder knows of the circuit whose locks the entry fixes. */
  secretsFile: string;
  locks: { labelHashes: [string, string][]; keyHash: string; cancelHash: string };
  /** The public inputs the circuit is built for. */
  inputs: string[];
};

export function locksOf(copy: Pick<Copy, 'locks'>): CircuitLocks {
  return {
    labelHashes: copy.locks.labelHashes.map(([zero, one]) => [hexToBytes(zero), hexToBytes(one)]),
    keyHash: hexToBytes(copy.locks.keyHash),
    cancelHash: hexToBytes(copy.locks.cancelHash),
  };
}

/** An entry's seven words: the hashes of the seed, the tables and the commitments, the three proof coins' leaf hashes, and the cancel's hash. */
function words(entry: Uint8Array): Uint8Array[] {
  if (entry.length !== ENTRY_BYTES) throw new Error(`An entry is ${ENTRY_BYTES} bytes, not ${entry.length}`);
  return Array.from({ length: 7 }, (_, i) => entry.subarray(32 * i, 32 * (i + 1)));
}

/** Whether a rebuild gives every hash the entry holds besides its seed's: the comparison the contract makes with what the judge says a rebuild gives. */
function agrees(rebuilt: Omit<Rebuilt, 'publicValues'>, entry: Uint8Array): boolean {
  const w = words(entry);
  return (
    equalBytes(rebuilt.tables, w[1]!) &&
    equalBytes(rebuilt.commitments, w[2]!) &&
    rebuilt.proofInputs.every((h, i) => equalBytes(h, w[3 + i]!)) &&
    equalBytes(rebuilt.cancel, w[6]!)
  );
}

/**
 * Builds the copy at `position` of a commit from a fresh random seed, so an opened seed says
 * nothing about another copy's, and rebuilds it from its seed to compare with its entry: a build
 * that gave other bytes would cost the whole bond once the copy is opened.
 *
 * `bad` builds a copy that fails the check, for the fault cases of build order step 6: the seed,
 * the proof coins' hashes and the cancel's hash of one circuit, with the tables and commitments of
 * another. Opened, its seed rebuilds tables and commitments that its entry does not hold. Kept, it
 * holds tables that the key the operator reveals cannot decrypt, so a challenger's evaluation
 * fails and the claim cannot be cancelled.
 */
export async function buildCopy(
  tools: CopyTools,
  commit: CommitPlace,
  position: number,
  operatorKey: Uint8Array,
  folder: string,
  bad = false,
): Promise<Copy> {
  const place = placeOf(commit, position);
  const inputs = await tools.statement.inputsOf(tools.program, place);
  const build = (seed: Uint8Array, at: string): ReturnType<typeof buildCircuit> =>
    buildCircuit(tools.program, { keyFile: tools.keyFile, seed, operatorKey, operator: place.operator, folder: at, inputs });
  const seed = randomBytes(32);
  const own = await build(seed, join(folder, 'circuit'));
  const published = bad ? await build(randomBytes(32), join(folder, 'other')) : own;
  const entry = concatBytes(own.entry.seed, published.entry.tables, published.entry.commitments, ...own.entry.proofInputs, own.entry.cancel);
  if (!bad) {
    if (!equalBytes(entry, own.entry.bytes)) throw new Error(`The entry of the copy at position ${position} is not the one its build wrote`);
    if (!agrees(await rebuildFor(tools.program, tools.keyFile, seed, operatorKey, place.operator, inputs), entry)) {
      throw new Error(`The copy at position ${position} rebuilt from its seed is not the one built`);
    }
  }
  return {
    position,
    seed: bytesToHex(seed),
    entry: bytesToHex(entry),
    tablesFile: published.tablesFile,
    blobCommitments: published.blobCommitments.map(bytesToHex),
    secretsFile: own.secretsFile,
    locks: {
      labelHashes: own.locks.labelHashes.map(([zero, one]) => [bytesToHex(zero), bytesToHex(one)]),
      keyHash: bytesToHex(own.locks.keyHash),
      cancelHash: bytesToHex(own.locks.cancelHash),
    },
    inputs,
  };
}

/**
 * Publishes blob `blob` of a kept copy under the operator's namespace and returns its place. The
 * blob is read back from the place and the commitment the node names it by is compared with the
 * copy's own before the place is given: a reported place that does not hold its blob costs the
 * whole bond.
 */
export async function publishBlob(celestia: CelestiaNode, operator: Address, copy: Copy, blob: number): Promise<BlobPlace> {
  const namespace = namespaceOf(operator);
  const data = tableBlobs(new Uint8Array(readFileSync(copy.tablesFile)))[blob]!;
  const commitment = hexToBytes(copy.blobCommitments[blob]!);
  const included = await celestia.submit(namespace, data, commitment);
  if (!equalBytes(included.commitment, commitment)) throw new Error(`Celestia names blob ${blob} of the copy at position ${copy.position} by another commitment than the copy's`);
  const back = blobOf(await celestia.shares(included.height, included.start, shareCount(data.length)), namespace, data.length);
  if (!back || !equalBytes(back, data)) throw new Error(`Blob ${blob} of the copy at position ${copy.position} does not read back from its place`);
  return { height: included.height, start: included.start, commitment };
}

/** What a checker finds when it compares an opened copy with its rebuild. */
export type RebuildCheck = { agrees: true } | { agrees: false; rebuilt: Omit<Rebuilt, 'publicValues'> };

/** Rebuilds an opened copy from its posted seed and compares the rebuild with the hashes its entry holds besides the seed's. */
export async function checkRebuild(
  tools: Pick<CopyTools, 'program' | 'statement' | 'keyFile'>,
  place: CircuitPlace,
  operatorKey: Uint8Array,
  entry: Uint8Array,
  seed: Uint8Array,
): Promise<RebuildCheck> {
  const inputs = await tools.statement.inputsOf(tools.program, place);
  const rebuilt = await rebuildFor(tools.program, tools.keyFile, seed, operatorKey, place.operator, inputs);
  return agrees(rebuilt, entry) ? { agrees: true } : { agrees: false, rebuilt };
}

/**
 * A fault a challenge can prove in a report: the commitments it names a copy's blobs by are not
 * the ones the copy's entry holds the hash of, or one blob's place does not hold the blob.
 */
export type ReportFault = { kind: 'commitments' } | { kind: 'place'; blob: number };

/** What a download of a kept copy found. */
export type Download = { ok: true; tablesFile: string } | { ok: false; reason: string; fault?: ReportFault };

/**
 * Downloads a kept copy from the places a report gives its blobs and checks it: the report names
 * the blobs by the commitments its entry holds the hash of, each place holds a blob of the right
 * length under the operator's namespace that makes the commitment the report names it by, and the
 * tables they make up are the ones its entry's plain hash is of. A copy that passes is written to
 * `tablesFile`, for the evaluation of a claim that relies on it.
 *
 * `places` are the report's places of the copy's blobs, in order, and `tablesBytes` the length of
 * a circuit's tables, which the circuit check holds.
 */
export async function downloadKept(
  tools: Pick<CopyTools, 'program'>,
  celestia: CelestiaNode,
  operator: Address,
  places: BlobPlace[],
  entry: Uint8Array,
  tablesBytes: number,
  tablesFile: string,
): Promise<Download> {
  const w = words(entry);
  if (places.length !== BLOBS) return { ok: false, reason: `the report gives ${places.length} places for the copy, not ${BLOBS}` };
  if (!equalBytes(commitmentsHash(places.map((p) => p.commitment)), w[2]!)) {
    return { ok: false, reason: 'the report names the blobs by other commitments than the entry', fault: { kind: 'commitments' } };
  }
  const namespace = namespaceOf(operator);
  const lengths = blobLengths(tablesBytes);
  const blobs: Uint8Array[] = [];
  for (const [blob, place] of places.entries()) {
    const data = blobOf(await celestia.shares(place.height, place.start, shareCount(lengths[blob]!)), namespace, lengths[blob]!);
    if (!data) return { ok: false, reason: `blob ${blob}'s place does not hold a blob of its length under the operator's namespace`, fault: { kind: 'place', blob } };
    blobs.push(data);
  }
  const tables = concatBytes(...blobs);
  const part = `${tablesFile}.part`;
  writeFileSync(part, tables);
  try {
    const { commitments } = await commitmentsOf(tools.program, part, hexToBytes(operator.slice(2)));
    const wrong = commitments.findIndex((c, blob) => !equalBytes(c, places[blob]!.commitment));
    if (wrong >= 0) return { ok: false, reason: `blob ${wrong}'s place holds another blob than the one the report names`, fault: { kind: 'place', blob: wrong } };
    if (!equalBytes(sha256(tables), w[1]!)) return { ok: false, reason: "the tables are not the ones the entry's hash is of" };
    renameSync(part, tablesFile);
    return { ok: true, tablesFile };
  } finally {
    rmSync(part, { force: true });
  }
}
