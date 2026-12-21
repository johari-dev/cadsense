import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CadSnapshotManifest,
  CadUserOperationError,
  LocalCadError,
  OnshapeElementId,
  OnshapeProjectSource,
  OnshapeRateLimitError,
  ProjectId,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
} from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OnshapeCadRoots } from "../onshape/OnshapeCadRoots.ts";
import { OnshapeSnapshotAcquisition } from "../onshape/OnshapeSnapshotAcquisition.ts";
import { OnshapeSnapshotManifestError } from "../onshape/OnshapeSnapshotManifest.ts";
import { OnshapeConnections } from "../onshape/OnshapeConnections.ts";
import * as CadOperationProgress from "./CadOperationProgress.ts";
import { CadSnapshotStore, CadSnapshotStoreError } from "./CadSnapshotStore.ts";
import { CadProjectQuiescence, make } from "./CadUserOperations.ts";
import { localCadElementId } from "../localCad/LocalCadFiles.ts";
import { LocalCadImport, LocalCadImportError } from "../localCad/LocalCadImport.ts";
import type { DailyCounter } from "../telemetry/AnalyticsEvents.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";

const unused = () => Effect.die("Unexpected test operation");
const projectId = ProjectId.make("cad-user-operations");
const source = Schema.decodeUnknownSync(OnshapeProjectSource)({
  connectionId: "00000000-0000-4000-8000-000000000001",
  host: "https://cad.onshape.com",
  documentId: "a".repeat(24),
  workspaceType: "m",
  workspaceId: "b".repeat(24),
  configuration: "",
});
const project: OrchestrationProjectShell = {
  id: projectId,
  title: "CAD",
  workspaceRoot: "C:/cad",
  onshapeSource: source,
  createdAt: "2026-09-05T00:00:00Z",
  updatedAt: "2026-09-05T00:00:00Z",
  defaultModelSelection: null,
};
const LOCAL_FILE = "robot.step";
const { onshapeSource: _onshapeSource, ...projectWithoutSource } = project;
const localProject: OrchestrationProjectShell = {
  ...projectWithoutSource,
  localCadSource: { filePath: LOCAL_FILE },
};
const localSync = {
  projectId,
  kind: "sync",
  root: { elementId: localCadElementId(LOCAL_FILE), kind: "assembly", configuration: "" },
} as const;
const ONSHAPE_ROOT = OnshapeElementId.make("c".repeat(24));
/** An Onshape project whose catalog lists an assembly, which `sync` requires of its root. */
const onshapeProjectWithRoot: OrchestrationProjectShell = {
  ...project,
  cad: {
    enabled: true,
    roots: [],
    operation: null,
    lastOutcome: null,
    catalog: {
      refreshedAt: project.updatedAt,
      microversionId: source.workspaceId,
      roots: [{ elementId: ONSHAPE_ROOT, kind: "assembly", name: "Chassis" }],
      sourceElement: null,
    },
  },
};
const hash = (n: number) => n.toString(16).padStart(64, "0");
const decodeManifest = Schema.decodeUnknownSync(CadSnapshotManifest);
/** An imported assembly with one part, and an unresolved instance for each name. */
const manifestSkipping = (names: ReadonlyArray<string>) =>
  decodeManifest({
    schemaVersion: 1,
    snapshotId: "00000000-0000-4000-8000-000000000001",
    rootId: hash(1),
    projectId,
    createdAt: "2026-09-05T00:00:00Z",
    root: {
      host: source.host,
      documentId: source.documentId,
      elementId: ONSHAPE_ROOT,
      kind: "assembly",
      originalRevision: { kind: "m", id: source.workspaceId },
      microversionId: source.workspaceId,
      configuration: "default",
      tessellationProfile: "test",
    },
    nodes: [
      { id: hash(2), parentId: null, kind: "assembly", sourcePartKey: null, defaultVisible: true },
      {
        id: hash(3),
        parentId: hash(2),
        kind: "part",
        sourcePartKey: hash(9),
        defaultVisible: true,
      },
      ...names.map((name, i) => ({
        id: hash(10 + i),
        parentId: hash(2),
        name,
        kind: "unsupported",
        sourcePartKey: null,
        defaultVisible: false,
      })),
    ].map((node, i) => ({
      name: "Node",
      occurrencePath: i === 0 ? [] : [`${i}`],
      instanceId: null,
      suppressed: false,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      ...node,
    })),
    parts: [
      {
        geometryKey: hash(9),
        source: {
          host: source.host,
          documentId: source.documentId,
          documentMicroversion: source.workspaceId,
          documentVersion: null,
          elementId: "d".repeat(24),
          configuration: "default",
          fullConfiguration: "default",
          partId: "JHD",
          tessellationProfile: "test",
        },
        geometryRequired: true,
        metadata: {
          name: "Plate",
          bodyType: "solid",
          isHidden: null,
          isMesh: null,
          partIdentity: null,
          configurationId: null,
          appearance: null,
          material: null,
        },
      },
    ],
    dependencies: [],
    assets: [
      {
        geometryKey: hash(9),
        sha256: hash(8),
        byteLength: 64,
        format: "glb",
        relativePath: `${hash(8)}.glb`,
      },
    ],
  });
