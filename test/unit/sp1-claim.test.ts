// SP1 proofs through a circuit, with the circuit program run the way a client runs it. They need
// the program built from rust/circuit, so the tests run only when CIRCUIT_PROGRAM names it.
//
// The proof is the one this project made with SP1's GPU prover, of a program that committed 32
// bytes. Those bytes stand in for a circuit's ID here, and that program for the claim program.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterAll, describe, expect, it } from 'vitest';
import { bytesToHex, equalBytes, hexToBytes } from '../../src/bytes.ts';
import {
  buildCircuit,
  circuitProgram,
  claimInputs,
  evaluateCircuit,
  readSecrets,
  rebuildCircuit,
  revealProof,
  writeSp1Key,
  writeSp1Proof,
} from '../../src/circuitProgram.ts';
import { stubOperatorSecret } from '../../src/config.ts';
import { PROVEN_PLACES } from '../../src/stage2Step3.ts';
import { claimProofsFrom, provenIds, readClaimProofs, sp1Statement } from '../../src/stage2Step5.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM);
/** The EVM address of the operator the circuits are built for, which names the namespace of their blobs. */
const operator = new Uint8Array(20).fill(0x44);
const own = JSON.parse(readFileSync('rust/sp1-proof-check/fixtures/own-v6.10-groth16-proof.json', 'utf8')) as {
  vkey: string;
  publicValues: string;
  proof: string;
};

describe('a file of claim proofs', () => {
  const folder = mkdtempSync(join(tmpdir(), 'claim-proofs-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'proofs.json');
  const listed = { vkey: own.vkey, id: own.publicValues, publicValues: own.publicValues, proof: own.proof };

  it('gives the program and each proof under its ID', () => {
    writeFileSync(file, JSON.stringify([listed]));
    const proofs = readClaimProofs(file);
    expect(bytesToHex(proofs.claimKey)).toBe(own.vkey.slice(2));
    expect([...proofs.posted.keys()]).toEqual([own.publicValues.slice(2)]);
    expect(bytesToHex(proofs.posted.get(own.publicValues.slice(2))!)).toBe(own.proof.slice(2));
  });

  it('is refused when it is empty, mixes programs, or lists a proof under an ID its run did not commit', () => {
    writeFileSync(file, '[]');
    expect(() => readClaimProofs(file)).toThrow(/lists no proof/);
    writeFileSync(file, JSON.stringify([listed, { ...listed, vkey: `0x${'11'.repeat(32)}` }]));
    expect(() => readClaimProofs(file)).toThrow(/more than one program/);
    writeFileSync(file, JSON.stringify([{ ...listed, id: `0x${'22'.repeat(32)}` }]));
    expect(() => readClaimProofs(file)).toThrow(/committed something else/);
  });
});

describe.skipIf(!ready)('an SP1 proof and a circuit', () => {
  const folder = mkdtempSync(join(tmpdir(), 'sp1-claim-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const claimKey = hexToBytes(own.vkey.slice(2));
  const id = hexToBytes(own.publicValues.slice(2));
  const posted = hexToBytes(own.proof.slice(2));
  const operatorKey = pubSchnorr(stubOperatorSecret(0));

  it('the proof goes through the circuit built for what its program committed, and through no other', async () => {
    const program = circuitProgram();
    const keyFile = join(folder, 'key.bin');
    await writeSp1Key(program, keyFile);
    const proofFile = join(folder, 'proof.bin');
    await writeSp1Proof(program, posted, proofFile);

    const inputs = await claimInputs(program, claimKey, id);
    expect(inputs).toHaveLength(5);
    expect(inputs[0]).toBe(own.vkey.slice(2));
    // The exit code and the nonce every circuit is built for.
    expect(inputs[2]).toBe('00'.repeat(32));
    expect(inputs[4]).toBe('00'.repeat(32));

    const other = Uint8Array.from(id);
    other[31]! ^= 1;
    const seed = sha256(id);
    for (const [name, circuitId, valid] of [['own', id, true], ['other', other, false]] as const) {
      const circuitInputs = await claimInputs(program, claimKey, circuitId);
      const circuit = await buildCircuit(program, { keyFile, seed, operatorKey, operator, folder: join(folder, name), inputs: circuitInputs });
      const revealedFile = join(folder, `${name}-revealed.json`);
      await revealProof(program, circuit.secretsFile, proofFile, revealedFile);
      const outcome = await evaluateCircuit(program, {
        keyFile,
        tablesFile: circuit.tablesFile,
        tablesHash: circuit.entry.tables,
        tablesKey: readSecrets(circuit.secretsFile).tablesKey,
        revealedFile,
        inputs: circuitInputs,
      });
      expect(outcome.result).toBe(valid ? 'valid' : 'invalid');
      if (outcome.result === 'invalid') expect(equalBytes(sha256(outcome.secret), circuit.entry.cancel)).toBe(true);

      // A rebuild from the seed shows the hashes the entry posts.
      const rebuilt = await rebuildCircuit(program, { claimKey, id: circuitId, seed, operatorKey, operator });
      expect(equalBytes(rebuilt.tables, circuit.entry.tables)).toBe(true);
      expect(equalBytes(rebuilt.commitments, circuit.entry.commitments)).toBe(true);
      expect(equalBytes(rebuilt.cancel, circuit.entry.cancel)).toBe(true);
      expect(rebuilt.proofInputs.map(bytesToHex)).toEqual(circuit.entry.proofInputs.map(bytesToHex));
      expect(rebuilt.publicValues).toHaveLength(11 * 32);
    }
  }, 300_000);

  it('a proof under another key is not written, and a statement names the circuit it has no proof for', async () => {
    const program = circuitProgram();
    const changed = Uint8Array.from(posted);
    changed[0]! ^= 1;
    await expect(writeSp1Proof(program, changed, join(folder, 'changed.bin'))).rejects.toThrow(/circuit sp1-proof/);

    const statement = sp1Statement(claimProofsFrom({ claimKey, posted: new Map([[bytesToHex(id), posted]]) }));
    const ids = await provenIds(program);
    expect(ids.honest).not.toBe(ids.falseClaim);
    expect((await statement.inputsOf(program, PROVEN_PLACES.honest))[0]).toBe(own.vkey.slice(2));
    await expect(statement.writeProof(program, PROVEN_PLACES.honest, join(folder, 'none.bin'))).rejects.toThrow(
      `No proof of the claim program for the circuit with ID ${ids.honest}`,
    );
  }, 60_000);
});
