import LazDecodeWorker from './lazDecode.worker?worker&inline';
import { decodeLazPoints, type DecodeReply, type DecodeRequest, isCopcSupportedVersion, PointBuffers } from './lazDecode';
import { decodeLazWithLoadersGL } from './lazDecodeLoadersGL';

const MAX_WORKERS = 4;
/** How long a worker with pending decodes may go without replying before it's replaced. */
const STALL_TIMEOUT_MS = 30_000;
/** Decodes in a row that may fail in a worker but succeed on the main thread before workers are disabled. */
const MAX_WORKER_ONLY_FAILURES = 3;

interface PendingDecode {
  resolve: (decoded: PointBuffers) => void;
  reject: (error: Error) => void;
}

interface PooledWorker {
  worker: Worker;
  pending: Map<number, PendingDecode>;
  stallTimer: ReturnType<typeof setTimeout> | null;
}

/** A decode that failed in a worker, with the bytes the worker handed back. */
class WorkerDecodeError extends Error {
  constructor(message: string, readonly bytes: Uint8Array) {
    super(message);
  }
}

let workers: PooledWorker[] | null = null;
let nextRequestId = 0;
let workerOnlyFailures = 0;

function startWorkers(): PooledWorker[] {
  // Ensure the browser supports web workers
  if (typeof Worker === 'undefined') {
    return [];
  }
  const count = Math.max(1, Math.min(MAX_WORKERS, (navigator.hardwareConcurrency || 2) - 1));
  const started: PooledWorker[] = [];
  try {
    for (let i = 0; i < count; i++) {
      started.push(startWorker());
    }
  } catch (error) {
    console.warn('Failed to start LAZ decode workers, decoding on the main thread:', error);
    started.forEach(({ worker }) => worker.terminate());
    return [];
  }
  return started;
}

function startWorker(): PooledWorker {
  const pooled: PooledWorker = { worker: new LazDecodeWorker(), pending: new Map(), stallTimer: null };
  // Called when the worker has finished decoding, from the call to postMessage in lazDecode.worker.ts
  pooled.worker.onmessage = (event: MessageEvent<DecodeReply>) => {
    const reply = event.data;
    // Settle the pending Promise in the `pending` map, resuming decodeLaz
    const pending = pooled.pending.get(reply.id);
    pooled.pending.delete(reply.id);
    if ('decoded' in reply) {
      pending?.resolve(reply.decoded);
    } else {
      pending?.reject(new WorkerDecodeError(reply.error, reply.bytes));
    }
    clearStallTimer(pooled);
    armStallTimer(pooled);
    // A retired worker is terminated once its last decode settles
    if (pooled.pending.size === 0 && !workers?.includes(pooled)) {
      stopWorker(pooled, 'LAZ decode worker retired');
    }
  };
  // Only fires when the worker itself can't run, e.g. its script failed to load
  pooled.worker.onerror = (event) => {
    event.preventDefault();
    console.warn('LAZ decode worker failed, decoding on the main thread:', event.message);
    // Stop this worker too, in case it was already retired from the pool
    stopWorker(pooled, 'LAZ decode worker stopped before replying');
    stopWorkers();
  };
  return pooled;
}

/**
 * Starts the stall timer if the worker has pending decodes and the timer isn't already running.
 */
function armStallTimer(pooled: PooledWorker): void {
  if (pooled.stallTimer === null && pooled.pending.size > 0) {
    pooled.stallTimer = setTimeout(() => replaceStalledWorker(pooled), STALL_TIMEOUT_MS);
  }
}

function clearStallTimer(pooled: PooledWorker): void {
  if (pooled.stallTimer !== null) {
    clearTimeout(pooled.stallTimer);
    pooled.stallTimer = null;
  }
}

/**
 * Terminates a worker, failing the requests it holds.
 */
function stopWorker(pooled: PooledWorker, reason: string): void {
  clearStallTimer(pooled);
  pooled.worker.terminate();
  pooled.pending.forEach(({ reject }) => reject(new Error(reason)));
  pooled.pending.clear();
}

