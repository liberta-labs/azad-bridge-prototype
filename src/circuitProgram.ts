// The Rust program that builds and evaluates garbled circuits, `rust/circuit`, run as a process of
// its own (SPEC.md section 12, stage 2). A crash while evaluating then ends that process and not
// the client, and the client tells a failed evaluation from a valid proof.
//
// CIRCUIT_PROGRAM names the program: its path, or a command and its first arguments, split at
// spaces. When the command is `wsl`, the program runs inside WSL and every Windows path passed to
// it is written the way WSL sees it, so `wsl -e /home/me/target/release/circuit` runs a Linux build
// from Windows.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { bytesToHex, hexToBytes } from './bytes.ts';
import type { CircuitLocks } from './challengeSet.ts';

export type CircuitProgram = { command: string; args: string[]; viaWsl: boolean };

/** The length of every circuit's encrypted tables, which `rust/circuit` fixes. The circuit check is deployed with it and cuts it into a copy's blobs. */
export const TABLES_BYTES = 18_045_159;

/** The program CIRCUIT_PROGRAM names. */
export function circuitProgram(spec = process.env.CIRCUIT_PROGRAM): CircuitProgram {
  return programFrom(spec, 'Set CIRCUIT_PROGRAM to the program built from rust/circuit, or to "wsl -e <its path in WSL>"');
}

/** A program named by its path, or by a command and its first arguments split at spaces. `missing` is the error when nothing names it. */
export function programFrom(spec: string | undefined, missing: string): CircuitProgram {
  const [command, ...args] = (spec ?? '').split(' ').filter((part) => part.length > 0);
  if (!command) throw new Error(missing);
  return { command, args, viaWsl: /(^|[\\/])wsl(\.exe)?$/i.test(command) };
}

/** A path as the program sees it: a Windows path becomes WSL's /mnt form when it runs in WSL. */
export function programPath(program: CircuitProgram, path: string): string {
  if (!program.viaWsl) return path;
  const windows = /^([A-Za-z]):[\\/](.*)$/.exec(path);
  return windows ? `/mnt/${windows[1]!.toLowerCase()}/${windows[2]!.replace(/\\/g, '/')}` : path;
}

/** Where a circuit is committed, which its ID is made from (SPEC.md section 8, settled). */
export type CircuitPlace = { chainId: bigint; contract: Uint8Array; operator: Uint8Array; commit: bigint; position: number };

/** A circuit's ID, and STUB: the stand-in statement's public input made from it. */
export async function circuitIdOf(program: CircuitProgram, place: CircuitPlace): Promise<{ id: Uint8Array; input: string }> {
  const out = JSON.parse(
    await run(program, ['id', place.chainId.toString(), bytesToHex(place.contract), bytesToHex(place.operator), place.commit.toString(), place.position.toString()]),
  );
  return { id: hexToBytes(out.id), input: out.input };
}

/** STUB: writes the stand-in statement's test key. */
export async function writeStandInKey(program: CircuitProgram, keyFile: string): Promise<void> {
  await run(program, ['stand-in-key', programPath(program, keyFile)]);
}

/** STUB: writes a valid proof of the stand-in statement for the public input `x`. */
export async function writeStandInProof(program: CircuitProgram, x: string, proofFile: string): Promise<void> {
  await run(program, ['stand-in-proof', x, programPath(program, proofFile)]);
}

/**
 * Writes the key circuits are built for under the prover: the key of the last step of an SP1
 * proof, which is the same for every program (SPEC.md section 12, "Stage 2 build order", step 5).
 */
export async function writeSp1Key(program: CircuitProgram, keyFile: string): Promise<void> {
  await run(program, ['sp1-key', programPath(program, keyFile)]);
}

/**
 * STUB: the five public inputs of a proof that the stand-in claim program, whose key is
 * `claimKey`, committed the circuit ID `id`. A circuit built for them takes that proof and no
 * other program's or ID's.
 */
export async function claimInputs(program: CircuitProgram, claimKey: Uint8Array, id: Uint8Array): Promise<string[]> {
  const out = JSON.parse(await run(program, ['claim-inputs', bytesToHex(claimKey), bytesToHex(id)]));
  return out.inputs as string[];
}

/**
 * Writes an SP1 proof, in the bytes SP1 gives one out as, in the form `revealProof` reads. The
 * program refuses a proof made under another key than `writeSp1Key`'s, and one whose exit code,
 * recursion root or nonce is not the one every circuit is built for.
 */
