// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * Measures built server bundles (`vp pack` output) and checks that each one still works. For each
 * `--dist <name>=<dir>`:
 *
 *   - size on disk, and how many characters V8 must hold as two-byte strings (a chunk with one
 *     character above U+00FF is stored two-byte as a whole)
 *   - idle memory of `bin.mjs` after it logs "Listening on" and settles, over --runs runs: RSS
 *     before and after a forced GC, and V8's heap after it
 *   - a FeatureScript job in `featurescript-worker.mjs` returns a result
 *   - a startup error under --enable-source-maps prints a stack mapped to src/, with the original
 *     function names (`systemError`, which a minifier without keepNames renames)
 *
 * Each run starts every dist in turn, so drift in machine load hits them alike. Every server gets a
 * fresh --base-dir and empty Claude and Codex config under --out. A dist has to sit inside
 * apps/server so its external packages resolve, so copy it first:
 *
 *   cp -r apps/server/dist apps/server/.cadsense/dist-before   # build, then again for -after
 *   node apps/server/scripts/server-bundle-probe.ts --out .cadsense/bundle-probe-$(date +%s) \
 *     --dist before=apps/server/.cadsense/dist-before --dist after=apps/server/.cadsense/dist-after
 *
 * Writes <out>/bundle-probe.json (every sample) and summary.json (the checks).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";

