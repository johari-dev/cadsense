// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off
/**
 * Times `buildResourceTelemetryHistory`, the work behind each Diagnostics history query, against a
 * baseline git ref, and checks that both return deep-equal output on the same input:
 *
 *   node apps/server/scripts/resource-history-timing.ts --out .cadsense/resource-history-timing \
 *     [--baseline origin/main] [--runs 15]
 *
 * Input is three hours of synthetic 1-second resource-monitor snapshots with process detail and
 * short-lived tool processes, trimmed the way the native sidecar trims its history
 * (native/resource-monitor/src/main.rs: one hour, 3,600 snapshots, 20,000 process entries), then
 * read for each window and bucket size the Diagnostics UI offers. Writes `summary.json` and
 * `summary.md` under --out.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type {
  ResourceMonitorExternalProcess,
  ResourceMonitorProcessSample,
  ResourceMonitorSnapshotEvent,
  ResourceTelemetryHealth,
} from "@cadsense/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import * as Current from "../src/resourceTelemetry/ResourceTelemetryHistory.ts";

type HistoryModule = typeof Current;

const { values: args } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    baseline: { type: "string", default: "origin/main" },
    runs: { type: "string", default: "15" },
  },
});
if (!args.out) throw new Error("--out <dir> is required");
const outDir = NodePath.resolve(args.out);
const runs = Number(args.runs);

const repoRoot = NodeChildProcess.execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const baselineSha = NodeChildProcess.execFileSync("git", ["rev-parse", args.baseline], {
  cwd: repoRoot,
  encoding: "utf8",
}).trim();

/** Copies the baseline's two telemetry modules next to apps/server so `effect` resolves the same. */
async function loadBaseline(): Promise<HistoryModule> {
  const dir = NodePath.join(
    repoRoot,
    "apps/server/.cadsense/resource-history-baseline",
    baselineSha,
  );
  NodeFS.mkdirSync(dir, { recursive: true });
  for (const file of ["Model.ts", "ResourceTelemetryHistory.ts"]) {
    const source = NodeChildProcess.execFileSync(
      "git",
      ["show", `${baselineSha}:apps/server/src/resourceTelemetry/${file}`],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    NodeFS.writeFileSync(NodePath.join(dir, file), source);
  }
  return (await import(NodePath.join(dir, "ResourceTelemetryHistory.ts"))) as HistoryModule;
}

// Windows and buckets from DiagnosticsSettings.tsx and ResourceTelemetryDiagnostics.tsx.
const WINDOWS = [
  { label: "5m", windowMs: 5 * 60_000, bucketsMs: [15_000, 30_000] },
  { label: "15m", windowMs: 15 * 60_000, bucketsMs: [30_000, 60_000] },
  { label: "30m", windowMs: 30 * 60_000, bucketsMs: [60_000, 2 * 60_000] },
  { label: "1h", windowMs: 60 * 60_000, bucketsMs: [2 * 60_000, 5 * 60_000] },
] as const;

// Sidecar history limits, copied from native/resource-monitor/src/main.rs.
const HISTORY_RETENTION_MS = 60 * 60_000;
const MAX_HISTORY_SNAPSHOTS = 3_600;
const MAX_HISTORY_RETAINED_ENTRIES = 20_000;

const SERVER_PID = 100;
const SIDECAR_PID = 101;
const ELECTRON_PID = 200;
const GENERATED_MS = 3 * 60 * 60_000;
const STARTED_AT_MS = Date.UTC(2026, 11, 17, 9, 0, 0);

interface Scenario {
  readonly name: string;
  readonly description: string;
  /** Long-lived processes: [pid, ppid, name]. */
  readonly steady: ReadonlyArray<readonly [number, number, string]>;
  /** A short-lived tool process (git, rg, a shell) starts this often and lives 1-4 s. */
  readonly spawnEveryMs: number;
}

const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    name: "busy",
    description:
      "server, sidecar, Electron main + 3 helpers, 2 providers, 2 MCP servers; a tool process every 2 s",
    steady: [
      [SERVER_PID, 1, "node"],
      [SIDECAR_PID, SERVER_PID, "cadsense-resource-monitor"],
      [ELECTRON_PID, 1, "electron"],
      [201, ELECTRON_PID, "electron --type=renderer"],
      [202, ELECTRON_PID, "electron --type=gpu-process"],
      [203, ELECTRON_PID, "electron --type=utility"],
      [300, SERVER_PID, "codex app-server"],
      [301, SERVER_PID, "claude"],
      [302, 301, "mcp-server-a"],
      [303, 301, "mcp-server-b"],
    ],
    spawnEveryMs: 2_000,
  },
  {
    name: "lean",
    description: "server, sidecar, Electron main, 1 provider; a tool process every 2 s",
    steady: [
      [SERVER_PID, 1, "node"],
      [SIDECAR_PID, SERVER_PID, "cadsense-resource-monitor"],
      [ELECTRON_PID, 1, "electron"],
      [300, SERVER_PID, "codex app-server"],
    ],
    spawnEveryMs: 2_000,
  },
];

