import {
  CadOperationId,
  CadSnapshotManifest,
  CadUserOperationError,
  LocalCadError,
  OnshapeConnectionError,
  CommandId,
  isSolidWorksFile,
  onshapeProjectAccess,
  projectSource,
  type CadRootIdentity,
  type CadUserStartInput,
  type ProjectId,
} from "@cadsense/contracts";
import { clip } from "@cadsense/shared/String";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OnshapeCadRoots } from "../onshape/OnshapeCadRoots.ts";
import { OnshapeConnections } from "../onshape/OnshapeConnections.ts";
import { OnshapeSnapshotAcquisition } from "../onshape/OnshapeSnapshotAcquisition.ts";
import { OnshapeExportError } from "../onshape/OnshapeBulkAcquisition.ts";
import { snapshotRootId } from "../onshape/OnshapeSnapshotManifest.ts";
import { CadSnapshotStore, CadSnapshotStoreError } from "./CadSnapshotStore.ts";
import { CadOperationProgress, CadProgressReporter } from "./CadOperationProgress.ts";
import { pruneCadSnapshots } from "./CadSnapshotRetention.ts";
import { CadGeometryError } from "./CadGeometry.ts";
import { localCadElementId, localCadRootIdentity } from "../localCad/LocalCadFiles.ts";
import { LocalCadImport, LocalCadImportError } from "../localCad/LocalCadImport.ts";
import type { DailyCounter } from "../telemetry/AnalyticsEvents.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";

/** Implementations confirm native process exit while the project's durable reservation is held. */
export class CadProjectQuiescence extends Context.Service<
  CadProjectQuiescence,
  {
    readonly confirm: (projectId: ProjectId) => Effect.Effect<void, CadUserOperationError>;
  }
>()("@cadsense/server/cad/CadUserOperations/CadProjectQuiescence") {}

export class CadUserOperations extends Context.Service<
  CadUserOperations,
  {
    readonly start: (
      input: CadUserStartInput,
    ) => Effect.Effect<{ operationId: CadOperationId }, CadUserOperationError>;
    readonly cancel: (
      projectId: ProjectId,
      operationId: CadOperationId,
    ) => Effect.Effect<void, CadUserOperationError>;
    readonly setEnabled: (
      projectId: ProjectId,
      enabled: boolean,
    ) => Effect.Effect<void, CadUserOperationError>;
    readonly recoverInterrupted: Effect.Effect<void, CadUserOperationError>;
  }
>()("@cadsense/server/cad/CadUserOperations") {}

const encodeManifest = Schema.encodeSync(Schema.fromJsonString(CadSnapshotManifest));
const failed = () => new CadUserOperationError({ reason: "operation-failed" });
const isOnshapeConnectionError = Schema.is(OnshapeConnectionError);
const isCadSnapshotStoreError = Schema.is(CadSnapshotStoreError);
const isCadUserOperationError = Schema.is(CadUserOperationError);
const isCadGeometryError = Schema.is(CadGeometryError);
const isOnshapeExportError = Schema.is(OnshapeExportError);
const isLocalCadError = Schema.is(LocalCadError);
const isLocalCadImportError = Schema.is(LocalCadImportError);
/** `CadOperationOutcome.reason`'s maximum length. */
const MAX_OUTCOME_REASON_LENGTH = 256;
/**
 * A failed operation's outcome reason, for people. An Onshape error is told by the access that
 * made it (`OnshapeConnections.begin`), so a key's says to check the key and the browser's says
 * to sign in; the outcome's `onshapeFailure` carries the same error with its data.
 */
