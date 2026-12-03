import { createLazPerf, type LazPerf } from "laz-perf";
import { createLazPerf as createWorkerLazPerf } from "laz-perf/lib/worker/index.js";

// One laz-perf instance shared by every COPC loader.
let lazPerfInstance: Promise<LazPerf> | null = null;

const lazPerfWasmUrl = 'https://unpkg.com/laz-perf@0.0.7/lib/web/laz-perf.wasm';

/**
 * Returns the shared laz-perf instance used for COPC decompression.
 *
 * The wasm file comes from the installed laz-perf package, so it always
 * matches the bundled JS glue and loads without a CDN request.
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
