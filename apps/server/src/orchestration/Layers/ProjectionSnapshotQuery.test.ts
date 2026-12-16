import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";

const layer = OrchestrationProjectionSnapshotQueryLive.pipe(
  Layer.provide(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
);

const model = '{"instanceId":"codex","model":"gpt-5.6"}';

// Seeds projection rows directly: two live projects, one empty project, one
// deleted project, an active thread, two archived threads and a deleted
// archived thread. Comment summaries only read state/severity/outdated.
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, created_at, updated_at, deleted_at)
    VALUES ('p-live', 'Live', '/live', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
      ('p-archived', 'Archived only', '/archived', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', NULL),
      ('p-empty', 'Empty', '/empty', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z', NULL),
      ('p-deleted', 'Deleted', '/deleted', '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z', '2026-01-05T00:00:00.000Z')`;
  yield* sql`INSERT INTO projection_threads (
      thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, latest_turn_id,
      created_at, updated_at, archived_at, deleted_at,
      pending_approval_count, pending_user_input_count, has_actionable_proposed_plan
    ) VALUES
      ('t-active', 'p-live', 'Active', ${model}, 'full-access', 'default', 'turn-active',
        '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', NULL, NULL, 0, 0, 0),
      ('t-archived-old', 'p-archived', 'Archived old', ${model}, 'full-access', 'default', 'turn-archived',
        '2026-02-02T00:00:00.000Z', '2026-02-02T00:00:00.000Z', '2026-03-01T00:00:00.000Z', NULL, 0, 0, 0),
      ('t-archived-new', 'p-archived', 'Archived new', ${model}, 'full-access', 'default', NULL,
        '2026-02-03T00:00:00.000Z', '2026-02-03T00:00:00.000Z', '2026-03-02T00:00:00.000Z', NULL, 0, 0, 0),
      ('t-deleted', 'p-live', 'Deleted', ${model}, 'full-access', 'default', NULL,
        '2026-02-04T00:00:00.000Z', '2026-02-04T00:00:00.000Z', '2026-03-03T00:00:00.000Z', '2026-03-04T00:00:00.000Z', 0, 0, 0)`;
  yield* sql`INSERT INTO projection_turns (thread_id, turn_id, state, requested_at, completed_at)
    VALUES ('t-active', 'turn-active', 'completed', '2026-02-01T00:01:00.000Z', '2026-02-01T00:02:00.000Z'),
      ('t-archived-old', 'turn-archived', 'completed', '2026-02-02T00:01:00.000Z', '2026-02-02T00:02:00.000Z')`;
  yield* sql`INSERT INTO projection_thread_sessions (thread_id, status, provider_name, runtime_mode, updated_at)
    VALUES ('t-active', 'ready', 'codex', 'full-access', '2026-02-01T00:03:00.000Z'),
      ('t-archived-old', 'stopped', 'codex', 'full-access', '2026-02-02T00:03:00.000Z'),
      ('t-deleted', 'stopped', 'codex', 'full-access', '2026-02-04T00:03:00.000Z')`;
  yield* sql`INSERT INTO projection_cad_comments (comment_id, thread_id, snapshot_id, sequence, record_json)
    VALUES ('c1', 't-active', 's', 1, '{"state":"open","severity":"blocker"}'),
      ('c2', 't-active', 's', 2, '{"state":"open","severity":"concern"}'),
      ('c3', 't-archived-old', 's', 3, '{"state":"open","severity":"concern","outdated":{}}'),
      ('c4', 't-archived-old', 's', 4, '{"state":"resolved","severity":"blocker"}'),
      ('c5', 't-deleted', 's', 5, '{"state":"open","severity":"blocker"}')`;
});

it.layer(layer)("ProjectionSnapshotQuery shell snapshots", (it) => {
  it.effect("scope threads and projects, and carry open cad comments in both scopes", () =>
    Effect.gen(function* () {
      yield* seed;
      const query = yield* ProjectionSnapshotQuery;

      const active = yield* query.getShellSnapshot();
      assert.deepStrictEqual(
        active.projects.map((project) => project.id),
        ["p-live", "p-archived", "p-empty"],
      );
      assert.deepStrictEqual(
        active.threads.map((thread) => thread.id),
        ["t-active"],
      );
      const activeThread = active.threads[0]!;
      assert.deepStrictEqual(activeThread.cadComments, { open: 2, blockers: 1, outdated: 0 });
      assert.equal(activeThread.latestTurn?.turnId, "turn-active");
      assert.equal(activeThread.session?.status, "ready");

      const archived = yield* query.getArchivedShellSnapshot();
      // Only projects that own an archived thread, newest archive first.
      assert.deepStrictEqual(
        archived.projects.map((project) => project.id),
        ["p-archived"],
      );
      assert.deepStrictEqual(
        archived.threads.map((thread) => thread.id),
        ["t-archived-new", "t-archived-old"],
      );
      const [newest, oldest] = archived.threads;
      assert.equal(newest!.cadComments, null);
      assert.equal(newest!.latestTurn, null);
      assert.equal(newest!.session, null);
      assert.deepStrictEqual(oldest!.cadComments, { open: 1, blockers: 0, outdated: 1 });
      assert.equal(oldest!.latestTurn?.turnId, "turn-archived");
      assert.equal(oldest!.session?.status, "stopped");

      // The single-thread lookup builds the same shell as the active snapshot.
      const byId = yield* query.getThreadShellById(ThreadId.make("t-active"));
      assert.deepStrictEqual(Option.getOrNull(byId), activeThread);
      assert.isTrue(
        Option.isNone(yield* query.getThreadShellById(ThreadId.make("t-archived-old"))),
      );
    }),
  );
});

// Windowed detail reads go through the real engine and projectors, so the turn
// rows the window walks are the ones production writes.
const engineLayer = Layer.mergeAll(
  OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
  ),
  OrchestrationProjectionSnapshotQueryLive,
).pipe(
  Layer.provide(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-detail-window-" })),
  Layer.provideMerge(NodeServices.layer),
);

const minute = (value: number, second = 0) =>
  `2026-04-01T00:${String(value).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

it.layer(engineLayer)("ProjectionSnapshotQuery windowed thread detail", (it) => {
  const projectId = ProjectId.make("p-window");
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6" };

  // Creates a thread, then for each entry sends a user message at `minute(at)`.
  // "ran" opens and completes a provider turn; "failed" ends the start with a
  // session error, which leaves the message without a turn row.
  const seedThread = Effect.fn(function* (
    name: string,
    turns: ReadonlyArray<{ readonly at: number; readonly outcome: "ran" | "failed" }>,
  ) {
    const engine = yield* OrchestrationEngineService;
    const threadId = ThreadId.make(`t-window-${name}`);
    const session = (
      at: number,
      status: "running" | "ready" | "error",
      activeTurnId: TurnId | null,
    ) =>
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`${name}-session-${at}-${status}`),
        threadId,
        session: {
          threadId,
          status,
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId,
          lastError: status === "error" ? "start failed" : null,
          updatedAt: minute(at),
        },
        createdAt: minute(at),
      });
    yield* engine
      .dispatch({
        type: "project.create",
        commandId: CommandId.make(`${name}-project`),
        projectId,
        title: "Window",
        workspaceRoot: "/tmp/window",
        defaultModelSelection: null,
        createdAt: minute(0),
      })
      .pipe(Effect.ignore);
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${name}-thread`),
      threadId,
      projectId,
      title: "Window thread",
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: minute(0),
    });
    for (const turn of turns) {
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`${name}-start-${turn.at}`),
        threadId,
        message: {
          messageId: MessageId.make(`${name}-user-${turn.at}`),
          role: "user",
          text: `message ${turn.at}`,
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: minute(turn.at),
      });
      if (turn.outcome === "failed") {
        yield* session(turn.at, "error", null);
        continue;
      }
      const turnId = TurnId.make(`${name}-turn-${turn.at}`);
      yield* session(turn.at, "running", turnId);
      yield* engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make(`${name}-assistant-${turn.at}`),
        threadId,
        messageId: MessageId.make(`${name}-assistant-${turn.at}`),
        delta: `reply ${turn.at}`,
        turnId,
        createdAt: minute(turn.at, 30),
      });
      yield* session(turn.at, "ready", null);
    }
    return threadId;
  });

  it.effect("keeps messages older than the oldest turn on the page that ends the history", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread("orphan", [
        { at: 1, outcome: "failed" },
        { at: 2, outcome: "ran" },
      ]);
      const query = yield* ProjectionSnapshotQuery;

      const snapshot = Option.getOrThrow(
        yield* query.getThreadDetailSnapshot(threadId, { turnLimit: 10 }),
      );

      // No older page exists, so this page is the client's only chance to
      // receive the message whose turn never started.
      assert.deepStrictEqual(snapshot.page, {
        beforeCursor: null,
        hasMore: false,
        snapshotSequence: snapshot.snapshotSequence,
        threadSequence: snapshot.page?.threadSequence ?? -1,
      });
      assert.deepStrictEqual(
        snapshot.thread.messages.map((message) => message.id),
        ["orphan-user-1", "orphan-user-2", "orphan-assistant-2"],
      );
    }),
  );

  it.effect("walks disjoint pages that together return every message exactly once", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread("walk", [
        { at: 1, outcome: "failed" },
        { at: 2, outcome: "ran" },
        { at: 3, outcome: "ran" },
        { at: 4, outcome: "ran" },
      ]);
      const query = yield* ProjectionSnapshotQuery;

      const pages: string[][] = [];
      let beforeCursor: string | undefined;
      for (let guard = 0; guard < 10; guard += 1) {
        const snapshot = Option.getOrThrow(
          yield* query.getThreadDetailSnapshot(threadId, {
            turnLimit: 1,
            ...(beforeCursor === undefined ? {} : { beforeCursor }),
          }),
        );
        pages.push(snapshot.thread.messages.map((message) => message.id));
        if (snapshot.page?.beforeCursor == null) break;
        beforeCursor = snapshot.page.beforeCursor;
      }

      assert.deepStrictEqual(pages, [
        ["walk-user-4", "walk-assistant-4"],
        ["walk-user-3", "walk-assistant-3"],
        ["walk-user-1", "walk-user-2", "walk-assistant-2"],
      ]);
    }),
  );

  it.effect("falls back to the first page for a cursor minted for another thread", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread("foreign", [
        { at: 1, outcome: "ran" },
        { at: 2, outcome: "ran" },
      ]);
      const otherThreadId = yield* seedThread("foreign-other", [
        { at: 1, outcome: "ran" },
        { at: 2, outcome: "ran" },
      ]);
      const query = yield* ProjectionSnapshotQuery;
      const otherCursor = Option.getOrThrow(
        yield* query.getThreadDetailSnapshot(otherThreadId, { turnLimit: 1 }),
      ).page?.beforeCursor;
      assert.isString(otherCursor);

      const snapshot = Option.getOrThrow(
        yield* query.getThreadDetailSnapshot(threadId, {
          turnLimit: 1,
          beforeCursor: otherCursor ?? "",
        }),
      );

      assert.deepStrictEqual(
        snapshot.thread.messages.map((message) => message.id),
        ["foreign-user-2", "foreign-assistant-2"],
      );
      assert.isTrue(snapshot.page?.hasMore);
    }),
  );
});