export async function writeSp1Proof(program: CircuitProgram, posted: Uint8Array, proofFile: string): Promise<void> {
  await run(program, ['sp1-proof', bytesToHex(posted), programPath(program, proofFile)]);
}

/**
 * What names one circuit's rebuild: the claim program, the circuit, its seed, and its operator's
 * x-only Bitcoin key and 20-byte EVM address.
 */
export type RebuildStatement = { claimKey: Uint8Array; id: Uint8Array; seed: Uint8Array; operatorKey: Uint8Array; operator: Uint8Array };

/**
 * What a rebuild shows, which a proof of the rebuild shows a contract: the hash of the encrypted
 * tables, the hash of Celestia's commitments to their three blobs, the three proof coins' leaf
 * hashes, the cancel's hash, and the words the proof makes public.
 */
export type Rebuilt = { tables: Uint8Array; commitments: Uint8Array; proofInputs: Uint8Array[]; cancel: Uint8Array; publicValues: Uint8Array };

function rebuiltOf(out: { tables: string; commitments: string; proofInputs: string[]; cancel: string }): Omit<Rebuilt, 'publicValues'> {
  return { tables: hexToBytes(out.tables), commitments: hexToBytes(out.commitments), proofInputs: out.proofInputs.map(hexToBytes), cancel: hexToBytes(out.cancel) };
}

/** Rebuilds a circuit from its seed on this machine, the way the prover's program does inside a proof. */
export async function rebuildCircuit(program: CircuitProgram, statement: RebuildStatement): Promise<Rebuilt> {
  const out = JSON.parse(
    await run(program, [
      'rebuilt',
      bytesToHex(statement.claimKey),
      bytesToHex(statement.id),
      bytesToHex(statement.seed),
      bytesToHex(statement.operatorKey),
      bytesToHex(statement.operator),
    ]),
  );
  return { ...rebuiltOf(out), publicValues: hexToBytes(out.publicValues) };
}

/**
 * What the circuit the seed gives for the key in `keyFile`, with `inputs` folded in, gives for the
 * operator with x-only key `operatorKey` and EVM address `operator`, the way `buildCircuit`
 * builds it: what a checker compares an opened copy with. For SP1's key and a claim program's
 * inputs it gives what `rebuildCircuit` gives, without the public values.
 */
export async function rebuildFor(
  program: CircuitProgram,
  keyFile: string,
  seed: Uint8Array,
  operatorKey: Uint8Array,
  operator: Uint8Array,
  inputs: string[],
): Promise<Omit<Rebuilt, 'publicValues'>> {
  return rebuiltOf(
    JSON.parse(await run(program, ['rebuilt-for', programPath(program, keyFile), bytesToHex(seed), bytesToHex(operatorKey), bytesToHex(operator), ...inputs])),
  );
}

/** The seven hashes of an entry, in the order they are posted. */
export type Entry = { seed: Uint8Array; tables: Uint8Array; commitments: Uint8Array; proofInputs: Uint8Array[]; cancel: Uint8Array; bytes: Uint8Array };

/** A built circuit: its files, what its operator commits for it, and how long building took. */
export type BuiltCircuit = {
  /** The encrypted tables, the file that is published. */
  tablesFile: string;
  /** What only the builder knows. */
  secretsFile: string;
  locks: CircuitLocks;
  entry: Entry;
  /** The three proof coins' reveal scripts, as the program built them. */
  scripts: Uint8Array[];
  /** Celestia's commitment to each of the three blobs the tables are published as. */
  blobCommitments: Uint8Array[];
  buildSeconds: number;
  commitSeconds: number;
};

export type BuildRequest = {
  keyFile: string;
  seed: Uint8Array;
  /** The x-only key of the operator whose reveal scripts the circuit's entry fixes. */
  operatorKey: Uint8Array;
  /** The operator's 20-byte EVM address, which names the namespace its blobs are published under. */
  operator: Uint8Array;
  folder: string;
  inputs: string[];
};

