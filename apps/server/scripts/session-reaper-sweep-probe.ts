// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off
/**
 * Measures what the provider session reaper does on an idle server. It runs the real reaper,
 * session directory, and runtime repository on a fresh SQLite file under --out, with fake
 * provider and projection services, and counts each sweep's wakeup, the rows the repository
 * decodes, and the time `listBindings` takes. Two scenarios run one after the other:
 *
 *   - `no-live`: only stopped sessions, the usual state of an idle server.
 *   - `idle-live`: the same stopped sessions plus 3 sessions idle past the 30 minute threshold
 *     and 2 recent ones. The 3 idle ones must be reaped once each, and nothing else.
 *
 * The sweep interval is shortened to --interval-ms (1s by default, 5 minutes in production), so a
 * 60s run covers about 60 sweeps. Each run writes <out>/<label>/summary.json and appends one line
 * per scenario to <out>/results.jsonl, so runs before and after a change can be compared:
 *
 *   node apps/server/scripts/session-reaper-sweep-probe.ts --out .cadsense/reaper-probe \
 *     --label before [--stopped 2000] [--seconds 60] [--interval-ms 1000]
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@cadsense/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ProjectionSnapshotQuery } from "../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../src/persistence/ProviderSessionRuntime.ts";
import { ProviderSessionDirectoryLive } from "../src/provider/Layers/ProviderSessionDirectory.ts";
import { makeProviderSessionReaperLive } from "../src/provider/Layers/ProviderSessionReaper.ts";
import { ProviderService } from "../src/provider/Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../src/provider/Services/ProviderSessionDirectory.ts";
import { ProviderSessionReaper } from "../src/provider/Services/ProviderSessionReaper.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    label: { type: "string", default: "run" },
    stopped: { type: "string", default: "2000" },
    seconds: { type: "string", default: "60" },
    "interval-ms": { type: "string", default: "1000" },
  },
});
if (!values.out) throw new Error("Usage: --out <dir> [--label x] [--stopped n] [--seconds s]");
const out = NodePath.resolve(values.out);
const runDir = NodePath.join(out, values.label);
const stoppedCount = Number(values.stopped);
const seconds = Number(values.seconds);
const intervalMs = Number(values["interval-ms"]);
const thresholdMs = 30 * 60 * 1000;

const idleThreadIds = ["idle-1", "idle-2", "idle-3"].map((id) => ThreadId.make(id));
const recentThreadIds = ["recent-1", "recent-2"].map((id) => ThreadId.make(id));

/** Counters one scenario's fakes and wrappers write into. */
interface Counters {
  sweeps: number;
  rowsDecoded: number;
  listBindingsMs: number[];
  stopped: string[];
}

/** One stopped, idle, or recent row, shaped like the rows ProviderService writes. */
const seedRow = (threadId: ThreadId, status: "stopped" | "running", lastSeenAt: string) => ({
  threadId,
  providerName: "claudeAgent",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  adapterKey: "claudeAgent",
  runtimeMode: "full-access" as const,
  status,
  lastSeenAt,
  resumeCursor: { resume: `${threadId}-session-0000-0000-0000-000000000000`, turnCount: 12 },
  runtimePayload: {
    cwd: "/home/user/projects/robot-2027",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    activeTurnId: null,
    lastRuntimeEvent: "provider.stopAll",
    lastRuntimeEventAt: lastSeenAt,
  },
});

