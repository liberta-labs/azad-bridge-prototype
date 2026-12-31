// The mismatch judge a deployment's circuit check names, and what it decides for the deployment's
// clients (SPEC.md section 12, "Stage 2 build order", steps 5 to 7). Where the judge checks SP1's
// proofs, every circuit is built for SP1's statement under the judge's claim key, an operator
// answers a challenge with SP1's proof of the program with that key, and a checker proves a
// mismatch with SP1's proof of the rebuild program. On a public testnet the claim key is the
// reduced proof program's, in the build for the deployment's deposit unit. STUB: a local run that
// deploys SP1's judge itself can give it the stand-in claim program's key, whose proofs show nothing
// about a withdrawal. Making either proof takes a GPU, so a client
// reads them from a folder: one it lacks, it asks for with the prover's job that makes it
// (rust/circuit-check/script/src/bin/prove.rs), and it reads the proof once someone puts it there.
//
// STUB: where the judge is the stand-in, which takes a rebuild's values from one relayer, the
// circuits are built for the stand-in statement under its test key, and no client needs a proof.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeAbiParameters, parseAbiParameters, type AbiFunction, type Address, type Hex } from 'viem';
import { bytesToHex, equalBytes, hexToBytes } from './bytes.ts';
import type { CopyTools } from './circuitCopies.ts';
import type { CircuitProgram, Rebuilt, RebuildStatement } from './circuitProgram.ts';
import { hasFunction, loadArtifact, type Evm } from './evm.ts';
import { STAND_IN_STATEMENT } from './stage2Step3.ts';
import { readClaimProofs, sp1Statement, type ClaimProofSource } from './stage2Step5.ts';
import { programBuild, type BuildName } from './withdrawalProof.ts';

/** `Sp1MismatchJudge`, with the keys of the two programs it takes proofs of. */
export type Sp1Judge = { kind: 'sp1'; address: Address; claimKey: Uint8Array; programKey: Uint8Array };
/** STUB: `StubMismatchJudge`, with the one address it takes a rebuild's values from. */
export type StandInJudge = { kind: 'stand-in'; address: Address; relayer: Address };
export type Judge = Sp1Judge | StandInJudge;

/** The reduced proof program's builds, by their names in the pin file. */
const REDUCED_BUILDS: readonly BuildName[] = ['withdrawal', 'withdrawalTestnet4'];

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
const unprefixed = (text: string): Uint8Array => hexToBytes(text.replace(/^0x/, ''));

/** The judge the circuit check at `circuitCheck` names. */
export async function judgeOf(evm: Evm, circuitCheck: Address): Promise<Judge> {
  const address = (await evm.publicClient.readContract({ address: circuitCheck, abi: loadArtifact('CircuitCheck').abi, functionName: 'JUDGE', args: [] })) as Address;
  return readJudge(evm, address);
}

/** Which judge is at `address`, told by the claim key only SP1's judge has. */
export async function readJudge(evm: Evm, address: Address): Promise<Judge> {
  const read = (contract: string, functionName: string): Promise<unknown> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args: [] });
  if (await hasFunction(evm, address, 'Sp1MismatchJudge', 'CLAIM_KEY')) {
    const [claimKey, programKey] = await Promise.all([read('Sp1MismatchJudge', 'CLAIM_KEY'), read('Sp1MismatchJudge', 'PROGRAM_KEY')]);
    return { kind: 'sp1', address, claimKey: unprefixed(claimKey as Hex), programKey: unprefixed(programKey as Hex) };
  }
  return { kind: 'stand-in', address, relayer: (await read('StubMismatchJudge', 'RELAYER')) as Address };
}

/**
 * A client's tools for the circuits of a deployment with this judge: the statement they are built
 * for, and its key, written into `stateDir` the first time. With SP1's judge, proofs of the claim
 * program are read from `proofs` (`claimProofsIn`).
 */
export async function judgeTools(program: CircuitProgram, judge: Judge, stateDir: string, proofs: string): Promise<CopyTools> {
  const [statement, keyName] = judge.kind === 'sp1' ? [sp1Statement(claimProofsIn(proofs, judge.claimKey)), 'sp1-key.bin'] : [STAND_IN_STATEMENT, 'stand-in-key.bin'];
  const keyFile = join(stateDir, keyName);
  if (!existsSync(keyFile)) await statement.writeKey(program, keyFile);
  return { program, statement, keyFile };
}

/**
 * A client's need of an SP1 proof that is not in its folder yet: the prover's job that makes it,
 * as the arguments that follow the prover and the programs folder, and the file the client reads.
 */
export class ProofNeeded extends Error {
  constructor(
    readonly job: string[],
    readonly file: string,
  ) {
    super(`No SP1 proof in ${file} yet: the prover's job "${job.join(' ')}" makes it`);
  }
}

