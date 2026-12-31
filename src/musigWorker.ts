// A worker thread of the MuSig2 pool (src/musigPool.ts). It runs one task at a time and answers
// each with its results or the error it threw. The signing key of a sign task is this thread's
// own copy, and it is wiped once the task is done.
import { parentPort } from 'node:worker_threads';
import { runTask, type MusigTask } from './musigWork.ts';

const port = parentPort;
if (!port) throw new Error('musigWorker.ts runs only as a worker thread');

port.on('message', (task: MusigTask) => {
  try {
    port.postMessage({ result: runTask(task) });
  } catch (err) {
    port.postMessage({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    if (task.kind === 'sign') task.secretKey.fill(0);
  }
});