const runScenario = (name: "no-live" | "idle-live") =>
  Effect.gen(function* () {
    const counters: Counters = { sweeps: 0, rowsDecoded: 0, listBindingsMs: [], stopped: [] };
    const dbPath = NodePath.join(runDir, `${name}.sqlite`);
    NodeFS.rmSync(dbPath, { force: true });

    // Counts the rows the repository decodes, whatever filter the caller passes.
    const repositoryLayer = Layer.effect(
      ProviderSessionRuntime.ProviderSessionRuntimeRepository,
      Effect.map(ProviderSessionRuntime.make, (inner) => ({
        ...inner,
        list: (...args: Parameters<typeof inner.list>) =>
          inner.list(...args).pipe(
            Effect.tap((rows) =>
              Effect.sync(() => {
                counters.rowsDecoded += rows.length;
              }),
            ),
          ),
      })),
    );
    // Each sweep calls listBindings once, so its calls count the reaper's wakeups.
    const directoryLayer = Layer.effect(
      ProviderSessionDirectory,
      Effect.map(Effect.service(ProviderSessionDirectory), (inner) => ({
        ...inner,
        listBindings: (...args: Parameters<typeof inner.listBindings>) =>
          inner.listBindings(...args).pipe(
            Effect.timed,
            Effect.map(([duration, bindings]) => {
              counters.sweeps += 1;
              counters.listBindingsMs.push(Duration.toMillis(duration));
              return bindings;
            }),
          ),
      })),
    ).pipe(Layer.provide(ProviderSessionDirectoryLive));
    // Stops a session the way ProviderService does: the row stays, marked stopped.
    const providerLayer = Layer.unwrap(
      Effect.map(Effect.service(ProviderSessionDirectory), (directory) =>
        Layer.mock(ProviderService)({
          stopSession: ({ threadId }) =>
            Effect.sync(() => counters.stopped.push(threadId)).pipe(
              Effect.andThen(
                directory.upsert({
                  threadId,
                  provider: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  status: "stopped",
                }),
              ),
              Effect.orDie,
            ),
        }),
      ),
    );

    const layer = makeProviderSessionReaperLive({
      inactivityThresholdMs: thresholdMs,
      sweepIntervalMs: intervalMs,
    }).pipe(
      Layer.provideMerge(providerLayer),
      Layer.provideMerge(directoryLayer),
      Layer.provideMerge(
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.none()),
        }),
      ),
      Layer.provideMerge(repositoryLayer),
      Layer.provideMerge(makeSqlitePersistenceLive(dbPath)),
      Layer.provideMerge(NodeServices.layer),
    );

    return yield* Effect.gen(function* () {
      const repository = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const now = yield* Clock.currentTimeMillis;
      const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
      const longAgo = isoAt(now - 2 * thresholdMs);
      for (let index = 0; index < stoppedCount; index += 1) {
        yield* repository.upsert(seedRow(ThreadId.make(`stopped-${index}`), "stopped", longAgo));
      }
      if (name === "idle-live") {
        for (const threadId of idleThreadIds) {
          yield* repository.upsert(seedRow(threadId, "running", longAgo));
        }
        for (const threadId of recentThreadIds) {
          yield* repository.upsert(seedRow(threadId, "running", isoAt(now)));
        }
      }
      counters.rowsDecoded = 0;

      const cpuBefore = process.cpuUsage();
      const reaper = yield* ProviderSessionReaper;
      yield* reaper.start();
      yield* Effect.sleep(Duration.seconds(seconds));
      const cpu = process.cpuUsage(cpuBefore);

      const sortedMs = counters.listBindingsMs.toSorted((a, b) => a - b);
      const stoppedSet = new Set(counters.stopped);
      return {
        label: values.label,
        scenario: name,
        stoppedRows: stoppedCount,
        liveRows: name === "idle-live" ? idleThreadIds.length + recentThreadIds.length : 0,
        seconds,
        intervalMs,
        sweeps: counters.sweeps,
        rowsDecoded: counters.rowsDecoded,
        rowsDecodedPerSweep: counters.rowsDecoded / Math.max(1, counters.sweeps),
        listBindingsMsMedian: sortedMs[Math.floor(sortedMs.length / 2)] ?? 0,
        listBindingsMsTotal: sortedMs.reduce((sum, ms) => sum + ms, 0),
        processCpuMs: (cpu.user + cpu.system) / 1000,
        reaped: counters.stopped,
        checks: {
          "every idle session was reaped exactly once":
            name === "no-live" ||
            (counters.stopped.length === idleThreadIds.length &&
              idleThreadIds.every((id) => stoppedSet.has(id))),
          "no recent or stopped session was reaped": counters.stopped.every((id) =>
            idleThreadIds.includes(ThreadId.make(id)),
          ),
          "the reaper swept more than once": counters.sweeps > 1,
        },
      };
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

NodeFS.mkdirSync(runDir, { recursive: true });
const results = await Effect.runPromise(
  Effect.all([runScenario("no-live"), runScenario("idle-live")]),
);
const ok = results.every((result) => Object.values(result.checks).every(Boolean));
NodeFS.writeFileSync(
  NodePath.join(runDir, "summary.json"),
  `${JSON.stringify({ ok, results }, null, 2)}\n`,
);
for (const result of results) {
  NodeFS.appendFileSync(NodePath.join(out, "results.jsonl"), `${JSON.stringify(result)}\n`);
  const { reaped: _reaped, checks, ...numbers } = result;
  console.log(JSON.stringify(numbers));
  for (const [check, passed] of Object.entries(checks)) {
    console.log(`  ${passed ? "pass" : "FAIL"} ${check}`);
  }
}
process.exit(ok ? 0 : 1);
