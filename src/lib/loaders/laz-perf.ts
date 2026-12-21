import { createLazPerf, type LazPerf } from "laz-perf";
import { createLazPerf as createWorkerLazPerf } from "laz-perf/lib/worker/index.js";

// One laz-perf instance shared by every COPC loader.
let lazPerfInstance: Promise<LazPerf> | null = null;

const lazPerfWasmUrl = 'https://unpkg.com/laz-perf@0.0.7/lib/web/laz-perf.wasm';

/**
 * Returns the shared laz-perf instance used for decompression.
 *
 * The wasm file is fetched from unpkg at runtime, so the page needs network access to it
 * (and a CSP allowing it). Its version must match the installed laz-perf package, which
 * is pinned to the same version for that reason.
 */
export function getLazPerf(): Promise<LazPerf> {
  if (lazPerfInstance) return lazPerfInstance;
  // The web build only runs on the main thread; workers need the worker build.
  // Both builds ship the same wasm.
  const create = typeof window === "undefined" ? createWorkerLazPerf : createLazPerf;
  const instance = create({
    locateFile: (path: string) =>
      path.endsWith(".wasm") ? lazPerfWasmUrl : path,
  }).catch((error: unknown) => {
    lazPerfInstance = null;
    throw error;
  });
  lazPerfInstance = instance;
  return instance;
}
