// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that the server answers every connection it accepts, including the ones that
 * arrive while it is still starting. The port opens before the app's request handler exists, and
 * the desktop app probes from the moment it spawns the server, so its first accepted probe usually
 * lands in that gap.
 *
 *   node apps/server/scripts/early-request-e2e.ts --out .cadsense/e2e/early-request-$(date +%s)
 *
 * Starts `src/bin.ts` --runs times (default 5), each on a fresh data directory. From the moment it
 * spawns, a new connection opens every few milliseconds, alternating between a plain request and a
 * WebSocket upgrade, until STEADY_ANSWERS of each were answered. In the same run the desktop app's
 * own readiness probe, with its settings, waits for the server.
 *
 * Checks:
 *   - requests landed before the server logged "Listening on", so the gap was really exercised
 *   - every accepted request was answered with 200, and every accepted upgrade with 101
 *   - no desktop probe timed out
 *
 * Evidence under --out: summary.json (per run: each kind's accepted and answered counts, the
 * longest wait, and when the desktop probe succeeded) and server-<run>.log.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { waitForHttpReady } from "@cadsense/shared/httpReadiness";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";

import { isolatedCliEnv, parseE2eArgs, repo, runE2e } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs("--out <dir> [--runs 5]", {
  runs: { type: "string", default: "5" },
});
const serverBin = NodePath.join(repo, "apps/server/src/bin.ts");
/** The desktop app's BACKEND_READINESS_PATH and probe settings (DesktopBackendManager.ts). */
const READINESS_PATH = "/.well-known/cadsense/environment";
const PROBE_INTERVAL_MS = 100;
const PROBE_TIMEOUT_MS = 1_000;
const CONNECT_EVERY_MS = 5;
const STEADY_ANSWERS = 20;
/** Far longer than startup takes, so running into it means the server never answered. */
const ANSWER_TIMEOUT_MS = 10_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address !== null ? resolve(address.port) : reject(),
      );
    });
  });

type Kind = "request" | "upgrade";
interface Accepted {
  readonly kind: Kind;
  readonly acceptedAt: number;
  /** The response's status, or null when none came. */
  readonly status: number | null;
  readonly waitedMs: number;
}

const headersOf = (kind: Kind, port: number) =>
  (kind === "request"
    ? [`GET ${READINESS_PATH} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Connection: close"]
    : [
        "GET /ws HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      ]
  ).join("\r\n") + "\r\n\r\n";

/** Connects and sends one request. Undefined when nothing was listening yet. */
const connect = (kind: Kind, port: number) =>
  new Promise<Accepted | undefined>((resolve) => {
    let acceptedAt: number | undefined;
    const socket = NodeNet.connect(port, "127.0.0.1", () => {
      acceptedAt = performance.now();
      socket.write(headersOf(kind, port));
    });
    const settle = (status: number | null) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(
        acceptedAt === undefined
          ? undefined
          : { kind, acceptedAt, status, waitedMs: Math.round(performance.now() - acceptedAt) },
      );
    };
    const timer = setTimeout(() => settle(null), ANSWER_TIMEOUT_MS);
    socket.once("data", (chunk: Buffer) => {
      const status = /^HTTP\/1\.1 (\d{3})/.exec(chunk.toString("latin1"))?.[1];
      settle(status === undefined ? null : Number(status));
    });
    socket.once("error", () => settle(null));
    socket.once("close", () => settle(null));
  });

await runE2e(out, async (run) => {
  for (let index = 1; index <= Number(values.runs); index++) {
    const dir = NodePath.join(out, `run-${index}`);
    NodeFS.mkdirSync(dir);
    const port = await freePort();
    const logPath = NodePath.join(out, `server-${index}.log`);
    const spawnedAt = performance.now();
    const child = NodeChildProcess.spawn(
      process.execPath,
      [serverBin, "--port", String(port), "--base-dir", NodePath.join(dir, "base")],
      {
        env: { ...isolatedCliEnv(dir), CADSENSE_LOG_LEVEL: "Info" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exit = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    run.defer(() => child.kill("SIGKILL"));
    let listeningAt: number | undefined;
    let output = "";
    const capture = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      NodeFS.appendFileSync(logPath, chunk);
      if (output.includes("Listening on")) listeningAt ??= performance.now();
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);

    let probeTimeouts = 0;
    const desktopReady = Effect.runPromise(
      waitForHttpReady({
        baseUrl: `http://127.0.0.1:${port}`,
        path: READINESS_PATH,
        timeoutMs: 60_000,
        intervalMs: PROBE_INTERVAL_MS,
        probeTimeoutMs: PROBE_TIMEOUT_MS,
        makeError: ({ cause }) => {
          if (Predicate.hasProperty(cause, "kind") && cause.kind === "probe-timeout")
            probeTimeouts++;
          return { _tag: "ProbeFailed" as const, cause };
        },
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    ).then(() => Math.round(performance.now() - spawnedAt));

    const answered = { request: 0, upgrade: 0 };
    const pending: Promise<Accepted | undefined>[] = [];
    const deadline = performance.now() + 60_000;
    while (answered.request < STEADY_ANSWERS || answered.upgrade < STEADY_ANSWERS) {
      if (child.exitCode !== null) throw new Error(`The server exited (${child.exitCode})`);
      if (performance.now() > deadline) throw new Error("The server never answered steadily");
      const attempt = connect(pending.length % 2 === 0 ? "request" : "upgrade", port);
      pending.push(attempt);
      void attempt.then((result) => {
        if (result?.status != null) answered[result.kind]++;
      });
      await sleep(CONNECT_EVERY_MS);
    }
    const accepted = (await Promise.all(pending)).filter((result) => result !== undefined);
    const desktopReadyMs = await desktopReady;
    child.kill("SIGTERM");
    await exit;

    const early = accepted.filter(({ acceptedAt }) => acceptedAt < (listeningAt ?? 0));
    const detail = (kind: Kind) => {
      const all = accepted.filter((result) => result.kind === kind);
      const statuses: Record<string, number> = {};
      for (const { status } of all)
        statuses[status ?? "none"] = (statuses[status ?? "none"] ?? 0) + 1;
      return {
        accepted: all.length,
        early: early.filter((result) => result.kind === kind).length,
        statuses,
        longestWaitMs: Math.max(0, ...all.map(({ waitedMs }) => waitedMs)),
      };
    };
    const [requests, upgrades] = [detail("request"), detail("upgrade")];
    run.check(
      `run ${index}: requests and upgrades arrived before the server was ready`,
      requests.early > 0 && upgrades.early > 0,
      { requests: requests.early, upgrades: upgrades.early },
    );
    run.check(
      `run ${index}: every accepted request was answered with 200`,
      requests.statuses["200"] === requests.accepted,
      requests,
    );
    run.check(
      `run ${index}: every accepted upgrade was answered with 101`,
      upgrades.statuses["101"] === upgrades.accepted,
      upgrades,
    );
    run.check(`run ${index}: no desktop readiness probe timed out`, probeTimeouts === 0, {
      probeTimeouts,
      desktopReadyMs,
    });
  }
});