/**
 * Replaces a worker that stopped replying, e.g. one that is wedged or lost a reply.
 */
function replaceStalledWorker(stalled: PooledWorker): void {
  console.warn('LAZ decode worker stopped replying, restarting it');
  stopWorker(stalled, 'LAZ decode worker stopped replying');
  const index = workers?.indexOf(stalled) ?? -1;
  if (index === -1) {
    return;
  }
  try {
    workers![index] = startWorker();
  } catch (error) {
    console.warn('Failed to restart LAZ decode worker:', error);
    workers!.splice(index, 1);
  }
}

/**
 * Stops the workers for good, failing the requests they hold.
 */
function stopWorkers(): void {
  const stopped = workers ?? [];
  workers = [];
  stopped.forEach((pooled) => stopWorker(pooled, 'LAZ decode worker stopped before replying'));
}

/**
 * Stops sending decodes to the workers. Each finishes the decodes it holds, so failures still
 * come back with their bytes, then is terminated.
 */
function retireWorkers(): void {
  const retired = workers ?? [];
  workers = [];
  retired.filter((pooled) => pooled.pending.size === 0).forEach((pooled) => stopWorker(pooled, 'LAZ decode worker retired'));
}

/**
 * Decodes LAZ point data in a worker, or on the main thread when workers are disabled or unavailable.
 * A decode that fails in a worker is retried on the main thread. LAS versions copc.js
 * can't read are decoded on the main thread with loaders.gl.
 *
 * @param request - What to decode. Its bytes must fill their whole buffer, which is
 *   transferred to the worker, so the caller can't use it afterwards.
 * @param useWorkers - Whether to decode in a worker
 * @returns The decoded points. Rejects without a main thread retry if the worker
 *   dies mid-decode, since the bytes are lost with it.
 */
export async function decodeLaz(request: DecodeRequest, useWorkers: boolean): Promise<PointBuffers> {
  if (request.source.kind === 'file' && !isCopcSupportedVersion(request.source.bytes)) {
    return decodeLazWithLoadersGL(request);
  }
  if (!useWorkers) {
    return decodeLazPoints(request);
  }
  workers ??= startWorkers();
  if (workers.length === 0) {
    return decodeLazPoints(request);
  }
  try {
    const decoded = await decodeInWorker(request, workers);
    workerOnlyFailures = 0;
    return decoded;
  } catch (workerError) {
    // Only a failure the worker reported comes with the bytes to retry
    if (!(workerError instanceof WorkerDecodeError)) {
      throw workerError;
    }
    // Throws if the data itself is bad, since the main thread runs the same decode
    const decoded = await decodeLazPoints({ ...request, source: { ...request.source, bytes: workerError.bytes } });
    // Workers can fail where the main thread doesn't, e.g. when they can't load the wasm
    workerOnlyFailures++;
    if (workerOnlyFailures >= MAX_WORKER_ONLY_FAILURES && workers.length > 0) {
      console.warn('LAZ decode workers keep failing, decoding on the main thread:', workerError.message);
      retireWorkers();
    }
    return decoded;
  }
}

/**
 * Decodes in the pool's least busy worker.
 */
function decodeInWorker(request: DecodeRequest, pool: PooledWorker[]): Promise<PointBuffers> {
  // Find the PooledWorker with the least pending operations. Remember, target.worker is running lazDecode.worker.ts.
  const target = pool.reduce((least, pooled) => (pooled.pending.size < least.pending.size ? pooled : least));
  const id = nextRequestId++;
  // Set an un-resolved Promise for this decode request in the PooledWorker's pending queue. It will be resolved when we receive a message from the worker
  // with the decoded data, see StartWorker()
  const replied = new Promise<PointBuffers>((resolve, reject) => target.pending.set(id, { resolve, reject }));
  try {
    // Kick off the LAZ decode on the Worker
    // This runs onMessage in lazDecode.worker.ts
    target.worker.postMessage({ id, request }, [ request.source.bytes.buffer as ArrayBuffer ]);
  } catch (error) {
    target.pending.delete(id);
    return Promise.reject(error);
  }
  armStallTimer(target);

  return replied;
}
