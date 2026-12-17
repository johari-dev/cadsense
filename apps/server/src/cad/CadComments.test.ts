import {
  parsePartStudioSnapshotDraft,
  completeSnapshotManifest,
  snapshotRootId,
} from "../onshape/OnshapeSnapshotManifest.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CAD_COMMENTS_PUBLISHED_ACTIVITY,
  CadAgentContextId,
  CadCaptureId,
  CadCommentsListResult,
  CadCommentsPublishedCard,
  CadOperationId,
  CadSnapshotId,
  CadSnapshotManifest,
  CommandId,
  EventId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  OnshapeProjectSource,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  LocalCadFilePath,
} from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { pruneCadCommentEvidence } from "./CadCommentEvidence.ts";
import { readThreadCadComments } from "./CadCommentPersistence.ts";
import { initialCadView } from "./CadViewState.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { make as makeComments } from "./CadComments.ts";
import {
  FeatureScriptPreviews,
  make as makePreviews,
} from "../featurescript/FeatureScriptPreviews.ts";
import { FeatureScriptRuntime } from "@cadsense/featurescript";
// The fix applied by hand is a STEP the runtime writes; the package exports no STEP writer.
import { ordered } from "../../../../packages/featurescript/src/geometry/Model.ts";
import { writeStep } from "../../../../packages/featurescript/src/geometry/Step.ts";
import {
  featureScriptRunsDirectory,
  readFeatureScriptPreviewRun,
  writeFeatureScriptPreviewRun,
  type FeatureScriptPreviewRun,
} from "../featurescript/FeatureScriptPreviewRuns.ts";
import { projectEvent } from "../orchestration/projector.ts";
import { localCadMicroversionId } from "../localCad/LocalCadFiles.ts";
import { make as makeStore, CadDiskSpace, CadSnapshotStore } from "./CadSnapshotStore.ts";
import { CadRenderBroker } from "./CadRenderBroker.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
const now = "2026-09-05T00:00:00Z";
const decodeSnapshot = Schema.decodeUnknownEffect(CadSnapshotManifest);
const decodeReasons = Schema.decodeUnknownEffect(
  Schema.Struct({
    results: Schema.Array(Schema.Struct({ reason: Schema.String })),
  }),
);
const decodePublishedCard = Schema.decodeUnknownEffect(CadCommentsPublishedCard);
const decodeListing = Schema.decodeUnknownEffect(CadCommentsListResult);
const decodePublicationFailure = Schema.decodeUnknownEffect(
  Schema.Struct({
    results: Schema.Array(Schema.Struct({ reason: Schema.String, details: Schema.String })),
  }),
);
const projectId = ProjectId.make("cad-viewing-project");
const threadId = ThreadId.make("cad-viewing-thread");
const otherThreadId = ThreadId.make("cad-other-thread");
const source = Schema.decodeUnknownSync(OnshapeProjectSource)({
  connectionId: "00000000-0000-4000-8000-000000000001",
  host: "https://cad.onshape.com",
  documentId: "a".repeat(24),
  workspaceType: "m",
  workspaceId: "b".repeat(24),
  configuration: "default",
});
const rawSnapshot = Schema.decodeUnknownSync(CadSnapshotManifest)({
  schemaVersion: 1,
  snapshotId: "00000000-0000-4000-8000-000000000002",
  rootId: "1".repeat(64),
  projectId,
  createdAt: now,
  root: {
    host: source.host,
    documentId: source.documentId,
    elementId: "c".repeat(24),
    kind: "assembly",
    originalRevision: { kind: "m", id: source.workspaceId },
    microversionId: source.workspaceId,
    configuration: "default",
    tessellationProfile: "test",
  },
  nodes: [
    {
      id: "2".repeat(64),
      parentId: null,
      occurrencePath: [],
      instanceId: null,
      name: "Intake",
      kind: "part",
      suppressed: false,
      defaultVisible: true,
      sourcePartKey: null,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  ],
  parts: [],
  assets: [],
  dependencies: [],
});
const makeSnapshot = Effect.gen(function* () {
  const root = { ...rawSnapshot.root, kind: "part-studio" as const };
  const draft = yield* parsePartStudioSnapshotDraft(
    { ...rawSnapshot, root, rootId: snapshotRootId(root) },
    [{ partId: "A", name: "Intake", bodyType: "solid" }],
  );
  return yield* completeSnapshotManifest(draft, [
    {
      geometryKey: draft.parts[0]!.geometryKey,
      sha256: "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a",
      byteLength: 4,
      relativePath: "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a.glb",
      format: "glb",
    },
  ]);
});
const dependencies = Layer.mergeAll(
  OrchestrationEngineLive.pipe(
    Layer.provide(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
  ),
  OrchestrationProjectionSnapshotQueryLive,
).pipe(
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-cad-viewing-" })),
  Layer.provideMerge(AnalyticsService.layerTest),
  Layer.provideMerge(NodeServices.layer),
);
const unused = () => Effect.die("Unexpected store operation");
type TestCommand = {
  [K in OrchestrationCommand["type"]]: Omit<
    Extract<OrchestrationCommand, { type: K }>,
    "commandId"
  >;
}[OrchestrationCommand["type"]];
const harness = Effect.fn(function* ({
  unavailable,
  beforeCommit,
  beforeInspect,
  copyFile,
}: {
  unavailable?: "suppressed" | "geometryless";
  beforeCommit?: Effect.Effect<void>;
  beforeInspect?: Effect.Effect<void>;
  /** Stands in for the comments service's file copies, to fail or stall one. */
  copyFile?: FileSystem.FileSystem["copyFile"];
} = {}) {
  const sourceSnapshot = yield* makeSnapshot;
  const snapshot: CadSnapshotManifest = {
    ...sourceSnapshot,
    nodes: sourceSnapshot.nodes.map((node) =>
      node.kind !== "part"
        ? node
        : {
            ...node,
            suppressed: unavailable !== undefined,
            defaultVisible: unavailable === undefined,
            sourcePartKey: unavailable === "geometryless" ? null : node.sourcePartKey,
          },
    ),
  };
  const engine = yield* OrchestrationEngineService;
  let sequence = 0;
  const dispatch = (command: TestCommand) =>
    engine.dispatch({ ...command, commandId: CommandId.make(`cad-view-test-${++sequence}`) });
  yield* dispatch({
    type: "project.onshape.create",
    projectId,
    title: "CAD",
    workspaceRoot: "C:/cad-view-test",
    defaultModelSelection: null,
    onshapeSource: source,
    createdAt: now,
  });
  yield* dispatch({ type: "project.onshape.workspace.ready", projectId });
  for (const id of [threadId, otherThreadId])
    yield* dispatch({
      type: "thread.create",
      projectId,
      threadId: id,
      title: "CAD",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: now,
    });
  const snapshots = new Map([[snapshot.snapshotId, snapshot]]);
  for (let index = 0; index < 1; index++) {
    const manifest =
      index === 0
        ? snapshot
        : yield* decodeSnapshot({
            ...snapshot,
            snapshotId: "00000000-0000-4000-8000-000000000003",
            rootId: "3".repeat(64),
            root: { ...snapshot.root, elementId: "d".repeat(24) },
          });
    snapshots.set(manifest.snapshotId, manifest);
    const operationId = CadOperationId.make(`00000000-0000-4000-8000-00000000000${index + 4}`);
    yield* dispatch({
      type: "project.cad.operation.reserve",
      projectId,
      operationId,
      kind: "sync",
      root: {
        rootId: manifest.rootId,
        elementId: manifest.root.elementId,
        kind: manifest.root.kind,
        configuration: "default",
      },
    });
    yield* dispatch({
      type: "project.cad.operation.complete",
      projectId,
      operationId,
      result: {
        kind: "sync",
        snapshot: {
          snapshotId: manifest.snapshotId,
          microversionId: source.workspaceId,
          createdAt: now,
          manifestBytes: 1,
          assetBytes: 0,
        },
      },
    });
  }

  const store = yield* makeStore.pipe(
    Effect.provideService(CadDiskSpace, { availableBytes: () => Effect.succeed(10 ** 12) }),
  );
  yield* store.putAsset(new Uint8Array([1, 2, 3, 4]));
  yield* store.publish(snapshot);
  const broker = CadRenderBroker.of({
    runsForThread: () => Effect.succeed([]),
    endRun: () => Effect.void,
    connect: () => Stream.empty,
    readJob: unused,
    readAsset: unused,
    complete: unused,
    fail: unused,
    capture: (input) =>
      Effect.succeed({
        png: new Uint8Array([1, 2, 3]),
        receipt: {
          snapshotId: input.state.snapshotId,
          revision: input.state.revision,
          pose: {
            position: [1, 1, 1],
            target: [0, 0, 0],
            up: [0, 0, 1],
            projection: "perspective",
            zoom: 1,
          },
          commentHits:
            input.commentWork?.kind === "locate"
              ? input.commentWork.picks.map((p) => ({
                  pickKey: p.pickKey,
                  reason: "candidate",
                  occurrenceId: p.intendedOccurrenceId,
                  point: [0, 0, 0] as const,
                  normal: [0, 0, 1] as const,
                }))
              : input.commentWork?.kind === "inspect"
                ? input.commentWork.targets.map((t) => ({
                    pickKey: t.candidateId,
                    reason: "visible",
                    occurrenceId: t.occurrenceId,
                    point: t.point,
                    normal: null,
                  }))
                : [],
        },
      } as const).pipe(
        Effect.tap(() =>
          input.commentWork?.kind === "inspect" ? (beforeInspect ?? Effect.void) : Effect.void,
        ),
      ),
  });
  const fs = yield* FileSystem.FileSystem;
  const service = yield* makeComments.pipe(
    Effect.provideService(FileSystem.FileSystem, copyFile ? { ...fs, copyFile } : fs),
    Effect.provideService(CadSnapshotStore, store),
    Effect.provideService(CadRenderBroker, broker),
    Effect.provideService(OrchestrationEngineService, {
      ...engine,
      dispatch: (command) =>
        (command.type === "thread.cad.comments.commit"
          ? (beforeCommit ?? Effect.void)
          : Effect.void
        ).pipe(Effect.andThen(engine.dispatch(command))),
    }),
  );
  const query = yield* ProjectionSnapshotQuery;
  return { service, store, dispatch, query, snapshot };
});
const makeFinding = (snapshot: CadSnapshotManifest) => ({
  kind: "new",
  publicationKey: "missing-fastener",
  inspectedSnapshotId: snapshot.snapshotId,
  title: "Check this fastener",
  body: "The inspected attachment appears empty.",
  severity: "concern",
  category: "assembly",
  targets: [
    {
      kind: "part",
      label: "Intake",
      occurrenceId: snapshot.nodes.at(-1)!.id,
      preciseLocationLimitation: "The precise hole could not be verified.",
    },
  ],
});
for (const unavailable of ["suppressed", "geometryless"] as const) {
  it.effect(`rejects whole-part publication for ${unavailable} occurrences`, () =>
    Effect.gen(function* () {
      const h = yield* harness({ unavailable });
      const a = yield* h.service.activate(threadId, "test", TurnId.make("turn"));
      const response = yield* a.invoke("cad_comments_publish", {
        expectedCatalogVersion: 0,
        items: [makeFinding(h.snapshot)],
      });
      const decoded = yield* decodeReasons(response.result);
      assert.equal(decoded.results[0]?.reason, "occurrence-unavailable");
      assert.equal((yield* h.query.getCommandReadModel()).cadComments?.length, 0);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
  );
}
it.effect("explains malformed publication fields so an agent can correct and retry", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const a = yield* h.service.activate(threadId, "test", TurnId.make("turn"));
    // Shape captured from the failed Kraken motor review.
    const rejected = yield* a.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [
        {
          publicationKey: "missing-screws-top-flange",
          title: "Missing screws",
          body: "Several mounting holes appear empty.",
          severity: "warning",
          target: { type: "whole-part", occurrenceId: h.snapshot.nodes.at(-1)!.id },
          preciseLocationLimitation: "Exact hole locations could not be verified.",
        },
      ],
    });
    const result = yield* decodePublicationFailure(rejected.result);
    assert.equal(result.results[0]!.reason, "invalid-input");
    assert.include(result.results[0]!.details, "kind");
    assert.include(result.results[0]!.details, "inspectedSnapshotId");
    assert.include(result.results[0]!.details, "targets");
    assert.include(result.results[0]!.details, "preciseLocationLimitation");
    assert.equal((yield* h.query.getCommandReadModel()).cadComments?.length, 0);
    const locationFailure = yield* a
      .invoke("cad_comment_locate", {
        captureId: "fb82f184-01ea-4abc-9a14-576e63b4b9f4",
        picks: [{ pixelX: 530, pixelY: 456, intendedOccurrenceId: h.snapshot.nodes.at(-1)!.id }],
      })
      .pipe(Effect.flip);
    assert.equal(locationFailure.reason, "invalid-input");
    for (const field of ['["pickKey"]', '["x"]', '["y"]']) {
      assert.include(locationFailure.details!, field);
    }
    yield* a.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [{ ...makeFinding(h.snapshot), publicationKey: "missing-screws-top-flange" }],
    });
    assert.equal((yield* h.query.getCommandReadModel()).cadComments?.length, 1);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.effect("records each publication in chat, including rejected findings, but not replays", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const turnId = TurnId.make("turn");
    const a = yield* h.service.activate(threadId, "test", turnId);
    const request = {
      expectedCatalogVersion: 0,
      items: [
        makeFinding(h.snapshot),
        { publicationKey: "malformed", title: "Loose cable", body: "No targets." },
      ],
    };
    yield* a.invoke("cad_comments_publish", request);
    // Retrying the same keys replays the receipt and must not add a second chat row.
    yield* a.invoke("cad_comments_publish", {
      expectedCatalogVersion: 1,
      items: [makeFinding(h.snapshot)],
    });
    const thread = yield* h.query.getThreadDetailById(threadId);
    assert.equal(thread._tag, "Some");
    if (thread._tag !== "Some") return;
    const cards = thread.value.activities.filter(
      (activity) => activity.kind === CAD_COMMENTS_PUBLISHED_ACTIVITY,
    );
    assert.equal(cards.length, 1);
    assert.equal(cards[0]?.turnId, turnId);
    assert.equal(cards[0]?.summary, "Wrote 1 comment");
    const comment = (yield* h.query.getCommandReadModel()).cadComments![0]!;
    assert.deepEqual(yield* decodePublishedCard(cards[0]?.payload), {
      published: [
        {
          publicationKey: "missing-fastener",
          commentId: comment.id,
          number: 1,
          title: "Check this fastener",
          severity: "concern",
          category: "assembly",
          location: "Intake",
        },
      ],
      // The malformed item names no kind, so the card can't say which kind was lost.
      rejected: [
        { publicationKey: "malformed", kind: null, title: "Loose cable", reason: "invalid-input" },
      ],
      proposed: [],
      fixes: [],
    });
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.effect("requires severity and category on new findings and lists them back", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const a = yield* h.service.activate(threadId, "test", TurnId.make("turn"));
    const { severity: _severity, ...unrated } = makeFinding(h.snapshot);
    const rejected = yield* a.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [unrated, { ...makeFinding(h.snapshot), publicationKey: "typo", severity: "warning" }],
    });
    const failures = yield* decodePublicationFailure(rejected.result);
    for (const failure of failures.results) {
      assert.equal(failure.reason, "invalid-input");
      assert.include(failure.details, '["severity"]');
      assert.include(failure.details, "blocker|concern|question|nit");
    }
    assert.equal((yield* h.query.getCommandReadModel()).cadComments?.length, 0);
    yield* a.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [
        makeFinding(h.snapshot),
        { ...makeFinding(h.snapshot), publicationKey: "nit", severity: "nit", category: "other" },
      ],
    });
    const listed = yield* decodeListing((yield* a.invoke("cad_comments_list", {})).result);
    assert.deepEqual(
      listed.comments.map((c) => [c.severity, c.category]),
      [
        ["concern", "assembly"],
        ["nit", "other"],
      ],
    );
    // The persisted record round-trips the labels for the viewer subscription too.
    const stored = yield* readThreadCadComments(threadId);
    assert.deepEqual(
      stored.toSorted((a, b) => a.number - b.number).map((c) => [c.severity, c.category]),
      [
        ["concern", "assembly"],
        ["nit", "other"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.effect(
  "persists a valid subset, fences stale catalogs and reviews, and reuses reviewed findings after activation ends",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const { snapshot } = h;
      const finding = makeFinding(snapshot);
      const publish = () =>
        Effect.scoped(
          Effect.gen(function* () {
            const a = yield* h.service.activate(threadId, "test", TurnId.make("turn"));
            return yield* a.invoke("cad_comments_publish", {
              expectedCatalogVersion: 0,
              items: [
                finding,
                {
                  ...finding,
                  publicationKey: "bad-link",
                  link: { kind: "correction", commentId: "missing", explanation: "bad" },
                },
              ],
            });
          }),
        );
      yield* publish();
      yield* h.dispatch({ type: "thread.archive", threadId });
      assert.equal(
        (yield* Stream.runCollect(h.service.watch(threadId).pipe(Stream.take(1))))[0]?.comments
          .length,
        1,
      );
      let model = yield* h.query.getCommandReadModel();
      assert.equal(model.cadComments?.length, 1);
      assert.equal(model.cadCommentReceipts?.length, 1);
      const comment = model.cadComments![0]!;
      const review = {
        threadId,
        commentId: comment.id,
        expectedVersion: 0,
        state: "resolved" as const,
        commandId: CommandId.make("review"),
      };
      const engine = yield* OrchestrationEngineService;
      yield* engine.dispatch({
        type: "thread.cad.context.ensure",
        threadId,
        contextId: CadAgentContextId.make("00000000-0000-4000-8000-000000000099"),
        childKey: null,
        commandId: CommandId.make("unrelated-command"),
      });
      const spoofed = yield* h.service
        .review({ ...review, commandId: CommandId.make("unrelated-command") })
        .pipe(Effect.flip);
      assert.equal(spoofed.reason, "idempotency-conflict");
      assert.equal((yield* h.query.getCommandReadModel()).cadComments?.[0]?.state, "open");
      yield* h.service.review(review);
      yield* h.service.review(review);
      yield* h.service.review({
        ...review,
        expectedVersion: 1,
        state: "open",
        commandId: CommandId.make("reopen"),
      });
      const replay = yield* h.service.review(review);
      assert.equal(replay.state, "resolved");
      assert.equal(replay.version, 1);
      const stale = yield* h.service
        .review({ ...review, commandId: CommandId.make("stale-result") })
        .pipe(Effect.flip);
      assert.equal(stale.reason, "review-version-conflict");
      assert.equal(stale.currentComment?.state, "open");
      assert.equal(stale.currentComment?.version, 2);
      yield* h.service.review({
        ...review,
        expectedVersion: 2,
        commandId: CommandId.make("resolve-again"),
      });
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(h.service.review({ ...review, state: "dismissed" }))),
      );
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(
            h.service.review({ ...review, commandId: CommandId.make("stale-review") }),
          ),
        ),
      );
      yield* publish(); // Retry after candidate activation expires: receipt is authoritative.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* h.service.activate(threadId, "test", TurnId.make("second"));
          yield* a.invoke("cad_comments_publish", {
            expectedCatalogVersion: 1,
            items: [
              {
                kind: "reuse",
                publicationKey: "again",
                inspectedSnapshotId: snapshot.snapshotId,
                reuseCommentId: comment.id,
              },
            ],
          });
        }),
      );
      model = yield* h.query.getCommandReadModel();
      assert.equal(model.cadComments?.length, 1);
      assert.equal(model.cadComments?.[0]?.state, "resolved");
      assert.equal(model.cadComments?.[0]?.severity, "concern");
      assert.equal(model.cadComments?.[0]?.category, "assembly");
      assert.equal(model.cadCommentReceipts?.length, 2);
      // Reusing a finding from an earlier turn does not add a "wrote" row to this turn.
      const sql = yield* SqlClient.SqlClient;
      const secondTurnRows = yield* sql`
        SELECT activity_id FROM projection_thread_activities
        WHERE kind = ${CAD_COMMENTS_PUBLISHED_ACTIVITY} AND turn_id = 'second'`;
      assert.equal(secondTurnRows.length, 0);
      // The deletion list may have been calculated before publication. Final deletion rechecks durable references.
      yield* h.store.remove([snapshot.snapshotId], []);
      assert.equal((yield* h.store.load(snapshot.snapshotId)).snapshotId, snapshot.snapshotId);
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(
            h.service.review({
              ...review,
              threadId: otherThreadId,
              commandId: CommandId.make("other"),
            }),
          ),
        ),
      );
      yield* h.dispatch({ type: "thread.delete", threadId });
      yield* h.store.remove([snapshot.snapshotId], []);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(h.store.load(snapshot.snapshotId))));
      yield* h.dispatch({
        type: "thread.create",
        projectId,
        threadId,
        title: "Recreated",
        createdAt: now,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      });
      const recreated = yield* h.query.getCommandReadModel();
      assert.equal(recreated.cadComments?.length, 0);
      assert.equal(recreated.cadCommentReceipts?.length, 0);
      assert.equal(recreated.cadCommentReviews?.length, 0);
      assert.equal(
        (yield* Stream.runCollect(h.service.watch(threadId).pipe(Stream.take(1))))[0]?.comments
          .length,
        0,
      );
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