const harness = Effect.fn(function* (options?: {
  busy?: boolean;
  diskFull?: boolean;
  holdQuiescence?: boolean;
  rateLimit?: boolean;
  /** Use a local CAD project whose import fails with this error. */
  localImportFails?: LocalCadImportError;
  /** What the Onshape download gives: a manifest, or the error it fails with. */
  onshapeImport?: Effect.Effect<CadSnapshotManifest, OnshapeSnapshotManifestError>;
}) {
  const calls = yield* Ref.make<string[]>([]);
  const counted = yield* Ref.make<DailyCounter[]>([]);
  const shownProject = options?.localImportFails
    ? localProject
    : options?.onshapeImport
      ? onshapeProjectWithRoot
      : project;
  const commands = yield* Ref.make<OrchestrationCommand[]>([]);
  const settled = yield* Deferred.make<OrchestrationCommand>();
  const quiescing = yield* Deferred.make<void>();
  const reserve = Effect.fn(function* () {
    yield* Ref.update(calls, (values) => [...values, "reserve-space"]);
    if (options?.diskFull) return yield* new CadSnapshotStoreError({ reason: "disk-space" });
  });
  const dependencies = Layer.mergeAll(
    Layer.succeed(
      AnalyticsService,
      AnalyticsService.of({
        count: (counter) => Ref.update(counted, (values) => [...values, counter]),
        reach: () => Effect.void,
        sendFeedback: () => Effect.void,
        flush: Effect.void,
      }),
    ),
    Layer.succeed(OrchestrationEngineService, {
      readEvents: () => Stream.empty,
      subscribeDomainEvents: unused(),
      streamDomainEvents: Stream.empty,
      latestSequence: Effect.succeed(0),
      dispatch: (command) =>
        Effect.gen(function* () {
          yield* Ref.update(commands, (values) => [...values, command]);
          if (command.type === "project.cad.operation.reserve" && options?.busy)
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Project is busy",
            });
          if (
            command.type === "project.cad.operation.complete" ||
            command.type === "project.cad.operation.end"
          )
            yield* Deferred.succeed(settled, command);
          return { sequence: 1 };
        }),
    }),
    Layer.succeed(ProjectionSnapshotQuery, {
      getProjectShellById: () => Effect.succeed(Option.some(shownProject)),
      getCadReviewLearnings: () => Effect.succeed([]),
      getCommandReadModel: () =>
        Effect.succeed({
          snapshotSequence: 0,
          updatedAt: project.updatedAt,
          projects: [{ ...shownProject, deletedAt: null }],
          threads: [],
        }),
      getSnapshot: unused,
      getShellSnapshot: unused,
      listPendingOnshapeProjects: unused,
      getArchivedShellSnapshot: unused,
      searchThreads: unused,
      getSnapshotSequence: unused,
      getCounts: unused,
      getActiveProjectByWorkspaceRoot: unused,
      getFirstActiveThreadIdByProjectId: unused,
      getThreadShellById: unused,
      getThreadMessage: unused,
      getThreadDetailById: unused,
      getThreadDetailSnapshot: unused,
    }),
    Layer.succeed(CadSnapshotStore, {
      checkReserve: reserve,
      findGeometry: unused,
      putAsset: unused,
      putThumbnail: unused,
      publish: unused,
      load: unused,
      readAsset: unused,
      list: () => Effect.succeed([]),
      remove: unused,
      withPinned: unused,
      withAcquisition: unused,
    }),
    Layer.succeed(OnshapeCadRoots, {
      discover: (_source, beforeRequest) =>
        (beforeRequest ?? Effect.void).pipe(
          Effect.andThen(Ref.update(calls, (values) => [...values, "remote"])),
          Effect.andThen(
            options?.rateLimit
              ? Effect.fail(new OnshapeRateLimitError({ retryAfterSeconds: 60 }))
              : Effect.void,
          ),
          Effect.as({ microversionId: source.workspaceId, roots: [], sourceElement: null }),
        ),
    }),
    Layer.succeed(OnshapeSnapshotAcquisition, {
      acquire: () => options?.onshapeImport ?? unused(),
    }),
    Layer.succeed(OnshapeConnections, {
      readBinary: unused,
      readJson: unused,
      list: unused,
      create: unused,
      rename: unused,
      setApiLimit: unused,
      apiUsage: () => Effect.succeed({ year: 2026, used: 3, limit: 2_500 }),
      replaceCredentials: unused,
      remove: unused,
    }),
    CadOperationProgress.layer,

    Layer.succeed(LocalCadImport, {
      // A failed local sync rescans the folder; a missing folder keeps the outcome catalog-free.
      catalog: () => Effect.fail(new LocalCadError({ reason: "folder-not-found" })),
      acquire: () => (options?.localImportFails ? Effect.fail(options.localImportFails) : unused()),
      sourceStatus: unused,
    }),
    Layer.succeed(CadProjectQuiescence, {
      confirm: () =>
        Ref.update(calls, (values) => [...values, "quiesce"]).pipe(
          Effect.andThen(Deferred.succeed(quiescing, undefined)),
          Effect.andThen(options?.holdQuiescence ? Effect.never : Effect.void),
        ),
    }),
  );
  const service = yield* make.pipe(Effect.provide(dependencies));
  return { service, calls, commands, counted, settled, quiescing };
});

