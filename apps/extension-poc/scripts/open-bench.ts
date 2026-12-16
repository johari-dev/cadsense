/**
 * PROTOTYPE. Times how long Cadsense takes to open an Onshape tab for the first time through the
 * signed-in browser session. No agent runs: this starts `cadsense mcp` with an empty data
 * directory and calls `cad_open` itself, so a run measures only the download and import.
 *
 *   node scripts/open-bench.ts --url <onshape tab url> --scenario robot --label baseline
 *   node scripts/open-bench.ts --summary
 *
 * It needs a browser with the extension, an Onshape tab whose Cadsense button was pressed, and so
 * a running host. Every Onshape call goes through that host's session socket. A recording proxy
 * in between notes when each call started and ended.
 *
 * Each run appends one JSON line to `.cadsense/open-hillclimb/runs.jsonl` and writes what it stored
 * to `scenes/`. `--summary` prints the median of each phase per scenario and label.
 * `--compare <scene> --compare <scene>` checks two runs stored the same parts. `--env NAME=VALUE`
 * sets a variable for the `cadsense mcp` child, for an experiment behind a switch.
 * `--after cad_checks --after cad_capture` also times those review tools on the opened model, and
 * copies the pictures to `captures/` and each tool's answer to `answers/`.
 * `--home <dir>` opens in that data directory and keeps it, so a second run times a return visit.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeUtil from "node:util";

import { relaySocket } from "./relay-socket.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const runsPath = NodePath.join(packageDir, ".cadsense", "open-hillclimb", "runs.jsonl");
const cadsenseBin = NodePath.resolve(packageDir, "../server/src/bin.ts");

/** The longest an `--after` tool may take before the run records it as failed and moves on. */
const THEN_LIMIT_MS = 900_000;

/** One Onshape call as the server saw it. Times are milliseconds after `cad_open` was sent. */
interface Call {
  readonly method: string;
  readonly path: string;
  readonly startMs: number;
  /** When the status arrived. A large body keeps arriving until `endMs`. */
  readonly statusMs: number;
  readonly endMs: number;
  readonly status: number;
  readonly bytes: number;
}

interface Run {
  readonly at: string;
  readonly label: string;
  readonly scenario: string;
  readonly url: string;
  readonly ok: boolean;
  /** `cad_open` sent to `cad_open` answering "ready". */
  readonly totalMs: number;
  readonly phases: Record<string, number>;
  readonly callCount: number;
  readonly megabytes: number;
  /** The most Onshape calls in flight at one time. */
  readonly peakParallel: number;
  /** A one-line count of what was stored. `sceneFile` holds it part by part, for `--compare`. */
  readonly scene: string | null;
  readonly sceneFile: string | null;
  /** Review tools called after the open, to see what a different scene costs the agent later. */
  readonly after: ReadonlyArray<{
    readonly tool: string;
    readonly ms: number;
    readonly ok: boolean;
  }>;
  /**
   * Percent of the last minute this machine stalled on memory, read when the run ended. A run
   * above about 10 was swapping, and its `build`, `finish` and tool times are not comparable.
   */
  readonly memoryStall: number | null;
  /** The most memory the `cadsense mcp` process held at once, in MB, tools included. */
  readonly serverPeakMb: number | null;
  readonly calls: ReadonlyArray<Call>;
  readonly error?: string;
}

