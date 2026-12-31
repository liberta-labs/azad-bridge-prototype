// Renting a GPU for one job of the prover (rust/circuit-check/script's `prove`): the run's side of
// it, which a tester starts with their own Runpod key (src/bin/rent-gpu.ts). It says what the pod
// can cost before it rents one, uploads the sources `prove` builds from, the pinned programs and
// the job's inputs, runs docker/prover/pod-job.sh there, brings the proof back, and removes the
// pod whether the job worked or not.
//
// The pod is reached through Runpod's API alone: its exec call runs a command in the pod with no
// SSH key. Three things stop the pod if this process dies first: the stop time given at its
// creation, a timer in its start command, and rust/scripts/pod-guard.sh around the job.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** What a command run in a pod gave back. */
export type ExecResult = { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean };

/** What a pod is created with. */
export type PodSpec = {
  name: string;
  gpu: string;
  image: string;
  /** How long the pod may run, in seconds, before it is stopped whatever it is doing. */
  capSeconds: number;
};

/** The calls the rental makes on whoever rents out the machine. */
export interface Pods {
  /** The GPU type's price in dollars an hour. */
  price(gpu: string): Promise<number>;
  /** Rents a pod and gives its ID. It bills from this call on. */
  create(spec: PodSpec): Promise<string>;
  /** The pod's status, RUNNING once its container can be reached. */
  status(id: string): Promise<string>;
  /** Runs one command in the pod, without a shell. It waits at most `timeoutSeconds`, 25 at the most. */
  exec(id: string, command: string[], timeoutSeconds?: number): Promise<ExecResult>;
  /** Removes the pod, which ends its charges. Removing a pod that is gone is no error. */
  remove(id: string): Promise<void>;
  /** Whether the pod still exists. */
  exists(id: string): Promise<boolean>;
}

/** The folder a rented pod works in. It is on the pod's volume, which a stop keeps. */
export const REMOTE_FOLDER = '/workspace/job';
/** An exec argument holds at most 4,096 characters, by Runpod's API. */
const CHUNK_CHARS = 4000;
/** Arguments of upload in one exec call, which keeps a call's body near a quarter of a megabyte. */
const CHUNKS_PER_CALL = 60;
/** The jobs `prove` takes, and at which argument each one's proof file is. */
const JOBS = ['claim', 'withdrawal', 'rebuild'] as const;
export type Job = (typeof JOBS)[number];

/** A job as `prove` takes it on the pod, with the files that go up and the one that comes back. */
export type JobPlan = {
  job: Job;
  /** The job's arguments with every file named as it is inside the pod's folder. */
  remoteArgs: string[];
  /** Input files: where each is here, and its name inside the pod's folder. */
  inputs: { local: string; remote: string }[];
  /** Where the proof file is written here. */
  output: string;
};

/**
 * Reads a job as the commands `npm run testnet:stage2 -- jobs` prints give it (`proverCommands`): `claim <proofs file> <id>...`,
 * `withdrawal <proofs file> <input file>...`, or `rebuild <proof file>` and its five values.
 */
export function planOf(args: string[]): JobPlan {
  const [job, output, ...rest] = args;
  if (!JOBS.includes(job as Job)) throw new Error(`The job is one of ${JOBS.join(', ')}, not "${job ?? ''}"`);
  if (!output) throw new Error(`${job} needs the file its proof goes to`);
  if (rest.length === 0) throw new Error(`${job} needs its arguments after the proof file`);
  if (job === 'rebuild' && rest.length !== 5) throw new Error('rebuild takes the claim program key, the circuit ID, the seed, the operator key and the operator');
  const inputs = job === 'withdrawal' ? rest.map((local, i) => ({ local, remote: `in/${i}.json` })) : [];
  const values = job === 'withdrawal' ? inputs.map((input) => input.remote) : rest;
  for (const value of job === 'withdrawal' ? [] : values) {
    if (!/^[0-9a-fA-F]+$/.test(value)) throw new Error(`"${value}" is not hex with no prefix`);
  }
  return { job: job as Job, remoteArgs: [job as Job, 'out/proof.json', ...values], inputs, output };
}

/**
 * The longest a pod may run for a job where the tester names no cap, in minutes. A rebuild's proof takes
 * about an hour, after the minutes it takes to build `prove` on the pod.
 */
export function defaultCapMinutes(job: Job): number {
  return job === 'rebuild' ? 120 : 60;
}

/**
 * The commands that make a job a run waits on, one for each place a tester may have the prover. `job` is
 * as the run lists it, with each file named inside `folder`, the run's proofs folder as a path from the
 * project's folder: all three commands work from there, the first two in the run image's files.
 */
