import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CadUserOperationError,
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  LocalCadError,
  OnshapeApiKeyRequiredError,
  type OnshapeConnectionError,
  OnshapeConnectionNotFoundError,
  OnshapeInvalidCredentialsError,
  OnshapeProjectSource,
  OnshapeRateLimitError,
  OnshapeResponseError,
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
  connectionId: "11111111-1111-4111-8111-111111111111",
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
const harness = Effect.fn(function* (options?: {
  busy?: boolean;
  diskFull?: boolean;
  holdQuiescence?: boolean;
  rateLimit?: boolean;
  /** Discovery fails with this Onshape error. */
  onshapeFails?: OnshapeConnectionError;
  /** The project is saved on the built-in browser session connection. */
  browserSession?: boolean;
  /** The route discovery reports before it finishes or fails, as `OnshapeConnections.begin` does. */
  route?: CadOperationProgress.OnshapeOperationRoute;
  /** Use a local CAD project whose import fails with this error. */
  localImportFails?: LocalCadImportError;
}) {
  const calls = yield* Ref.make<string[]>([]);
  const counted = yield* Ref.make<DailyCounter[]>([]);
  const shownProject = options?.localImportFails
    ? localProject
    : options?.browserSession
      ? {
          ...project,
          onshapeSource: { ...source, connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID },
        }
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
      getActiveProjectIdByOnshapeSource: unused,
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
            Effect.flatMap(CadOperationProgress.CadProgressReporter, (reporter) =>
              options?.route ? reporter.route(options.route) : Effect.void,
            ),
          ),
          Effect.andThen(
            options?.rateLimit
              ? Effect.fail(new OnshapeRateLimitError({ retryAfterSeconds: 60 }))
              : options?.onshapeFails
                ? Effect.fail(options.onshapeFails)
                : Effect.void,
          ),
          Effect.as({ microversionId: source.workspaceId, roots: [], sourceElement: null }),
        ),
    }),
    Layer.succeed(OnshapeSnapshotAcquisition, { acquire: unused }),
    Layer.succeed(OnshapeConnections, {
      begin: unused,
      readBinary: unused,
      readJson: unused,
      list: unused,
      create: unused,
      rename: unused,
      setApiLimit: unused,
      // Each connection has its own count: `used` says which one was asked.
      apiUsage: (connectionId) =>
        Effect.succeed({
          year: 2026,
          used: connectionId === BROWSER_SESSION_ONSHAPE_CONNECTION_ID ? 40 : 3,
          limit: 2_500,
        }),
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
  it.effect("discovering the file list isn't counted as an import, even when it fails", () =>
    Effect.gen(function* () {
      const h = yield* harness({ diskFull: true });
      yield* h.service.start({ projectId, kind: "discover" });
      yield* Deferred.await(h.settled);
      assert.deepEqual(yield* Ref.get(h.counted), []);
    }),
  );
  it.effect("names the fix that fits the connection when Onshape refuses a read", () =>
    Effect.gen(function* () {
      const reasonOf = Effect.fn(function* (options: Parameters<typeof harness>[0]) {
        const h = yield* harness(options);
        yield* h.service.start({ projectId, kind: "discover" });
        const outcome = yield* Deferred.await(h.settled);
        return "reason" in outcome ? outcome.reason : "";
      });
      const rejected = new OnshapeInvalidCredentialsError();
      const missing = new OnshapeConnectionNotFoundError({
        connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
      });

      // An API key can be wrong. A browser session has no key, only a signed-out tab.
      assert.include(
        yield* reasonOf({ onshapeFails: rejected }),
        "Check this connection's credentials in Settings.",
      );
      assert.include(
        yield* reasonOf({ onshapeFails: rejected, browserSession: true }),
        "Sign in to Onshape in this browser tab",
      );
      // What matters is the route the operation ran on, not the connection the project saved: an
      // API-key project that read through a tab is told to sign in, not to check its key.
      const throughTab = {
        route: "browser-session",
        connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
      } as const;
      assert.include(
        yield* reasonOf({ onshapeFails: rejected, route: throughTab }),
        "Sign in to Onshape in this browser tab",
      );
      assert.include(
        yield* reasonOf({
          onshapeFails: rejected,
          browserSession: true,
          route: { route: "api-key", connectionId: source.connectionId },
        }),
        "Check this connection's credentials in Settings.",
      );
      // A sidebar project in a server no browser is connected to, with no one key to use instead.
      assert.include(
        yield* reasonOf({
          onshapeFails: new OnshapeApiKeyRequiredError({ saved: "none" }),
          browserSession: true,
        }),
        "in a browser that has the extension, or add an Onshape API key in Settings.",
      );
      assert.include(
        yield* reasonOf({
          onshapeFails: new OnshapeApiKeyRequiredError({ saved: "several" }),
          browserSession: true,
        }),
        "or choose a saved connection in project settings.",
      );
      // The browser an operation was reading through went away mid-way.
      assert.include(
        yield* reasonOf({ onshapeFails: missing, route: throughTab }),
        "is no longer connected",
      );
      assert.include(
        yield* reasonOf({ onshapeFails: missing }),
        "Choose an available Onshape connection",
      );
      // The extension's host had no Onshape tab to make the call. The network is fine.
      const noTab = yield* reasonOf({
        onshapeFails: new OnshapeResponseError({ reason: "no-browser-tab" }),
        browserSession: true,
      });
      assert.include(noTab, "Open the document in Onshape in this browser, then try again.");
      assert.notInclude(noTab, "network");
    }),
  );
  it.effect("records the route an operation took, with the usage of the connection it ran on", () =>
    Effect.gen(function* () {
      const outcomeOf = Effect.fn(function* (options: Parameters<typeof harness>[0]) {
        const h = yield* harness(options);
        yield* h.service.start({ projectId, kind: "discover" });
        const outcome = yield* Deferred.await(h.settled);
        return "apiCalls" in outcome ? outcome.apiCalls : undefined;
      });
      // An API-key project whose document a browser tab could read: nothing is spent on the key,
      // so the usage shown is not the key's.
      assert.deepEqual(
        yield* outcomeOf({
          route: { route: "browser-session", connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID },
        }),
        { calls: 0, usage: { year: 2026, used: 40, limit: 2_500 }, route: "browser-session" },
      );
      // A sidebar project that ran on the one saved key shows that key's usage.
      assert.deepEqual(
        yield* outcomeOf({
          browserSession: true,
          route: { route: "api-key", connectionId: source.connectionId },
        }),
        { calls: 0, usage: { year: 2026, used: 3, limit: 2_500 }, route: "api-key" },
      );
      // An operation that never got a route records none.
      assert.deepEqual(yield* outcomeOf({ rateLimit: true }), {
        calls: 0,
        usage: { year: 2026, used: 3, limit: 2_500 },
      });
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
  // The deadline stops the project's next start. A limit on the tab's route is no reason to: the
  // next operation can run on a key, and `OnshapeConnections` keeps the tab's own wait.
  it.effect("records no retry deadline for a limit Onshape put on the browser's route", () =>
    Effect.gen(function* () {
      const h = yield* harness({
        rateLimit: true,
        route: { route: "browser-session", connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID },
      });
      yield* h.service.start({ projectId, kind: "discover" });
      const outcome = yield* Deferred.await(h.settled);
      assert.equal(outcome.type, "project.cad.operation.end");
      assert.isFalse("retryAt" in outcome);
      assert.include("reason" in outcome ? outcome.reason : "", "Onshape is limiting requests");

      // On a key the deadline is recorded, as before.
      const onKey = yield* harness({
        rateLimit: true,
        route: { route: "api-key", connectionId: source.connectionId },
      });
      yield* onKey.service.start({ projectId, kind: "discover" });
      assert.isTrue("retryAt" in (yield* Deferred.await(onKey.settled)));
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