const failureReason = (error: unknown, source: "onshape" | "local"): string => {
  let detail = "CAD operation failed.";
  if (isLocalCadError(error)) {
    switch (error.reason) {
      case "file-not-found":
        detail = "The CAD file is no longer in the project folder.";
        break;
      case "folder-not-found":
        detail = "The project folder is missing.";
        break;
      case "outside-folder":
        detail = "The CAD file now resolves outside the project folder.";
        break;
      default:
        detail = error.message;
    }
  } else if (isLocalCadImportError(error)) {
    switch (error.reason) {
      case "too-large":
        detail = "This CAD file is over the 512 MiB import limit.";
        break;
      case "unreadable":
        detail = "Could not read this CAD file. Check that it is a valid STEP or IGES export.";
        break;
      case "no-geometry":
        detail = "This CAD file has no solid geometry to show.";
        break;
      case "no-file-list":
        detail =
          "Could not read which parts this assembly uses. Save it in SolidWorks 2015 or later.";
        break;
      case "missing-files": {
        const missing = error.missing ?? [];
        const named = missing.slice(0, 5).join(", ");
        detail = `This assembly uses files that are not in the project folder: ${named}${
          missing.length > 5 ? `, and ${missing.length - 5} more` : ""
        }. Add them, then Sync.`;
        break;
      }
      case "solidworks-unavailable":
        detail =
          "Opening SolidWorks files needs SolidWorks installed on this computer. Install it, or save a STEP copy from SolidWorks and pick that.";
        break;
      case "solidworks-file-open":
        detail = `Close ${(error.missing ?? []).slice(0, 5).join(", ")} in SolidWorks, then Sync. SolidWorks cannot open two files with the same name.`;
        break;
      case "solidworks-failed":
        detail = `SolidWorks could not convert this file.${error.detail ? ` ${error.detail}` : ""}`;
        break;
      case "solidworks-timeout":
        detail = "SolidWorks took more than 30 minutes to convert this file.";
        break;
      case "solidworks-no-configuration": {
        const asked = error.configuration;
        const available = asked?.available ?? [];
        detail = `${asked?.file ?? "This file"} has no configuration named "${asked?.requested ?? ""}".${
          available.length > 0
            ? ` Its configurations are ${available.slice(0, 5).join(", ")}${
                available.length > 5 ? `, and ${available.length - 5} more` : ""
              }.`
            : ""
        }`;
        break;
      }
    }
  } else if (isCadGeometryError(error) && error.reason === "too-large")
    detail = "This CAD exceeds the supported scene size. Choose a smaller assembly or part studio.";
  else if (isOnshapeExportError(error)) {
    switch (error.reason) {
      case "translation-pending":
        detail = "Onshape is still preparing this export. Sync again to resume it.";
        break;
      case "revision-changed":
        detail =
          "The Onshape workspace changed during export. Sync again to download the new revision.";
        break;
      case "translation-failed":
        detail =
          "Onshape could not export this CAD. Check the assembly in Onshape before syncing again.";
        break;
      case "invalid-response":
        detail = "Onshape returned an incomplete export response.";
        break;
    }
  } else if (isCadSnapshotStoreError(error))
    detail =
      error.reason === "disk-space"
        ? "Not enough free disk space. Free space to keep at least 2 GiB available."
        : "Downloaded CAD could not be stored safely.";
  else if (isOnshapeConnectionError(error)) {
    switch (error._tag) {
      case "OnshapeAnnualQuotaExceededError":
        detail = "The Onshape annual API quota is exhausted. No automatic retry will occur.";
        break;
      case "OnshapeRateLimitError":
      case "OnshapeVerificationThrottledError":
        detail = `Onshape is limiting requests.${
          error.retryAfterSeconds === undefined
            ? ""
            : ` Try again in ${error.retryAfterSeconds} seconds.`
        } No automatic retry will occur.`;
        break;
      case "OnshapeInvalidCredentialsError":
        detail = "Check this connection's credentials in Settings.";
        break;
      case "OnshapeInsufficientPermissionsError":
        detail = "This Onshape connection does not have the required read access.";
        break;
      case "OnshapeConnectionNotFoundError":
        detail = "Choose an available Onshape connection in project settings.";
        break;
      case "OnshapeBrowserRefusedError":
      case "OnshapeBrowserUnavailableError":
      case "OnshapeApiBudgetError":
        // Its message says what to do.
        detail = error.message;
        break;
      case "OnshapeNetworkError":
        detail = "Could not reach Onshape. Check your network connection.";
        break;
      case "OnshapeResponseError":
        // Its message says what to do. For `no-browser-tab`, a browser session call that found no
        // Onshape tab, that is to open the document in this browser, not to check the network.
        detail = error.message;
        break;
    }
  } else if (isCadUserOperationError(error) && error.reason === "busy")
    detail = "Native agent shutdown could not be confirmed. Stop active runs before trying again.";
  const suffix = ` Existing ${source === "local" ? "imported" : "downloaded"} CAD is unchanged.`;
  // The outcome schema caps reasons, and a reason that does not fit cannot be recorded at all.
  const room = MAX_OUTCOME_REASON_LENGTH - suffix.length;
  return `${detail.length > room ? `${clip(detail, room - 1).trimEnd()}…` : detail}${suffix}`;
};

