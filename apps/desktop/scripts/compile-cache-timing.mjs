// Times how long the bundled backend takes to start with and without the
// compile cache preload (src/compileCache.ts), the way the packaged app runs it:
// Electron's own Node (ELECTRON_RUN_AS_NODE=1) with `--require compileCache.cjs`.
//
// Build both bundles first:
//   (cd apps/server && vp pack) && (cd apps/desktop && vp pack)
//   node apps/desktop/scripts/compile-cache-timing.mjs --runs 7 --out .cadsense/compile-cache-timing
//
// Modes, interleaved each round so machine load hits all of them equally:
//   baseline  no preload (current behaviour)
//   cold      preload with an empty cache dir (first launch)
//   warm      preload with the cache a previous launch left behind
// Every run gets a temp XDG_CACHE_HOME and base dir, so nothing touches the
// real ~/.cache or app data. Writes summary.json, summary.md and per-run logs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const desktopDir = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const repoRoot = NodePath.resolve(desktopDir, "../..");
const backendEntry = NodePath.join(repoRoot, "apps/server/dist/bin.mjs");
const preload = NodePath.join(desktopDir, "dist-electron/compileCache.cjs");
const electronBinary = NodeModule.createRequire(import.meta.url)("electron");

const { values } = NodeUtil.parseArgs({
  options: {
    runs: { type: "string", default: "7" },
    out: { type: "string", default: `.cadsense/compile-cache-timing-${Date.now()}` },
  },
});
const runs = Number(values.runs);
const outDir = NodePath.resolve(values.out);
NodeFS.mkdirSync(outDir, { recursive: true });

