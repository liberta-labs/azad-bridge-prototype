// Spreads a batch's MuSig2 work over worker threads, so a signer's share of a full batch fits the
// phase lengths (SPEC.md section 9). Each message is signed, checked and combined on its own, so
// a batch splits into runs of consecutive messages, one run to a thread, and the results come
// back in the messages' order. A batch too short to gain from the split runs in the calling thread.
//
// A sign task's key and nonces are copied into buffers of their own, which move to the thread
// and leave the calling thread without them. The thread wipes each nonce as it signs and the key
// once the task is done. The caller still wipes the nonces it took the copies from.
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import {
  checkMessages,
  combineMessages,
  signMessages,
  type CheckJob,
  type CombineJob,
  type CommitteeKeys,
  type MusigTask,
  type SignJob,
} from './musigWork.ts';

export type MusigPoolOptions = {
  /** The most worker threads the pool runs at once. Defaults to the machine's available parallelism. */
  threads?: number;
  /** The fewest messages a thread is given. A batch shorter than twice this runs in the calling thread. */
  minRun?: number;
};

/** Making a message's session aggregates every member's key, so a run this long outweighs handing it to a thread. */
const DEFAULT_MIN_RUN = 32;

type Reply = { result: Uint8Array[] | boolean[][] } | { error: string };

export class MusigPool {
  static #shared: MusigPool | undefined;

  readonly threads: number;
  readonly #minRun: number;
  readonly #workers = new Set<Worker>();
  readonly #idle: Worker[] = [];
  /** Tasks waiting for a thread while every one the pool may run is busy. */
  readonly #waiting: { resolve: (worker: Worker) => void; reject: (err: Error) => void }[] = [];
  #closed = false;

  constructor(options: MusigPoolOptions = {}) {
    this.threads = Math.max(1, Math.floor(options.threads ?? availableParallelism()));
    this.#minRun = Math.max(1, Math.floor(options.minRun ?? DEFAULT_MIN_RUN));
  }

  /** The process's own pool. Signers that run in one process share its threads. */
  static shared(): MusigPool {
    return (MusigPool.#shared ??= new MusigPool());
  }

  /**
   * One member's partial signatures. In the calling thread the nonces in `jobs` are wiped as they
   * sign. On threads, copies of them sign, and the caller has to wipe the nonces in `jobs` itself.
   */
  sign(keys: CommitteeKeys, secretKey: Uint8Array, jobs: SignJob[]): Promise<Uint8Array[]> {
    return this.#split(
      jobs,
      (run) => signMessages(keys, secretKey, run),
      (run) => {
        const key = Uint8Array.from(secretKey);
        const moved = run.map((job) => ({ ...job, secretNonce: Uint8Array.from(job.secretNonce) }));
        return { task: { kind: 'sign', keys, secretKey: key, jobs: moved }, transfer: [key.buffer, ...moved.map((job) => job.secretNonce.buffer)] };
      },
    );
  }

  /** For each message, whether each member's partial signature passes its check (`checkMessages`). */
  check(keys: CommitteeKeys, jobs: CheckJob[]): Promise<boolean[][]> {
    return this.#split(
      jobs,
      (run) => checkMessages(keys, run),
      (run) => ({ task: { kind: 'check', keys, jobs: run }, transfer: [] }),
    );
  }

  /** The final signatures, each checked against the key the sessions sign under (`combineMessages`). */
  combine(keys: CommitteeKeys, jobs: CombineJob[]): Promise<Uint8Array[]> {
    return this.#split(
      jobs,
      (run) => combineMessages(keys, run),
      (run) => ({ task: { kind: 'combine', keys, jobs: run }, transfer: [] }),
    );
  }

  /** Stops every thread. A task still running or waiting for a thread is refused, and so is any later one. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const waiter of this.#waiting.splice(0)) waiter.reject(new Error('The MuSig2 pool is closed'));
    await Promise.all([...this.#workers].map((worker) => worker.terminate()));
  }

  async #split<J, R>(jobs: J[], here: (run: J[]) => R[], toTask: (run: J[]) => { task: MusigTask; transfer: ArrayBuffer[] }): Promise<R[]> {
    const runs = Math.min(this.threads, Math.floor(jobs.length / this.#minRun));
    if (runs <= 1) return here(jobs);
    const size = Math.ceil(jobs.length / runs);
    const parts: J[][] = [];
    for (let at = 0; at < jobs.length; at += size) parts.push(jobs.slice(at, at + size));
    const results = await Promise.all(parts.map((part) => this.#send(toTask(part)) as Promise<R[]>));
    const out: R[] = [];
    for (const result of results) out.push(...result);
    return out;
  }

  async #send({ task, transfer }: { task: MusigTask; transfer: ArrayBuffer[] }): Promise<unknown> {
    const worker = await this.#acquire();
    return new Promise((resolve, reject) => {
      const done = (): void => {
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
      };
      const onMessage = (reply: Reply): void => {
        done();
        this.#release(worker);
        if ('error' in reply) reject(new Error(reply.error));
        else resolve(reply.result);
      };
      const onError = (err: Error): void => {
        done();
        void worker.terminate();
        reject(err);
      };
      const onExit = (code: number): void => {
        done();
        reject(new Error(`A MuSig2 worker thread stopped with code ${code}`));
      };
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
      worker.postMessage(task, transfer);
    });
  }

  #acquire(): Promise<Worker> {
    if (this.#closed) return Promise.reject(new Error('The MuSig2 pool is closed'));
    const idle = this.#idle.pop();
    if (idle) {
      idle.ref();
      return Promise.resolve(idle);
    }
    if (this.#workers.size < this.threads) return Promise.resolve(this.#spawn());
    return new Promise((resolve, reject) => this.#waiting.push({ resolve, reject }));
  }

  /** An idle thread does not keep the process alive. */
  #release(worker: Worker): void {
    const next = this.#waiting.shift();
    if (next) return next.resolve(worker);
    worker.unref();
    this.#idle.push(worker);
  }

  #spawn(): Worker {
    const worker = new Worker(new URL('./musigWorker.ts', import.meta.url));
    this.#workers.add(worker);
    // A busy thread's error is reported to its task. An idle thread that fails just exits.
    worker.on('error', () => {});
    worker.on('exit', () => {
      if (!this.#workers.delete(worker)) return;
      const at = this.#idle.indexOf(worker);
      if (at >= 0) this.#idle.splice(at, 1);
      const next = this.#waiting.shift();
      if (next) next.resolve(this.#spawn());
    });
    return worker;
  }
}
