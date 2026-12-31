// Rents a GPU on Runpod for one job of the prover, with the tester's own key, and brings the
// proof back (src/gpuRental.ts). Run it from the project's folder:
//
//   npm run gpu:rent -- [options] <job>
//
// A job is written as `npm run testnet:stage2 -- jobs` prints it:
//   claim <proofs file> <circuit ID>...
//   withdrawal <proofs file> <input file>...
//   rebuild <proof file> <claim program key> <circuit ID> <seed> <operator key> <operator>
//
// Settings, from the environment or the run's settings file (.env):
//   RUNPOD_API_KEY   the tester's own key, from Runpod's console. It is sent to Runpod alone.
//   AZAD_PROGRAMS    the folder with the three pinned programs, which the run image sets.
//
// Options:
//   --cap-minutes <n>   the longest the pod may run: 120 by default for a rebuild, whose proof takes
//                       about an hour, and 60 for the other jobs. The pod is stopped then whatever
//                       it is doing, and this command says what that can cost.
//   --gpu <type>        the GPU type, by Runpod's name: "NVIDIA GeForce RTX 4090" by default.
//                       SP1 asks for 24 GB of memory.
//   --programs <folder> the pinned programs' folder, in place of AZAD_PROGRAMS.
//   --yes               rent without asking. Without it the command asks once, with the price.
//   --dry-run           say what would be sent and rented, and rent nothing. Needs no key.
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { bundleOf, defaultCapMinutes, planOf, programsFolder, rent, runpod } from '../gpuRental.ts';
import { loadEnvFile } from '../network.ts';

/** Runpod's PyTorch image for CUDA 12.8 on Ubuntu 24.04, whose start command is /start.sh. */
const IMAGE = 'runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404';

async function main(): Promise<void> {
  loadEnvFile();
  const args = process.argv.slice(2);
  const options = { capMinutes: undefined as number | undefined, gpu: 'NVIDIA GeForce RTX 4090', programs: undefined as string | undefined, yes: false, dryRun: false };
  while (args[0]?.startsWith('--')) {
    const flag = args.shift()!;
    if (flag === '--yes') options.yes = true;
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--cap-minutes') options.capMinutes = Number(args.shift());
    else if (flag === '--gpu') options.gpu = String(args.shift());
    else if (flag === '--programs') options.programs = args.shift();
    else throw new Error(`Unknown option ${flag}`);
  }
  const plan = planOf(args);
  const capMinutes = options.capMinutes ?? defaultCapMinutes(plan.job);
  if (!(capMinutes >= 5 && capMinutes <= 600)) throw new Error('--cap-minutes takes 5 to 600');

  const project = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const bundle = bundleOf({ project, programs: programsFolder(options.programs) }, plan);
  const capSeconds = capMinutes * 60;
  console.log(`job: ${plan.remoteArgs.join(' ')}`);
  console.log(`upload: ${(bundle.length / 1024).toFixed(0)} kB, the proof goes to ${plan.output}`);
  console.log(`pod: one ${options.gpu} on Runpod's Secure Cloud, image ${IMAGE}, stopped after ${capMinutes} minutes at the latest`);
  if (options.dryRun) {
    console.log('dry run: nothing rented');
    return;
  }

  const key = process.env.RUNPOD_API_KEY;
  if (!key) throw new Error('Set RUNPOD_API_KEY, in the environment or in .env, to your own key from Runpod\'s console');
  const confirm = async (price: number, most: number): Promise<boolean> => {
    console.log(`price: $${price.toFixed(2)} an hour, so at most $${most.toFixed(2)} for the ${capMinutes} minutes this pod may run, with a few cents for its disk`);
    if (options.yes) return true;
    const ask = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await ask.question('Rent it? Type yes: ');
    ask.close();
    return answer.trim().toLowerCase() === 'yes';
  };
  const result = await rent({
    pods: runpod(key),
    plan,
    bundle,
    gpu: options.gpu,
    image: IMAGE,
    capSeconds,
    prover: 'cuda',
    guard: true,
    confirm,
    log: (line) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`),
  });
  if (!result) console.log('nothing rented');
  else console.log(`done: proof ${plan.output}, SHA-256 ${result.sha256}`);
}

main().catch((error) => {
  console.error(`Failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
