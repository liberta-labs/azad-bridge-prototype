// What the client processes share: the loop each one runs, and how it reports what it did.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** Reports one thing a client did or saw. The test harness reads these to follow a run. */
export type ClientLog = (event: string, details?: Record<string, unknown>) => void;

/**
 * The message of anything thrown, on one line. For an error from a node, it ends with the
 * node's own words, which the client library's summary leaves out. Every URL in it is cut down
 * to its origin.
 */
/** Tries at replacing a file that another process holds open, and the wait between tries, in milliseconds. */
const REPLACE_TRIES = 40;
const REPLACE_WAIT_MS = 50;

/** The file `replaceFileSync` writes beside `file`, whole and flushed, before it takes the file's name. */
export function besideFile(file: string): string {
  return `${file}.next`;
}

/**
 * Writes `data` to `file` whole: to a file beside it first, flushed to the disk, which then
 * replaces it, so a reader, or the next start after a power cut, never sees half of it. Windows
 * refuses the replace while another process has the file open, as a client reading its plan briefly
 * does, so it is tried again for a moment. `mode` sets the permissions of a file that is new.
 *
 * A power cut right after the replace can still undo it: the new name lasts only once the folder
 * is flushed too (`completeReplaceSync`), and Windows flushes no folder. The disk then holds the old
 * file and, beside it, the whole new one. A caller whose data must not fall back looks there when it
 * starts, as the key store does.
 * @param warn Told why the folder could not be flushed, where it could not
 */
export function replaceFileSync(file: string, data: string, mode?: number, warn?: (why: string) => void): void {
  const fd = openSync(besideFile(file), 'w', mode);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  completeReplaceSync(file, warn);
}

/**
 * Gives the file written beside `file` its name (`besideFile`), and flushes the folder, which is what
 * makes the new name last through a power cut. Windows cannot flush a folder, so there the step is
 * left out. Anywhere else a flush that fails is reported to `warn` and not thrown: the file is in its
 * place, and its caller must not stop for a flush.
 */
export function completeReplaceSync(file: string, warn?: (why: string) => void): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(besideFile(file), file);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= REPLACE_TRIES || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REPLACE_WAIT_MS);
    }
  }
  if (process.platform === 'win32') return;
  try {
    const folder = openSync(dirname(file), 'r');
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  } catch (err) {
    warn?.(err instanceof Error ? err.message : String(err));
  }
}

export function reason(err: unknown): string {
  if (!(err instanceof Error)) return redactUrls(String(err)).slice(0, 300);
  const { shortMessage, details } = err as { shortMessage?: string; details?: string };
  const summary = (shortMessage ?? err.message).split('\n')[0]!;
  const fromNode = details?.split('\n')[0];
  return redactUrls(fromNode && !summary.includes(fromNode) ? `${summary} (${fromNode})` : summary).slice(0, 300);
}

/**
 * Text with every http or https URL in it cut down to its origin. A provider's URL often
 * carries the account's API key in its path or query, or a password before the host, and the
 * client library quotes the whole URL in its errors.
 */
export function redactUrls(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'`<>()]+/g, (url) => {
    try {
      const { origin, pathname, search } = new URL(url);
      return pathname === '/' && search === '' ? origin : `${origin}/…`;
    } catch {
      return '<url>';
    }
  });
}

/** Reports to standard output, one JSON object per line. */
export function jsonLog(role: string): ClientLog {
  return (event, details = {}) => {
    const line = { role, event, ...details };
    console.log(JSON.stringify(line, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value)));
  };
}

/**
 * Calls `tick` again and again, `pollMs` apart, until the signal fires. A tick that throws is
 * reported and the loop carries on: a node that is briefly unreachable must not stop a client.
 */
export async function runLoop(tick: () => Promise<void>, pollMs: number, signal: AbortSignal, log: ClientLog): Promise<void> {
  while (!signal.aborted) {
    try {
      await tick();
    } catch (err) {
      log('tick failed', { reason: reason(err) });
    }
    try {
      await sleep(pollMs, undefined, { signal });
    } catch {
      return;
    }
  }
}

/**
 * Waits until `ready` returns something, asking `pollMs` apart. Throws when the signal fires
 * first. With `onError`, a check that throws is reported and asked again, so a node that is
 * briefly unreachable does not end a wait that can last many minutes.
 */
export async function waitFor<T>(
  ready: () => Promise<T | undefined>,
  pollMs: number,
  signal: AbortSignal,
  onError?: (err: unknown) => void,
): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    try {
      const value = await ready();
      if (value !== undefined) return value;
    } catch (err) {
      if (!onError) throw err;
      onError(err);
    }
    await sleep(pollMs, undefined, { signal });
  }
}

/** A signal that fires when the process is asked to stop. */
export function stopSignal(): AbortSignal {
  const controller = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => controller.abort());
  return controller.signal;
}

/** Which token the user's tool deposits for or withdraws: zBTC on Aztec, or the public test token on Ethereum. */
export type UserToken = 'private' | 'public';

/**
 * The token setting `name` holds: "private", the default, or "public" (SPEC.md section 8,
 * settled: the depositor tool and the withdrawal client use zBTC unless the user chooses the
 * public token).
 */
export function tokenSetting(name: string, value: string | undefined): UserToken {
  const token = value?.trim().toLowerCase() || 'private';
  if (token !== 'private' && token !== 'public') throw new Error(`${name} must be "private" or "public", not "${value}"`);
  return token;
}

/** How long the withdrawal client waits for an operator to bring a private burn, unless set: half an hour. */
export const DEFAULT_BRING_AFTER_SECONDS = 1800;

/**
 * The wait setting `name` holds, in milliseconds: a whole number of seconds, `DEFAULT_BRING_AFTER_SECONDS`
 * when unset, or undefined for "never".
 */
export function bringAfterSetting(name: string, value: string | undefined): number | undefined {
  const v = value?.trim().toLowerCase() || String(DEFAULT_BRING_AFTER_SECONDS);
  if (v === 'never') return undefined;
  if (!/^\d+$/.test(v)) throw new Error(`${name} must be a whole number of seconds or "never", not "${value}"`);
  return Number(v) * 1000;
}

/**
 * A new name for a secret zBTC's client keeps, one under each name: `kind`, the time to the
 * second, and a random suffix that sets apart names made in the same second.
 */
export function newZbtcId(kind: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  return `${kind}-${stamp}-${randomBytes(3).toString('hex')}`;
}