for (const file of [backendEntry, preload]) {
  if (!NodeFS.existsSync(file)) throw new Error(`Missing ${file}. Build the bundles first.`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function listFiles(directory) {
  if (!NodeFS.existsSync(directory)) return [];
  return NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => NodePath.join(entry.parentPath, entry.name));
}

// Starts the backend once and resolves with ms from spawn to "Listening on"
// and to the last startup phase, which is where the server flushes the cache.
async function launch({ label, cacheHome, baseDir, usePreload, extraEnv = {} }) {
  const port = await freePort();
  const logPath = NodePath.join(outDir, "logs", `${label}.log`);
  NodeFS.mkdirSync(NodePath.dirname(logPath), { recursive: true });
  const log = NodeFS.createWriteStream(logPath);
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    CADSENSE_LOG_LEVEL: "Debug",
    XDG_CACHE_HOME: cacheHome,
    ...extraEnv,
  };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  if (!("APPIMAGE" in extraEnv)) delete env.APPIMAGE;

  const args = [
    ...(usePreload ? ["--require", preload] : []),
    backendEntry,
    "--port",
    String(port),
    "--base-dir",
    baseDir,
  ];
  const started = performance.now();
  const child = NodeChildProcess.spawn(electronBinary, args, { env, cwd: baseDir });
  const marks = {};
  let buffered = "";
  const exited = new Promise((resolve) => child.once("exit", resolve));

  const done = new Promise((resolve, reject) => {
    const onData = (chunk) => {
      log.write(chunk);
      buffered += chunk.toString();
      if (marks.listeningMs === undefined && buffered.includes("Listening on http://")) {
        marks.listeningMs = performance.now() - started;
      }
      if (buffered.includes("startup phase: complete")) {
        marks.readyMs = performance.now() - started;
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => reject(new Error(`${label} exited (${code}) before ready`)));
    setTimeout(() => reject(new Error(`${label} not ready after 60s`)), 60_000).unref();
  });
  try {
    await done;
  } finally {
    child.kill("SIGTERM");
    await exited;
    log.end();
  }
  return marks;
}

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const tmp = NodePath.join(outDir, "tmp");
const dirs = (name) => {
  const cacheHome = NodePath.join(tmp, name, "cache");
  const baseDir = NodePath.join(tmp, name, "base");
  NodeFS.mkdirSync(cacheHome, { recursive: true });
  NodeFS.mkdirSync(baseDir, { recursive: true });
  return { cacheHome, baseDir };
};

// One base dir per mode, migrated once up front, so every timed run opens an
// existing database the way a real relaunch does. The cold mode's priming run
// uses a throwaway cache home.
const baseline = dirs("baseline");
const cold = dirs("cold");
const warm = dirs("warm");
await launch({ label: "prime-baseline", ...baseline, usePreload: false });
await launch({
  label: "prime-cold",
  ...dirs("cold-prime"),
  baseDir: cold.baseDir,
  usePreload: true,
});
// Plant caches from other runtimes next to the real one. The preload should
// drop only the one idle for more than 14 days.
const warmCacheRoot = NodePath.join(warm.cacheHome, "cadsense", "compile-cache");
const planted = {
  stale: NodePath.join(warmCacheRoot, "v22.0.0-x64-12345678-1000"),
  recent: NodePath.join(warmCacheRoot, "v23.0.0-x64-12345678-1000"),
  unrelated: NodePath.join(warmCacheRoot, "keep-me"),
};
const daysAgo = (days) => (Date.now() - days * 24 * 60 * 60 * 1_000) / 1_000;
for (const [name, directory] of Object.entries(planted)) {
  NodeFS.mkdirSync(directory, { recursive: true });
  const at = daysAgo(name === "recent" ? 1 : 30);
  NodeFS.utimesSync(directory, at, at);
}
await launch({ label: "prime-warm", ...warm, usePreload: true });

const results = { baseline: [], cold: [], warm: [] };
for (let round = 1; round <= runs; round += 1) {
  results.baseline.push(
    await launch({ label: `baseline-${round}`, ...baseline, usePreload: false }),
  );
  const coldCache = NodePath.join(tmp, `cold-cache-${round}`);
  NodeFS.mkdirSync(coldCache, { recursive: true });
  results.cold.push(
    await launch({
      label: `cold-${round}`,
      cacheHome: coldCache,
      baseDir: cold.baseDir,
      usePreload: true,
    }),
  );
  results.warm.push(await launch({ label: `warm-${round}`, ...warm, usePreload: true }));
  console.log(
    `round ${round}: ${Object.entries(results)
      .map(([mode, rs]) => `${mode} ${rs.at(-1).readyMs.toFixed(0)}ms`)
      .join(", ")}`,
  );
}

// Module load alone: import the chunks bin.mjs loads on the way to a running
// server, without starting one. Isolates the compile work the cache removes
// from database, provider and network startup work it cannot touch.
const binSource = NodeFS.readFileSync(backendEntry, "utf8");
const startupChunks = [
  ...binSource.matchAll(/from "(\.\/[^"]+\.mjs)"/g),
  ...binSource.matchAll(/import\("(\.\/server-[^"]+\.mjs)"\)/g),
].map(
  (match) => NodeURL.pathToFileURL(NodePath.join(NodePath.dirname(backendEntry), match[1])).href,
);
const importProbe = NodePath.join(tmp, "import-probe.mjs");
NodeFS.writeFileSync(
  importProbe,
  `const started = performance.now();
for (const chunk of ${JSON.stringify(startupChunks)}) await import(chunk);
console.log(performance.now() - started);
(await import("node:module")).flushCompileCache();
`,
);
const importCacheHome = dirs("imports").cacheHome;
function timeImports(usePreload) {
  const output = NodeChildProcess.execFileSync(
    electronBinary,
    [...(usePreload ? ["--require", preload] : []), importProbe],
    {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        XDG_CACHE_HOME: importCacheHome,
        APPIMAGE: "",
      },
      encoding: "utf8",
    },
  );
  return Number(output.trim().split("\n").at(-1));
}
timeImports(true);
const imports = { baseline: [], warm: [] };
for (let round = 1; round <= runs; round += 1) {
  imports.baseline.push(timeImports(false));
  imports.warm.push(timeImports(true));
}

// The cache only helps if the backend flushed it to disk before it was killed.
const cacheRoot = NodePath.join(warm.cacheHome, "cadsense", "compile-cache");
const cacheFiles = listFiles(cacheRoot);
const cacheBytes = cacheFiles.reduce((sum, file) => sum + NodeFS.statSync(file).size, 0);