export function proverCommands(job: string[], folder: string): { where: string; command: string }[] {
  const [name = '', output = '', ...rest] = job;
  const inFolder = (file: string): string => `${folder}/${file}`;
  const words = [name, inFolder(output), ...(name === 'withdrawal' ? rest.map(inFolder) : rest)].join(' ');
  return [
    { where: 'in the run image, on a rented GPU', command: `azad rent-gpu ${words}` },
    { where: "for the run image, on the host's NVIDIA GPU", command: `docker compose -f docker/run/compose.yaml --profile gpu run --rm prover ${words}` },
    { where: 'from a checkout, on a rented GPU', command: `npm run gpu:rent -- ${words}` },
  ];
}

/** The most a pod can cost in dollars: its price for every second up to the cap. */
export function mostItCanCost(pricePerHour: number, capSeconds: number): number {
  return (pricePerHour * capSeconds) / 3600;
}

/** Text cut into the pieces one exec call carries, each piece short enough for one argument. */
export function callsOf(text: string, chunk = CHUNK_CHARS, perCall = CHUNKS_PER_CALL): string[][] {
  const pieces: string[] = [];
  for (let at = 0; at < text.length; at += chunk) pieces.push(text.slice(at, at + chunk));
  const calls: string[][] = [];
  for (let at = 0; at < pieces.length; at += perCall) calls.push(pieces.slice(at, at + perCall));
  return calls;
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Where the files a pod needs are on this machine. */
export type Sources = {
  /** The project's folder, which holds rust/ and docker/prover/. */
  project: string;
  /** The folder with rebuild.elf, claim.elf and withdrawal.elf, the pinned programs. */
  programs: string;
};

/**
 * The archive a pod is sent: the sources `prove` builds from, the pinned programs with their
 * checksums, the two scripts, and the job's inputs under the names the plan gave them.
 */
export function bundleOf(sources: Sources, plan: JobPlan): Uint8Array {
  const stage = mkdtempSync(join(tmpdir(), 'azad-rent-'));
  try {
    const rust = join(sources.project, 'rust');
    mkdirSync(join(stage, 'rust'), { recursive: true });
    cpSync(join(rust, 'rust-toolchain.toml'), join(stage, 'rust', 'rust-toolchain.toml'));
    // `prove` is a member of circuit-check's workspace, one of whose members builds on celestia.
    // Build output and the rebuild program's own workspace stay behind.
    const skip = /[\\/](target|program)$/;
    cpSync(join(rust, 'circuit-check'), join(stage, 'rust', 'circuit-check'), { recursive: true, filter: (from) => !skip.test(from) });
    cpSync(join(rust, 'celestia'), join(stage, 'rust', 'celestia'), { recursive: true, filter: (from) => !skip.test(from) });
    mkdirSync(join(stage, 'programs'));
    for (const name of ['rebuild.elf', 'claim.elf', 'withdrawal.elf']) cpSync(join(sources.programs, name), join(stage, 'programs', name));
    cpSync(join(sources.project, 'docker', 'prover', 'programs.sha256'), join(stage, 'programs', 'programs.sha256'));
    cpSync(join(sources.project, 'docker', 'prover', 'pod-job.sh'), join(stage, 'pod-job.sh'));
    cpSync(join(rust, 'scripts', 'pod-guard.sh'), join(stage, 'pod-guard.sh'));
    mkdirSync(join(stage, 'in'));
    for (const input of plan.inputs) cpSync(input.local, join(stage, input.remote));
    // tar is given the folder as its working directory, so no path of this machine goes into it.
    return execFileSync('tar', ['-czf', '-', '.'], { cwd: stage, maxBuffer: 256 * 1024 * 1024 });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** A script file of a Windows checkout has CRLF line ends, which a shell on the pod cannot run. */
const LF_SCRIPTS = ['pod-job.sh', 'pod-guard.sh', 'programs/programs.sha256'];

export type RentOptions = {
  pods: Pods;
  plan: JobPlan;
  bundle: Uint8Array;
  gpu: string;
  image: string;
  capSeconds: number;
  /** "cuda" on a rented GPU. "mock" makes no proof, for a machine with none. */
  prover: 'cuda' | 'mock';
  /** Whether the job runs under pod-guard, which only works on a Runpod pod. */
  guard: boolean;
  /** Asked once, with the price and the most the pod can cost, before anything is rented. */
  confirm: (pricePerHour: number, mostDollars: number) => Promise<boolean>;
  log: (line: string) => void;
  /** Milliseconds between two looks at a pod. */
  pollMs?: number;
  /** The most pieces of the upload one exec call carries, where the default is too many for whatever carries the call. */
  piecesPerCall?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const shell = (script: string, ...args: string[]): string[] => ['sh', '-c', script, 'sh', ...args];

/** Runs a short command in the pod and fails unless it ended with exit code 0. */
async function run(pods: Pods, id: string, command: string[], what: string): Promise<string> {
  const result = await pods.exec(id, command, 25);
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(`${what} failed on the pod (${result.timedOut ? 'no answer in time' : `exit ${result.exitCode}`}): ${(result.stderr || result.stdout).trim().slice(-400)}`);
  }
  return result.stdout;
}

/**
 * Rents a pod, runs the plan's job on it and writes the proof file here. The pod is removed
 * before this returns or throws, and a pod that could not be removed is named in the error.
 * Returns the pod's ID and the proof file's SHA-256, or nothing where the tester declined.
 */
export async function rent(options: RentOptions): Promise<{ pod: string; sha256: string } | undefined> {
  const { pods, plan, bundle, capSeconds, log } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 20_000;

  const price = await pods.price(options.gpu);
  if (!(await options.confirm(price, mostItCanCost(price, capSeconds)))) return undefined;

  const started = now();
  const deadline = started + capSeconds * 1000;
  // The name carries nothing of the project: it is shown to whoever runs the machines.
  const id = await pods.create({ name: `prover-${started.toString(36)}`, gpu: options.gpu, image: options.image, capSeconds });
  log(`pod ${id} rented, at $${price.toFixed(2)} an hour`);
  let failure: unknown;
  let proof: { pod: string; sha256: string } | undefined;
  try {
    // A pod says RUNNING a little before its container takes a command.
    for (;;) {
      if (now() > deadline) throw new Error('the pod did not start before its cap');
      const status = await pods.status(id);
      if (status === 'RUNNING') {
        const probe = await pods.exec(id, ['true'], 10).catch(() => undefined);
        if (probe?.exitCode === 0) break;
      } else if (status !== 'PROVISIONING' && status !== 'STARTING') {
        throw new Error(`the pod is ${status}`);
      }
      await sleep(pollMs);
    }
    log('pod running, uploading');

    const packed = `${REMOTE_FOLDER}.tgz.b64`;
    await run(pods, id, shell(`mkdir -p "$1" && : > "$2"`, REMOTE_FOLDER, packed), 'making the folder');
    for (const pieces of callsOf(Buffer.from(bundle).toString('base64'), CHUNK_CHARS, options.piecesPerCall ?? CHUNKS_PER_CALL)) {
      await run(pods, id, shell(`out="$1"; shift; for piece in "$@"; do printf %s "$piece"; done >> "$out"`, packed, ...pieces), 'the upload');
    }
    const unpack = `base64 -d "$2" > "$1.tgz" && sha256sum "$1.tgz" | cut -d" " -f1 && tar -xzf "$1.tgz" -C "$1" && cd "$1" && sed -i 's/\\r$//' ${LF_SCRIPTS.join(' ')} && rm -f "$2"`;
    const arrived = (await run(pods, id, shell(unpack, REMOTE_FOLDER, packed), 'unpacking')).trim().split('\n')[0];
    if (arrived !== sha256(bundle)) throw new Error('the upload arrived changed');

    // The job runs detached, since an exec call waits half a minute at most, and leaves its exit
    // code in a file. Under pod-guard the pod turns itself off once the job has ended and the
    // grace time has passed, and at the cap whatever the job is doing.
    const job = ['bash', 'pod-job.sh', REMOTE_FOLDER, options.prover, ...plan.remoteArgs];
    const guarded = options.guard ? ['bash', 'pod-guard.sh', String(capSeconds), '600', `${REMOTE_FOLDER}/guard.log`, ...job] : job;
    const start = `cd "$1" && shift && (nohup sh -c '"$@" > job.log 2>&1; echo $? > exit-code' sh "$@" > /dev/null 2>&1 &)`;
    await run(pods, id, shell(start, REMOTE_FOLDER, ...guarded), 'starting the job');
    log('job started');

    let shown = '';
    for (;;) {
      await sleep(pollMs);
      // One line for the log's last line, empty where there is none yet, and then the exit code
      // once the job has left one.
      const look = await pods.exec(id, shell(`cd "$1" && printf '%s\\n' "$(tail -n 1 job.log 2>/dev/null | tr -d '\\r')"; cat exit-code 2>/dev/null; true`, REMOTE_FOLDER), 20).catch(() => undefined);
      if (look && look.exitCode === 0) {
        const [last = '', code = ''] = look.stdout.split('\n');
        if (last && last !== shown) log(`  ${last.slice(0, 160)}`);
        shown = last;
        if (code.trim() !== '') {
          if (code.trim() !== '0') {
            const tail = await pods.exec(id, shell(`tail -n 25 "$1/job.log"`, REMOTE_FOLDER), 20).catch(() => undefined);
            throw new Error(`the job ended with exit ${code.trim()}:\n${tail?.stdout ?? ''}`);
          }
          break;
        }
      }
      if (now() > deadline) throw new Error('the job did not end before the cap');
    }

    // The proof is a small file, so it comes back in one answer, checked against its hash there.
    const back = await run(pods, id, shell(`cd "$1" && sha256sum out/proof.json | cut -d" " -f1 && base64 -w0 out/proof.json`, REMOTE_FOLDER), 'reading the proof');
    const [hash = '', encoded = ''] = back.trim().split('\n');
    const bytes = Buffer.from(encoded, 'base64');
    if (sha256(bytes) !== hash) throw new Error('the proof arrived changed');
    mkdirSync(dirname(resolve(plan.output)), { recursive: true });
    writeFileSync(plan.output, bytes);
    proof = { pod: id, sha256: hash };
    log(`proof written to ${plan.output}`);
  } catch (error) {
    failure = error;
  }

  // Whatever happened, the pod goes, and the removal is read back.
  let gone = false;
  for (let attempt = 0; attempt < 5 && !gone; attempt++) {
    await pods.remove(id).catch(() => undefined);
    gone = !(await pods.exists(id).catch(() => true));
    if (!gone) await sleep(pollMs);
  }
  if (!gone) {
    throw new Error(`POD ${id} COULD NOT BE REMOVED and may still be billed: remove it in Runpod's console.${failure ? ` The job had failed: ${String(failure)}` : ''}`);
  }
  log(`pod ${id} removed, ${Math.ceil((now() - started) / 60000)} minutes after it was rented`);
  if (failure) throw failure;
  return proof;
}

/** Runpod's API, with the tester's own key. */
export function runpod(apiKey: string, request: typeof fetch = fetch): Pods {
  const call = async (method: string, path: string, body?: unknown): Promise<Response> =>
    request(`https://api.runpod.io/v2${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await call(method, path, body);
    if (!response.ok) throw new Error(`Runpod answered ${response.status} to ${method} ${path}: ${(await response.text()).slice(0, 300)}`);
    return response.json();
  };
  return {
    async price(gpu) {
      const type = await json('GET', `/catalog/gpus/${encodeURIComponent(gpu)}`);
      const price = type?.price?.secure;
      if (typeof price !== 'number' || !(price > 0)) throw new Error(`Runpod gave no Secure Cloud price for ${gpu}`);
      return price;
    },
    async create(spec) {
      const pod = await json('POST', '/pods', {
        name: spec.name,
        image: spec.image,
        cloud: 'SECURE',
        gpu: { id: spec.gpu, count: 1, minCudaVersion: '12.8' },
        // The container disk holds the build and the files SP1 fetches for its Groth16 step.
        disk: 100,
        mounts: { persistent: { size: 10, path: '/workspace' } },
        // Runpod stops the pod at this time, and the pod's own start command stops it too. The
        // command ends in the image's own, /start.sh in Runpod's PyTorch images.
        stopAt: new Date(Date.now() + (spec.capSeconds + 300) * 1000).toISOString(),
        cmd: ['bash', '-c', `(sleep ${spec.capSeconds}; runpodctl stop pod "$RUNPOD_POD_ID") & exec /start.sh`],
      });
      if (typeof pod?.id !== 'string') throw new Error('Runpod created a pod and gave no ID for it: look for it in the console');
      return pod.id;
    },
    async status(id) {
      return String((await json('GET', `/pods/${id}`)).status);
    },
    async exec(id, command, timeoutSeconds = 20) {
      return json('POST', `/pods/${id}/exec`, { command, timeoutSeconds });
    },
    async remove(id) {
      const response = await call('DELETE', `/pods/${id}`);
      if (!response.ok && response.status !== 404) throw new Error(`Runpod answered ${response.status} to the removal of ${id}`);
    },
    async exists(id) {
      const response = await call('GET', `/pods/${id}`);
      if (response.status === 404) return false;
      if (!response.ok) throw new Error(`Runpod answered ${response.status} to a look at ${id}`);
      return ((await response.json()) as { status?: string }).status !== 'TERMINATED';
    },
  };
}

/** The pinned programs' folder: the one named, the run image's, or none. */
export function programsFolder(named: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const folder = named ?? env.AZAD_PROGRAMS;
  if (!folder) throw new Error('Name the folder with rebuild.elf, claim.elf and withdrawal.elf: --programs <folder>, or AZAD_PROGRAMS');
  for (const name of ['rebuild.elf', 'claim.elf', 'withdrawal.elf']) readFileSync(join(folder, name));
  return folder;
}