const locateResult = Schema.decodeUnknownSync(
  Schema.Struct({ results: Schema.Array(Schema.Struct({ candidateId: Schema.String })) }),
);
it.effect("returns per-item catalog conflicts when two publications race at commit", () =>
  Effect.gen(function* () {
    const bothReady = yield* Deferred.make<void>();
    let arrived = 0;
    const h = yield* harness({
      beforeCommit: Effect.gen(function* () {
        if (++arrived === 2) yield* Deferred.succeed(bothReady, undefined);
        yield* Deferred.await(bothReady);
      }),
    });
    const activations = yield* Effect.all([
      h.service.activate(threadId, "a", TurnId.make("a")),
      h.service.activate(threadId, "b", TurnId.make("b")),
    ]);
    const responses = yield* Effect.all(
      activations.map((a, i) =>
        a.invoke("cad_comments_publish", {
          expectedCatalogVersion: 0,
          items: [{ ...makeFinding(h.snapshot), publicationKey: `race-${i}` }],
        }),
      ),
      { concurrency: "unbounded" },
    );
    const decodeResponse = Schema.decodeUnknownEffect(
      Schema.Struct({
        results: Schema.Array(
          Schema.Struct({
            reason: Schema.optionalKey(Schema.String),
            commentId: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    );
    const results = (yield* Effect.all(responses.map((r) => decodeResponse(r.result)))).flatMap(
      (r) => r.results,
    );
    assert.equal(results.filter((r) => r.commentId).length, 1);
    assert.equal(results.filter((r) => r.reason === "catalog-changed").length, 1);
    assert.equal((yield* h.query.getCommandReadModel()).cadComments?.length, 1);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
const inspectResult = Schema.decodeUnknownSync(
  Schema.Struct({ inspectionId: Schema.String, artifact: Schema.Struct({ path: Schema.String }) }),
);
it.effect(
  "cancels inspection when its chat is deleted and rejects the old activation after recreation",
  () =>
    Effect.gen(function* () {
      const rendering = yield* Deferred.make<void>();
      const h = yield* harness({
        beforeInspect: Deferred.succeed(rendering, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const contextId = CadAgentContextId.make("00000000-0000-4000-8000-000000000011");
      const captureId = CadCaptureId.make("00000000-0000-4000-8000-000000000012");
      const turnId = TurnId.make("deleted-inspection");
      yield* h.dispatch({ type: "thread.cad.context.ensure", threadId, contextId, childKey: null });
      yield* h.dispatch({
        type: "thread.cad.view.set",
        threadId,
        contextId,
        expectedRevision: null,
        view: initialCadView(h.snapshot, 0),
      });
      yield* h.dispatch({
        type: "thread.cad.user-view.set",
        threadId,
        expectedRevision: null,
        view: initialCadView(h.snapshot, 0),
      });
      yield* h.dispatch({
        type: "thread.cad.capture.record",
        threadId,
        contextId,
        turnId,
        capture: {
          captureId,
          rootId: h.snapshot.rootId,
          snapshotId: h.snapshot.snapshotId,
          revision: 0,
          artifact: {
            path: "capture.png",
            mimeType: "image/png",
            width: 1280,
            height: 960,
            byteLength: 3,
            createdAt: now,
          },
          summary: "Source",
        },
        cameraPose: {
          position: [1, 1, 1],
          target: [0, 0, 0],
          up: [0, 0, 1],
          projection: "perspective",
          zoom: 1,
        },
      });
      const a = yield* h.service.activate(threadId, contextId, turnId);
      const located = locateResult(
        (yield* a.invoke("cad_comment_locate", {
          captureId,
          picks: [
            { pickKey: "hole", intendedOccurrenceId: h.snapshot.nodes.at(-1)!.id, x: 640, y: 480 },
          ],
        })).result,
      );
      const pending = yield* a
        .invoke("cad_comment_inspect", { candidateIds: [located.results[0]!.candidateId] })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(rendering);
      yield* h.dispatch({ type: "thread.delete", threadId });
      assert.equal((yield* Fiber.join(pending)).reason, "comment-unavailable");
      yield* h.dispatch({
        type: "thread.create",
        projectId,
        threadId,
        title: "Recreated",
        createdAt: now,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      });
      const sql = yield* SqlClient.SqlClient;
      const staleCadRows = yield* sql`SELECT
        (SELECT COUNT(*) FROM projection_cad_captures WHERE thread_id=${threadId}) AS captures,
        (SELECT COUNT(*) FROM projection_cad_sessions WHERE thread_id=${threadId}) AS sessions,
        (SELECT COUNT(*) FROM projection_cad_user_views WHERE thread_id=${threadId}) AS user_views`;
      assert.deepStrictEqual(staleCadRows[0], { captures: 0, sessions: 0, user_views: 0 });
      assert.equal(
        (yield* a.invoke("cad_comments_list", {}).pipe(Effect.flip)).reason,
        "comment-unavailable",
      );
      const recreated = yield* h.service.activate(threadId, contextId, TurnId.make("recreated"));
      assert.equal(
        (yield* recreated
          .invoke("cad_comment_locate", {
            captureId,
            picks: [
              {
                pickKey: "stale-hole",
                intendedOccurrenceId: h.snapshot.nodes.at(-1)!.id,
                x: 640,
                y: 480,
              },
            ],
          })
          .pipe(Effect.flip)).reason,
        "capture-unavailable",
      );
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.effect(
  "requires alternate-view confirmation, binds historical publication, and retains evidence after scope release",
  () =>
    Effect.gen(function* () {
      const h = yield* harness(),
        contextId = CadAgentContextId.make("00000000-0000-4000-8000-000000000011"),
        turnId = TurnId.make("point-turn");
      const { snapshot } = h;
      const finding = makeFinding(snapshot);
      // The agent isolated and exploded the target before capturing it; the viewer replays this.
      const view = {
        ...initialCadView(snapshot, 0),
        isolatedOccurrenceIds: [snapshot.nodes.at(-1)!.id],
        explosion: 0.25,
      };
      yield* h.dispatch({ type: "thread.cad.context.ensure", threadId, contextId, childKey: null });
      yield* h.dispatch({
        type: "thread.cad.view.set",
        threadId,
        contextId,
        expectedRevision: null,
        view,
      });
      yield* h.dispatch({
        type: "thread.cad.capture.record",
        threadId,
        contextId,
        turnId,
        capture: {
          captureId: CadCaptureId.make("00000000-0000-4000-8000-000000000012"),
          rootId: snapshot.rootId,
          snapshotId: snapshot.snapshotId,
          revision: 0,
          artifact: {
            path: "capture.png",
            mimeType: "image/png",
            width: 1280,
            height: 960,
            byteLength: 3,
            createdAt: now,
          },
          summary: "Source",
        },
        cameraPose: {
          position: [1, 1, 1],
          target: [0, 0, 0],
          up: [0, 0, 1],
          projection: "perspective",
          zoom: 1,
        },
      });
      let evidence = "";
      yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* h.service.activate(threadId, contextId, turnId);
          const candidate = locateResult(
            (yield* a.invoke("cad_comment_locate", {
              captureId: "00000000-0000-4000-8000-000000000012",
              picks: [
                {
                  pickKey: "hole",
                  intendedOccurrenceId: snapshot.nodes.at(-1)!.id,
                  x: 640,
                  y: 480,
                },
              ],
            })).result,
          ).results[0]!;
          const item = {
            ...finding,
            targets: [
              {
                kind: "point",
                label: "Hole rim",
                candidateId: candidate.candidateId,
                inspectionId: "unverified",
                confirmationReason: "Looks right",
              },
            ],
          };
          yield* a.invoke("cad_comments_publish", { expectedCatalogVersion: 0, items: [item] });
          assert.equal((yield* h.query.getCommandReadModel()).cadComments?.length, 0);
          const inspection = inspectResult(
            (yield* a.invoke("cad_comment_inspect", { candidateIds: [candidate.candidateId] }))
              .result,
          );
          evidence = inspection.artifact.path;
          // Reviewing the same candidate again must not revoke earlier verified evidence.
          yield* a.invoke("cad_comment_inspect", { candidateIds: [candidate.candidateId] });
          yield* h.dispatch({
            type: "thread.cad.presentation.settle",
            threadId,
            captureId: CadCaptureId.make("00000000-0000-4000-8000-000000000012"),
            expectedUserRevision: null,
            view: null,
          });
          // Advance the actual project twice: the inspected snapshot is no longer current or rollback.
          for (const n of [7, 8]) {
            const operationId = CadOperationId.make(`00000000-0000-4000-8000-00000000000${n}`);
            yield* h.dispatch({
              type: "project.cad.operation.reserve",
              projectId,
              operationId,
              kind: "sync",
              root: {
                rootId: snapshot.rootId,
                elementId: snapshot.root.elementId,
                kind: snapshot.root.kind,
                configuration: "default",
              },
            });
            yield* h.dispatch({
              type: "project.cad.operation.complete",
              projectId,
              operationId,
              result: {
                kind: "sync",
                snapshot: {
                  snapshotId: CadSnapshotId.make(operationId),
                  microversionId: source.workspaceId,
                  createdAt: now,
                  manifestBytes: 1,
                  assetBytes: 0,
                },
              },
            });
          }
          yield* a.invoke("cad_comments_publish", {
            expectedCatalogVersion: 0,
            items: [
              {
                ...item,
                targets: [
                  {
                    ...item.targets[0],
                    inspectionId: inspection.inspectionId,
                    confirmationReason:
                      "The alternate angle shows the actual rim, not the inner wall.",
                  },
                ],
              },
            ],
          });
        }),
      );
      const comment = (yield* h.query.getCommandReadModel()).cadComments?.[0];
      assert.equal(comment?.snapshotId, snapshot.snapshotId);
      assert.equal(comment?.targets[0]?.kind, "point");
      const catalog = yield* h.service.watch(threadId).pipe(Stream.runHead);
      assert.deepStrictEqual(Option.getOrThrow(catalog).captureViews, {
        "00000000-0000-4000-8000-000000000012": {
          ...view,
          camera: {
            kind: "pose",
            pose: {
              position: [1, 1, 1],
              target: [0, 0, 0],
              up: [0, 0, 1],
              projection: "perspective",
              zoom: 1,
            },
            fit: null,
          },
        },
      });
      const fs = yield* FileSystem.FileSystem;
      assert.isTrue(yield* fs.exists(evidence));
      assert.isTrue(yield* fs.exists(evidence.replace(".png", ".json")));
      const path = yield* Path.Path;
      const root = path.dirname(path.dirname(evidence));
      const orphan = path.join(path.dirname(evidence), "00000000-0000-4000-8000-000000000077.png");
      const pendingId = "00000000-0000-4000-8000-000000000078";
      const pending = path.join(path.dirname(evidence), `${pendingId}.png`);
      yield* fs.writeFile(orphan, new Uint8Array([1]));
      yield* fs.writeFile(pending, new Uint8Array([1]));
      yield* pruneCadCommentEvidence(root, new Set([pendingId]));
      assert.isTrue(yield* fs.exists(evidence));
      assert.isFalse(yield* fs.exists(orphan));
      assert.isTrue(yield* fs.exists(pending));
      yield* h.store.remove([snapshot.snapshotId], []);
      assert.equal((yield* h.store.load(snapshot.snapshotId)).snapshotId, snapshot.snapshotId);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const other = yield* h.service.activate(otherThreadId, "other", turnId);
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                other.invoke("cad_comment_locate", {
                  captureId: "00000000-0000-4000-8000-000000000012",
                  picks: [
                    { pickKey: "x", intendedOccurrenceId: snapshot.nodes.at(-1)!.id, x: 1, y: 1 },
                  ],
                }),
              ),
            ),
          );
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

const decodeListed = Schema.decodeUnknownEffect(
  Schema.Struct({
    comments: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        outdated: Schema.NullOr(
          Schema.Struct({ snapshotId: Schema.String, reason: Schema.String }),
        ),
        proposal: Schema.NullOr(Schema.Struct({ explanation: Schema.String })),
      }),
    ),
  }),
);
const decodeReceipts = Schema.decodeUnknownEffect(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        publicationKey: Schema.String,
        reason: Schema.optionalKey(Schema.String),
        commentId: Schema.optionalKey(Schema.String),
        replayed: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
);
/** A later snapshot of the same root, optionally with its only part placed elsewhere. */
const laterSnapshot = (
  snapshot: CadSnapshotManifest,
  suffix: number,
  { moved }: { moved: boolean },
) =>
  decodeSnapshot({
    ...snapshot,
    snapshotId: `00000000-0000-4000-8000-00000000000${suffix}`,
    createdAt: `2026-09-05T0${suffix}:00:00Z`,
    nodes: snapshot.nodes.map((node) =>
      node.kind === "part" && moved
        ? { ...node, transform: [1, 0, 0, 0.01, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }
        : node,
    ),
  });
/** Publishes a later snapshot and makes it current for the harness root through the real lifecycle. */
const makeCurrent = Effect.fn(function* (
  h: Effect.Success<ReturnType<typeof harness>>,
  manifest: CadSnapshotManifest,
) {
  yield* h.store.publish(manifest);
  yield* h.dispatch({
    type: "project.cad.operation.reserve",
    projectId,
    operationId: CadOperationId.make(manifest.snapshotId),
    kind: "sync",
    root: {
      rootId: manifest.rootId,
      elementId: manifest.root.elementId,
      kind: manifest.root.kind,
      configuration: "default",
    },
  });
  yield* h.dispatch({
    type: "project.cad.operation.complete",
    projectId,
    operationId: CadOperationId.make(manifest.snapshotId),
    result: {
      kind: "sync",
      snapshot: {
        snapshotId: manifest.snapshotId,
        microversionId: source.workspaceId,
        createdAt: manifest.createdAt,
        manifestBytes: 1,
        assetBytes: 0,
      },
    },
  });
});
/** Resolves with the next outdated annotation event once `run` has triggered it. */
const nextOutdated = Effect.fn(function* <E>(run: Effect.Effect<void, E>) {
  const engine = yield* OrchestrationEngineService;
  const events = yield* engine.subscribeDomainEvents;
  yield* run;
  const event = yield* Stream.fromSubscription(events).pipe(
    Stream.filter((e) => e.type === "thread.cad-comments-outdated"),
    Stream.runHead,
    Effect.timeoutOption("5 seconds"),
  );
  assert.isTrue(event._tag === "Some" && event.value._tag === "Some");
  return event._tag === "Some" && event.value._tag === "Some" ? event.value.value : undefined;
});
it.effect(
  "annotates open comments when a changed snapshot becomes current and clears them when restored",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const sql = yield* SqlClient.SqlClient;
      const a = yield* h.service.activate(threadId, "test", TurnId.make("turn"));
      yield* a.invoke("cad_comments_publish", {
        expectedCatalogVersion: 0,
        items: [makeFinding(h.snapshot), { ...makeFinding(h.snapshot), publicationKey: "done" }],
      });
      const [first, second] = (yield* h.query.getCommandReadModel()).cadComments!;
      yield* h.service.review({
        threadId,
        commentId: second!.id,
        expectedVersion: 0,
        state: "resolved",
        commandId: CommandId.make("resolve-second"),
      });
      const moved = yield* laterSnapshot(h.snapshot, 5, { moved: true });
      yield* nextOutdated(makeCurrent(h, moved));
      let comments = (yield* h.query.getCommandReadModel()).cadComments!;
      assert.deepEqual(comments.find((c) => c.id === first!.id)?.outdated, {
        snapshotId: moved.snapshotId,
        reason: "moved",
        rechecks: [],
      });
      // Reviewed findings are not re-checked.
      assert.equal(comments.find((c) => c.id === second!.id)?.outdated, null);
      const rows = yield* sql`SELECT json_extract(record_json,'$.outdated.reason') AS reason
        FROM projection_cad_comments WHERE comment_id=${first!.id}`;
      assert.equal(rows[0]?.reason, "moved");
      const listed = yield* decodeListed(
        (yield* a.invoke("cad_comments_list", { state: "open" })).result,
      );
      assert.equal(listed.comments[0]?.outdated?.reason, "moved");
      // Publishing against the older rollback snapshot while the moved one is current is outdated at once.
      yield* nextOutdated(
        a
          .invoke("cad_comments_publish", {
            expectedCatalogVersion: 2,
            items: [{ ...makeFinding(h.snapshot), publicationKey: "late" }],
          })
          .pipe(Effect.asVoid),
      );
      comments = (yield* h.query.getCommandReadModel()).cadComments!;
      assert.equal(comments.find((c) => c.number === 3)?.outdated?.reason, "moved");
      // Restoring the original placement clears the annotation.
      const restored = yield* laterSnapshot(h.snapshot, 6, { moved: false });
      const cleared = yield* nextOutdated(makeCurrent(h, restored));
      assert.equal(
        cleared?.type === "thread.cad-comments-outdated" && cleared.payload.entries.length,
        2,
      );
      comments = (yield* h.query.getCommandReadModel()).cadComments!;
      assert.isTrue(comments.every((c) => c.outdated === null));
      const restoredRows = yield* sql`SELECT COUNT(*) AS n FROM projection_cad_comments
        WHERE json_type(record_json,'$.outdated')='null'`;
      assert.equal(restoredRows[0]?.n, 3);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.live("refreshes a watched comments card when a comment goes outdated", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const a = yield* h.service.activate(threadId, "test", TurnId.make("turn"));
    yield* a.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [makeFinding(h.snapshot)],
    });
    // The first read is emitted after the watch subscribed, so later events cannot be missed.
    const subscribed = yield* Deferred.make<void>();
    const reads = yield* h.service.watch(threadId).pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.timeoutOption("5 seconds"),
      Effect.forkScoped,
    );
    yield* Deferred.await(subscribed);
    const moved = yield* laterSnapshot(h.snapshot, 5, { moved: true });
    yield* nextOutdated(makeCurrent(h, moved));
    const collected = yield* Fiber.join(reads);
    assert.isTrue(collected._tag === "Some", "the watch emitted no read after the outdate");
    const [initial, refreshed] = collected._tag === "Some" ? collected.value : [];
    assert.equal(initial?.comments[0]?.outdated, null);
    assert.deepEqual(refreshed?.comments[0]?.outdated, {
      snapshotId: moved.snapshotId,
      reason: "moved",
      rechecks: [],
    });
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.effect(
  "records resolution proposals only with newer evidence on open comments of this chat",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const sql = yield* SqlClient.SqlClient;
      const first = yield* h.service.activate(threadId, "test", TurnId.make("first"));
      yield* first.invoke("cad_comments_publish", {
        expectedCatalogVersion: 0,
        items: [makeFinding(h.snapshot)],
      });
      const comment = (yield* h.query.getCommandReadModel()).cadComments![0]!;
      const later = yield* laterSnapshot(h.snapshot, 5, { moved: false });
      yield* makeCurrent(h, later);
      const propose = (
        activation: typeof first,
        overrides: Record<string, unknown>,
        expectedCatalogVersion = 1,
      ) =>
        Effect.gen(function* () {
          const response = yield* activation.invoke("cad_comments_publish", {
            expectedCatalogVersion,
            items: [
              {
                kind: "propose-resolve",
                publicationKey: "addressed",
                inspectedSnapshotId: later.snapshotId,
                commentId: comment.id,
                explanation: "The new revision shows a screw in this hole.",
                ...overrides,
              },
            ],
          });
          return (yield* decodeReceipts(response.result)).results[0]!;
        });
      const turnId = TurnId.make("second");
      const a = yield* h.service.activate(threadId, "test", turnId);
      assert.equal(
        (yield* propose(a, { inspectedSnapshotId: h.snapshot.snapshotId })).reason,
        "snapshot-not-newer",
      );
      assert.equal((yield* propose(a, { commentId: "missing" })).reason, "comment-unavailable");
      const other = yield* h.service.activate(otherThreadId, "other", turnId);
      assert.equal((yield* propose(other, {}, 0)).reason, "comment-unavailable");
      assert.equal((yield* h.query.getCommandReadModel()).cadCommentReceipts?.length, 1);
      const accepted = yield* propose(a, {});
      assert.equal(accepted.commentId, comment.id);
      assert.equal(accepted.replayed, false);
      let model = yield* h.query.getCommandReadModel();
      assert.equal(model.cadComments?.[0]?.state, "open");
      assert.equal(
        model.cadComments?.[0]?.proposal?.explanation,
        "The new revision shows a screw in this hole.",
      );
      assert.equal(model.cadComments?.[0]?.proposal?.snapshotId, later.snapshotId);
      assert.equal(model.cadCommentReceipts?.length, 2);
      const listed = yield* decodeListed((yield* a.invoke("cad_comments_list", {})).result);
      assert.equal(
        listed.comments[0]?.proposal?.explanation,
        "The new revision shows a screw in this hole.",
      );
      assert.equal((yield* propose(a, {})).replayed, true);
      const thread = yield* h.query.getThreadDetailById(threadId);
      const cards =
        thread._tag === "Some"
          ? thread.value.activities.filter(
              (activity) =>
                activity.kind === CAD_COMMENTS_PUBLISHED_ACTIVITY && activity.turnId === turnId,
            )
          : [];
      // Both rejected proposals were recorded for chat as well as the accepted one.
      assert.equal(cards.filter((card) => card.summary === "Comments not published").length, 2);
      const proposedCard = cards.find((card) => card.summary === "Proposed 1 resolution");
      assert.deepEqual(yield* decodePublishedCard(proposedCard?.payload), {
        published: [],
        rejected: [],
        proposed: [
          {
            publicationKey: "addressed",
            commentId: comment.id,
            number: 1,
            title: "Check this fastener",
          },
        ],
        fixes: [],
      });
      // The user's resolution supersedes the proposal, and a reviewed finding takes no new proposal.
      yield* h.service.review({
        threadId,
        commentId: comment.id,
        expectedVersion: 0,
        state: "resolved",
        commandId: CommandId.make("confirm"),
      });
      model = yield* h.query.getCommandReadModel();
      assert.equal(model.cadComments?.[0]?.proposal, null);
      const rows = yield* sql`SELECT json_type(record_json,'$.proposal') AS proposal
      FROM projection_cad_comments WHERE comment_id=${comment.id}`;
      assert.equal(rows[0]?.proposal, "null");
      assert.equal((yield* propose(a, { publicationKey: "again" })).reason, "comment-not-open");
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
it.effect("turns a dismissal reason into a project review learning the user can remove", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const a = yield* h.service.activate(threadId, "test", TurnId.make("turn"));
        yield* a.invoke("cad_comments_publish", {
          expectedCatalogVersion: 0,
          items: [
            makeFinding(h.snapshot),
            { ...makeFinding(h.snapshot), publicationKey: "second", title: "Second finding" },
          ],
        });
      }),
    );
    const [first, second] = (yield* h.query.getCommandReadModel()).cadComments!;
    const review = (
      comment: { id: string },
      input: Omit<Parameters<typeof h.service.review>[0], "threadId" | "commentId">,
    ) => h.service.review({ threadId, commentId: comment.id, ...input });
    // A whitespace-only reason is no reason: nothing on the comment and no learning.
    const blank = yield* review(first!, {
      expectedVersion: 0,
      state: "dismissed",
      reason: "   ",
      commandId: CommandId.make("blank"),
    });
    assert.equal(blank.state, "dismissed");
    assert.isUndefined(blank.reviewReason);
    assert.deepEqual(yield* h.query.getCadReviewLearnings(projectId), []);
    yield* review(first!, {
      expectedVersion: 1,
      state: "open",
      commandId: CommandId.make("reopen-first"),
    });
    const dismiss = {
      expectedVersion: 2,
      state: "dismissed" as const,
      reason: "  Vent holes are intentional.  ",
      commandId: CommandId.make("dismiss-first"),
    };
    const dismissed = yield* review(first!, dismiss);
    assert.equal(dismissed.reviewReason, "Vent holes are intentional.");
    // Replaying the same command returns the same state without a second learning.
    assert.equal((yield* review(first!, dismiss)).version, 3);
    const learnings = yield* h.query.getCadReviewLearnings(projectId);
    assert.deepEqual(learnings, [
      {
        id: "dismiss-first",
        projectId,
        text: "Vent holes are intentional.",
        sourceCommentId: first!.id,
        sourceThreadId: threadId,
        createdAt: learnings[0]!.createdAt,
      },
    ]);
    assert.deepEqual((yield* h.query.getCommandReadModel()).cadReviewLearnings, learnings);
    // Resolve keeps the reason on the comment but only dismissals teach the project.
    const resolved = yield* review(second!, {
      expectedVersion: 0,
      state: "resolved",
      reason: "Fixed in v2",
      commandId: CommandId.make("resolve-second"),
    });
    assert.equal(resolved.reviewReason, "Fixed in v2");
    assert.equal((yield* h.query.getCadReviewLearnings(projectId)).length, 1);
    // Reopening clears the reason.
    const reopened = yield* review(second!, {
      expectedVersion: 1,
      state: "open",
      commandId: CommandId.make("reopen-second"),
    });
    assert.isUndefined(reopened.reviewReason);
    // The settings list reads the same projection and removal goes through the decider.
    assert.equal(
      (yield* Stream.runCollect(h.service.learnings(projectId).pipe(Stream.take(1))))[0]?.length,
      1,
    );
    const missing = yield* h.service
      .removeLearning({ projectId, learningId: "nope", commandId: CommandId.make("remove-nope") })
      .pipe(Effect.flip);
    assert.equal(missing.reason, "learning-unavailable");
    yield* h.service.removeLearning({
      projectId,
      learningId: "dismiss-first",
      commandId: CommandId.make("remove-first"),
    });
    assert.deepEqual(yield* h.query.getCadReviewLearnings(projectId), []);
    assert.deepEqual((yield* h.query.getCommandReadModel()).cadReviewLearnings, []);
    const unknownProject = yield* h.service
      .learnings(ProjectId.make("missing-project"))
      .pipe(Stream.runCollect, Effect.flip);
    assert.equal(unknownProject.reason, "project-unavailable");
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
/** A workspace holding the bolt-circle plate, which spans x 0..100 mm. */
const plateWorkspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-fix-" });
  yield* fs.copyFile(
    yield* path.fromFileUrl(
      new URL("../../../../packages/featurescript/corpus/bolt-circle/plate.step", import.meta.url),
    ),
    path.join(workspace, "plate.step"),
  );
  return workspace;
});
/** A script cutting a 6 mm hole at x mm, which leaves 97 - x mm to the plate's right edge. */
const hole = (x: number, extra = "") => `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Hole" }
export const hole = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        ${extra}
        fCylinder(context, id + "tool", { "topCenter" : vector(${x}, 30, 12) * millimeter, "bottomCenter" : vector(${x}, 30, -2) * millimeter, "radius" : 3 * millimeter });
        opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : qCreatedBy(makeId("Base"), EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
    });
`;
const edge = {
  label: "Hole edge distance at least 2x its diameter",
  measure:
    'evDistance(context, { "side0" : qGeometry(qCreatedBy(makeId("Feature1"), EntityType.FACE), GeometryType.CYLINDER), "side1" : qContainsPoint(qCreatedBy(makeId("Base"), EntityType.FACE), vector(100, 30, 5) * millimeter) }).distance',
  atLeast: "12 * millimeter",
};
/**
 * A suggested fix is a FeatureScript preview the agent attaches to a finding. Failure modes: a fix
 * that cites a run that doesn't exist, ran for another chat, failed, carried no checks, or failed
 * one of them; a fix on another chat's finding or a reviewed one; several options with no question
 * for the user; the stored script following later edits of the file instead of what was checked;
 * images or the model that aren't attachments of the chat, or aren't readable; a replay that
 * attaches the fix twice or a changed payload under the same key; the fix lost from the stored
 * projection; chat never naming the fix; the user's review wiping the fix's record; a choice whose
 * options don't say what they cost, or are the same run twice; a later fix failing to replace the
 * earlier one.
 */
it.effect("attaches a checked FeatureScript fix to an open finding of this chat", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig;
    const previews = yield* makePreviews();
    const first = yield* h.service.activate(threadId, "test", TurnId.make("first"));
    yield* first.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [makeFinding(h.snapshot)],
    });
    const comment = (yield* h.query.getCommandReadModel()).cadComments![0]!;
    const workspace = yield* plateWorkspace;
    const runOf = Effect.fn(function* (
      source: string,
      checks: readonly (typeof edge)[],
      thread = threadId,
    ) {
      yield* fs.writeFileString(path.join(workspace, "hole.fs"), source);
      const delivered = yield* previews.preview(
        workspace,
        { path: "hole.fs", base: "plate.step", ...(checks.length ? { checks } : {}) },
        thread,
      );
      return delivered.result.runId!;
    });
    const tooClose = yield* runOf(hole(88), [edge]);
    const unchecked = yield* runOf(hole(80), []);
    const failed = yield* runOf(hole(80, 'throw regenError("no");'), [edge]);
    const elsewhere = yield* runOf(hole(80), [edge], otherThreadId);
    const good = yield* runOf(hole(80), [edge]);
    const larger = yield* runOf(hole(70), [edge]);
    // Edited after the check: the fix keeps what was checked.
    yield* fs.writeFileString(path.join(workspace, "hole.fs"), hole(95));

    const fixItem = (overrides: Record<string, unknown>) => ({
      kind: "propose-fix",
      publicationKey: "fix",
      inspectedSnapshotId: h.snapshot.snapshotId,
      commentId: comment.id,
      // A lone option is the fix itself; marking it recommended is harmless and not stored.
      options: [{ runId: good, title: "Move the hole to x = 80 mm", recommended: true }],
      ...overrides,
    });
    const decodeFailures = Schema.decodeUnknownEffect(
      Schema.Struct({
        results: Schema.Array(
          Schema.Struct({
            reason: Schema.optionalKey(Schema.String),
            details: Schema.optionalKey(Schema.String),
            commentId: Schema.optionalKey(Schema.String),
            replayed: Schema.optionalKey(Schema.Boolean),
          }),
        ),
      }),
    );
    const turnId = TurnId.make("second");
    const a = yield* h.service.activate(threadId, "test", turnId);
    const propose = (activation: typeof a, overrides: Record<string, unknown>, version = 1) =>
      Effect.gen(function* () {
        const response = yield* activation.invoke("cad_comments_publish", {
          expectedCatalogVersion: version,
          items: [fixItem(overrides)],
        });
        return (yield* decodeFailures(response.result)).results[0]!;
      });
    const option = (runId: string) => ({ options: [{ runId, title: "A fix" }] });
    assert.equal((yield* propose(a, option("missing-run"))).reason, "preview-unavailable");
    assert.equal((yield* propose(a, option(elsewhere))).reason, "preview-unavailable");
    assert.equal((yield* propose(a, option(failed))).reason, "preview-failed");
    // Every refusal says what to change; the ones about a run start with it, so the agent knows
    // which option to redo.
    const noChecks = yield* propose(a, option(unchecked));
    assert.equal(noChecks.reason, "checks-required");
    assert.isTrue(noChecks.details?.startsWith(unchecked), noChecks.details);
    const failing = yield* propose(a, option(tooClose));
    assert.equal(failing.reason, "checks-failing");
    assert.isTrue(failing.details?.startsWith(tooClose), failing.details);
    assert.include(failing.details ?? "", edge.label);
    assert.deepEqual(
      yield* propose(a, {
        options: [
          { runId: good, title: "Move the hole" },
          { runId: larger, title: "Move it further" },
        ],
      }),
      {
        reason: "question-required",
        details: "Several options need question: what the user decides.",
      },
    );
    // Several options are a decision for the user: each says what it costs, and they differ.
    const question = "Keep the hole where the frame has it, or even out the spacing?";
    assert.deepEqual(
      yield* propose(a, {
        question,
        options: [
          { runId: good, title: "Move the hole", tradeoff: "Needs a new frame hole." },
          { runId: larger, title: "Move it further" },
        ],
      }),
      {
        reason: "tradeoff-required",
        details: "Each option needs tradeoff: what choosing it costs.",
      },
    );
    // The card tags the one the agent would choose and opens on it, so exactly one is.
    const recommendationRequired = {
      reason: "recommendation-required",
      details: "Several options need recommended: true on exactly one, the one you would choose.",
    };
    assert.deepEqual(
      yield* propose(a, {
        question,
        options: [
          { runId: good, title: "Move the hole", tradeoff: "Needs a new frame hole." },
          { runId: larger, title: "Move it further", tradeoff: "Even spacing, further in." },
        ],
      }),
      recommendationRequired,
    );
    assert.deepEqual(
      yield* propose(a, {
        question,
        options: [
          {
            runId: good,
            title: "Move the hole",
            tradeoff: "Needs a new frame hole.",
            recommended: true,
          },
          { runId: larger, title: "Move it further", tradeoff: "Even spacing.", recommended: true },
        ],
      }),
      recommendationRequired,
    );
    assert.deepEqual(
      yield* propose(a, {
        question,
        options: [
          {
            runId: good,
            title: "Move the hole",
            tradeoff: "Needs a new frame hole.",
            recommended: true,
          },
          { runId: good, title: "Move the hole again", tradeoff: "The same thing." },
        ],
      }),
      { reason: "duplicate-option", details: "Each option needs its own preview run." },
    );
    assert.equal((yield* propose(a, { commentId: "missing" })).reason, "comment-unavailable");
    const other = yield* h.service.activate(otherThreadId, "other", turnId);
    assert.equal((yield* propose(other, {}, 0)).reason, "comment-unavailable");
    assert.equal((yield* h.query.getCommandReadModel()).cadCommentReceipts?.length, 1);

    const accepted = yield* propose(a, {});
    assert.equal(accepted.commentId, comment.id);
    assert.equal(accepted.replayed, false);
    const fix = (yield* h.query.getCommandReadModel()).cadComments?.[0]?.fix;
    assert.equal(fix?.question, null);
    const stored = fix?.options[0];
    assert.equal(stored?.title, "Move the hole to x = 80 mm");
    assert.isFalse(stored?.recommended);
    // A plain cut has no native feature here, so it is kept as a script with its text as checked.
    // The dialog inputs are the run record's, unchanged.
    const recorded = Option.getOrThrow(
      yield* readFeatureScriptPreviewRun({ fs, path, attachmentsDir: config.attachmentsDir }, good),
    ).record;
    assert.deepEqual(stored?.steps, recorded.steps);
    assert.deepEqual(
      stored?.steps.map(({ inputs: _inputs, ...step }) => step),
      [
        {
          kind: "custom",
          path: "hole.fs",
          feature: "hole",
          typeName: "Hole",
          parameters: {},
          source: hole(80),
        },
      ],
    );
    assert.deepEqual(stored?.base?.path, "plate.step");
    assert.deepEqual(
      stored?.checks.map(({ label, before, after, passed }) => ({ label, before, after, passed })),
      [{ label: edge.label, before: null, after: "17 mm", passed: true }],
    );
    // The checks as written go with it, so a later revision can be measured the same way.
    assert.deepEqual(stored?.measures, [edge]);
    // Images and the model are this chat's attachments, so they load and go with it.
    for (const attachmentId of [stored!.image, stored!.model]) {
      assert.isTrue(attachmentId?.startsWith(`${threadId}-`), `${attachmentId} is not the chat's`);
    }
    const model = yield* fs.readFile(path.join(config.attachmentsDir, `${stored!.model}.bin`));
    assert.equal(new TextDecoder().decode(model.subarray(0, 4)), "glTF");
    assert.isTrue(yield* fs.exists(path.join(config.attachmentsDir, `${stored!.image}.png`)));

    assert.equal((yield* propose(a, {})).replayed, true);
    assert.equal(
      (yield* propose(a, { options: [{ runId: larger, title: "Changed" }] })).reason,
      "idempotency-conflict",
    );
    const persisted = yield* readThreadCadComments(threadId);
    assert.deepEqual(persisted[0]?.fix?.options[0]?.steps, stored?.steps);
    const thread = yield* h.query.getThreadDetailById(threadId);
    const card = Option.getOrUndefined(thread)?.activities.find(
      (activity) =>
        activity.kind === CAD_COMMENTS_PUBLISHED_ACTIVITY &&
        activity.turnId === turnId &&
        activity.summary === "Suggested 1 fix",
    );
    assert.deepEqual((yield* decodePublishedCard(card?.payload)).fixes, [
      { publicationKey: "fix", commentId: comment.id, number: 1, title: "Check this fastener" },
    ]);
    // A later fix replaces the earlier one, here with a choice for the user.
    const replaced = yield* propose(a, {
      publicationKey: "fix-choice",
      question,
      options: [
        { runId: good, title: "Move the hole", tradeoff: "Needs a new frame hole." },
        {
          runId: larger,
          title: "Move it further",
          tradeoff: "Even spacing, further in.",
          recommended: true,
        },
      ],
    });
    assert.equal(replaced.commentId, comment.id);
    const choice = (yield* readThreadCadComments(threadId))[0]?.fix;
    assert.equal(choice?.question, question);
    assert.deepEqual(
      choice?.options.map(({ title, tradeoff, recommended }) => [title, tradeoff, recommended]),
      [
        ["Move the hole", "Needs a new frame hole.", false],
        ["Move it further", "Even spacing, further in.", true],
      ],
    );
    // The user's review keeps the fix as a record of what was suggested; a reviewed finding takes
    // no new one.
    yield* h.service.review({
      threadId,
      commentId: comment.id,
      expectedVersion: 0,
      state: "resolved",
      commandId: CommandId.make("resolve-fixed"),
    });
    assert.equal((yield* readThreadCadComments(threadId))[0]?.fix?.options.length, 2);
    assert.deepEqual(yield* propose(a, { publicationKey: "again" }), {
      reason: "comment-not-open",
      details: "The user reviewed this comment; don't attach a fix.",
    });
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
/**
 * A fix made of Onshape's own features lands in the student's feature tree as a normal feature.
 * Failure modes: a native step stored as script text, or without the inputs and type name the card
 * shows; a native preview's card offering a workspace file that doesn't exist; a step naming both
 * a script and a native feature running one of them silently; the base's revision recorded in a
 * form local imports don't use, so the viewer never finds the model the fix lines up with.
 */
it.effect("stores a fix made of Onshape's own features as native steps", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const previews = yield* makePreviews();
    const first = yield* h.service.activate(threadId, "test", TurnId.make("first"));
    yield* first.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [makeFinding(h.snapshot)],
    });
    const comment = (yield* h.query.getCommandReadModel()).cadComments![0]!;
    const workspace = yield* plateWorkspace;
    // The plate's top edge at x = 100 mm.
    const parameters = {
      entities:
        'qContainsPoint(qCreatedBy(makeId("Base"), EntityType.EDGE), vector(100, 30, 10) * millimeter)',
      radius: "4 * millimeter",
    };
    const rounded = {
      label: "The edge is rounded",
      measure:
        "size(evaluateQuery(context, qGeometry(qOwnedByBody(qBodyType(qEverything(EntityType.BODY), BodyType.SOLID), EntityType.FACE), GeometryType.CYLINDER)))",
      atLeast: "1",
    };
    const both = yield* previews
      .preview(
        workspace,
        { path: "plate.step", native: "fillet", base: "plate.step", parameters },
        threadId,
      )
      .pipe(Effect.flip);
    assert.equal(both.reason, "invalid-operation");
    assert.include(both.details ?? "", "path or native");
    const neither = yield* previews
      .preview(workspace, { base: "plate.step", parameters }, threadId)
      .pipe(Effect.flip);
    assert.include(neither.details ?? "", "path or native");
    // Working out what a feature changed is for fixes: a preview with no checks skips it.
    const changeOf = Effect.fn(function* (run: {
      readonly result: { readonly artifacts: { readonly directory: string } | null };
    }) {
      const glb = yield* fs.readFile(path.join(run.result.artifacts!.directory, "result.glb"));
      // The GLB's JSON chunk: its length is at byte 12, its text from byte 20.
      const length = new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
      return new TextDecoder().decode(glb.subarray(20, 20 + length)).includes('"change"');
    });
    const unchecked = yield* previews.preview(
      workspace,
      { native: "fillet", base: "plate.step", parameters },
      threadId,
    );
    assert.isFalse(yield* changeOf(unchecked));
    const delivered = yield* previews.preview(
      workspace,
      { native: "fillet", base: "plate.step", parameters, checks: [rounded] },
      threadId,
    );
    assert.equal(delivered.result.status, "OK");
    assert.isTrue(yield* changeOf(delivered));
    assert.equal(delivered.card?.native, "fillet");
    assert.equal(delivered.card?.typeName, "Fillet");
    const a = yield* h.service.activate(threadId, "test", TurnId.make("second"));
    const response = yield* a.invoke("cad_comments_publish", {
      expectedCatalogVersion: 1,
      items: [
        {
          kind: "propose-fix",
          publicationKey: "round",
          inspectedSnapshotId: h.snapshot.snapshotId,
          commentId: comment.id,
          options: [{ runId: delivered.result.runId, title: "Round the top edge, R4 mm" }],
        },
      ],
    });
    assert.equal((yield* decodeReceipts(response.result)).results[0]?.commentId, comment.id);
    const stored = (yield* readThreadCadComments(threadId))[0]?.fix?.options[0];
    assert.deepEqual(
      stored?.steps.map(({ inputs: _inputs, ...step }) => step),
      [{ kind: "native", feature: "fillet", typeName: "Fillet", parameters }],
    );
    // The revision a local project imports these bytes as, so the viewer can draw the fix there.
    const plate = yield* fs.readFile(path.join(workspace, "plate.step"));
    assert.equal(stored?.base?.revision, localCadMicroversionId(plate));
    assert.deepEqual(
      stored?.checks.map(({ before, after, passed }) => ({ before, after, passed })),
      [{ before: "0", after: "1", passed: true }],
    );
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
/**
 * What a fix may store, and what attaching one leaves behind. Failure modes: checks that passed
 * before the fix too, so they show nothing about it; a script importing a workspace module the fix
 * doesn't store, however the import is written; a script refused for an import that is commented
 * out or names an Onshape element; an option whose parameters make every catalog read huge; one
 * option's model copied and left behind when a later option is refused, or when the commit fails,
 * dies, or the call is interrupted; a copy that failed part-way left as a broken file; the model
 * of a fix that was replaced, or of the earlier of two fixes for one comment in a batch, kept
 * forever; the stored fix's own model removed with them; a model that is a link out of the run
 * directory copied into the chat; the agent's comment list carrying every script; a batch with
 * two fixes for one comment counted as two; unchanged comments rebuilt by a commit.
 */
it.effect("refuses fixes that prove nothing or can't be stored, and leaves no models behind", () =>
  Effect.gen(function* () {
    let beforeCommit: Effect.Effect<void> = Effect.void;
    const fs = yield* FileSystem.FileSystem;
    let copyFile = fs.copyFile;
    const h = yield* harness({
      beforeCommit: Effect.suspend(() => beforeCommit),
      copyFile: (from, to) => copyFile(from, to),
    });
    const path = yield* Path.Path;
    const config = yield* ServerConfig;
    const storage = { fs, path, attachmentsDir: config.attachmentsDir };
    const previews = yield* makePreviews();
    const first = yield* h.service.activate(threadId, "test", TurnId.make("first"));
    const finding = makeFinding(h.snapshot);
    yield* first.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [finding, { ...finding, publicationKey: "second-finding" }],
    });
    // Both findings commit in one event, so only their numbers order them.
    const [comment, untouched] = (yield* readThreadCadComments(threadId)).toSorted(
      (left, right) => left.number - right.number,
    );
    const storedFix = Effect.map(
      readThreadCadComments(threadId),
      (comments) => comments.find((c) => c.id === comment!.id)?.fix,
    );
    const workspace = yield* plateWorkspace;
    yield* fs.writeFileString(path.join(workspace, "hole.fs"), hole(80));
    const preview = (checks: readonly (typeof edge)[]) =>
      previews
        .preview(workspace, { path: "hole.fs", base: "plate.step", checks }, threadId)
        .pipe(Effect.map((delivered) => delivered.result.runId!));
    const good = yield* preview([edge]);
    // The plate is a solid with or without the hole.
    const provesNothing = yield* preview([
      {
        label: "The plate is a solid",
        measure:
          "size(evaluateQuery(context, qBodyType(qEverything(EntityType.BODY), BodyType.SOLID))) * millimeter",
        atLeast: "1 * millimeter",
      },
    ]);
    const run = Option.getOrThrow(yield* readFeatureScriptPreviewRun(storage, good));
    let derivedRuns = 0;
    /** A run like `good` with its record changed, as a preview that had recorded that would leave. */
    const derived = Effect.fn(function* (
      change: (record: FeatureScriptPreviewRun) => Partial<FeatureScriptPreviewRun>,
      model: "copy" | "link" = "copy",
    ) {
      const runId = `1700000000000-00000000-0000-4000-8000-${String(++derivedRuns).padStart(12, "0")}`;
      const directory = path.join(featureScriptRunsDirectory(path, config.attachmentsDir), runId);
      yield* writeFeatureScriptPreviewRun(storage, directory, {
        ...run.record,
        ...change(run.record),
        runId,
      });
      const glb = path.join(run.directory, "result.glb");
      yield* model === "link"
        ? fs.symlink(glb, path.join(directory, "result.glb"))
        : fs.copyFile(glb, path.join(directory, "result.glb"));
      return runId;
    });
    const customSteps = (
      change: (
        step: Extract<FeatureScriptPreviewRun["steps"][number], { kind: "custom" }>,
      ) => Partial<FeatureScriptPreviewRun["steps"][number]>,
    ) =>
      derived((record) => ({
        steps: record.steps.map((step) =>
          step.kind === "custom" ? { ...step, ...change(step) } : step,
        ) as FeatureScriptPreviewRun["steps"],
      }));
    const importing = yield* customSteps((step) => ({
      source: step.source.replace(
        "annotation",
        [
          'import(path : "helpers/pattern.fs", version : "");',
          "import(path : 'helpers/quoted.fs', version : \"\");",
          'import(version : "", path : "helpers/reordered.fs");',
          "annotation",
        ].join("\n"),
      ),
    }));
    // Neither line loads a workspace file: one is a comment, one names an Onshape element.
    const harmlessImports = yield* customSteps((step) => ({
      source: step.source.replace(
        "annotation",
        [
          '// import(path : "helpers/pattern.fs", version : "");',
          `import(path : "${"0123456789abcdef".repeat(2).slice(0, 24)}", version : "${"a".repeat(24)}");`,
          "annotation",
        ].join("\n"),
      ),
    }));
    const alternative = yield* derived(() => ({}));
    const huge = yield* customSteps(() => ({ parameters: { note: "x".repeat(300 * 1024) } }));
    const unchecked = yield* derived(() => ({ checks: [] }));
    const linked = yield* derived(() => ({}), "link");

    const models = Effect.map(fs.readDirectory(config.attachmentsDir), (entries) =>
      entries.filter((entry) => entry.endsWith(".bin")).toSorted(),
    );
    const decodeResults = Schema.decodeUnknownEffect(
      Schema.Struct({
        results: Schema.Array(
          Schema.Struct({
            reason: Schema.optionalKey(Schema.String),
            details: Schema.optionalKey(Schema.String),
            commentId: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    );
    const turnId = TurnId.make("second");
    const a = yield* h.service.activate(threadId, "test", turnId);
    let keys = 0;
    const fixItem = (
      options: readonly {
        runId: string;
        title: string;
        tradeoff?: string;
        recommended?: boolean;
      }[],
      commentId = comment!.id,
    ) => ({
      kind: "propose-fix",
      publicationKey: `fix-${++keys}`,
      inspectedSnapshotId: h.snapshot.snapshotId,
      commentId,
      options,
      ...(options.length > 1 ? { question: "Which one?" } : {}),
    });
    const publish = (items: readonly ReturnType<typeof fixItem>[], version = 2) =>
      a.invoke("cad_comments_publish", { expectedCatalogVersion: version, items }).pipe(
        Effect.flatMap((response) => decodeResults(response.result)),
        Effect.map((decoded) => decoded.results),
      );
    const one = (runId: string) => publish([fixItem([{ runId, title: "A fix" }])]);
    const before = yield* models;

    const [nothing] = yield* one(provesNothing);
    assert.equal(nothing?.reason, "checks-prove-nothing");
    // The chat card records the refused item as a fix, so chat doesn't call it a lost finding.
    const detail = yield* h.query.getThreadDetailById(threadId);
    const publishedCards = yield* Effect.forEach(
      Option.getOrUndefined(detail)?.activities.filter(
        (activity) => activity.kind === CAD_COMMENTS_PUBLISHED_ACTIVITY,
      ) ?? [],
      (activity) => decodePublishedCard(activity.payload),
    );
    assert.deepInclude(
      publishedCards.flatMap((card) => card.rejected),
      {
        publicationKey: `fix-${keys}`,
        kind: "propose-fix",
        title: null,
        reason: "checks-prove-nothing",
      },
    );
    assert.isTrue(nothing?.details?.startsWith(provesNothing), nothing?.details);
    assert.include(nothing?.details ?? "", "pass after the fix and not before");
    assert.include(
      nothing?.details ?? "",
      "no reading because it measures geometry the fix creates",
    );
    const [imports] = yield* one(importing);
    assert.equal(imports?.reason, "script-imports-workspace");
    assert.include(
      imports?.details ?? "",
      "hole.fs imports helpers/pattern.fs, helpers/quoted.fs, helpers/reordered.fs",
    );
    assert.include(imports?.details ?? "", "Inline");
    const [tooLarge] = yield* one(huge);
    assert.equal(tooLarge?.reason, "fix-too-large");
    assert.isTrue(tooLarge?.details?.startsWith(huge), tooLarge?.details);

    // The first option is fine and the second is refused: the first one's model isn't copied.
    const [second] = yield* publish([
      fixItem([
        {
          runId: good,
          title: "Move the hole",
          tradeoff: "Needs a new frame hole.",
          recommended: true,
        },
        { runId: unchecked, title: "Move it unchecked", tradeoff: "Nobody measured it." },
      ]),
    ]);
    assert.equal(second?.reason, "checks-required");
    assert.deepEqual(yield* models, before);

    // The commit fails after the models were copied, because another finding got in first.
    beforeCommit = Effect.suspend(() => {
      beforeCommit = Effect.void;
      return first
        .invoke("cad_comments_publish", {
          expectedCatalogVersion: 2,
          items: [{ ...finding, publicationKey: "third-finding" }],
        })
        .pipe(Effect.asVoid, Effect.orDie);
    });
    const [lost] = yield* one(good);
    assert.equal(lost?.commentId, undefined);
    assert.isString(lost?.reason);
    assert.equal((yield* readThreadCadComments(threadId)).length, 3);
    assert.deepEqual(yield* models, before);

    // The commit dies after the models were copied: not a failure the publication reports.
    beforeCommit = Effect.suspend(() => {
      beforeCommit = Effect.void;
      return Effect.die("commit died");
    });
    const died = yield* Effect.exit(publish([fixItem([{ runId: good, title: "A fix" }])], 3));
    assert.isTrue(Exit.isFailure(died));
    assert.equal(yield* storedFix, null);
    assert.deepEqual(yield* models, before);

    // The call is interrupted while a model is half copied.
    const copying = yield* Deferred.make<void>();
    copyFile = (_from, to) =>
      fs
        .writeFileString(to, "half a model")
        .pipe(Effect.andThen(Deferred.succeed(copying, undefined)), Effect.andThen(Effect.never));
    const interrupted = yield* publish([fixItem([{ runId: good, title: "A fix" }])], 3).pipe(
      Effect.forkChild,
    );
    yield* Deferred.await(copying);
    assert.equal((yield* models).length, before.length + 1);
    yield* Fiber.interrupt(interrupted);
    assert.equal(yield* storedFix, null);
    assert.deepEqual(yield* models, before);

    // A copy that fails part-way: the fix is stored without a model, and the partial file goes.
    copyFile = (_from, to) =>
      fs
        .writeFileString(to, "half a model")
        .pipe(Effect.andThen(fs.copyFile(path.join(workspace, "missing.glb"), to)));
    const [partial] = yield* publish([fixItem([{ runId: good, title: "Broken copy" }])], 3);
    copyFile = fs.copyFile;
    assert.equal(partial?.commentId, comment!.id);
    assert.equal((yield* storedFix)?.options[0]?.model, null);
    assert.deepEqual(yield* models, before);

    // A model that is a link out of its run directory isn't copied; the fix has none.
    const [viaLink] = yield* publish([fixItem([{ runId: linked, title: "Linked model" }])], 3);
    assert.equal(viaLink?.commentId, comment!.id);
    assert.equal((yield* storedFix)?.options[0]?.model, null);
    assert.deepEqual(yield* models, before);

    // A commented-out import and an Onshape element import don't stop a fix.
    const [harmless] = yield* publish(
      [fixItem([{ runId: harmlessImports, title: "Harmless imports" }])],
      3,
    );
    assert.equal(harmless?.reason, undefined, harmless?.details);
    const replacedModel = (yield* storedFix)?.options[0]?.model;
    assert.deepEqual(yield* models, [...before, `${replacedModel}.bin`].toSorted());

    // Two fixes for one comment in a batch leave one fix, and chat counts one. Only its model
    // stays: the earlier fix in the batch and the fix it replaced lose theirs.
    const twice = yield* publish(
      [
        fixItem([{ runId: alternative, title: "First try" }]),
        fixItem([{ runId: good, title: "Move the hole to x = 80 mm" }]),
      ],
      3,
    );
    assert.deepEqual(
      twice.map((result) => result.commentId),
      [comment!.id, comment!.id],
    );
    const stored = yield* storedFix;
    assert.equal(stored?.options[0]?.title, "Move the hole to x = 80 mm");
    assert.isString(stored?.options[0]?.model);
    assert.notEqual(stored?.options[0]?.model, replacedModel);
    assert.deepEqual(yield* models, [...before, `${stored?.options[0]?.model}.bin`].toSorted());
    const cards = yield* Effect.forEach(
      Option.getOrThrow(yield* h.query.getThreadDetailById(threadId)).activities.filter(
        (activity) => activity.kind === CAD_COMMENTS_PUBLISHED_ACTIVITY,
      ),
      (activity) =>
        Effect.map(decodePublishedCard(activity.payload), (card) => ({
          summary: activity.summary,
          fixes: card.fixes.length,
        })),
    );
    assert.deepEqual(
      cards.filter((card) => card.fixes === 2),
      [{ summary: "Suggested 1 fix", fixes: 2 }],
    );

    // Agents read that a fix exists and how it was checked, not its scripts and parameters.
    const listing = yield* decodeListing((yield* a.invoke("cad_comments_list", {})).result, {
      onExcessProperty: "error",
    });
    assert.deepEqual(
      listing.comments.map((listed) => listed.fix),
      [
        {
          question: null,
          options: [
            {
              runId: good,
              title: "Move the hole to x = 80 mm",
              status: "OK",
              checks: [{ label: edge.label, before: null, after: "17 mm", passed: true }],
            },
          ],
        },
        null,
        null,
      ],
    );

    // A commit rebuilds only the comments it changes.
    const model = yield* h.query.getCommandReadModel();
    const projected = yield* projectEvent(model, {
      sequence: model.snapshotSequence + 1,
      eventId: EventId.make("event-fix"),
      type: "thread.cad-comments-committed",
      aggregateKind: "thread",
      aggregateId: threadId,
      occurredAt: now,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload: {
        threadId,
        comments: [],
        receipts: [],
        proposals: [],
        fixes: [{ commentId: comment!.id, fix: { ...stored!, question: "Changed?" } }],
      },
    } as OrchestrationEvent);
    const same = (id: string) =>
      projected.cadComments?.find((c) => c.id === id) ===
      model.cadComments?.find((c) => c.id === id);
    assert.equal(
      projected.cadComments?.find((c) => c.id === comment!.id)?.fix?.question,
      "Changed?",
    );
    assert.isFalse(same(comment!.id));
    assert.isTrue(same(untouched!.id));
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
/**
 * The plate with `hole(x)` cut, written as STEP for each x: what the student exports after
 * applying a fix by hand. Made by the local runtime, as Onshape would export it.
 */
const holedPlates = (plate: Uint8Array, xs: readonly number[]) =>
  Effect.promise(async () => {
    const runtime = await FeatureScriptRuntime.withGeometry();
    return xs.map((x) => {
      runtime.loader.unloadUserModules();
      const module = runtime.load("hole.fs", hole(x));
      const run = runtime.runFeatures([{ module, feature: "hole" }], { base: plate });
      const solids = run.geometry
        ? ordered(run.geometry, (entity) => entity.type === "BODY" && entity.bodyType === "SOLID")
        : [];
      if (!run.oc || solids.length !== 1) throw new Error(`hole(${x}) did not build`);
      return writeStep(
        run.oc,
        solids.map((solid) => solid.shape),
      );
    });
  });
/**
 * Checks after a fix the student applies by hand: the student re-exports the STEP and a local
 * project syncs it as a new revision, whose geometry no longer has the fix's feature ids. Failure
 * modes: a newer revision the file on disk isn't (another revision synced, or the file edited
 * since) measured as if it were; a fix that wasn't applied reading as passing; a comment already
 * outdated for a geometry change never measured again on a later revision; a recheck that fails
 * holding up or failing the outdated annotation; rechecks lost from the stored projection.
 */
it.effect("rechecks a fix on the revision the student re-exported after applying it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const previews = yield* makePreviews();
    const workspace = yield* plateWorkspace;
    // The harness's project stands in for a local STEP project rooted at the workspace.
    const projections = yield* ProjectionSnapshotQuery;
    const local = ProjectionSnapshotQuery.of({
      ...projections,
      getCommandReadModel: () =>
        projections.getCommandReadModel().pipe(
          Effect.map((model) => ({
            ...model,
            projects: model.projects.map((p) => {
              if (p.id !== projectId) return p;
              const { onshapeSource: _onshape, ...rest } = p;
              return {
                ...rest,
                workspaceRoot: workspace,
                localCadSource: { filePath: LocalCadFilePath.make("plate.step") },
              };
            }),
          })),
        ),
    });
    const h = yield* harness().pipe(
      Effect.provideService(FeatureScriptPreviews, previews),
      Effect.provideService(ProjectionSnapshotQuery, local),
    );
    const first = yield* h.service.activate(threadId, "test", TurnId.make("first"));
    yield* first.invoke("cad_comments_publish", {
      expectedCatalogVersion: 0,
      items: [makeFinding(h.snapshot)],
    });
    const comment = (yield* h.query.getCommandReadModel()).cadComments![0]!;
    // By geometry rather than feature id, so it reads the re-exported model too.
    const holeToEdge = {
      label: "Hole to edge at least 2x its diameter",
      measure:
        'evDistance(context, { "side0" : qGeometry(qEverything(EntityType.FACE), GeometryType.CYLINDER), "side1" : qContainsPoint(qEverything(EntityType.FACE), vector(100, 30, 5) * millimeter) }).distance',
      atLeast: "12 * millimeter",
    };
    yield* fs.writeFileString(path.join(workspace, "hole.fs"), hole(80));
    const run = yield* previews.preview(
      workspace,
      { path: "hole.fs", base: "plate.step", checks: [holeToEdge] },
      threadId,
    );
    const runId = run.result.runId!;
    const a = yield* h.service.activate(threadId, "test", TurnId.make("second"));
    yield* a.invoke("cad_comments_publish", {
      expectedCatalogVersion: 1,
      items: [
        {
          kind: "propose-fix",
          publicationKey: "fix",
          inspectedSnapshotId: h.snapshot.snapshotId,
          commentId: comment.id,
          options: [{ runId, title: "Cut the hole at x = 80 mm" }],
        },
      ],
    });
    assert.deepEqual((yield* readThreadCadComments(threadId))[0]?.fix?.options[0]?.measures, [
      holeToEdge,
    ]);
    /** Syncs a revision whose part's geometry changed, as `microversionId`. */
    const revise = Effect.fn(function* (
      suffix: number,
      microversionId: ReturnType<typeof localCadMicroversionId>,
    ) {
      // Built as a sync builds it: the part's geometry key follows the revision, so it changed.
      const asset = yield* h.store.putAsset(new Uint8Array([suffix, 1, 2, 3]));
      const draft = yield* parsePartStudioSnapshotDraft(
        {
          ...h.snapshot,
          snapshotId: CadSnapshotId.make(`00000000-0000-4000-8000-00000000000${suffix}`),
          createdAt: `2026-09-05T0${suffix}:00:00Z`,
          root: { ...h.snapshot.root, microversionId },
        },
        [{ partId: "A", name: "Intake", bodyType: "solid" }],
      );
      const manifest = yield* completeSnapshotManifest(draft, [
        { geometryKey: draft.parts[0]!.geometryKey, ...asset },
      ]);
      yield* h.store.publish(manifest);
      const operationId = CadOperationId.make(manifest.snapshotId);
      yield* h.dispatch({
        type: "project.cad.operation.reserve",
        projectId,
        operationId,
        kind: "sync",
        root: {
          rootId: manifest.rootId,
          elementId: manifest.root.elementId,
          kind: manifest.root.kind,
          configuration: "default",
        },
      });
      yield* h.dispatch({
        type: "project.cad.operation.complete",
        projectId,
        operationId,
        result: {
          kind: "sync",
          snapshot: {
            snapshotId: manifest.snapshotId,
            microversionId,
            createdAt: manifest.createdAt,
            manifestBytes: 1,
            assetBytes: 0,
          },
        },
      });
      return manifest.snapshotId;
    });
    const outdatedOf = Effect.fn(function* () {
      return (yield* readThreadCadComments(threadId))[0]?.outdated;
    });
    const plate = yield* fs.readFile(path.join(workspace, "plate.step"));
    const [missed, applied] = yield* holedPlates(plate, [90, 80]);
    // The file on disk is still the plate the fix ran on, not this revision: nothing to measure.
    const elsewhere = yield* nextOutdated(revise(7, localCadMicroversionId(new Uint8Array([7]))));
    assert.equal(elsewhere?.type, "thread.cad-comments-outdated");
    assert.deepEqual(yield* outdatedOf(), {
      snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000007"),
      reason: "geometry-changed" as const,
      rechecks: [],
    });
    // Re-exported with the hole cut in the wrong place: measured, and it doesn't pass.
    yield* fs.writeFile(path.join(workspace, "plate.step"), missed!);
    yield* nextOutdated(revise(8, localCadMicroversionId(missed!)));
    assert.deepEqual(yield* outdatedOf(), {
      snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000008"),
      reason: "geometry-changed" as const,
      rechecks: [{ runId, checks: [{ label: holeToEdge.label, reading: "7 mm", passed: false }] }],
    });
    // Re-exported with the fix applied: the next revision measures it again, and it passes.
    yield* fs.writeFile(path.join(workspace, "plate.step"), applied!);
    yield* nextOutdated(revise(9, localCadMicroversionId(applied!)));
    const landed = {
      snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000009"),
      reason: "geometry-changed" as const,
      rechecks: [{ runId, checks: [{ label: holeToEdge.label, reading: "17 mm", passed: true }] }],
    };
    assert.deepEqual(yield* outdatedOf(), landed);
    assert.deepEqual((yield* h.query.getCommandReadModel()).cadComments?.[0]?.outdated, landed);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
