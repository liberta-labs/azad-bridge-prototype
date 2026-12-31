// The rental of a GPU for one job of the prover (src/gpuRental.ts), against a pod that exists
// only in this file: it keeps what is uploaded to it and answers the commands the rental sends.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callsOf, defaultCapMinutes, mostItCanCost, planOf, proverCommands, rent, type ExecResult, type Pods, type RentOptions } from '../../src/gpuRental.ts';

const hex = (byte: string, count: number): string => byte.repeat(count);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0, timedOut: false });

/** A pod in memory. `exitCode` is what its job ends with, and `removable` whether a removal takes. */
function fakePods(settings: { exitCode?: string; removable?: boolean; proof?: Uint8Array } = {}) {
  const proof = settings.proof ?? new TextEncoder().encode('{"proof":"0x01"}');
  const state = { created: 0, removed: 0, exists: false, uploaded: '', started: [] as string[], looks: 0 };
  const pods: Pods = {
    price: async () => 0.89,
    create: async () => {
      state.created++;
      state.exists = true;
      return 'pod-1';
    },
    status: async () => 'RUNNING',
    exec: async (_id, command) => {
      const script = command[2] ?? '';
      if (command[0] === 'true') return ok();
      if (script.includes('printf %s "$piece"')) state.uploaded += command.slice(5).join('');
      else if (script.includes('base64 -d')) return ok(`${sha256(Buffer.from(state.uploaded, 'base64'))}\n`);
      else if (script.includes('nohup')) state.started = command.slice(5);
      else if (script.includes('exit-code')) return ok(++state.looks < 2 ? 'building\n' : `done\n${settings.exitCode ?? '0'}\n`);
      else if (script.includes('base64 -w0')) return ok(`${sha256(proof)}\n${Buffer.from(proof).toString('base64')}`);
      else if (script.includes('tail -n 25')) return ok('the job said why\n');
      return ok();
    },
    remove: async () => {
      state.removed++;
      if (settings.removable ?? true) state.exists = false;
    },
    exists: async () => state.exists,
  };
  return { pods, state, proof };
}

