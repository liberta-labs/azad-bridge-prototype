// What a deployment's judge decides for its clients (src/judge.ts): the SP1 proofs they read from a
// folder, and the proof of a rebuild a checker sends. The proofs are the ones this project made
// with SP1's GPU prover: two of the claim program, and one of the rebuild program for the
// statement rust/circuit-check/fixtures/README.md names. The tests that run the circuit program run
// only when CIRCUIT_PROGRAM names it.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { circuitProgram, claimInputs, rebuildCircuit, rebuildFor, writeSp1Key, type RebuildStatement } from '../../src/circuitProgram.ts';
import { claimProofsIn, judgeTools, ProofNeeded, rebuildProofIn, rebuildWords, type Sp1Judge } from '../../src/judge.ts';
import { PROVEN_PLACES, STAND_IN_STATEMENT } from '../../src/stage2Step3.ts';
import { provenIds } from '../../src/stage2Step5.ts';
import { programBuild } from '../../src/withdrawalProof.ts';

const ready = Boolean(process.env.CIRCUIT_PROGRAM);
const unprefixed = (text: string): Uint8Array => hexToBytes(text.replace(/^0x/, ''));

const CLAIM_PROOFS = 'rust/circuit-check/fixtures/claim-proofs.json';
const REBUILD_PROOF = 'contracts/test/fixtures/sp1-rebuild.json';
const claims = JSON.parse(readFileSync(CLAIM_PROOFS, 'utf8')) as { vkey: string; id: string; proof: string }[];
const made = JSON.parse(readFileSync(REBUILD_PROOF, 'utf8')) as { vkey: string; publicValues: string; proof: string };
const claimKey = unprefixed(claims[0]!.vkey);

/** The statement the rebuild's proof was made for. */
const statement: RebuildStatement = {
  claimKey,
  id: new Uint8Array(32).fill(0x1d),
  seed: new Uint8Array(32).fill(0x5e),
  operatorKey: new Uint8Array(32).fill(0x33),
  operator: new Uint8Array(20).fill(0x44),
};
const REBUILD_FILE = `rebuild-${'1d'.repeat(32)}.json`;
/** What the rebuild gave: the last six of the eleven words its proof committed. */
const words = unprefixed(made.publicValues);
const word = (i: number): Uint8Array => words.subarray(32 * i, 32 * (i + 1));
const rebuilt = { tables: word(5), commitments: word(6), proofInputs: [word(7), word(8), word(9)], cancel: word(10) };
const judge: Sp1Judge = { kind: 'sp1', address: '0x0000000000000000000000000000000000000001', claimKey, programKey: unprefixed(made.vkey) };

const folders: string[] = [];
afterAll(() => folders.forEach((f) => rmSync(f, { recursive: true, force: true })));
function newFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'judge-'));
  folders.push(folder);
  return folder;
}

/** The need a call reports, which it must report. */
function needOf(call: () => unknown): ProofNeeded {
  try {
    call();
  } catch (err) {
    if (err instanceof ProofNeeded) return err;
    throw err;
  }
  throw new Error('The call needed no proof');
}

/** One bit of `bytes` changed. */
function changed(bytes: Uint8Array): Uint8Array {
  const out = Uint8Array.from(bytes);
  out[out.length - 1]! ^= 1;
  return out;
}