import type {
  FeatureScriptWorkerData,
  PreviewJob,
  PreviewJobResult,
} from "../src/featurescript/FeatureScriptWorker.ts";
import { isolatedCliEnv, parseE2eArgs, poll, runE2e } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs(
  "--out <dir> --dist <name>=<dir> [--dist <name>=<dir> ...] [--runs 5] [--settle-ms 20000]",
  {
    dist: { type: "string", multiple: true },
    runs: { type: "string", default: "5" },
    "settle-ms": { type: "string", default: "20000" },
  },
);
const runs = Number(values.runs);
const settleMs = Number(values["settle-ms"]);
const dists = (values.dist ?? []).map((entry) => {
  const [name, dir] = entry.split("=");
  if (!name || !dir) throw new Error(`--dist takes <name>=<dir>, got ${entry}`);
  return { name, dir: NodePath.resolve(dir) };
});
if (dists.length === 0) throw new Error("Pass at least one --dist <name>=<dir>.");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const median = (samples: readonly number[]) => {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

/** A port nothing is listening on; the server CLI rejects --port 0. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address !== null && typeof address !== "string" ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

/** Bytes on disk, and characters that V8 holds one-byte (Latin-1) or two-byte, per chunk. */
const measureBundle = (dir: string) => {
  const chunks = NodeFS.readdirSync(dir)
    .filter((file) => file.endsWith(".mjs"))
    .map((file) => {
      const source = NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
      return {
        file,
        bytes: Buffer.byteLength(source),
        chars: source.length,
        twoByte: /[\u0100-\u{10ffff}]/u.test(source),
      };
    });
  const mapBytes = NodeFS.readdirSync(dir)
    .filter((file) => file.endsWith(".mjs.map"))
    .reduce((total, file) => total + NodeFS.statSync(NodePath.join(dir, file)).size, 0);
  return {
    jsBytes: chunks.reduce((total, chunk) => total + chunk.bytes, 0),
    mapBytes,
    twoByteChars: chunks.filter((chunk) => chunk.twoByte).reduce((t, c) => t + c.chars, 0),
    twoByteChunks: chunks.filter((chunk) => chunk.twoByte).map((chunk) => chunk.file),
    chunks,
  };
};

/**
 * Loaded into each measured server with --import. After `delayMs` it runs two full GCs, so the
 * numbers reflect what the server keeps rather than when V8 last collected, then writes V8's heap
 * spaces to `reportPath`. Large strings, such as a chunk's source, live in `large_object_space`.
 */
const MEMORY_PRELOAD = `
import * as NodeFS from "node:fs";
import * as NodeV8 from "node:v8";
const reportPath = process.env.CADSENSE_BUNDLE_PROBE_REPORT;
setTimeout(() => {
  globalThis.gc();
  globalThis.gc();
  const spaces = Object.fromEntries(
    NodeV8.getHeapSpaceStatistics().map((space) => [space.space_name, space.space_used_size]),
  );
  NodeFS.writeFileSync(reportPath, JSON.stringify({ memoryUsage: process.memoryUsage(), spaces }));
}, Number(process.env.CADSENSE_BUNDLE_PROBE_DELAY_MS)).unref();
`;
const memoryPreload = NodePath.join(out, "memory-preload.mjs");
NodeFS.writeFileSync(memoryPreload, MEMORY_PRELOAD);

interface MemoryReport {
  readonly memoryUsage: NodeJS.MemoryUsage;
  readonly spaces: Record<string, number>;
}
const mib = (bytes: number) => Math.round(bytes / 1024 / 102.4) / 10;

/**
 * Starts bin.mjs, waits for "Listening on" and `settleMs`, then has it collect garbage and report
 * its heap (see MEMORY_PRELOAD). Samples RSS before and after that GC, then stops the server.
 */
const measureIdleServer = async (dist: string, runDir: string) => {
  NodeFS.mkdirSync(runDir, { recursive: true });
  const port = await freePort();
  const logPath = NodePath.join(runDir, "server.log");
  const reportPath = NodePath.join(runDir, "memory.json");
  const log = NodeFS.openSync(logPath, "w");
  const started = Date.now();
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "--expose-gc",
      "--import",
      NodeURL.pathToFileURL(memoryPreload).href,
      NodePath.join(dist, "bin.mjs"),
      "--port",
      String(port),
      "--base-dir",
      `${runDir}/base`,
    ],
    {
      env: {
        ...isolatedCliEnv(runDir),
        CADSENSE_BUNDLE_PROBE_REPORT: reportPath,
        CADSENSE_BUNDLE_PROBE_DELAY_MS: String(settleMs),
      },
      stdio: ["ignore", log, log],
    },
  );
  const rssMiB = () => {
    const status = NodeFS.readFileSync(`/proc/${child.pid}/status`, "utf8");
    return mib(Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1]) * 1024);
  };
  try {
    const listening = await poll(
      () => {
        if (child.exitCode !== null) throw new Error(`The server exited. See ${logPath}`);
        return NodeFS.readFileSync(logPath, "utf8").includes("Listening on") ? true : undefined;
      },
      60_000,
      100,
    );
    if (!listening) throw new Error(`The server did not listen within 60 s. See ${logPath}`);
    const listenMs = Date.now() - started;
    await sleep(Math.max(0, settleMs - 2000));
    const rssBeforeGcMiB = rssMiB();
    const report = await poll(
      () =>
        NodeFS.existsSync(reportPath)
          ? (JSON.parse(NodeFS.readFileSync(reportPath, "utf8")) as MemoryReport)
          : undefined,
      settleMs + 30_000,
      200,
    );
    if (!report) throw new Error(`The server wrote no memory report. See ${logPath}`);
    await sleep(1000);
    return {
      listenMs,
      rssBeforeGcMiB,
      rssAfterGcMiB: rssMiB(),
      heapUsedMiB: mib(report.memoryUsage.heapUsed),
      externalMiB: mib(report.memoryUsage.external),
      largeObjectSpaceMiB: mib(report.spaces["large_object_space"] ?? 0),
      oldSpaceMiB: mib(report.spaces["old_space"] ?? 0),
      codeSpaceMiB: mib(report.spaces["code_space"] ?? 0),
    };
  } finally {
    child.kill("SIGTERM");
    await poll(
      () => (child.exitCode !== null || child.signalCode !== null ? true : undefined),
      15_000,
    );
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    NodeFS.closeSync(log);
  }
};

/** A 10 mm cube, run in the bundled worker the way FeatureScriptPreviews runs an agent preview. */
const CUBE = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Probe cube" }
export const probeCube = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        fCuboid(context, id + "c", { "corner1" : vector(0, 0, 0) * millimeter, "corner2" : vector(10, 10, 10) * millimeter });
    });
