import type { WorkerResponse } from './worker';

/**
 * Single background worker, shared by every tool that needs it.
 *
 * Requests are tagged with an id so replies find their caller, and each one
 * gets its own progress stream.
 */

let worker: Worker | null = null;
let nextId = 1;

type Pending = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  progress?: (message: string) => void;
};

const pending = new Map<number, Pending>();

function ensureWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const msg = event.data;
    const entry = pending.get(msg.id);
    if (!entry) return;
    if (msg.type === 'progress') { entry.progress?.(msg.message); return; }
    pending.delete(msg.id);
    if (msg.type === 'error') entry.reject(new Error(msg.message));
    else entry.resolve(msg.payload);
  };

  worker.onerror = (event) => {
    const error = new Error(event.message || 'The analysis worker failed.');
    for (const [, entry] of pending) entry.reject(error);
    pending.clear();
    // A worker that has thrown is not trustworthy; the next call builds a fresh one.
    worker?.terminate();
    worker = null;
  };

  return worker;
}

export function runInWorker<T>(
  request: Record<string, unknown>,
  progress?: (message: string) => void,
): Promise<T> {
  const w = ensureWorker();
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, progress });
    w.postMessage({ ...request, id });
  });
}

/**
 * Abandon everything in flight and tear the worker down.
 *
 * A geometry operation already inside JSTS cannot be interrupted politely, so
 * stopping means terminating the thread. The next call builds a fresh one.
 */
export function cancelWork(): void {
  for (const [, entry] of pending) entry.reject(new Error('Cancelled.'));
  pending.clear();
  worker?.terminate();
  worker = null;
}

export function workBusy(): boolean {
  return pending.size > 0;
}

/** True when this browser can run the module worker the analysis needs. */
export function workerAvailable(): boolean {
  return typeof Worker !== 'undefined';
}