describe('proofs of the claim program in a folder', () => {
  it('are found under their circuit IDs, in a file put there after the client started', () => {
    const folder = newFolder();
    const source = claimProofsIn(folder, claimKey);
    expect(needOf(() => source.proofOf(unprefixed(claims[0]!.id)))).toBeInstanceOf(ProofNeeded);
    copyFileSync(CLAIM_PROOFS, join(folder, 'claim-proofs.json'));
    for (const claim of claims) expect(bytesToHex(source.proofOf(unprefixed(claim.id)))).toBe(claim.proof.slice(2));
  });

  it("name the prover's job for a circuit they hold no proof of", () => {
    const folder = newFolder();
    copyFileSync(CLAIM_PROOFS, join(folder, 'claim-proofs.json'));
    const id = 'ab'.repeat(32);
    const need = needOf(() => claimProofsIn(folder, claimKey).proofOf(unprefixed(id)));
    expect(need.job).toEqual(['claim', `claim-${id}.json`, id]);
    expect(need.file).toBe(join(folder, `claim-${id}.json`));
  });

  it("name the withdrawal job, with the input's file, where the judge takes a pinned build of the reduced proof program", () => {
    const id = 'ab'.repeat(32);
    for (const build of ['withdrawal', 'withdrawalTestnet4'] as const) {
      // An empty folder: a file of the claim program's proofs would be refused before any proof is looked for.
      const need = needOf(() => claimProofsIn(newFolder(), unprefixed(programBuild(build).key)).proofOf(unprefixed(id)));
      expect(need.job).toEqual(['withdrawal', `claim-${id}.json`, `withdrawal-input-${id}.json`]);
    }
  });

  it('refuse a file of another program, and leave alone files not named for claim proofs', () => {
    const folder = newFolder();
    writeFileSync(join(folder, REBUILD_FILE), '{}');
    copyFileSync(CLAIM_PROOFS, join(folder, 'claim-proofs.json'));
    const id = unprefixed(claims[0]!.id);
    expect(bytesToHex(claimProofsIn(folder, claimKey).proofOf(id))).toBe(claims[0]!.proof.slice(2));
    expect(() => claimProofsIn(folder, changed(claimKey)).proofOf(id)).toThrow(/another program than the judge's claim program/);
  });
});

describe('a proof of a rebuild for the judge', () => {
  it('is checked against the eleven words the rebuild program committed', () => {
    expect(bytesToHex(rebuildWords(statement, rebuilt))).toBe(made.publicValues.slice(2));
  });

  it("is sent as the rebuild's values followed by SP1's proof", () => {
    const folder = newFolder();
    copyFileSync(REBUILD_PROOF, join(folder, REBUILD_FILE));
    const encoded = unprefixed(rebuildProofIn(folder, judge, statement, rebuilt));
    const at = (i: number): string => bytesToHex(encoded.subarray(32 * i, 32 * (i + 1)));
    // The struct's six words in place, then where the proof's bytes start, their length and the bytes.
    expect([0, 1, 2, 3, 4, 5].map(at)).toEqual([5, 6, 7, 8, 9, 10].map((i) => bytesToHex(word(i))));
    const proof = unprefixed(made.proof);
    expect(BigInt(`0x${at(6)}`)).toBe(7n * 32n);
    expect(BigInt(`0x${at(7)}`)).toBe(BigInt(proof.length));
    expect(bytesToHex(encoded.subarray(8 * 32, 8 * 32 + proof.length))).toBe(bytesToHex(proof));
  });

  it("names the prover's job while the proof is missing", () => {
    const folder = newFolder();
    const need = needOf(() => rebuildProofIn(folder, judge, statement, rebuilt));
    expect(need.job).toEqual(['rebuild', REBUILD_FILE, bytesToHex(claimKey), '1d'.repeat(32), '5e'.repeat(32), '33'.repeat(32), '44'.repeat(20)]);
    expect(need.file).toBe(join(folder, REBUILD_FILE));
  });

  it('is refused when it is of another program, of another rebuild, or not a proof', () => {
    const folder = newFolder();
    const file = join(folder, REBUILD_FILE);
    copyFileSync(REBUILD_PROOF, file);
    expect(() => rebuildProofIn(folder, { ...judge, programKey: changed(judge.programKey) }, statement, rebuilt)).toThrow(/another program/);
    expect(() => rebuildProofIn(folder, judge, { ...statement, seed: changed(statement.seed) }, rebuilt)).toThrow(/another rebuild/);
    expect(() => rebuildProofIn(folder, judge, statement, { ...rebuilt, cancel: changed(rebuilt.cancel) })).toThrow(/another rebuild/);
    writeFileSync(file, JSON.stringify({ vkey: made.vkey }));
    expect(() => rebuildProofIn(folder, judge, statement, rebuilt)).toThrow(/not a proof/);
  });
});

describe.skipIf(!ready)("the judge's statement, with the circuit program", () => {
  it('a checker compares an opened copy with what the rebuild program gives inside a proof', async () => {
    const program = circuitProgram();
    const keyFile = join(newFolder(), 'sp1-key.bin');
    await writeSp1Key(program, keyFile);
    const proven = await rebuildCircuit(program, statement);
    expect(bytesToHex(proven.publicValues)).toBe(made.publicValues.slice(2));
    expect(bytesToHex(rebuildWords(statement, proven))).toBe(bytesToHex(proven.publicValues));
    const compared = await rebuildFor(program, keyFile, statement.seed, statement.operatorKey, statement.operator, await claimInputs(program, claimKey, statement.id));
    const values = (r: typeof compared): string[] => [r.tables, r.commitments, ...r.proofInputs, r.cancel].map((b) => bytesToHex(b));
    expect(values(compared)).toEqual(values(proven));
  }, 120_000);

  it("with SP1's judge, a client builds for SP1's key and answers with claim proofs from its folder", async () => {
    const program = circuitProgram();
    const state = newFolder();
    const proofs = join(state, 'sp1-proofs');
    const tools = await judgeTools(program, judge, state, proofs);
    expect(tools.keyFile).toBe(join(state, 'sp1-key.bin'));
    expect(existsSync(tools.keyFile)).toBe(true);

    const { honest } = await provenIds(program);
    expect(await tools.statement.inputsOf(program, PROVEN_PLACES.honest)).toEqual(await claimInputs(program, claimKey, unprefixed(honest)));
    const proofFile = join(state, 'honest.proof');
    const need = await tools.statement.writeProof(program, PROVEN_PLACES.honest, proofFile).catch((err: unknown) => err);
    expect(need).toBeInstanceOf(ProofNeeded);
    expect((need as ProofNeeded).job).toEqual(['claim', `claim-${honest}.json`, honest]);

    mkdirSync(proofs);
    copyFileSync(CLAIM_PROOFS, join(proofs, 'claim-proofs.json'));
    await tools.statement.writeProof(program, PROVEN_PLACES.honest, proofFile);
    expect(existsSync(proofFile)).toBe(true);
  }, 120_000);

  it('with the stand-in judge, a client builds for the stand-in statement under its test key', async () => {
    const state = newFolder();
    const tools = await judgeTools(circuitProgram(), { kind: 'stand-in', address: judge.address, relayer: judge.address }, state, join(state, 'sp1-proofs'));
    expect(tools.statement).toBe(STAND_IN_STATEMENT);
    expect(tools.keyFile).toBe(join(state, 'stand-in-key.bin'));
    expect(existsSync(tools.keyFile)).toBe(true);
  }, 60_000);
});
