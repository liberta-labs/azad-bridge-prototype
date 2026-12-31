// The client processes of a run on real clocks (SPEC.md sections 7.1 and 7.2): each party is
// one entrypoint of src/bin, started as a process of its own, and reports what it does as one
// JSON object per line on its standard output.
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export type ClientEvent = { role: string; event: string; [detail: string]: unknown };

export class Processes {
  readonly #children = new Map<string, ChildProcess>();
  /** The exit of each process that has not exited yet. */
  readonly #running = new Set<Promise<number>>();
  readonly #log: (line: string) => void;
  readonly #onEvent: (event: ClientEvent) => void;
  readonly events: ClientEvent[] = [];
  readonly #stopped = new AbortController();
  /** Processes being stopped on purpose, whose exit does not fail the run. */
  readonly #stopping = new Set<string>();
  /** Rejects when a process that should keep running exits. */
  readonly failure: Promise<never>;
  #fail: (err: Error) => void = () => {};

  /** @param onEvent Called with each event a process reports, as it is added to `events`. */
  constructor(log: (line: string) => void, onEvent: (event: ClientEvent) => void = () => {}) {
    this.#log = log;
    this.#onEvent = onEvent;
    this.failure = new Promise<never>((_, reject) => {
      this.#fail = reject;
    });
    this.failure.catch(() => {});
  }

  get roles(): string[] {
    return [...this.#children.keys()];
  }

  /**
   * Starts one entrypoint of src/bin as a process of its own. One with `runsToEnd` may exit
   * when it is done, with code 0; any other exit fails the run.
   */
  async start(role: string, script: string, env: Record<string, string>, runsToEnd = false): Promise<number> {
    const code = await this.#spawn(role, script, env);
    const meant = this.#stopping.delete(role);
    if (!this.#stopped.signal.aborted && !meant && (!runsToEnd || code !== 0)) this.#fail(new Error(`The ${role} process exited with code ${code}`));
    return code;
  }

  /**
   * Stops the process of one role on purpose, as a crash or a restart would, and resolves once it
   * has exited. Its exit does not fail the run, and the role can be started again.
   */
  async stopOne(role: string): Promise<void> {
    const child = this.#children.get(role);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    this.#stopping.add(role);
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill();
    await exited;
  }

  /**
   * Starts one entrypoint of src/bin as `start` does, and starts it again `delayMs` after each
   * exit, until the processes are stopped. A run of many hours outlives a process that ends on a
   * failure it does not try again, such as a node that does not answer while the process starts.
   * Each exit is reported as a `process-exited` event of the role.
   */
  keep(role: string, script: string, env: Record<string, string>, delayMs: number): void {
    const run = async (): Promise<void> => {
      while (!this.#stopped.signal.aborted) {
        const code = await this.#spawn(role, script, env);
        if (this.#stopped.signal.aborted) return;
        this.#record({ role, event: 'process-exited', code });
        this.#log(`[${role}] exited with code ${code}, and starts again in ${Math.round(delayMs / 1000)} s`);
        await sleep(delayMs, undefined, { signal: this.#stopped.signal }).catch(() => {});
      }
    };
    void run();
  }

  /** Starts the process, and resolves with its exit code. */
  #spawn(role: string, script: string, env: Record<string, string>): Promise<number> {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', join(root, 'src', 'bin', `${script}.ts`)], {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.#children.set(role, child);
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let event: ClientEvent;
      try {
        event = { ...(JSON.parse(line) as ClientEvent), role };
      } catch {
        event = { role, event: 'output', line };
      }
      this.#record(event);
      this.#log(`[${role}] ${line}`);
    });
    createInterface({ input: child.stderr! }).on('line', (line) => this.#log(`[${role}] stderr: ${line}`));
    const exit = new Promise<number>((resolve) => {
      child.once('exit', (code) => resolve(code ?? 1));
    });
    this.#running.add(exit);
    void exit.then(() => this.#running.delete(exit));
    return exit;
  }

  #record(event: ClientEvent): void {
    this.events.push(event);
    this.#onEvent(event);
  }

  /** The first event of a kind a process reported, once it has. */
  async event(role: string, name: string, pollMs: number): Promise<ClientEvent> {
    for (;;) {
      const found = this.events.find((e) => e.role === role && e.event === name);
      if (found) return found;
      await sleep(pollMs);
    }
  }

  /** Every event of a kind a process has reported so far. */
  all(role: string, name: string): ClientEvent[] {
    return this.events.filter((e) => e.role === role && e.event === name);
  }

  /** Stops every process, and resolves once each has exited. */
  stop(): Promise<void> {
    this.#stopped.abort();
    for (const child of this.#children.values()) child.kill();
    return Promise.all(this.#running).then(() => {});
  }
}