/** Linux's `some avg60` memory pressure. Null where the kernel does not report it. */
function memoryStall() {
  try {
    const match = /some avg10=[\d.]+ avg60=([\d.]+)/.exec(
      NodeFS.readFileSync("/proc/pressure/memory", "utf8"),
    );
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

const kind = (call: Call) =>
  call.method === "POST" && call.path.endsWith("/translations")
    ? "submit"
    : /\/translations\/[0-9a-f]{24}$/.test(call.path)
      ? "poll"
      : call.path.includes("/externaldata/")
        ? "download"
        : call.path.endsWith("/gltf")
          ? "geometry"
          : call.path.endsWith("/currentmicroversion")
            ? "pin"
            : "metadata";

/**
 * Splits a run at the calls that mark each step. A model small enough to skip the export has only
 * `metadata`, `geometry` and `finish`.
 */
function phases(calls: ReadonlyArray<Call>, totalMs: number) {
  const of = (name: string) => calls.filter((call) => kind(call) === name);
  const submit = of("submit")[0];
  const download = of("download")[0];
  const geometry = of("geometry");
  const firstGeometry = geometry[0];
  const lastEnd = Math.max(0, ...calls.map((call) => call.endMs));
  const result: Record<string, number> = {};
  if (submit && download) {
    const done = Math.max(submit.endMs, ...of("poll").map((call) => call.endMs));
    result.metadata = submit.startMs;
    result.exportSubmit = submit.endMs - submit.startMs;
    result.exportWait = done - submit.endMs;
    result.download = download.endMs - done;
    result.build = (firstGeometry?.startMs ?? totalMs) - download.endMs;
  } else {
    result.metadata = firstGeometry?.startMs ?? lastEnd;
  }
  if (firstGeometry) {
    result.geometry = lastEnd - firstGeometry.startMs;
    result.finish = totalMs - lastEnd;
  }
  return Object.fromEntries(Object.entries(result).map(([name, ms]) => [name, Math.round(ms)]));
}

const peakParallel = (calls: ReadonlyArray<Call>) =>
  Math.max(
    0,
    ...calls.map(
      (call) =>
        calls.filter((other) => other.startMs <= call.startMs && other.endMs > call.startMs).length,
    ),
  );

/** What a run stored, by part: enough to tell whether two runs produced the same scene. */
interface Scene {
  readonly nodes: number;
  readonly parts: number;
  /** Geometry key to the asset's content hash, triangle count and draw calls. */
  readonly assets: Record<string, readonly [sha256: string, triangles: number, drawCalls: number]>;
}

/** Reads the one snapshot manifest a cold run publishes. */
function readScene(home: string): Scene | null {
  const directory = NodePath.join(home, "userdata", "cad", "manifests");
  const file = NodeFS.existsSync(directory) ? NodeFS.readdirSync(directory)[0] : undefined;
  if (!file) return null;
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")) as {
    readonly nodes: ReadonlyArray<unknown>;
    readonly parts: ReadonlyArray<unknown>;
    readonly assets: ReadonlyArray<{
      readonly geometryKey: string;
      readonly sha256: string;
      readonly complexity: { readonly triangles: number; readonly drawCalls: number };
    }>;
  };
  return {
    nodes: manifest.nodes.length,
    parts: manifest.parts.length,
    assets: Object.fromEntries(
      manifest.assets.map((asset) => [
        asset.geometryKey,
        [asset.sha256, asset.complexity.triangles, asset.complexity.drawCalls] as const,
      ]),
    ),
  };
}

const triangles = (scene: Scene) =>
  Object.values(scene.assets).reduce((sum, asset) => sum + asset[1], 0);

/**
 * Compares two scene files part by part. Onshape's tessellation is not byte-stable between
 * requests, so equal triangle and draw-call counts are the test, and equal bytes are a bonus.
 */
function compare(aPath: string, bPath: string) {
  const [a, b] = [aPath, bPath].map(
    (path) => JSON.parse(NodeFS.readFileSync(path, "utf8")) as Scene,
  ) as [Scene, Scene];
  const keys = new Set([...Object.keys(a.assets), ...Object.keys(b.assets)]);
  const counts = { sameBytes: 0, sameShape: 0, differentShape: 0, onlyInOne: 0 };
  for (const key of keys) {
    const [x, y] = [a.assets[key], b.assets[key]];
    if (!x || !y) counts.onlyInOne++;
    else if (x[0] === y[0]) counts.sameBytes++;
    else if (x[1] === y[1] && x[2] === y[2]) counts.sameShape++;
    else counts.differentShape++;
  }
  console.log(
    `nodes ${a.nodes} and ${b.nodes}, parts ${a.parts} and ${b.parts}, ` +
      `triangles ${triangles(a)} and ${triangles(b)}\n${JSON.stringify(counts)}`,
  );
}

async function bench(options: {
  readonly url: string;
  readonly scenario: string;
  readonly label: string;
  readonly env: Record<string, string>;
  readonly keepHome: boolean;
  /** A data directory to open in, kept afterwards. A second run in it times a return visit. */
  readonly home: string | undefined;
  /** Tools that take only `expectedRevision`, such as `cad_checks` and `cad_capture`. */
  readonly afterTools: ReadonlyArray<string>;
}): Promise<Run> {
  const relay = await relaySocket();
  const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-open-bench-"));
  const home = options.home ?? NodePath.join(workDir, "home");
  const proxySocket = NodePath.join(workDir, "session.sock");
  const calls: Call[] = [];
  let startedAt = performance.now();
  const now = () => performance.now() - startedAt;

  const proxy = NodeHttp.createServer((request, response) => {
    const startMs = now();
    const target = new URL(request.url ?? "/", "http://host").searchParams.get("url") ?? "";
    const forward = NodeHttp.request(
      { socketPath: relay, method: request.method, path: request.url, headers: request.headers },
      (answer) => {
        const statusMs = now();
        let bytes = 0;
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          response.write(chunk);
        });
        answer.on("end", () => {
          response.end();
          calls.push({
            method: request.method ?? "GET",
            path: new URL(target).pathname,
            startMs: Math.round(startMs),
            statusMs: Math.round(statusMs),
            endMs: Math.round(now()),
            status: answer.statusCode ?? 502,
            bytes,
          });
        });
      },
    );
    forward.on("error", () => response.writeHead(502).end());
    request.pipe(forward);
  });
  await new Promise<void>((resolve) => proxy.listen(proxySocket, resolve));

  const child = NodeChildProcess.spawn(process.execPath, [cadsenseBin, "mcp", "--base-dir", home], {
    env: {
      ...process.env,
      // What the host sets for a browser session. `--env CADSENSE_ONSHAPE_CALLS=metered` runs
      // the importer the way it runs with an API key.
      CADSENSE_ONSHAPE_CALLS: "unmetered",
      ...options.env,
      ONSHAPE_ACCESS_KEY: "browser-session",
      ONSHAPE_SECRET_KEY: "browser-session",
      CADSENSE_ONSHAPE_SESSION_SOCKET: proxySocket,
      CADSENSE_TELEMETRY_ENABLED: "false",
    },
    cwd: workDir,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr = NodeFS.createWriteStream(NodePath.join(workDir, "cadsense.log"));
  child.stderr.pipe(stderr);

  const waiting = new Map<number, (message: Record<string, unknown>) => void>();
  NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    if (typeof message.id === "number") waiting.get(message.id)?.(message);
  });
  let nextId = 1;
  const call = (method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  await call("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "open-bench", version: "0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  startedAt = performance.now();
  let answer = "";
  // `cad_open` answers "importing" after 45 seconds. The download keeps running, so ask again.
  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await call("tools/call", {
      name: "cad_open",
      arguments: { url: options.url },
    });
    answer = JSON.stringify(response.result ?? response.error ?? null);
    if (!answer.includes('\\"status\\":\\"importing\\"') && !answer.includes('"importing"')) break;
  }
  const totalMs = Math.round(now());
  const ok = answer.includes("ready") && answer.includes("reviewId");

  const after: Array<Run["after"][number]> = [];
  if (ok)
    for (const tool of options.afterTools) {
      const began = performance.now();
      // A view tool answers with the next revision, which the following tool must pass.
      const revision = Number(/\\?"revision\\?":(\d+)/.exec(answer)?.[1] ?? 0);
      const response = await Promise.race([
        call("tools/call", { name: tool, arguments: { expectedRevision: revision } }),
        new Promise<null>((resolve) => setTimeout(resolve, THEN_LIMIT_MS, null).unref()),
      ]);
      const text = JSON.stringify(response?.result ?? response?.error ?? null);
      const failed =
        response === null || response.error !== undefined || text.includes('"isError":true');
      after.push({ tool, ms: Math.round(performance.now() - began), ok: !failed });
      if (response === null) {
        // The server runs one tool at a time, so nothing after a tool that overran can be timed.
        console.log(`${tool} did not answer in ${THEN_LIMIT_MS / 1000} s`);
        child.kill("SIGKILL");
        break;
      }
      // Kept so two scenes can be checked for the same findings, not only the same speed.
      const answers = NodePath.join(NodePath.dirname(runsPath), "answers");
      NodeFS.mkdirSync(answers, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(answers, `${options.scenario}-${options.label}-${tool}.json`),
        JSON.stringify(response?.result ?? null, null, 1),
      );
      if (failed) console.log(`${tool} failed: ${text.slice(0, 400)}`);
      else if (/\\?"revision\\?":\d+/.test(text)) answer = text;
    }

  // Linux keeps a process's high-water mark here until it exits.
  const peak = /VmHWM:\s+(\d+) kB/.exec(
    NodeFS.existsSync(`/proc/${child.pid}/status`)
      ? NodeFS.readFileSync(`/proc/${child.pid}/status`, "utf8")
      : "",
  );
  const serverPeakMb = peak ? Math.round(Number(peak[1]) / 1024) : null;
  child.stdin.end();
  await new Promise((resolve) => child.once("close", resolve));
  proxy.close();
  const ordered = calls.toSorted((a, b) => a.startMs - b.startMs);
  const at = new Date().toISOString();
  const scene = readScene(home);
  const sceneFile = scene
    ? NodePath.join("scenes", `${options.scenario}-${options.label}-${at.replaceAll(":", "")}.json`)
    : null;
  if (scene && sceneFile) {
    NodeFS.mkdirSync(NodePath.join(NodePath.dirname(runsPath), "scenes"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(NodePath.dirname(runsPath), sceneFile),
      JSON.stringify(scene),
    );
  }
  // Pictures the `--after cad_capture` calls took, kept so two scenes can be compared by eye.
  const pictures = NodePath.join(home, "userdata", "attachments");
  if (NodeFS.existsSync(pictures)) {
    const kept = NodePath.join(NodePath.dirname(runsPath), "captures");
    NodeFS.mkdirSync(kept, { recursive: true });
    for (const [index, file] of NodeFS.readdirSync(pictures)
      .filter((name) => name.endsWith(".png"))
      .entries())
      NodeFS.copyFileSync(
        NodePath.join(pictures, file),
        NodePath.join(kept, `${options.scenario}-${options.label}-${index + 1}.png`),
      );
  }
  const run: Run = {
    at,
    label: options.label,
    scenario: options.scenario,
    url: options.url,
    ok,
    totalMs,
    phases: phases(ordered, totalMs),
    callCount: ordered.length,
    megabytes: Math.round(ordered.reduce((sum, each) => sum + each.bytes, 0) / 1024 ** 2),
    peakParallel: peakParallel(ordered),
    scene: scene
      ? `${Object.keys(scene.assets).length} assets, ${triangles(scene)} triangles, ${scene.nodes} nodes`
      : null,
    sceneFile,
    after,
    memoryStall: memoryStall(),
    serverPeakMb,
    calls: ordered,
    ...(ok ? {} : { error: answer.slice(0, 600) }),
  };
  if (options.keepHome) console.log(`Kept ${workDir}`);
  else NodeFS.rmSync(workDir, { recursive: true, force: true });
  return run;
}

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const seconds = (ms: number) => (ms / 1000).toFixed(1);

function summary() {
  const runs = NodeFS.readFileSync(runsPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Run);
  const groups = new Map<string, Run[]>();
  for (const run of runs) {
    const key = `${run.scenario}\t${run.label}`;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const names = [
    "metadata",
    "exportSubmit",
    "exportWait",
    "download",
    "build",
    "geometry",
    "finish",
  ];
  console.log(["scenario", "label", "runs", "total", ...names, "calls", "scene"].join("\t"));
  for (const [key, group] of groups) {
    const good = group.filter((run) => run.ok);
    console.log(
      [
        key,
        `${good.length}/${group.length}`,
        good.length ? seconds(median(good.map((run) => run.totalMs))) : "-",
        ...names.map((name) => {
          const values = good.flatMap((run) => run.phases[name] ?? []);
          return values.length ? seconds(median(values)) : "-";
        }),
        good.length ? median(good.map((run) => run.callCount)) : "-",
        [...new Set(good.map((run) => run.scene))].join(" | "),
      ].join("\t"),
    );
  }
}

const { values } = NodeUtil.parseArgs({
  options: {
    url: { type: "string" },
    scenario: { type: "string" },
    label: { type: "string", default: "unlabeled" },
    runs: { type: "string", default: "1" },
    env: { type: "string", multiple: true, default: [] },
    "keep-home": { type: "boolean", default: false },
    after: { type: "string", multiple: true, default: [] },
    home: { type: "string" },
    summary: { type: "boolean", default: false },
    compare: { type: "string", multiple: true, default: [] },
  },
});

if (values.summary) {
  summary();
} else if (values.compare.length === 2) {
  compare(values.compare[0]!, values.compare[1]!);
} else {
  if (!values.url || !values.scenario)
    throw new Error("Usage: open-bench.ts --url <onshape tab url> --scenario <name> [--label <l>]");
  NodeFS.mkdirSync(NodePath.dirname(runsPath), { recursive: true });
  const env = Object.fromEntries(
    values.env.map((pair) => {
      const at = pair.indexOf("=");
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
  for (let index = 0; index < Number(values.runs); index++) {
    const run = await bench({
      url: values.url,
      scenario: values.scenario,
      label: values.label,
      env,
      keepHome: values["keep-home"],
      afterTools: values.after,
      home: values.home && NodePath.resolve(values.home),
    });
    NodeFS.appendFileSync(runsPath, `${JSON.stringify(run)}\n`);
    console.log(
      `${run.scenario} ${run.label}: ${run.ok ? "ok" : "FAILED"} ${seconds(run.totalMs)} s, ` +
        `${run.callCount} calls, ${run.megabytes} MB, peak ${run.peakParallel} in flight, ` +
        `${run.scene ?? "no scene"}, memory stall ${run.memoryStall ?? "?"}%, server peak ${run.serverPeakMb ?? "?"} MB\n  ${Object.entries(
          run.phases,
        )
          .map(([name, ms]) => `${name} ${seconds(ms)}`)
          .join(
            ", ",
          )}${run.after.map((each) => `\n  then ${each.tool} ${seconds(each.ms)} s`).join("")}${run.error ? `\n  ${run.error}` : ""}`,
    );
  }
}