it.layer(NodeServices.layer)("User-only CAD operations", (it) => {
  it.effect(
    "does not discover until explicitly started, then reserves and confirms idle before network",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        assert.deepEqual(yield* Ref.get(h.calls), []);
        const accepted = yield* h.service.start({ projectId, kind: "discover" });
        const completed = yield* Deferred.await(h.settled);
        assert.equal(completed.type, "project.cad.operation.complete");
        assert.equal("operationId" in completed && completed.operationId, accepted.operationId);
        assert.deepEqual(yield* Ref.get(h.calls), [
          "reserve-space",
          "quiesce",
          "reserve-space",
          "remote",
        ]);
      }),
  );
  it.effect("denied admission never performs local shutdown or remote requests", () =>
    Effect.gen(function* () {
      const h = yield* harness({ busy: true });
      assert.deepEqual(
        yield* h.service.start({ projectId, kind: "discover" }).pipe(Effect.flip),
        new CadUserOperationError({ reason: "busy" }),
      );
      assert.deepEqual(yield* Ref.get(h.calls), []);
    }),
  );
  it.effect("low disk fails the accepted operation without contacting Onshape", () =>
    Effect.gen(function* () {
      const h = yield* harness({ diskFull: true });
      yield* h.service.start({ projectId, kind: "discover" });
      const result = yield* Deferred.await(h.settled);
      assert.equal(result.type, "project.cad.operation.end");
      assert.equal("status" in result && result.status, "failed");
      assert.include("reason" in result ? result.reason : "", "2 GiB");
      assert.deepEqual(yield* Ref.get(h.calls), ["reserve-space"]);
    }),
  );
  it.effect("a failed import counts once as failed and once under its kind of error", () =>
    Effect.gen(function* () {
      const storage = yield* harness({
        diskFull: true,
        localImportFails: new LocalCadImportError({ reason: "unreadable" }),
      });
      yield* storage.service.start(localSync);
      yield* Deferred.await(storage.settled);
      assert.deepEqual(yield* Ref.get(storage.counted), [
        "cad_imports_failed",
        "cad_import_errors_storage",
      ]);

      const solidworks = yield* harness({
        localImportFails: new LocalCadImportError({ reason: "solidworks-timeout" }),
      });
      yield* solidworks.service.start(localSync);
      const outcome = yield* Deferred.await(solidworks.settled);
      assert.equal("status" in outcome && outcome.status, "failed");
      assert.deepEqual(yield* Ref.get(solidworks.counted), [
        "cad_imports_failed",
        "cad_import_errors_solidworks",
      ]);
    }),
  );
  // The parser fails this way only when nothing it could resolve has geometry.
  it.effect("an Onshape import with nothing resolved names an instance and says what to do", () =>
    Effect.gen(function* () {
      const failedWith = Effect.fn(function* (error: OnshapeSnapshotManifestError) {
        const h = yield* harness({ onshapeImport: Effect.fail(error) });
        yield* h.service.start({
          projectId,
          kind: "sync",
          root: { elementId: ONSHAPE_ROOT, kind: "assembly", configuration: "" },
        });
        const outcome = yield* Deferred.await(h.settled);
        assert.equal("status" in outcome && outcome.status, "failed");
        return "reason" in outcome ? (outcome.reason ?? "") : "";
      });
      const named = yield* failedWith(
        new OnshapeSnapshotManifestError({
          reason: "missing-reference",
          instance: "Chassis Rail Left <1>",
        }),
      );
      assert.include(named, '"Chassis Rail Left <1>"');
      assert.include(named, "delete or replace it if it is broken, then Sync.");
      // A name near Onshape's own limit must not push the instruction out of the outcome schema.
      const long = yield* failedWith(
        new OnshapeSnapshotManifestError({
          reason: "missing-reference",
          instance: "x".repeat(4096),
        }),
      );
      assert.isAtMost(long.length, 256);
      assert.include(long, "delete or replace it if it is broken, then Sync.");
      const unnamed = yield* failedWith(
        new OnshapeSnapshotManifestError({ reason: "invalid-topology" }),
      );
      assert.equal(unnamed, "CAD operation failed.");
    }),
  );
  it.effect("an Onshape sync that skipped instances succeeds and names them", () =>
    Effect.gen(function* () {
      const syncedWith = Effect.fn(function* (skipped: ReadonlyArray<string>) {
        const h = yield* harness({ onshapeImport: Effect.succeed(manifestSkipping(skipped)) });
        yield* h.service.start({
          projectId,
          kind: "sync",
          root: { elementId: ONSHAPE_ROOT, kind: "assembly", configuration: "" },
        });
        const outcome = yield* Deferred.await(h.settled);
        assert.equal(outcome.type, "project.cad.operation.complete");
        return "reason" in outcome ? outcome.reason : undefined;
      });
      assert.isUndefined(yield* syncedWith([]));
      assert.equal(
        yield* syncedWith(["Chassis Rail Left <1>"]),
        'Imported without "Chassis Rail Left <1>", which Cadsense could not resolve. Check it in Onshape and delete or replace it if it is broken.',
      );
      // A broken instance in a sub-assembly used twice is one name, not two.
      assert.equal(
        yield* syncedWith(["Rail <1>", "Rail <1>", "Gusset <2>"]),
        'Imported without "Rail <1>" and "Gusset <2>", which Cadsense could not resolve. Check them in Onshape and delete or replace any that are broken.',
      );
      assert.equal(
        yield* syncedWith(["A", "B", "C", "D", "E"]),
        'Imported without "A", "B", "C" and 2 more, which Cadsense could not resolve. Check them in Onshape and delete or replace any that are broken.',
      );
      // Names near Onshape's own limit must not push the instruction out of the outcome schema.
      for (const count of [1, 5]) {
        const long = yield* syncedWith(
          Array.from({ length: count }, (_, i) => `${i}`.repeat(4096)),
        );
        assert.isAtMost(long?.length ?? 0, 256);
        assert.match(long ?? "", /delete or replace (it if it is|any that are) broken\.$/);
      }
    }),
  );
  it.effect("discovering the file list isn't counted as an import, even when it fails", () =>
    Effect.gen(function* () {
      const h = yield* harness({ diskFull: true });
      yield* h.service.start({ projectId, kind: "discover" });
      yield* Deferred.await(h.settled);
      assert.deepEqual(yield* Ref.get(h.counted), []);
    }),
  );
  it.effect("persists a server-provided retry deadline without scheduling another request", () =>
    Effect.gen(function* () {
      const h = yield* harness({ rateLimit: true });
      const expected = DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 60 }));
      yield* h.service.start({ projectId, kind: "discover" });
      const outcome = yield* Deferred.await(h.settled);
      assert.equal(outcome.type, "project.cad.operation.end");
      assert.equal("retryAt" in outcome && outcome.retryAt, expected);
      assert.equal((yield* Ref.get(h.calls)).filter((call) => call === "remote").length, 1);
    }),
  );
  it.effect(
    "cancellation waits for the matching operation's terminal receipt before returning",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({ holdQuiescence: true });
        const started = yield* h.service.start({ projectId, kind: "discover" });
        yield* Deferred.await(h.quiescing);
        yield* h.service.cancel(projectId, started.operationId);
        const result = yield* Deferred.await(h.settled);
        assert.equal("status" in result && result.status, "cancelled");
        assert.deepEqual(yield* Ref.get(h.calls), ["reserve-space", "quiesce"]);
      }),
  );
  // The work runs on a forked fiber that has not taken a step when start returns. A cancel in that
  // window must still end the operation, or the project stays busy until the server restarts.
  it.effect("cancelling before the operation's work starts still ends it as cancelled", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const started = yield* h.service.start({ projectId, kind: "discover" });
      yield* h.service.cancel(projectId, started.operationId);
      // Cancel returns once the work has exited, so its outcome is already recorded.
      assert.isTrue(yield* Deferred.isDone(h.settled));
      const result = yield* Deferred.await(h.settled);
      assert.equal(result.type, "project.cad.operation.end");
      assert.equal("status" in result && result.status, "cancelled");
      assert.deepEqual(yield* Ref.get(h.calls), []);
      assert.deepEqual(
        yield* h.service.cancel(projectId, started.operationId).pipe(Effect.flip),
        new CadUserOperationError({ reason: "unavailable" }),
      );
    }),
  );
});
