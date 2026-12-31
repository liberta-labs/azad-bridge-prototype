// Stage 2 build step 5 on regtest (SPEC.md section 12, "Stage 2 build order"): proofs from the
// prover through a circuit on Bitcoin. The steps are build step 3's (src/stage2Step3.ts). The
// circuits are built for the key of the last step of an SP1 proof and for the five public inputs
// of a proof of the claim program, an operator reveals an SP1 proof bit by bit, and a challenger
// evaluates the circuit on it.
//
// STUB: the claim program is a stand-in that commits a circuit's ID and checks nothing, because
// the real statement is stage 3's. The proofs are read from a file, because making one takes a
// GPU. The prover's `claim` job writes the file (rust/circuit-check/script/src/bin/prove.rs), for
// the IDs `provenIds` gives.
import { readFileSync } from 'node:fs';
import { bytesToHex, equalBytes, hexToBytes } from './bytes.ts';
import { circuitIdOf, claimInputs, writeSp1Key, writeSp1Proof, type CircuitPlace, type CircuitProgram } from './circuitProgram.ts';
import type { Config } from './config.ts';
import { PROVEN_PLACES, runStage2Step3, type CircuitStatement, type Stage2Step3Options, type Stage2Step3Report } from './stage2Step3.ts';

/** Proofs of the claim program: the program's key, and each proof under the circuit ID it was made for, in hex. */
export type ClaimProofs = { claimKey: Uint8Array; posted: Map<string, Uint8Array> };

const unprefixed = (hex: string): Uint8Array => hexToBytes(hex.replace(/^0x/, ''));

/**
 * Reads the file the prover's `claim` or `withdrawal` job writes: a list of `{vkey, id, publicValues, proof}`,
 * each in hex after `0x`. Every proof has to be of the same program, and of a run that committed
 * the ID it is listed under.
 */
export function readClaimProofs(file: string): ClaimProofs {
  const listed = JSON.parse(readFileSync(file, 'utf8')) as { vkey: string; id: string; publicValues: string; proof: string }[];
  if (!Array.isArray(listed) || listed.length === 0) throw new Error(`${file} lists no proof`);
  const claimKey = unprefixed(listed[0]!.vkey);
  const posted = new Map<string, Uint8Array>();
  for (const proof of listed) {
    const id = unprefixed(proof.id);
    if (!equalBytes(unprefixed(proof.vkey), claimKey)) throw new Error(`${file} holds proofs of more than one program`);
    if (!equalBytes(unprefixed(proof.publicValues), id)) throw new Error(`${file}: the proof listed under ${proof.id} is of a run that committed something else`);
    posted.set(bytesToHex(id), unprefixed(proof.proof));
  }
  return { claimKey, posted };
}

/** Where a statement's proofs of the claim program come from. */
export type ClaimProofSource = {
  /** The claim program's key, which every circuit is built for. */
  claimKey: Uint8Array;
  /** The proof made for the circuit with this ID. Throws when there is none. */
  proofOf(id: Uint8Array): Uint8Array;
};

/** The proofs one file of the prover's `claim` job holds. */
export function claimProofsFrom(proofs: ClaimProofs): ClaimProofSource {
  return {
    claimKey: proofs.claimKey,
    proofOf: (id) => {
      const posted = proofs.posted.get(bytesToHex(id));
      if (!posted) throw new Error(`No proof of the claim program for the circuit with ID ${bytesToHex(id)}`);
      return posted;
    },
  };
}

/** The statement that the program with the claim key committed a circuit's ID, proven with SP1. STUB where that is the stand-in claim program. */
export function sp1Statement(proofs: ClaimProofSource): CircuitStatement {
  return {
    writeKey: writeSp1Key,
    inputsOf: async (program, place) => claimInputs(program, proofs.claimKey, (await circuitIdOf(program, place)).id),
    writeProof: async (program, place, proofFile) => writeSp1Proof(program, proofs.proofOf((await circuitIdOf(program, place)).id), proofFile),
  };
}

/** The IDs of the two circuits whose proofs a run reveals, in hex, which the prover's `claim` job takes. */
export async function provenIds(program: CircuitProgram): Promise<{ honest: string; falseClaim: string }> {
  const idOf = async (place: CircuitPlace): Promise<string> => bytesToHex((await circuitIdOf(program, place)).id);
  return { honest: await idOf(PROVEN_PLACES.honest), falseClaim: await idOf(PROVEN_PLACES.falseClaim) };
}

export type Stage2Step5Options = Omit<Stage2Step3Options, 'statement'> & {
  /** The file of proofs of the claim program, as the prover's `claim` job writes it. */
  proofsFile: string;
};

export async function runStage2Step5(
  config: Config,
  log: (line: string) => void = () => {},
  options: Stage2Step5Options,
): Promise<Stage2Step3Report> {
  const { proofsFile, ...rest } = options;
  return runStage2Step3(config, log, { ...rest, statement: sp1Statement(claimProofsFrom(readClaimProofs(proofsFile))) });
}