const ONSHAPE_FAILURE_COUNTER = {
  OnshapeInvalidCredentialsError: "cad_import_errors_onshape_auth",
  OnshapeInsufficientPermissionsError: "cad_import_errors_onshape_auth",
  OnshapeConnectionNotFoundError: "cad_import_errors_onshape_auth",
  OnshapeBrowserRefusedError: "cad_import_errors_onshape_auth",
  OnshapeBrowserUnavailableError: "cad_import_errors_onshape_auth",
  OnshapeInvalidHostError: "cad_import_errors_onshape_auth",
  OnshapeAnnualQuotaExceededError: "cad_import_errors_onshape_limit",
  OnshapeApiBudgetError: "cad_import_errors_onshape_limit",
  OnshapeRateLimitError: "cad_import_errors_onshape_limit",
  OnshapeVerificationThrottledError: "cad_import_errors_onshape_limit",
  OnshapeNetworkError: "cad_import_errors_onshape_network",
  OnshapeResponseError: "cad_import_errors_onshape_network",
  OnshapeRedirectError: "cad_import_errors_onshape_network",
  OnshapeConnectionConflictError: "cad_import_errors_other",
  OnshapeBuiltInConnectionError: "cad_import_errors_other",
  OnshapeConnectionPersistenceError: "cad_import_errors_other",
} as const satisfies Record<OnshapeConnectionError["_tag"], DailyCounter>;

const LOCAL_IMPORT_FAILURE_COUNTER = {
  "too-large": "cad_import_errors_too_large",
  unreadable: "cad_import_errors_file",
  "no-geometry": "cad_import_errors_file",
  "no-file-list": "cad_import_errors_file",
  "missing-files": "cad_import_errors_file",
  "solidworks-unavailable": "cad_import_errors_solidworks",
  "solidworks-file-open": "cad_import_errors_solidworks",
  "solidworks-failed": "cad_import_errors_solidworks",
  "solidworks-timeout": "cad_import_errors_solidworks",
  "solidworks-no-configuration": "cad_import_errors_solidworks",
} as const satisfies Record<LocalCadImportError["reason"], DailyCounter>;

/** The `cad_import_errors_*` counter for the error that stopped an import (see `failureReason`). */
const failureCounter = (error: unknown): DailyCounter => {
  if (isLocalCadError(error)) return "cad_import_errors_file";
  if (isLocalCadImportError(error)) return LOCAL_IMPORT_FAILURE_COUNTER[error.reason];
  if (isCadGeometryError(error) && error.reason === "too-large")
    return "cad_import_errors_too_large";
  if (isOnshapeExportError(error)) return "cad_import_errors_onshape_export";
  if (isCadSnapshotStoreError(error)) return "cad_import_errors_storage";
  if (isOnshapeConnectionError(error)) return ONSHAPE_FAILURE_COUNTER[error._tag];
  return "cad_import_errors_other";
};

