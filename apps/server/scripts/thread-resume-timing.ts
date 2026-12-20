// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off
/**
 * Times a thread resume (`subscribeThread` with `afterSequence`) on a busy server, before and
 * after thread-scoped replay. Seeds a fresh SQLite database through the real orchestration engine:
 * one project, --threads threads with some history each. Then, for each gap size, the other
 * threads each append that many activities while the resumed thread appends 3, and the script
 * resumes the thread from the cursor it held before the gap.
 *
 *   node apps/server/scripts/thread-resume-timing.ts --out .cadsense/thread-resume-timing
 *
 * "after" calls `readThreadResumeEvents` from ws.ts, the function the RPC handler calls. "before"
 * is main's handler logic, copied below: replay the global range filtered to the thread when the
 * global gap is at most 1,000 events, and load a thread snapshot otherwise. A snapshot load uses
 * the client's window (`turnLimit: 10`), like the WS fallback a real client gets.
 *
 * Last, it checks that the snapshot fallback still applies at the 1,000-event thread cap and for
 * a cursor ahead of the head, and exits 1 if not.
 *
 * Writes state.sqlite (the seeded database), summary.json (every sample), and results.md.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../src/config.ts";
import { OrchestrationEngineLive } from "../src/orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../src/orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../src/orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../src/orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../src/persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../src/persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import type { OrchestrationEventStoreError } from "../src/persistence/Errors.ts";
import { OrchestrationEventStore } from "../src/persistence/Services/OrchestrationEventStore.ts";
import { isThreadDetailEvent, readThreadResumeEvents } from "../src/ws.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    threads: { type: "string", default: "50" },
    gaps: { type: "string", default: "2,10,20,40,100" },
    samples: { type: "string", default: "15" },
  },
});
if (!values.out)
  throw new Error("Usage: --out <dir> [--threads 50] [--gaps 2,10,20] [--samples 15]");
const out = NodePath.resolve(values.out);
if (NodeFS.existsSync(out)) throw new Error(`${out} already exists. Use a fresh --out directory.`);
NodeFS.mkdirSync(out, { recursive: true });
const threadCount = Number(values.threads);
const gapsPerBusyThread = values.gaps.split(",").map(Number);
const samples = Number(values.samples);

// main's THREAD_RESUME_MAX_GAP, and the window a paginating client sends.
const BEFORE_MAX_GLOBAL_GAP = 1_000;
const CLIENT_TURN_LIMIT = 10;
const HISTORY_TURNS = 5;
const ACTIVITIES_PER_TURN = 8;
const RESUMED_THREAD_GAP_EVENTS = 3;

const layer = Layer.mergeAll(
  OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
  ),
  OrchestrationProjectionSnapshotQueryLive,
).pipe(
  Layer.provide(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provideMerge(makeSqlitePersistenceLive(NodePath.join(out, "state.sqlite"))),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-resume-timing-" })),
  Layer.provideMerge(NodeServices.layer),
);
const runtime = ManagedRuntime.make(layer);
const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
const eventStore = await runtime.runPromise(Effect.service(OrchestrationEventStore));
const snapshots = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));

let commandCounter = 0;
const nextId = (prefix: string) => `${prefix}-${++commandCounter}`;
const createdAt = new Date("2026-12-01T00:00:00.000Z").toISOString();
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
const dispatch = (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command));

// A tool-call activity about the size of a real one: a command, its output, and some metadata.
const appendActivity = (threadId: ThreadId) =>
  dispatch({
    type: "thread.activity.append",
    commandId: CommandId.make(nextId("cmd-activity")),
    threadId,
    activity: {
      id: EventId.make(nextId("activity")),
      tone: "tool",
      kind: "tool.completed",
      summary: "Ran command",
      payload: {
        itemType: "command_execution",
        command: "pnpm vitest run apps/server/src/orchestration",
        output: "x".repeat(1_500),
        exitCode: 0,
      },
      turnId: null,
      createdAt,
    },
    createdAt,
  });

const projectId = ProjectId.make("timing-project");
const threadIds = Array.from({ length: threadCount }, (_, index) =>
  ThreadId.make(`timing-thread-${index}`),
);
const [resumedThread, ...busyThreads] = threadIds;
if (resumedThread === undefined) throw new Error("--threads must be at least 1");

const seedStarted = performance.now();
await dispatch({
  type: "project.create",
  commandId: CommandId.make(nextId("cmd-project")),
  projectId,
  title: "Timing",
  workspaceRoot: "/tmp/timing",
  defaultModelSelection: modelSelection,
  createdAt,
});
for (const threadId of threadIds) {
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make(nextId("cmd-thread")),
    threadId,
    projectId,
    title: threadId,
    modelSelection,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    runtimeMode: "approval-required",
    createdAt,
  });
  for (let turn = 0; turn < HISTORY_TURNS; turn++) {
    await dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(nextId("cmd-turn")),
      threadId,
      message: {
        messageId: MessageId.make(nextId("msg")),
        role: "user",
        text: "Make the drivetrain lighter",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt,
    });
    for (let activity = 0; activity < ACTIVITIES_PER_TURN; activity++) {
      await appendActivity(threadId);
    }
  }
}
const seedMs = performance.now() - seedStarted;

interface Sample {
  readonly ms: number;
  readonly path: "replay" | "snapshot";
  readonly rowsDecoded: number;
  readonly threadEventsDelivered: number;
}

const median = (xs: ReadonlyArray<number>) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

// The WS fallback a resuming client gets: a windowed thread detail snapshot.
const loadSnapshot = async () => {
  const snapshot = await runtime.runPromise(
    snapshots.getThreadDetailSnapshot(resumedThread, { turnLimit: CLIENT_TURN_LIMIT }),
  );
  if (Option.isNone(snapshot)) throw new Error("resumed thread has no snapshot");
  const thread = snapshot.value.thread;
  return thread.messages.length + thread.activities.length;
};

const collectReplay = async (
  events: Stream.Stream<OrchestrationEvent, OrchestrationEventStoreError>,
) => {
  let rowsDecoded = 0;
  const delivered = await runtime.runPromise(
    events.pipe(
      Stream.tap(() => Effect.sync(() => rowsDecoded++)),
      Stream.filter(
        (event) =>
          event.aggregateKind === "thread" &&
          event.aggregateId === resumedThread &&
          isThreadDetailEvent(event),
      ),
      Stream.runCount,
    ),
  );
  return { rowsDecoded, delivered };
};

// main's subscribeThread catch-up decision, minus the live-stream plumbing.
const resumeBefore = async (afterSequence: number, headSequence: number): Promise<Sample> => {
  const started = performance.now();
  const replayGap = headSequence - afterSequence;
  if (replayGap >= 0 && replayGap <= BEFORE_MAX_GLOBAL_GAP) {
    const { rowsDecoded, delivered } = await collectReplay(
      engine.readEvents(afterSequence, replayGap),
    );
    return {
      ms: performance.now() - started,
      path: "replay",
      rowsDecoded,
      threadEventsDelivered: delivered,
    };
  }
  const rows = await loadSnapshot();
  return {
    ms: performance.now() - started,
    path: "snapshot",
    rowsDecoded: rows,
    threadEventsDelivered: 0,
  };
};

// This branch's subscribeThread catch-up decision, through the function the handler calls.
const resumeAfter = async (afterSequence: number, headSequence: number): Promise<Sample> => {
  const started = performance.now();
  const replay = await runtime.runPromise(
    readThreadResumeEvents(eventStore, { threadId: resumedThread, afterSequence, headSequence }),
  );
  if (Option.isSome(replay)) {
    const { rowsDecoded, delivered } = await collectReplay(replay.value);
    return {
      ms: performance.now() - started,
      path: "replay",
      rowsDecoded,
      threadEventsDelivered: delivered,
    };
  }
  const rows = await loadSnapshot();
  return {
    ms: performance.now() - started,
    path: "snapshot",
    rowsDecoded: rows,
    threadEventsDelivered: 0,
  };
};

const scenarios = [];
for (const perBusyThread of gapsPerBusyThread) {
  const afterSequence = await runtime.runPromise(engine.latestSequence);
  // Interleave the gap the way concurrent turns would: busy threads round-robin, and the resumed
  // thread's few events spread through the range.
  const resumedEvery = Math.max(
    1,
    Math.floor((perBusyThread * busyThreads.length) / RESUMED_THREAD_GAP_EVENTS),
  );
  let written = 0;
  let resumedWritten = 0;
  for (let round = 0; round < perBusyThread; round++) {
    for (const threadId of busyThreads) {
      await appendActivity(threadId);
      written++;
      if (written % resumedEvery === 0 && resumedWritten < RESUMED_THREAD_GAP_EVENTS) {
        await appendActivity(resumedThread);
        resumedWritten++;
      }
    }
  }
  while (resumedWritten < RESUMED_THREAD_GAP_EVENTS) {
    await appendActivity(resumedThread);
    resumedWritten++;
  }
  const headSequence = await runtime.runPromise(engine.latestSequence);

  // Warm both paths once, then alternate them so cache state favors neither.
  await resumeBefore(afterSequence, headSequence);
  await resumeAfter(afterSequence, headSequence);
  const before: Sample[] = [];
  const after: Sample[] = [];
  for (let sample = 0; sample < samples; sample++) {
    before.push(await resumeBefore(afterSequence, headSequence));
    after.push(await resumeAfter(afterSequence, headSequence));
  }
  const summarize = (xs: ReadonlyArray<Sample>) => ({
    medianMs: Number(median(xs.map((x) => x.ms)).toFixed(2)),
    path: xs[0]!.path,
    snapshotFallbacks: xs.filter((x) => x.path === "snapshot").length,
    rowsDecoded: xs[0]!.rowsDecoded,
    threadEventsDelivered: xs[0]!.threadEventsDelivered,
  });
  const scenario = {
    busyEventsPerThread: perBusyThread,
    globalGap: headSequence - afterSequence,
    resumedThreadEventsInGap: RESUMED_THREAD_GAP_EVENTS,
    before: summarize(before),
    after: summarize(after),
    samples: { before, after },
  };
  scenarios.push(scenario);
  console.log(
    `gap ${scenario.globalGap}: before ${scenario.before.path} ${scenario.before.medianMs}ms ` +
      `(${scenario.before.rowsDecoded} rows), after ${scenario.after.path} ` +
      `${scenario.after.medianMs}ms (${scenario.after.rowsDecoded} rows)`,
  );
}

// The snapshot fallback still applies: a cursor ahead of the head, and a thread backlog one past
// the 1,000-event cap. Exactly 1,000 still replays.
const resumesWithReplay = async (afterSequence: number, headSequence: number) =>
  Option.isSome(
    await runtime.runPromise(
      readThreadResumeEvents(eventStore, { threadId: resumedThread, afterSequence, headSequence }),
    ),
  );
const capStart = await runtime.runPromise(engine.latestSequence);
for (let index = 0; index < 1_000; index++) {
  await appendActivity(resumedThread);
}
const atCap = await runtime.runPromise(engine.latestSequence);
await appendActivity(resumedThread);
const pastCap = await runtime.runPromise(engine.latestSequence);
const fallbackChecks = {
  cursorAheadOfHeadUsesSnapshot: !(await resumesWithReplay(pastCap + 1, pastCap)),
  thousandThreadEventsReplay: await resumesWithReplay(capStart, atCap),
  thousandAndOneThreadEventsUseSnapshot: !(await resumesWithReplay(capStart, pastCap)),
};
console.log("fallback checks", fallbackChecks);

const totalEvents = await runtime.runPromise(engine.latestSequence);
await runtime.dispose();

const table = [
  "| Global gap | Before: path | Before: median | Before: rows decoded | After: path | After: median | After: rows decoded |",
  "| ---: | --- | ---: | ---: | --- | ---: | ---: |",
  ...scenarios.map(
    (s) =>
      `| ${s.globalGap} | ${s.before.path} | ${s.before.medianMs} ms | ${s.before.rowsDecoded} | ` +
      `${s.after.path} | ${s.after.medianMs} ms | ${s.after.rowsDecoded} |`,
  ),
].join("\n");
const setup =
  `${threadCount} threads, ${totalEvents} events in total, ${samples} samples per path. ` +
  `The resumed thread had ${RESUMED_THREAD_GAP_EVENTS} events in each gap. ` +
  `Snapshot rows are the messages and activities in the windowed snapshot.`;
NodeFS.writeFileSync(NodePath.join(out, "results.md"), `${setup}\n\n${table}\n`);
NodeFS.writeFileSync(
  NodePath.join(out, "summary.json"),
  JSON.stringify({ threadCount, totalEvents, samples, seedMs, fallbackChecks, scenarios }, null, 2),
);
console.log(`\n${setup}\n\n${table}\n\nWrote ${out}`);
if (!Object.values(fallbackChecks).every(Boolean)) process.exit(1);