/** Deterministic PRNG so every run sees the same samples. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface LiveProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
  readonly startTimeMs: number;
  readonly exitAtMs: number;
  cpuTimeMs: number;
  ioReadBytes: number;
  ioWriteBytes: number;
}

function generateSnapshots(scenario: Scenario): ResourceMonitorSnapshotEvent[] {
  const random = mulberry32(0xc0ffee);
  const live: LiveProcess[] = scenario.steady.map(([pid, ppid, name]) => ({
    pid,
    ppid,
    name,
    startTimeMs: STARTED_AT_MS - 60_000,
    exitAtMs: Number.POSITIVE_INFINITY,
    cpuTimeMs: 0,
    ioReadBytes: 0,
    ioWriteBytes: 0,
  }));
  const externalProcesses: ResourceMonitorExternalProcess[] = [
    { pid: ELECTRON_PID, startTimeMs: STARTED_AT_MS - 60_000 },
  ];
  const providerPids = scenario.steady
    .filter(([, ppid, name]) => ppid === SERVER_PID && name !== "cadsense-resource-monitor")
    .map(([pid]) => pid);
  let nextPid = 10_000;
  const snapshots: ResourceMonitorSnapshotEvent[] = [];
  for (let atMs = STARTED_AT_MS, sequence = 0; atMs < STARTED_AT_MS + GENERATED_MS; atMs += 1_000) {
    if ((atMs - STARTED_AT_MS) % scenario.spawnEveryMs === 0) {
      live.push({
        pid: nextPid,
        ppid: providerPids[nextPid % providerPids.length]!,
        name: ["git", "rg", "bash", "node"][nextPid % 4]!,
        startTimeMs: atMs - 500,
        exitAtMs: atMs + 1_000 + Math.floor(random() * 3) * 1_000,
        cpuTimeMs: 0,
        ioReadBytes: 0,
        ioWriteBytes: 0,
      });
      nextPid += 1;
    }
    for (let index = live.length - 1; index >= 0; index -= 1) {
      if (live[index]!.exitAtMs <= atMs) live.splice(index, 1);
    }
    const processes = live.map((process): ResourceMonitorProcessSample => {
      const cpuDelta = Math.floor(random() * 120);
      process.cpuTimeMs += cpuDelta;
      process.ioReadBytes += Math.floor(random() * 64 * 1024);
      process.ioWriteBytes += Math.floor(random() * 16 * 1024);
      return {
        pid: process.pid,
        ppid: process.ppid,
        startTimeMs: process.startTimeMs,
        runTimeMs: atMs - process.startTimeMs,
        name: process.name,
        command: `${process.name} --pid ${process.pid}`,
        status: "Running",
        cpuPercent: cpuDelta / 10,
        cpuTimeMs: process.cpuTimeMs,
        residentBytes: 50_000_000 + Math.floor(random() * 200_000_000),
        virtualBytes: 1_000_000_000,
        ioReadBytes: process.ioReadBytes,
        ioWriteBytes: process.ioWriteBytes,
        ioSemantics: "storage",
      };
    });
    snapshots.push({
      version: 2,
      type: "snapshot",
      sequence: sequence++,
      sampledAtUnixMs: atMs,
      collectionDurationMicros: 2_000,
      scannedProcessCount: 400,
      retainedProcessCount: processes.length,
      inaccessibleProcessCount: 0,
      externalProcesses,
      processes,
    });
  }
  return snapshots;
}

/** HistoryRecorder::trim_to_limits after the last record, then HistoryRecorder::read. */
function sidecarHistory(
  snapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>,
  windowMs: number,
  nowMs: number,
): ResourceMonitorSnapshotEvent[] {
  const entries = (snapshot: ResourceMonitorSnapshotEvent) =>
    snapshot.processes.length + (snapshot.externalProcesses?.length ?? 0);
  let start = 0;
  let retainedEntries = snapshots.reduce((total, snapshot) => total + entries(snapshot), 0);
  while (
    start < snapshots.length &&
    (snapshots[start]!.sampledAtUnixMs < nowMs - HISTORY_RETENTION_MS ||
      snapshots.length - start > MAX_HISTORY_SNAPSHOTS ||
      retainedEntries > MAX_HISTORY_RETAINED_ENTRIES)
  ) {
    retainedEntries -= entries(snapshots[start]!);
    start += 1;
  }
  const startedAtMs = nowMs - Math.min(windowMs, HISTORY_RETENTION_MS);
  return snapshots
    .slice(start)
    .filter(
      (snapshot) => snapshot.sampledAtUnixMs >= startedAtMs && snapshot.sampledAtUnixMs <= nowMs,
    );
}