describe('renting a GPU for a job of the prover', () => {
  const folders: string[] = [];
  const outputIn = (): string => {
    const folder = mkdtempSync(join(tmpdir(), 'azad-rent-test-'));
    folders.push(folder);
    return join(folder, 'proofs', 'proof.json');
  };
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  const options = (pods: Pods, output: string, more: Partial<RentOptions> = {}): RentOptions => ({
    pods,
    plan: planOf(['claim', output, hex('0a', 32)]),
    bundle: new Uint8Array(20_000).map((_, i) => (i * 7) % 251),
    gpu: 'NVIDIA GeForce RTX 4090',
    image: 'an-image',
    capSeconds: 3600,
    prover: 'cuda',
    guard: true,
    confirm: async () => true,
    log: () => {},
    pollMs: 1,
    sleep: async () => {},
    ...more,
  });

  it('names a job as the prover takes it, with files as they are on the pod', () => {
    const plan = planOf(['withdrawal', 'proofs.json', 'a.json', 'b.json']);
    expect(plan.remoteArgs).toEqual(['withdrawal', 'out/proof.json', 'in/0.json', 'in/1.json']);
    expect(plan.inputs).toEqual([
      { local: 'a.json', remote: 'in/0.json' },
      { local: 'b.json', remote: 'in/1.json' },
    ]);
    expect(planOf(['claim', 'p.json', hex('1d', 32)]).remoteArgs).toEqual(['claim', 'out/proof.json', hex('1d', 32)]);
    expect(() => planOf(['claim', 'p.json', '0x1d'])).toThrow(/hex/);
    expect(() => planOf(['rebuild', 'p.json', 'aa', 'bb'])).toThrow(/rebuild takes/);
    expect(() => planOf(['wrap', 'p.json', 'aa'])).toThrow(/one of/);
    expect(() => planOf(['claim', 'p.json'])).toThrow(/arguments/);
  });

  it('cuts an upload into arguments Runpod takes, and says what a cap can cost', () => {
    const text = 'x'.repeat(4000 * 61 + 5);
    const calls = callsOf(text);
    expect(calls.length).toBe(2);
    expect(calls.flat().every((piece) => piece.length <= 4096)).toBe(true);
    expect(calls.flat().join('')).toBe(text);
    expect(mostItCanCost(0.89, 3600)).toBeCloseTo(0.89);
    expect(mostItCanCost(0.89, 900)).toBeCloseTo(0.2225);
  });

  it('caps a rebuild at two hours and every other job at one where no cap is named', () => {
    expect(defaultCapMinutes('rebuild')).toBe(120);
    expect(defaultCapMinutes('claim')).toBe(60);
    expect(defaultCapMinutes('withdrawal')).toBe(60);
  });

  it('gives commands for the jobs a run lists, whose words the rental takes, with every file in the proofs folder', () => {
    const wordsOf = (job: string[]): string[][] =>
      proverCommands(job, '.state/run/sp1-proofs').map(({ command }) => command.slice(command.indexOf(` ${job[0]} `) + 1).split(' '));
    const id = hex('1d', 32);
    const rebuild = [hex('aa', 32), id, hex('bb', 32), hex('cc', 32), hex('dd', 20)];
    const expected: [string[], string[]][] = [
      [['claim', 'claim-1.json', id], ['claim', '.state/run/sp1-proofs/claim-1.json', id]],
      [
        ['withdrawal', 'claim-withdrawal-0.json', 'withdrawal-input-0.json'],
        ['withdrawal', '.state/run/sp1-proofs/claim-withdrawal-0.json', '.state/run/sp1-proofs/withdrawal-input-0.json'],
      ],
      [['rebuild', 'rebuild-1.json', ...rebuild], ['rebuild', '.state/run/sp1-proofs/rebuild-1.json', ...rebuild]],
    ];
    for (const [job, words] of expected) {
      expect(wordsOf(job)).toEqual([words, words, words]);
      const plan = planOf(words);
      expect(plan.job).toBe(job[0]);
      expect(plan.output).toBe(words[1]);
    }
    expect(proverCommands(['claim', 'claim-1.json', id], 'p').map(({ command }) => command)).toEqual([
      `azad rent-gpu claim p/claim-1.json ${id}`,
      `docker compose -f docker/run/compose.yaml --profile gpu run --rm prover claim p/claim-1.json ${id}`,
      `npm run gpu:rent -- claim p/claim-1.json ${id}`,
    ]);
  });

  it('uploads the whole bundle, runs the job under the guard, brings the proof back and removes the pod', async () => {
    const { pods, state, proof } = fakePods();
    const output = outputIn();
    const opts = options(pods, output);
    const result = await rent(opts);
    expect(Buffer.from(state.uploaded, 'base64').equals(Buffer.from(opts.bundle))).toBe(true);
    expect(state.started.slice(0, 5)).toEqual(['bash', 'pod-guard.sh', '3600', '600', '/workspace/job/guard.log']);
    expect(state.started.slice(5)).toEqual(['bash', 'pod-job.sh', '/workspace/job', 'cuda', 'claim', 'out/proof.json', hex('0a', 32)]);
    expect(readFileSync(output).equals(Buffer.from(proof))).toBe(true);
    expect(result).toEqual({ pod: 'pod-1', sha256: sha256(proof) });
    expect(state.exists).toBe(false);
  });

  it('rents nothing where the tester declines the price', async () => {
    const { pods, state } = fakePods();
    const seen: number[] = [];
    const result = await rent(options(pods, outputIn(), { confirm: async (price, most) => (seen.push(price, most), false) }));
    expect(result).toBeUndefined();
    expect(seen).toEqual([0.89, 0.89]);
    expect(state.created).toBe(0);
  });

  it('removes the pod when the job fails, and says how the job ended', async () => {
    const { pods, state } = fakePods({ exitCode: '101' });
    await expect(rent(options(pods, outputIn()))).rejects.toThrow(/exit 101[\s\S]*the job said why/);
    expect(state.exists).toBe(false);
    expect(state.removed).toBe(1);
  });

  it('names a pod it could not remove', async () => {
    const { pods, state } = fakePods({ removable: false });
    await expect(rent(options(pods, outputIn()))).rejects.toThrow(/POD pod-1 COULD NOT BE REMOVED/);
    expect(state.removed).toBe(5);
  });
});