export async function buildCircuit(program: CircuitProgram, request: BuildRequest): Promise<BuiltCircuit> {
  const timings = JSON.parse(
    await run(program, [
      'build',
      programPath(program, request.keyFile),
      bytesToHex(request.seed),
      bytesToHex(request.operatorKey),
      bytesToHex(request.operator),
      programPath(program, request.folder),
      ...request.inputs,
    ]),
  );
  const circuit = JSON.parse(readFileSync(`${request.folder}/circuit.json`, 'utf8'));
  return {
    tablesFile: `${request.folder}/tables.bin`,
    secretsFile: `${request.folder}/secrets.json`,
    locks: {
      labelHashes: (circuit.labelHashes as [string, string][]).map(([zero, one]) => [hexToBytes(zero), hexToBytes(one)]),
      keyHash: hexToBytes(circuit.keyHash),
      cancelHash: hexToBytes(circuit.cancelHash),
    },
    entry: {
      seed: hexToBytes(circuit.entry.seed),
      tables: hexToBytes(circuit.entry.tables),
      commitments: hexToBytes(circuit.entry.commitments),
      proofInputs: (circuit.entry.proofInputs as string[]).map(hexToBytes),
      cancel: hexToBytes(circuit.entry.cancel),
      bytes: hexToBytes(circuit.entryBytes),
    },
    scripts: (circuit.scripts as string[]).map(hexToBytes),
    blobCommitments: (circuit.blobCommitments as string[]).map(hexToBytes),
    buildSeconds: timings.buildSeconds,
    commitSeconds: timings.commitSeconds,
  };
}

/**
 * Celestia's commitments to the three blobs the encrypted tables in `tablesFile` are cut into,
 * published by the operator with the 20-byte EVM address `operator`, and their hash, which is an
 * entry's third hash.
 */
export async function commitmentsOf(program: CircuitProgram, tablesFile: string, operator: Uint8Array): Promise<{ commitments: Uint8Array[]; hash: Uint8Array }> {
  const out = JSON.parse(await run(program, ['commitments', programPath(program, tablesFile), bytesToHex(operator)]));
  return { commitments: (out.commitments as string[]).map(hexToBytes), hash: hexToBytes(out.hash) };
}

/** What only a circuit's builder knows, from its secrets file. */
export function readSecrets(secretsFile: string): { secret: Uint8Array; tablesKey: Uint8Array } {
  const secrets = JSON.parse(readFileSync(secretsFile, 'utf8'));
  return { secret: hexToBytes(secrets.secret), tablesKey: hexToBytes(secrets.tablesKey) };
}

/** A proof as it is revealed: each bit, and the label of its value. */
export type Revealed = { bits: boolean[]; labels: Uint8Array[] };

/** What an operator reveals for the proof in `proofFile`, with its circuit's labels. */
export async function revealProof(program: CircuitProgram, secretsFile: string, proofFile: string, revealedFile: string): Promise<Revealed> {
  await run(program, ['reveal', programPath(program, secretsFile), programPath(program, proofFile), programPath(program, revealedFile)]);
  const revealed = JSON.parse(readFileSync(revealedFile, 'utf8'));
  return { bits: [...(revealed.bits as string)].map((bit) => bit === '1'), labels: (revealed.labels as string[]).map(hexToBytes) };
}

/** Writes a revealed proof in the form the program reads. */
export function writeRevealed(revealedFile: string, revealed: Revealed): void {
  writeFileSync(revealedFile, JSON.stringify({ bits: revealed.bits.map((bit) => (bit ? '1' : '0')).join(''), labels: revealed.labels.map(bytesToHex) }));
}

/** What evaluating a circuit shows. Anything but `valid` and `invalid` is an alarm. */
export type Outcome = { result: 'valid' } | { result: 'invalid'; secret: Uint8Array } | { result: 'failed'; reason: string };

export type EvaluateRequest = {
  keyFile: string;
  tablesFile: string;
  /** The entry's hash of the encrypted tables, which the file is checked against before it is read. */
  tablesHash: Uint8Array;
  /** The key the operator's proof revealed. */
  tablesKey: Uint8Array;
  revealedFile: string;
  inputs: string[];
};

export async function evaluateCircuit(program: CircuitProgram, request: EvaluateRequest): Promise<Outcome> {
  const out = JSON.parse(
    await run(program, [
      'evaluate',
      programPath(program, request.keyFile),
      programPath(program, request.tablesFile),
      bytesToHex(request.tablesHash),
      bytesToHex(request.tablesKey),
      programPath(program, request.revealedFile),
      ...request.inputs,
    ]),
  );
  if (out.result === 'valid') return { result: 'valid' };
  if (out.result === 'invalid') return { result: 'invalid', secret: hexToBytes(out.secret) };
  return { result: 'failed', reason: String(out.reason) };
}

function run(program: CircuitProgram, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(program.command, [...program.args, ...args], { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(`circuit ${args[0]}: ${stderr.trim() || err.message}`));
      else resolve(stdout);
    });
  });
}