/** Only user RPC handlers receive this service. Accepted jobs outlive route and socket changes. */
export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const query = yield* ProjectionSnapshotQuery;
  const store = yield* CadSnapshotStore;
  const roots = yield* OnshapeCadRoots;
  const acquisition = yield* OnshapeSnapshotAcquisition;
  const connections = yield* OnshapeConnections;
  const progress = yield* CadOperationProgress;
  const local = yield* LocalCadImport;
  const quiescence = yield* CadProjectQuiescence;
  const crypto = yield* Crypto.Crypto;
  const analytics = yield* AnalyticsService;
  const scope = yield* Scope.Scope;
  const jobs = new Map<string, { projectId: ProjectId; fiber: Fiber.Fiber<void> }>();
  // Each Onshape route's last snapshot of a root stays too. One that cannot be read is pruned, which
  // costs only that route's next sync of an edit: it downloads the model in full.
  const prune = (projectId?: ProjectId) =>
    acquisition.baselines().pipe(
      Effect.orElseSucceed(() => []),
      Effect.flatMap((baselines) => pruneCadSnapshots(projectId, baselines)),
      Effect.provideService(CadSnapshotStore, store),
      Effect.provideService(ProjectionSnapshotQuery, query),
      Effect.catch(() => Effect.logWarning("CAD storage cleanup is pending a local retry.")),
    );
  const commandId = (operationId: string, phase: string) =>
    CommandId.make(`server:cad:${operationId}:${phase}`);
  const getProject = Effect.fn(function* (projectId: ProjectId) {
    const result = yield* query.getProjectShellById(projectId).pipe(Effect.mapError(failed));
    if (Option.isNone(result)) return yield* new CadUserOperationError({ reason: "not-found" });
    const project = result.value;
    const source = projectSource(project);
    switch (source.kind) {
      case "onshape":
        return { project, source };
      case "local-cad":
        return { project, source: { kind: "local" as const, filePath: source.source.filePath } };
      case "folder":
        return yield* new CadUserOperationError({ reason: "not-found" });
    }
  });
  const start = Effect.fn("CadUserOperations.start")(function* (input: CadUserStartInput) {
    // A wait Onshape asked of one access does not hold the project back here: it may run on
    // another (`OnshapeConnections.begin` keeps each access's wait, and fails at once without a
    // call while the access it would use waits).
    const { project, source } = yield* getProject(input.projectId);
    let root: CadRootIdentity | null = null;
    // The file a local sync imports. The catalog names roots by workspace-relative path.
    let localFilePath: string | null = null;
    if (input.kind === "sync") {
      const selected = input.root;
      if (source.kind === "local") {
        localFilePath =
          selected.elementId === localCadElementId(source.filePath)
            ? source.filePath
            : (project.cad?.catalog?.roots.find((entry) => entry.elementId === selected.elementId)
                ?.name ?? null);
        // Each SolidWorks configuration is a root of its own. STEP and IGES have only "default".
        const configuration = selected.configuration || "default";
        if (
          localFilePath === null ||
          selected.kind !== "assembly" ||
          (configuration !== "default" && !isSolidWorksFile(localFilePath))
        )
          return yield* new CadUserOperationError({ reason: "invalid-root" });
        root = {
          ...selected,
          configuration,
          rootId: snapshotRootId(localCadRootIdentity(project.id, localFilePath, configuration)),
        };
      } else {
        const available =
          project.cad?.catalog?.roots.some(
            (entry) => entry.elementId === selected.elementId && entry.kind === selected.kind,
          ) ||
          project.cad?.roots.some(
            (entry) => entry.elementId === selected.elementId && entry.kind === selected.kind,
          );
        if (!available) return yield* new CadUserOperationError({ reason: "invalid-root" });
        const configuration = selected.configuration || "default";
        root = {
          ...selected,
          configuration,
          rootId: snapshotRootId({
            host: source.source.host,
            documentId: source.source.documentId,
            originalRevision: { kind: source.source.workspaceType, id: source.source.workspaceId },
            elementId: selected.elementId,
            configuration,
          }),
        };
      }
    }
    const operationId = yield* crypto.randomUUIDv4.pipe(
      Effect.map(CadOperationId.make),
      Effect.mapError(failed),
    );
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* engine
          .dispatch({
            type: "project.cad.operation.reserve",
            commandId: commandId(operationId, "reserve"),
            projectId: input.projectId,
            operationId,
            kind: input.kind,
            root,
          })
          .pipe(Effect.mapError(() => new CadUserOperationError({ reason: "busy" })));
        const ready = yield* Deferred.make<void>();
        let completed = false;
        // Onshape operations report live progress, and record the route they took and the calls
        // they made on it.
        const tracking =
          source.kind === "onshape" ? yield* progress.begin(operationId, input.projectId) : null;
        const apiCalls = Effect.gen(function* () {
          if (tracking === null || source.kind !== "onshape") return {};
          const calls = yield* tracking.apiCalls;
          // The usage is that of the connection the chosen access counts on, which
          // `OnshapeConnections.begin` chose. An operation that failed before that names the
          // project's own.
          const route = yield* tracking.route;
          const counted = Option.match(route, {
            onNone: () => source.source.connectionId,
            onSome: (decided) => decided.connectionId,
          });
          const usage =
            counted === null
              ? Option.none()
              : yield* connections.apiUsage(counted).pipe(Effect.option);
          if (Option.isNone(usage)) return {};
          if (Option.isNone(route)) return { apiCalls: { calls, usage: usage.value } };
          const { connectionId: _counted, chosen: _chosen, ...recorded } = route.value;
          return { apiCalls: { calls, usage: usage.value, ...recorded } };
        });
        // The last access reported: whether the operation chose it, and why it passed others.
        const lastRoute = tracking === null ? Effect.succeed(Option.none()) : tracking.route;
        const work = Effect.gen(function* () {
          yield* Deferred.await(ready);
          yield* store.checkReserve();
          yield* quiescence.confirm(input.projectId);
          if (input.kind === "discover") {
            const catalog =
              source.kind === "local"
                ? yield* local.catalog({
                    workspaceRoot: project.workspaceRoot,
                    defaultFilePath: source.filePath,
                  })
                : yield* roots.discover(source.source, store.checkReserve());
            yield* engine.dispatch({
              type: "project.cad.operation.complete",
              commandId: commandId(operationId, "complete"),
              projectId: input.projectId,
              operationId,
              result: {
                kind: "discover",
                catalog: { ...catalog, refreshedAt: DateTime.formatIso(yield* DateTime.now) },
              },
              ...(yield* apiCalls),
            });
          } else {
            const manifest =
              source.kind === "onshape"
                ? yield* acquisition.acquire({
                    projectId: input.projectId,
                    source: source.source,
                    root: input.root,
                  })
                : yield* local.acquire({
                    projectId: input.projectId,
                    workspaceRoot: project.workspaceRoot,
                    filePath: localFilePath ?? source.filePath,
                    configuration: root?.configuration ?? "default",
                  });
            // A rescan is free, so local syncs keep the file list current. Its failure is not the
            // sync's failure.
            const catalog =
              source.kind === "local"
                ? yield* local
                    .catalog({
                      workspaceRoot: project.workspaceRoot,
                      defaultFilePath: source.filePath,
                    })
                    .pipe(Effect.option)
                : Option.none();
            const refreshedAt = DateTime.formatIso(yield* DateTime.now);
            yield* engine.dispatch({
              type: "project.cad.operation.complete",
              commandId: commandId(operationId, "complete"),
              projectId: input.projectId,
              operationId,
              result: {
                kind: "sync",
                snapshot: {
                  snapshotId: manifest.snapshotId,
                  microversionId: manifest.root.microversionId,
                  createdAt: manifest.createdAt,
                  manifestBytes: new TextEncoder().encode(encodeManifest(manifest)).byteLength,
                  assetBytes: [
                    ...new Map(
                      manifest.assets.map((asset) => [asset.sha256, asset.byteLength]),
                    ).values(),
                  ].reduce((total, size) => total + size, 0),
                },
                ...(Option.isSome(catalog) ? { catalog: { ...catalog.value, refreshedAt } } : {}),
              },
              ...(yield* apiCalls),
            });
          }
          completed = true;
        }).pipe(
          tracking ? Effect.provideService(CadProgressReporter, tracking.reporter) : (self) => self,
          // Only the work is cancellable. The fiber starts uninterruptible, so the outcome handler
          // below is in place even when a cancel lands before the fiber's first step.
          Effect.interruptible,
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              jobs.delete(operationId);
              const cancelled = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause);
              const error = Exit.isFailure(exit)
                ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
                : undefined;
              // Syncs are imports; discovering the file or document list isn't counted.
              if (input.kind === "sync" && !cancelled) {
                if (completed)
                  yield* analytics.count(
                    source.kind === "onshape" ? "cad_imports_onshape" : "cad_imports_local",
                  );
                else {
                  yield* analytics.count("cad_imports_failed");
                  yield* analytics.count(failureCounter(error));
                }
              }
              if (completed) {
                yield* prune(input.projectId);
                return;
              }
              // The outcome's reason is written for people; the log keeps the cause.
              if (Exit.isFailure(exit) && !cancelled)
                yield* Effect.logWarning("CAD operation failed", {
                  cause: Cause.pretty(exit.cause),
                });
              // The time the project can be tried again, for its settings to show. Only when no
              // access could be chosen for a wait Onshape asked: an operation that chose one and
              // was limited part way may run on another next time, which `begin` decides.
              const reported = yield* lastRoute;
              const retryAfter =
                !Option.exists(reported, (route) => route.chosen) &&
                isOnshapeConnectionError(error) &&
                "retryAfterSeconds" in error
                  ? error.retryAfterSeconds
                  : undefined;
              const retryAt =
                retryAfter === undefined
                  ? undefined
                  : DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: retryAfter }));
              // Keeps a failed first import recoverable: settings and the panel need the file list.
              const catalog =
                source.kind === "local" && !cancelled
                  ? yield* local
                      .catalog({
                        workspaceRoot: project.workspaceRoot,
                        defaultFilePath: source.filePath,
                      })
                      .pipe(Effect.option)
                  : Option.none();
              const endedAt = DateTime.formatIso(yield* DateTime.now);
              yield* engine
                .dispatch({
                  type: "project.cad.operation.end",
                  commandId: commandId(operationId, "end"),
                  projectId: input.projectId,
                  operationId,
                  status: cancelled ? "cancelled" : "failed",
                  ...(retryAt ? { retryAt } : {}),
                  ...(Option.isSome(catalog)
                    ? { catalog: { ...catalog.value, refreshedAt: endedAt } }
                    : {}),
                  reason: cancelled
                    ? "CAD operation cancelled."
                    : failureReason(error, source.kind),
                  ...(yield* apiCalls),
                  // What the reason says, as data: the project's access mode, and the error.
                  ...(!cancelled && source.kind === "onshape" && isOnshapeConnectionError(error)
                    ? {
                        onshapeFailure: {
                          mode: onshapeProjectAccess(source.source).mode,
                          error,
                          ...Option.match(reported, {
                            onNone: () => ({}),
                            onSome: ({ fallback }) => (fallback === undefined ? {} : { fallback }),
                          }),
                        },
                      }
                    : {}),
                })
                .pipe(
                  Effect.catch(() =>
                    Effect.logWarning("CAD operation outcome is pending local recovery."),
                  ),
                );
              yield* prune(input.projectId);
            }),
          ),
          // After the outcome, so the live progress never disappears before it.
          Effect.ensuring(tracking?.end ?? Effect.void),
          Effect.catchCause(() => Effect.void),
        );
        const fiber = yield* Effect.forkIn(work, scope, { uninterruptible: true });
        jobs.set(operationId, { projectId: input.projectId, fiber });
        yield* Deferred.succeed(ready, undefined);
        return { operationId };
      }),
    );
  });
  const cancel = Effect.fn("CadUserOperations.cancel")(function* (
    projectId: ProjectId,
    operationId: CadOperationId,
  ) {
    const job = jobs.get(operationId);
    if (!job || job.projectId !== projectId)
      return yield* new CadUserOperationError({ reason: "unavailable" });
    yield* Fiber.interrupt(job.fiber);
  });
  const setEnabled = Effect.fn("CadUserOperations.setEnabled")(function* (
    projectId: ProjectId,
    enabled: boolean,
  ) {
    const id = yield* crypto.randomUUIDv4.pipe(Effect.mapError(failed));
    yield* engine
      .dispatch({
        type: "project.cad.enabled.set",
        commandId: commandId(id, "enabled"),
        projectId,
        enabled,
      })
      .pipe(Effect.mapError(() => new CadUserOperationError({ reason: "busy" })));
  });
  const recoverInterrupted = Effect.gen(function* () {
    const model = yield* query.getCommandReadModel().pipe(Effect.mapError(failed));
    for (const project of model.projects) {
      const operation = project.cad?.operation;
      if (!operation || jobs.has(operation.operationId)) continue;
      yield* engine
        .dispatch({
          type: "project.cad.operation.end",
          commandId: commandId(operation.operationId, "interrupted"),
          projectId: project.id,
          operationId: operation.operationId,
          status: "interrupted",
          reason: "CAD operation was interrupted. Existing downloaded CAD is unchanged.",
        })
        .pipe(Effect.mapError(failed));
    }
    yield* prune();
  });
  return CadUserOperations.of({ start, cancel, setEnabled, recoverInterrupted });
});
export const layer = Layer.effect(
  CadUserOperations,
  make.pipe(Effect.tap((service) => service.recoverInterrupted)),
);
