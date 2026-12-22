/**
 * The CAD lifecycle of a project, through the real engine, event store and projection.
 *
 * A root's time of its last sync (`syncedAt`, the last test). A sync that finds the model
 * unchanged keeps the snapshot the root has, and that snapshot's own time is when it was made.
 * Ways the time a user reads could be wrong, written before the code:
 *
 * 1. A sync that finds nothing changed leaves the time where it was, so a user who just synced
 *    reads an old time.
 * 2. A sync that ends on a snapshot made earlier than the one before moves the time backwards.
 * 3. A sync that failed or was cancelled moves the time, though nothing was synced.
 * 4. A replay of the event log gives another time than the live projection.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CadOperationId,
  CadSnapshotId,
  CommandId,
  MessageId,
  OnshapeConnectionId,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeWorkspaceId,
  ProjectId,
  projectSource,
  ThreadId,
  TurnId,
  ProviderInstanceId,
} from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";

const testLayer = Layer.mergeAll(
  OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
  ),
  OrchestrationProjectionSnapshotQueryLive,
).pipe(
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-cad-lifecycle-" })),
  Layer.provideMerge(NodeServices.layer),
);
const now = "2026-09-05T00:00:00.000Z";
const projectId = ProjectId.make("cad-project");
const threadId = ThreadId.make("cad-thread");
const messageId = MessageId.make("cad-message");
const operationId = CadOperationId.make("00000000-0000-4000-8000-000000000001");
const nextOperationId = CadOperationId.make("00000000-0000-4000-8000-000000000002");
const root = {
  rootId: "a".repeat(64),
  elementId: OnshapeElementId.make("a".repeat(24)),
  kind: "assembly" as const,
  configuration: "default",
};
const seed = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "project.onshape.create",
    commandId: CommandId.make("create"),
    projectId,
    title: "CAD",
    workspaceRoot: "/managed/cad",
    defaultModelSelection: null,
    createdAt: now,
    onshapeSource: {
      connectionId: OnshapeConnectionId.make(operationId),
      host: "https://cad.onshape.com",
      documentId: OnshapeDocumentId.make("a".repeat(24)),
      workspaceType: "w",
      workspaceId: OnshapeWorkspaceId.make("b".repeat(24)),
      configuration: "default",
    },
  });
  yield* engine.dispatch({
    type: "project.onshape.workspace.ready",
    commandId: CommandId.make("ready"),
    projectId,
  });
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make("thread"),
    threadId,
    projectId,
    title: "CAD thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: now,
  });
  return engine;
});
const reserve = (id = operationId) => ({
  type: "project.cad.operation.reserve" as const,
  commandId: CommandId.make(`reserve-${id}`),
  projectId,
  operationId: id,
  kind: "sync" as const,
  root,
});
const startTurn = {
  type: "thread.turn.start" as const,
  commandId: CommandId.make("start"),
  threadId,
  message: { messageId, role: "user" as const, text: "Inspect CAD", attachments: [] },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  createdAt: now,
};

it.effect("persists reservation and blocks starts, deletion, and connection replacement", () =>
  Effect.gen(function* () {
    const engine = yield* seed;
    const query = yield* ProjectionSnapshotQuery;
    yield* engine.dispatch(reserve());
    assert.strictEqual(
      (yield* query.getCommandReadModel()).projects[0]?.cad?.operation?.operationId,
      operationId,
    );
    assert.strictEqual(
      (yield* Effect.flip(engine.dispatch(startTurn)))._tag,
      "OrchestrationCommandInvariantError",
    );
    assert.strictEqual(
      (yield* Effect.flip(
        engine.dispatch({ type: "project.delete", commandId: CommandId.make("delete"), projectId }),
      ))._tag,
      "OrchestrationCommandInvariantError",
    );
    assert.strictEqual(
      (yield* Effect.flip(
        engine.dispatch({
          type: "project.onshape.connection.set",
          commandId: CommandId.make("connection"),
          projectId,
          connectionId: OnshapeConnectionId.make(nextOperationId),
        }),
      ))._tag,
      "OrchestrationCommandInvariantError",
    );
  }).pipe(Effect.provide(testLayer)),
);
it.effect(
  "pending native receipt blocks reserve until completion, including event-before-response",
  () =>
    Effect.gen(function* () {
      const engine = yield* seed;
      const query = yield* ProjectionSnapshotQuery;
      yield* engine.dispatch(startTurn);
      assert.strictEqual(
        (yield* query.getCommandReadModel()).threads[0]?.turnAdmission?.pending[0]?.messageId,
        messageId,
      );
      assert.strictEqual(
        (yield* Effect.flip(engine.dispatch(reserve())))._tag,
        "OrchestrationCommandInvariantError",
      );
      const turnId = TurnId.make("native-turn");
      yield* engine.dispatch({
        type: "thread.turn.lifecycle.settle",
        commandId: CommandId.make("complete-native"),
        threadId,
        turnId,
      });
      assert.lengthOf(
        (yield* query.getCommandReadModel()).threads[0]?.turnAdmission?.pending ?? [],
        1,
      );
      yield* engine.dispatch({
        type: "thread.turn.start.settle",
        commandId: CommandId.make("accept-native"),
        threadId,
        messageId,
        turnId,
      });
      assert.lengthOf(
        (yield* query.getCommandReadModel()).threads[0]?.turnAdmission?.pending ?? [],
        0,
      );
      yield* engine.dispatch(reserve(nextOperationId));
      const events = yield* Stream.runCollect((yield* OrchestrationEventStore).readAll());
      let replay = createEmptyReadModel(now);
      for (const event of events) replay = yield* projectEvent(replay, event);
      assert.deepStrictEqual(
        replay.threads[0]?.turnAdmission,
        (yield* query.getCommandReadModel()).threads[0]?.turnAdmission,
      );
    }).pipe(Effect.provide(testLayer)),
);
it.effect("keeps current and rollback on failure and rejects stale completion", () =>
  Effect.gen(function* () {
    const engine = yield* seed;
    const query = yield* ProjectionSnapshotQuery;
    yield* engine.dispatch(reserve());
    const snapshot = {
      snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000001"),
      microversionId: OnshapeWorkspaceId.make("c".repeat(24)),
      createdAt: now,
      manifestBytes: 100,
      assetBytes: 200,
    };
    yield* engine.dispatch({
      type: "project.cad.operation.complete",
      commandId: CommandId.make("complete"),
      projectId,
      operationId,
      result: { kind: "sync", snapshot },
    });
    yield* engine.dispatch(reserve(nextOperationId));
    assert.strictEqual(
      (yield* Effect.flip(
        engine.dispatch({
          type: "project.cad.operation.complete",
          commandId: CommandId.make("stale"),
          projectId,
          operationId,
          result: { kind: "sync", snapshot },
        }),
      ))._tag,
      "OrchestrationCommandInvariantError",
    );
    yield* engine.dispatch({
      type: "project.cad.operation.end",
      commandId: CommandId.make("failed"),
      projectId,
      operationId: nextOperationId,
      status: "failed",
      reason: "Download failed.",
    });
    const cad = (yield* query.getCommandReadModel()).projects[0]?.cad;
    assert.deepStrictEqual(cad?.roots[0]?.current, snapshot);
    assert.strictEqual(cad?.roots[0]?.rollback, null);
    assert.strictEqual(cad?.operation, null);
    assert.strictEqual(cad?.lastOutcome?.status, "failed");
    const events = yield* Stream.runCollect((yield* OrchestrationEventStore).readAll());
    let replay = createEmptyReadModel(now);
    for (const event of events) replay = yield* projectEvent(replay, event);
    assert.deepStrictEqual(replay.projects[0]?.cad, cad);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a root's synced time is when its last sync succeeded, whatever snapshot it kept", () =>
  Effect.gen(function* () {
    const engine = yield* seed;
    const query = yield* ProjectionSnapshotQuery;
    const rootNow = Effect.map(
      query.getCommandReadModel(),
      (model) => model.projects[0]?.cad?.roots[0],
    );
    const snapshot = (id: number, createdAt: string) => ({
      snapshotId: CadSnapshotId.make(`00000000-0000-4000-8000-00000000000${id}`),
      microversionId: OnshapeWorkspaceId.make("c".repeat(24)),
      createdAt,
      manifestBytes: 100,
      assetBytes: 200,
    });
    const older = snapshot(1, "2026-09-01T00:00:00.000Z");
    const newer = snapshot(2, "2026-09-03T00:00:00.000Z");
    let operations = 0;
    /** One sync of the root that ends on `result`, or fails without one, a minute after the last. */
    const sync = Effect.fn(function* (result: typeof older | null) {
      yield* TestClock.adjust("1 minute");
      const id = CadOperationId.make(`00000000-0000-4000-8000-0000000001${10 + operations++}`);
      yield* engine.dispatch(reserve(id));
      yield* engine.dispatch(
        result === null
          ? {
              type: "project.cad.operation.end",
              commandId: CommandId.make(`end-${id}`),
              projectId,
              operationId: id,
              status: "failed",
              reason: "Download failed.",
            }
          : {
              type: "project.cad.operation.complete",
              commandId: CommandId.make(`complete-${id}`),
              projectId,
              operationId: id,
              result: { kind: "sync", snapshot: result },
            },
      );
      const synced = (yield* rootNow)?.syncedAt;
      return synced === undefined ? Number.NaN : Date.parse(synced);
    });

    const first = yield* sync(newer);
    assert.isFalse(Number.isNaN(first));
    // 1: nothing changed, the root keeps its snapshot, and the time still moves.
    const unchanged = yield* sync(newer);
    assert.isAbove(unchanged, first);
    assert.deepStrictEqual((yield* rootNow)?.current, newer);
    assert.strictEqual((yield* rootNow)?.rollback, null);
    // 2: a sync that ends on a snapshot made before the last one still moves it forward.
    const onOlder = yield* sync(older);
    assert.isAbove(onOlder, unchanged);
    assert.deepStrictEqual((yield* rootNow)?.current, older);
    // 3: a failed sync synced nothing.
    assert.strictEqual(yield* sync(null), onOlder);

    // 4
    const events = yield* Stream.runCollect((yield* OrchestrationEventStore).readAll());
    let replay = createEmptyReadModel(now);
    for (const event of events) replay = yield* projectEvent(replay, event);
    assert.deepStrictEqual(
      replay.projects[0]?.cad,
      (yield* query.getCommandReadModel()).projects[0]?.cad,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a sync that succeeds with a warning records it, and the next clean sync clears it", () =>
  Effect.gen(function* () {
    const engine = yield* seed;
    const query = yield* ProjectionSnapshotQuery;
    const complete = (id: CadOperationId, reason?: string) => ({
      type: "project.cad.operation.complete" as const,
      commandId: CommandId.make(`complete-${id}`),
      projectId,
      operationId: id,
      result: {
        kind: "sync" as const,
        snapshot: {
          snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000001"),
          microversionId: OnshapeWorkspaceId.make("c".repeat(24)),
          createdAt: now,
          manifestBytes: 100,
          assetBytes: 200,
        },
      },
      ...(reason === undefined ? {} : { reason }),
    });
    const outcomes = Effect.map(query.getCommandReadModel(), (model) => {
      const cad = model.projects[0]?.cad;
      return [cad?.lastOutcome, cad?.roots[0]?.lastOutcome];
    });
    const warning = 'Imported without "Rail <1>", which Cadsense could not resolve.';
    yield* engine.dispatch(reserve());
    yield* engine.dispatch(complete(operationId, warning));
    for (const outcome of yield* outcomes) {
      assert.strictEqual(outcome?.status, "succeeded");
      assert.strictEqual(outcome?.reason, warning);
    }
    yield* engine.dispatch(reserve(nextOperationId));
    yield* engine.dispatch(complete(nextOperationId));
    for (const outcome of yield* outcomes) assert.strictEqual(outcome?.reason, null);
  }).pipe(Effect.provide(testLayer)),
);
it.effect("working descendants block admission but monitoring-only work does not", () =>
  Effect.gen(function* () {
    const engine = yield* seed;
    const liveness = yield* ThreadBackgroundLiveness.ThreadBackgroundLivenessService;
    liveness.recordTaskLiveness({
      threadId,
      taskId: "child",
      taskType: undefined,
      status: "running",
      kind: "started",
    });
    assert.strictEqual(
      (yield* Effect.flip(engine.dispatch(reserve())))._tag,
      "OrchestrationCommandInvariantError",
    );
    liveness.recordTaskLiveness({
      threadId,
      taskId: "child",
      taskType: undefined,
      status: "completed",
      kind: "completed",
    });
    liveness.recordTaskLiveness({
      threadId,
      taskId: "watch",
      taskType: "monitor",
      status: "running",
      kind: "started",
    });
    assert.strictEqual(liveness.getThreadBackgroundLiveness(threadId), "monitoring");
    yield* engine.dispatch(reserve(nextOperationId));
  }).pipe(Effect.provide(testLayer)),
);