/**
 * The proofs of the program with the key `claimKey` in `folder`, in files named `claim*.json`, each a
 * list as the prover's `claim` and `withdrawal` jobs write one. The folder is read each time a proof
 * is looked for, so a proof put there after the client started is found. A file of proofs of another
 * program than `claimKey` is refused: a circuit takes such a proof as invalid, and its operator loses
 * the claim.
 *
 * A proof the folder lacks is asked for by the job that makes it. Where `claimKey` is that of a pinned
 * build of the reduced proof program, the proof is made from the input gathered for the paid
 * withdrawal behind the claim (`gatherWithdrawalProof` in src/withdrawalProof.ts), which the job names
 * by the file it is expected in. STUB: any other key is a build of the stand-in claim program, whose
 * proof is made from the circuit's ID alone.
 */
export function claimProofsIn(folder: string, claimKey: Uint8Array): ClaimProofSource {
  return {
    claimKey,
    proofOf: (id) => {
      const idHex = bytesToHex(id);
      const names = existsSync(folder) ? readdirSync(folder).filter((n) => n.startsWith('claim') && n.endsWith('.json')) : [];
      for (const name of names.sort()) {
        const proofs = readClaimProofs(join(folder, name));
        if (!equalBytes(proofs.claimKey, claimKey)) throw new Error(`${join(folder, name)} holds proofs of another program than the judge's claim program`);
        const posted = proofs.posted.get(idHex);
        if (posted) return posted;
      }
      const name = `claim-${idHex}.json`;
      const reduced = REDUCED_BUILDS.some((build) => equalBytes(claimKey, hexToBytes(programBuild(build).key.slice(2))));
      throw new ProofNeeded(reduced ? ['withdrawal', name, `withdrawal-input-${idHex}.json`] : ['claim', name, idHex], join(folder, name));
    },
  };
}

/**
 * The public values the judge checks a proof of a rebuild against: eleven words in Solidity's
 * standard encoding, of the claim program's key, the circuit's ID, the seed, the operator's key,
 * its address, and the six values the rebuild gave.
 */
export function rebuildWords(statement: RebuildStatement, rebuilt: Omit<Rebuilt, 'publicValues'>): Uint8Array {
  const encoded = encodeAbiParameters(parseAbiParameters('bytes32, bytes32, bytes32, bytes32, address, bytes32, bytes32, bytes32[3], bytes32'), [
    hex(statement.claimKey),
    hex(statement.id),
    hex(statement.seed),
    hex(statement.operatorKey),
    hex(statement.operator),
    hex(rebuilt.tables),
    hex(rebuilt.commitments),
    rebuilt.proofInputs.map(hex) as [Hex, Hex, Hex],
    hex(rebuilt.cancel),
  ]);
  return unprefixed(encoded);
}

/**
 * What `proveMismatch` takes as proof of what a copy rebuilds to, from the file the prover's
 * `rebuild` job wrote into `folder`: the values the rebuild gave and SP1's proof, in the standard
 * encoding the judge decodes. The file is checked first to hold a proof of the judge's rebuild
 * program and of this rebuild, since the judge takes no other. Throws `ProofNeeded` while the file
 * is missing.
 */
export function rebuildProofIn(folder: string, judge: Sp1Judge, statement: RebuildStatement, rebuilt: Omit<Rebuilt, 'publicValues'>): Hex {
  const idHex = bytesToHex(statement.id);
  const name = `rebuild-${idHex}.json`;
  const file = join(folder, name);
  if (!existsSync(file)) {
    const words = [statement.claimKey, statement.id, statement.seed, statement.operatorKey, statement.operator].map((b) => bytesToHex(b));
    throw new ProofNeeded(['rebuild', name, ...words], file);
  }
  const made = JSON.parse(readFileSync(file, 'utf8')) as { vkey: unknown; publicValues: unknown; proof: unknown };
  if (typeof made.vkey !== 'string' || typeof made.publicValues !== 'string' || typeof made.proof !== 'string') {
    throw new Error(`${file} is not a proof as the prover's rebuild job writes one`);
  }
  if (!equalBytes(unprefixed(made.vkey), judge.programKey)) throw new Error(`${file} is a proof of another program than the judge's rebuild program`);
  if (!equalBytes(unprefixed(made.publicValues), rebuildWords(statement, rebuilt))) throw new Error(`${file} is a proof of another rebuild than this copy's`);
  const shape = (loadArtifact('Sp1MismatchJudge').abi.find((item) => item.type === 'function' && item.name === 'rebuilt') as AbiFunction).outputs[0]!;
  return encodeAbiParameters(
    [shape, { type: 'bytes' }],
    [{ tables: hex(rebuilt.tables), commitments: hex(rebuilt.commitments), proofInputs: rebuilt.proofInputs.map(hex), cancel: hex(rebuilt.cancel) }, hex(unprefixed(made.proof))],
  );
}