`;
const runWorkerJob = async (dist: string, runDir: string) => {
  const outDir = NodePath.join(runDir, "preview");
  NodeFS.mkdirSync(outDir, { recursive: true });
  const workerData: FeatureScriptWorkerData = {
    stdDir: NodeURL.pathToFileURL(`${NodePath.join(dist, "featurescript-std")}/`).href,
  };
  const worker = new NodeWorkerThreads.Worker(
    NodeURL.pathToFileURL(NodePath.join(dist, "featurescript-worker.mjs")),
    { workerData },
  );
  const job: PreviewJob = {
    id: 1,
    steps: [{ path: "probe.fs", source: CUBE }],
    workspace: { root: runDir, maxModuleBytes: 1024 * 1024 },
    connectors: [],
    base: null,
    editing: null,
    manipulatorChange: null,
    rollback: null,
    output: { kind: "agent", view: "iso", outDir },
  };
  try {
    return await new Promise<PreviewJobResult>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The worker took over 120 s")), 120_000);
      worker.on("message", (result: PreviewJobResult) => {
        clearTimeout(timer);
        resolve(result);
      });
      worker.on("error", reject);
      // oxlint-disable-next-line require-post-message-target-origin -- a worker thread, not a window.
      worker.postMessage(job);
    });
  } finally {
    await worker.terminate();
  }
};

/** Starts bin.mjs on a --base-dir under a regular file, so it fails with a stack trace. */
const startupErrorStack = async (dist: string, runDir: string) => {
  NodeFS.mkdirSync(runDir, { recursive: true });
  const notADirectory = NodePath.join(runDir, "not-a-directory");
  NodeFS.writeFileSync(notADirectory, "");
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [
      "--enable-source-maps",
      NodePath.join(dist, "bin.mjs"),
      "--port",
      String(await freePort()),
      "--base-dir",
      NodePath.join(notADirectory, "base"),
    ],
    { env: isolatedCliEnv(runDir), encoding: "utf8", timeout: 60_000 },
  );
  const output = `${result.stdout}${result.stderr}`;
  NodeFS.writeFileSync(NodePath.join(runDir, "startup-error.log"), output);
  return output;
};

await runE2e(out, async (run) => {
  const report: Record<
    string,
    {
      bundle: ReturnType<typeof measureBundle>;
      idle: Array<Awaited<ReturnType<typeof measureIdleServer>>>;
    }
  > = {};
  const writeReport = () =>
    NodeFS.writeFileSync(
      NodePath.join(out, "bundle-probe.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );

  for (const { name, dir } of dists) {
    report[name] = { bundle: measureBundle(dir), idle: [] };

    const result = await runWorkerJob(dir, NodePath.join(out, name, "worker"));
    run.check(
      `${name}: the FeatureScript worker runs a job`,
      result.kind === "ran" && !result.failure,
      {
        kind: result.kind,
        summary: result.summary,
      },
    );

    const stack = await startupErrorStack(dir, NodePath.join(out, name, "startup-error"));
    run.check(
      `${name}: a startup error's stack maps to src/ with function names`,
      [/PlatformError: BadResource/, /at systemError \(/, /src\/cli\/config\.ts:\d+:\d+/].every(
        (pattern) => pattern.test(stack),
      ),
      { firstLines: stack.split("\n").slice(0, 8) },
    );
  }
  writeReport();

  for (let index = 0; index < runs; index++) {
    for (const { name, dir } of dists) {
      const sample = await measureIdleServer(dir, NodePath.join(out, name, `run-${index + 1}`));
      report[name]?.idle.push(sample);
      writeReport();
      console.log(`run ${index + 1} ${name}`, sample);
    }
  }

  for (const { name } of dists) {
    const entry = report[name];
    if (!entry) continue;
    const column = (key: Exclude<keyof (typeof entry.idle)[number], "listenMs">) =>
      entry.idle.map((sample) => sample[key]);
    run.check(`${name}: the server started and idled ${runs} times`, entry.idle.length === runs, {
      jsBytes: entry.bundle.jsBytes,
      mapBytes: entry.bundle.mapBytes,
      twoByteChars: entry.bundle.twoByteChars,
      twoByteChunks: entry.bundle.twoByteChunks,
      median: {
        rssBeforeGcMiB: median(column("rssBeforeGcMiB")),
        rssAfterGcMiB: median(column("rssAfterGcMiB")),
        heapUsedMiB: median(column("heapUsedMiB")),
        largeObjectSpaceMiB: median(column("largeObjectSpaceMiB")),
      },
      rssAfterGcMiB: column("rssAfterGcMiB"),
      heapUsedMiB: column("heapUsedMiB"),
    });
  }
});