const health: ResourceTelemetryHealth = {
  native: { status: "healthy", lastSampleAt: Option.none(), lastError: Option.none() },
  desktop: { status: "healthy", lastSampleAt: Option.none(), lastError: Option.none() },
  sidecarVersion: Option.some("0.1.0"),
  sidecarPid: Option.some(SIDECAR_PID),
  restartCount: 0,
  collectionDurationMicros: 2_000,
  scannedProcessCount: 400,
  retainedProcessCount: 10,
  inaccessibleProcessCount: 0,
};

function median(values: ReadonlyArray<number>): number {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function time(module: HistoryModule, input: Current.BuildResourceTelemetryHistoryInput) {
  for (let warmup = 0; warmup < 3; warmup += 1) module.buildResourceTelemetryHistory(input);
  const samples: number[] = [];
  for (let run = 0; run < runs; run += 1) {
    const startedAt = performance.now();
    module.buildResourceTelemetryHistory(input);
    samples.push(performance.now() - startedAt);
  }
  return { medianMs: median(samples), minMs: Math.min(...samples) };
}

const baseline = await loadBaseline();
const rows = [];
for (const scenario of SCENARIOS) {
  const generated = generateSnapshots(scenario);
  const nowMs = generated[generated.length - 1]!.sampledAtUnixMs + 400;
  for (const window of WINDOWS) {
    const snapshots = sidecarHistory(generated, window.windowMs, nowMs);
    for (const bucketMs of window.bucketsMs) {
      const input: Current.BuildResourceTelemetryHistoryInput = {
        readAt: DateTime.makeUnsafe(nowMs),
        windowMs: window.windowMs,
        bucketMs,
        sampleIntervalMs: 1_000,
        serverPid: SERVER_PID,
        sidecarPid: Option.some(SIDECAR_PID),
        desktopSnapshot: Option.none(),
        snapshots,
        health,
      };
      const identical = NodeUtil.isDeepStrictEqual(
        baseline.buildResourceTelemetryHistory(input),
        Current.buildResourceTelemetryHistory(input),
      );
      const before = time(baseline, input);
      const after = time(Current, input);
      const row = {
        scenario: scenario.name,
        window: window.label,
        bucketMs,
        snapshots: snapshots.length,
        processEntries: snapshots.reduce((total, snapshot) => total + snapshot.processes.length, 0),
        beforeMedianMs: before.medianMs,
        afterMedianMs: after.medianMs,
        beforeMinMs: before.minMs,
        afterMinMs: after.minMs,
        speedup: before.medianMs / after.medianMs,
        identical,
      };
      rows.push(row);
      console.log(
        `${scenario.name} ${window.label}/${bucketMs / 1_000}s  ${row.snapshots} snapshots  ` +
          `${row.beforeMedianMs.toFixed(1)} ms -> ${row.afterMedianMs.toFixed(1)} ms  ` +
          `(${row.speedup.toFixed(1)}x)  identical=${identical}`,
      );
    }
  }
}

const markdown = [
  `Baseline ${baselineSha.slice(0, 10)} vs working tree, median of ${runs} runs after 3 warmups.`,
  "",
  ...SCENARIOS.map((scenario) => `- **${scenario.name}**: ${scenario.description}`),
  "",
  "| Scenario | Window / bucket | Snapshots | Process entries | Before | After | Speedup | Same output |",
  "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ...rows.map(
    (row) =>
      `| ${row.scenario} | ${row.window} / ${row.bucketMs / 1_000}s | ${row.snapshots} | ${row.processEntries} | ` +
      `${row.beforeMedianMs.toFixed(1)} ms | ${row.afterMedianMs.toFixed(1)} ms | ${row.speedup.toFixed(1)}x | ` +
      `${row.identical ? "yes" : "NO"} |`,
  ),
  "",
].join("\n");

NodeFS.mkdirSync(outDir, { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(outDir, "summary.json"),
  `${JSON.stringify({ baselineSha, runs, node: process.version, rows }, null, 2)}\n`,
);
NodeFS.writeFileSync(NodePath.join(outDir, "summary.md"), markdown);
console.log(`\nWrote ${NodePath.join(outDir, "summary.md")}`);
if (rows.some((row) => !row.identical)) process.exitCode = 1;
