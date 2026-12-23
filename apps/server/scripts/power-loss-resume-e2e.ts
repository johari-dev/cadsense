// @effect-diagnostics nodeBuiltinImport:off
/**
 * End-to-end check of what a power cut may take from the store, and that a client which saw the
 * lost text recovers. Drives the real orchestration engine on a file-backed database.
 *
 *   node apps/server/scripts/power-loss-resume-e2e.ts --out .cadsense/e2e/power-loss-$(date +%s)
 *
 * Streamed assistant text commits without waiting for the disk; everything else waits. So a power
 * cut can only take streamed text saved since the last other commit. The script reproduces that:
 *
 *   1. starts a turn, then copies the database files: what the disk holds
 *   2. streams LOST_UPDATES more pieces of text, which a client receives (its cursor moves on)
 *   3. opens a server on the copy, as after the power cut, and appends enough new events for the
 *      server's sequence to pass the client's cursor
 *   4. resumes the client through `readThreadResumeEvents`, the function the RPC handler calls
 *
 * It also runs ordinary writes alongside transactions that roll back, yielding after every
 * operation. A write that got into another fiber's transaction would commit, or vanish, with it.
 *
 * Checks:
 *   - every ordinary write that reported success is stored
 *   - the database keeps answering after a query or transaction is cancelled at any point
 *   - streamed text commits without waiting for the disk, and the next command waits again
 *   - event sequences the client saw are not reused for different events
 *   - the client's lost cursor gets a fresh snapshot, not an empty or partial replay
 *   - a cursor that survived still replays exactly the events after it
 *
 * Evidence under --out: summary.json, before.sqlite (never cut) and after.sqlite (cut).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  type OrchestrationCommand,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../src/config.ts";
import { OrchestrationEngineLive } from "../src/orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../src/orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "../src/orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../src/orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../src/persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../src/persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../src/persistence/Services/OrchestrationEventStore.ts";
import { readThreadResumeEvents } from "../src/ws.ts";
import { parseE2eArgs, repo, runE2e } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const LOST_UPDATES = 20;
const CONCURRENT_WRITES = 200;
/** Few enough that the ordinary writer yields between getting the connection and using it. */
const OPERATIONS_BEFORE_YIELD = 7;
/** More operations than one statement or empty transaction takes, so every yield point is hit. */
const CANCEL_WITHIN_OPERATIONS = 300;
const createdAt = "2026-12-01T12:00:00.000Z";
const threadId = ThreadId.make("power-loss-thread");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };

/** The engine, its event store and its SQL client on the database at `dbPath`. */
const openStore = (dbPath: string) => {
  const runtime = ManagedRuntime.make(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provideMerge(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provideMerge(makeSqlitePersistenceLive(dbPath)),
      Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "power-loss-" })),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  const dispatch = (command: OrchestrationCommand) =>
    runtime.runPromise(
      Effect.flatMap(OrchestrationEngineService, (engine) => engine.dispatch(command)),
    );
  /** Saves one streamed piece of text, and returns its event's sequence. */
  const stream = async (commandId: string) =>
    (
      await dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make(commandId),
        threadId,
        messageId: MessageId.make("reply"),
        delta: `${commandId} `,
        createdAt,
      })
    ).sequence;
  /** What a client resuming at `afterSequence` gets: "snapshot", or the replayed sequences. */
  const resume = (afterSequence: number) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const eventStore = yield* OrchestrationEventStore;
        const headSequence = yield* engine.latestSequence;
        const replay = yield* readThreadResumeEvents(eventStore, {
          threadId,
          afterSequence,
          headSequence,
        });
        if (Option.isNone(replay)) return "snapshot" as const;
        return (yield* Stream.runCollect(replay.value)).map((event) => event.sequence);
      }),
    );
  /** From now on, records the `synchronous` setting each event is saved under. */
  const recordSync = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE power_loss_sync (event_type TEXT, synchronous INTEGER)`;
        yield* sql`
          CREATE TRIGGER power_loss_sync_trigger AFTER INSERT ON orchestration_events BEGIN
            INSERT INTO power_loss_sync SELECT NEW.event_type, synchronous FROM pragma_synchronous;
          END`;
      }),
    );
  /** The settings recorded since `recordSync`, by event type. */
  const recordedSync = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly event_type: string; readonly synchronous: number }>`
          SELECT DISTINCT event_type, synchronous FROM power_loss_sync ORDER BY 1, 2`;
        return rows.map((row) => `${row.event_type}=${row.synchronous}`);
      }),
    );
  /** Runs ordinary writes alongside transactions that roll back: how many reported success, and how many are stored. */
  const writeBesideRollbacks = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const insert = (writer: string) => sql`INSERT INTO power_loss_writes VALUES (${writer})`;
        yield* sql`CREATE TABLE power_loss_writes (writer TEXT NOT NULL)`;
        const rollBack = sql
          .withTransaction(
            insert("rolled back").pipe(
              Effect.andThen(Effect.sleep(1)),
              Effect.andThen(Effect.fail("undo" as const)),
            ),
          )
          .pipe(Effect.catch((error) => (error === "undo" ? Effect.void : Effect.fail(error))));
        yield* Effect.all(
          [
            Effect.repeat(rollBack, { times: CONCURRENT_WRITES }),
            Effect.repeat(insert("ordinary"), { times: CONCURRENT_WRITES - 1 }).pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, OPERATIONS_BEFORE_YIELD),
            ),
          ],
          { concurrency: "unbounded" },
        );
        const rows = yield* sql<{ readonly writer: string }>`SELECT writer FROM power_loss_writes`;
        return { succeeded: CONCURRENT_WRITES, stored: rows.map(({ writer }) => writer) };
      }),
    );
  /**
   * Cancels a statement and a transaction at each point where they can yield, and returns the
   * first yield budget after which the database stopped answering, if any.
   */
  const cancelEverywhere = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (let operations = 3; operations <= CANCEL_WITHIN_OPERATIONS; operations++)
          for (const work of [sql`SELECT 1`, sql.withTransaction(sql`SELECT 1`)]) {
            const fiber = yield* work.pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, operations),
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Fiber.interrupt(fiber);
            const answer = yield* sql`SELECT 1`.pipe(Effect.timeoutOption("2 seconds"));
            if (Option.isNone(answer)) return operations;
          }
        return undefined;
      }),
    );
  return {
    runtime,
    dispatch,
    stream,
    resume,
    recordSync,
    recordedSync,
    writeBesideRollbacks,
    cancelEverywhere,
  };
};

await runE2e(out, async (run) => {
  const beforePath = NodePath.join(out, "before.sqlite");
  const afterPath = NodePath.join(out, "after.sqlite");
  const before = openStore(beforePath);
  run.defer(() => before.runtime.dispose());
  await before.dispatch({
    type: "project.create",
    commandId: CommandId.make("project"),
    projectId: ProjectId.make("power-loss-project"),
    title: "Power loss",
    workspaceRoot: NodePath.join(out, "workspace"),
    defaultModelSelection: modelSelection,
    createdAt,
  });
  await before.dispatch({
    type: "thread.create",
    commandId: CommandId.make("thread"),
    threadId,
    projectId: ProjectId.make("power-loss-project"),
    title: "Power loss",
    modelSelection,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    runtimeMode: "approval-required",
    createdAt,
  });
  const survivingCursor = await before.stream("kept");

  // What the disk holds at the power cut: the database and its WAL, as of now.
  for (const suffix of ["", "-wal"]) NodeFS.copyFileSync(beforePath + suffix, afterPath + suffix);

  await before.recordSync();
  let lostCursor = survivingCursor;
  for (let index = 0; index < LOST_UPDATES; index++)
    lostCursor = await before.stream(`lost-${index}`);
  await before.dispatch({
    type: "thread.meta.update",
    commandId: CommandId.make("rename"),
    threadId,
    title: "Renamed",
  });
  const recorded = await before.recordedSync();
  // 1 is NORMAL, 2 is FULL.
  run.check(
    "streamed text skips the disk sync and the next command does not",
    recorded.join() === "thread.message-sent=1,thread.meta-updated=2",
    { recorded },
  );

  const { succeeded, stored } = await before.writeBesideRollbacks();
  run.check(
    "every ordinary write that reported success is stored",
    stored.length === succeeded && stored.every((writer) => writer === "ordinary"),
    { succeeded, stored: stored.length },
  );

  const after = openStore(afterPath);
  run.defer(() => after.runtime.dispose());
  const appended: number[] = [];
  for (let index = 0; index < LOST_UPDATES * 2; index++)
    appended.push(await after.stream(`new-${index}`));
  run.check(
    "sequences the client saw are not reused for different events",
    appended.every((sequence) => sequence > lostCursor),
    { lostCursor, firstNewSequence: appended[0] },
  );
  const lost = await after.resume(lostCursor);
  run.check("a client whose cursor was lost gets a fresh snapshot", lost === "snapshot", {
    lostCursor,
    got: lost,
  });
  const survived = await after.resume(survivingCursor);
  run.check(
    "a client whose cursor survived replays every event after it",
    survived !== "snapshot" && survived.join() === appended.join(),
    { survivingCursor, replayed: survived === "snapshot" ? survived : survived.length },
  );

  // Last, since a database that stops answering would hang everything after it.
  const stuckAfter = await after.cancelEverywhere();
  run.check("the database keeps answering after cancelled work", stuckAfter === undefined, {
    stuckAfter,
  });
});