// A parent turn can finish while its child agent keeps working. Linking a plain folder's first CAD
// file must still see that child, or the file changes under the running work.
it.effect("a working descendant blocks linking a plain folder's first CAD file", () =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const folderId = ProjectId.make("folder-project");
    const folderThreadId = ThreadId.make("folder-thread");
    yield* engine.dispatch({
      type: "project.create",
      commandId: CommandId.make("create-folder"),
      projectId: folderId,
      title: "Folder",
      workspaceRoot: "/work/folder",
      createdAt: now,
    });
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("folder-thread"),
      threadId: folderThreadId,
      projectId: folderId,
      title: "Folder thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: now,
    });
    const link = (id: string) => ({
      type: "project.local-cad.set" as const,
      commandId: CommandId.make(id),
      projectId: folderId,
      localCadSource: { filePath: "part.step" },
    });
    const liveness = yield* ThreadBackgroundLiveness.ThreadBackgroundLivenessService;
    liveness.recordTaskLiveness({
      threadId: folderThreadId,
      taskId: "child",
      taskType: undefined,
      status: "running",
      kind: "started",
    });
    assert.strictEqual(
      (yield* Effect.flip(engine.dispatch(link("link-while-working"))))._tag,
      "OrchestrationCommandInvariantError",
    );
    liveness.recordTaskLiveness({
      threadId: folderThreadId,
      taskId: "child",
      taskType: undefined,
      status: "completed",
      kind: "completed",
    });
    yield* engine.dispatch(link("link-when-idle"));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("disabled CAD retains snapshots and rejects new remote reservations", () =>
  Effect.gen(function* () {
    const engine = yield* seed;
    yield* engine.dispatch({
      type: "project.cad.enabled.set",
      commandId: CommandId.make("disable"),
      projectId,
      enabled: false,
    });
    assert.strictEqual(
      (yield* Effect.flip(engine.dispatch(reserve())))._tag,
      "OrchestrationCommandInvariantError",
    );
    yield* engine.dispatch({
      type: "project.cad.enabled.set",
      commandId: CommandId.make("enable"),
      projectId,
      enabled: true,
    });
    yield* engine.dispatch(reserve(nextOperationId));
  }).pipe(Effect.provide(testLayer)),
);

// `projectSource()` treats a project with both sources as a defect. Linking a file is the only
// command that adds a source to an existing project, so it must refuse an Onshape project.
it.effect("rejects linking a local CAD file to an Onshape project", () =>
  Effect.gen(function* () {
    const engine = yield* seed;
    const query = yield* ProjectionSnapshotQuery;
    const error = yield* Effect.flip(
      engine.dispatch({
        type: "project.local-cad.set",
        commandId: CommandId.make("link-onshape"),
        projectId,
        localCadSource: { filePath: "part.step" },
      }),
    );
    assert.strictEqual(error._tag, "OrchestrationCommandInvariantError");
    const stored = Option.getOrThrow(yield* query.getProjectShellById(projectId));
    assert.strictEqual(stored.localCadSource, undefined);
    assert.strictEqual(projectSource(stored).kind, "onshape");
  }).pipe(Effect.provide(testLayer)),
);
