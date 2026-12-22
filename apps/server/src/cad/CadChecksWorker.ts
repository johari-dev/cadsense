// @effect-diagnostics nodeBuiltinImport:off - a worker thread entry that talks over its parent port.
/**
 * Runs one cad_checks pass off the server's main thread. readCadChecks starts one of these per
 * pass with a CadChecksJob as its workerData, waits for the result, and terminates it when the
 * tool call is interrupted. Mesh booleans on a large robot take seconds to minutes, and on the main
 * thread they stopped the server answering its clients.
 */
import * as NodeWorkerThreads from "node:worker_threads";
import * as Effect from "effect/Effect";
import {
  CAD_CHECK_LIMITS,
  CAD_CHECKS_RESULT,
  loadCadSolidKernel,
  runCadChecks,
  type CadChecksJob,
} from "./CadChecks.ts";

const { manifest, bounds, checks, meshes, intent } = NodeWorkerThreads.workerData as CadChecksJob;
const solids = meshes && { meshes, kernel: await Effect.runPromise(loadCadSolidKernel) };
const run = runCadChecks(manifest, bounds, checks, CAD_CHECK_LIMITS.pairBudget, solids, intent);
NodeWorkerThreads.parentPort?.postMessage({ type: CAD_CHECKS_RESULT, run });