// AppImage mounts at a new path each launch, so the preload must skip it.
const appImage = dirs("appimage");
await launch({
  label: "appimage",
  ...appImage,
  baseDir: baseline.baseDir,
  usePreload: true,
  extraEnv: { APPIMAGE: "/tmp/fake.AppImage" },
});
const appImageCacheFiles = listFiles(NodePath.join(appImage.cacheHome, "cadsense"));

const summary = {
  runtime: JSON.parse(
    NodeChildProcess.execFileSync(
      electronBinary,
      [
        "-p",
        "JSON.stringify({ electron: process.versions.electron, node: process.versions.node })",
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" },
    ),
  ),
  runs,
  medians: Object.fromEntries(
    Object.entries(results).map(([mode, rs]) => [
      mode,
      {
        listeningMs: Math.round(median(rs.map((r) => r.listeningMs))),
        readyMs: Math.round(median(rs.map((r) => r.readyMs))),
        // Load from other processes only ever adds time, so the best run is
        // the steadiest read on a busy machine.
        bestReadyMs: Math.round(Math.min(...rs.map((r) => r.readyMs))),
      },
    ]),
  ),
  results,
  imports: {
    chunks: startupChunks.length,
    baseline: {
      medianMs: Math.round(median(imports.baseline)),
      bestMs: Math.round(Math.min(...imports.baseline)),
    },
    warm: {
      medianMs: Math.round(median(imports.warm)),
      bestMs: Math.round(Math.min(...imports.warm)),
    },
    runs: imports,
  },
  cache: {
    root: cacheRoot,
    engines: [
      ...new Set(
        cacheFiles.map((file) => NodePath.relative(cacheRoot, file).split(NodePath.sep)[0]),
      ),
    ],
    files: cacheFiles.length,
    bytes: cacheBytes,
  },
  appImageSkipped: appImageCacheFiles.length === 0,
  eviction: {
    staleRemoved: !NodeFS.existsSync(planted.stale),
    recentKept: NodeFS.existsSync(planted.recent),
    unrelatedKept: NodeFS.existsSync(planted.unrelated),
  },
};
const base = summary.medians.baseline.readyMs;
const best = summary.medians.baseline.bestReadyMs;
const pct = (ms, from) => `${(((from - ms) / from) * 100).toFixed(0)}%`;
const md = [
  `| Mode | Median to listening | Median to startup complete | vs baseline | Best startup complete | vs baseline |`,
  `| --- | --- | --- | --- | --- | --- |`,
  ...Object.entries(summary.medians).map(
    ([mode, m]) =>
      `| ${mode} | ${m.listeningMs} ms | ${m.readyMs} ms | ${mode === "baseline" ? "" : pct(m.readyMs, base)} | ${m.bestReadyMs} ms | ${mode === "baseline" ? "" : pct(m.bestReadyMs, best)} |`,
  ),
  "",
  `| Module load only (${startupChunks.length} startup chunks) | Median | vs baseline | Best | vs baseline |`,
  `| --- | --- | --- | --- | --- |`,
  `| baseline | ${summary.imports.baseline.medianMs} ms | | ${summary.imports.baseline.bestMs} ms | |`,
  `| warm | ${summary.imports.warm.medianMs} ms | ${pct(summary.imports.warm.medianMs, summary.imports.baseline.medianMs)} | ${summary.imports.warm.bestMs} ms | ${pct(summary.imports.warm.bestMs, summary.imports.baseline.bestMs)} |`,
  "",
  `Runs per mode: ${runs}. Cache after warm runs: ${cacheFiles.length} files, ${(cacheBytes / 1024 / 1024).toFixed(1)} MB in ${summary.cache.engines.join(", ")}.`,
  `AppImage launch wrote no cache: ${summary.appImageSkipped}.`,
  `Eviction: 30-day-idle engine removed ${summary.eviction.staleRemoved}, 1-day-idle kept ${summary.eviction.recentKept}, unrelated dir kept ${summary.eviction.unrelatedKept}.`,
].join("\n");

NodeFS.writeFileSync(NodePath.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
NodeFS.writeFileSync(NodePath.join(outDir, "summary.md"), `${md}\n`);
NodeFS.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${md}\n\nWrote ${outDir}`);
const evictionOk = Object.values(summary.eviction).every(Boolean);
if (!summary.appImageSkipped || cacheFiles.length === 0 || !evictionOk) process.exitCode = 1;
