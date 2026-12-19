import {
  CadSnapshotId,
  OnshapeWorkspaceId,
  type CadGeometryAsset,
  type CadPartStudioSource,
  type CadSnapshotManifest,
  type CadSnapshotRoot,
  type OnshapeConnectionError,
  type OnshapeElementId,
  type OnshapeProjectSource,
  type ProjectId,
  ONSHAPE_API_BASE_PATH,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  CadSceneBudgetError,
  createCadSceneBudget,
  measureCadGeometry,
} from "@cadsense/shared/cadSceneBudget";
import { CadSnapshotStore, type CadSnapshotStoreError } from "../cad/CadSnapshotStore.ts";
import { CadProgressReporter } from "../cad/CadOperationProgress.ts";
import { cadTransferArtifacts } from "../cad/CadTransferArtifacts.ts";
import { ServerConfig } from "../config.ts";
import { normalizeCadGeometry, CadGeometryError } from "../cad/CadGeometry.ts";
import { applyOnshapeOpacity } from "./OnshapeGeometryAppearance.ts";
import { OnshapeConnections, onshapeAccessOrder } from "./OnshapeConnections.ts";
import {
  makeBulkAcquisition,
  onshapeBulkTessellationProfile,
  type OnshapeExportError,
} from "./OnshapeBulkAcquisition.ts";
import * as OnshapeSyncState from "./OnshapeSyncState.ts";
import { OnshapeRequestMetrics, type OnshapeApiMetrics } from "./OnshapeTransport.ts";
import {
  completeSnapshotManifest,
  parseAssemblySnapshotDraft,
  parsePartStudioSnapshotDraft,
  snapshotRootId,
  type OnshapeSnapshotManifestError,
} from "./OnshapeSnapshotManifest.ts";

import {
  acquireSnapshotMetadata,
  onshapeDefinitionQuery,
  onshapePartStudioRequest,
  OnshapeSnapshotAcquisitionError,
} from "./OnshapeSnapshotMetadata.ts";
export { OnshapeSnapshotAcquisitionError } from "./OnshapeSnapshotMetadata.ts";

// Fixed source-part coordinates: meters and radians, without separate face nodes.
// Onshape v17 parts/{...}/gltf defines these synchronous export parameters.
export const ONSHAPE_TESSELLATION_PROFILE = "onshape-gltf-chord-0.0005-angle-0.1-opacity-v2";
const decodeMicroversion = Schema.decodeUnknownEffect(
  Schema.Struct({ microversion: OnshapeWorkspaceId }),
);
const decodeDefinitionMicroversion = Schema.decodeUnknownEffect(
  Schema.Struct({ rootAssembly: Schema.Struct({ documentMicroversion: OnshapeWorkspaceId }) }),
);
const geometryFailure = (error: unknown) =>
  new CadGeometryError({
    reason: error instanceof CadSceneBudgetError ? error.reason : "invalid-geometry",
  });
export interface OnshapeSnapshotAcquisitionInput {
  readonly projectId: ProjectId;
  readonly source: OnshapeProjectSource;
  readonly root: {
    readonly elementId: OnshapeElementId;
    readonly kind: CadSnapshotRoot["kind"];
    readonly configuration: string;
  };
}
type AcquisitionError =
  | OnshapeConnectionError
  | OnshapeSnapshotManifestError
  | CadSnapshotStoreError
  | CadGeometryError
  | OnshapeExportError
  | OnshapeSnapshotAcquisitionError;
export class OnshapeSnapshotAcquisition extends Context.Service<
  OnshapeSnapshotAcquisition,
  {
    readonly acquire: (
      input: OnshapeSnapshotAcquisitionInput,
    ) => Effect.Effect<CadSnapshotManifest, AcquisitionError>;
    /**
     * Snapshots retention keeps beside a root's current and rollback ones (`pruneCadSnapshots`):
     * the last each route made of a root. A route's sync of an edit reuses every unchanged part
     * of its own last snapshot, and only that route's, as the routes tessellate differently.
     */
    readonly baselines: () => Effect.Effect<readonly CadSnapshotId[], CadSnapshotStoreError>;
  }
>()("@cadsense/server/onshape/OnshapeSnapshotAcquisition") {}

/** Keep the source pin until preparation settles, even when an import is cancelled. */
export const prepareCadSnapshotTransfer = (
  manifest: CadSnapshotManifest,
  store: CadSnapshotStore["Service"],
  stateDir: string,
) =>
  store
    .withPinned(manifest.snapshotId, (stored, readAsset) =>
      Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        const runPromise = Effect.runPromiseWith(context);
        yield* Effect.tryPromise(() =>
          cadTransferArtifacts(stateDir).get(stored.assets, (sha256) =>
            runPromise(readAsset(sha256)),
          ),
        );
      }),
    )
    .pipe(
      // This is a derived optimization. A full disk or unavailable encoder must not
      // fail an otherwise complete, authoritative CAD import.
      Effect.catch(() =>
        Effect.logDebug("CAD transfer preparation unavailable; using original assets"),
      ),
      Effect.uninterruptible,
    );

/** Private acquisition only. The caller must admit an explicit user operation before invoking it. */
export const make = Effect.gen(function* () {
  const connections = yield* OnshapeConnections;
  const store = yield* CadSnapshotStore;
  const config = yield* Effect.serviceOption(ServerConfig);
  const crypto = yield* Crypto.Crypto;
  const acquireBulk = yield* makeBulkAcquisition;
  const syncState = yield* OnshapeSyncState.OnshapeSyncState;
  const run = Effect.fn("OnshapeSnapshotAcquisition.acquire")(function* (
    input: OnshapeSnapshotAcquisitionInput,
  ) {
    const progress = yield* CadProgressReporter;
    const configuration = input.root.configuration || "default";
    const invalidResponse = () =>
      Effect.fail(new OnshapeSnapshotAcquisitionError({ reason: "invalid-response" }));
    const saved = input.source;
    const pinned = saved.workspaceType === "m";
    const element = `${input.root.kind === "assembly" ? "assemblies" : "parts"}/d/${saved.documentId}/${saved.workspaceType}/${saved.workspaceId}/e/${input.root.elementId}`;
    // The sync's first read. A microversion's is its definition. A workspace or version
    // assembly's is also its definition, which reports the microversion it evaluated, so that one
    // read both pins the revision and supplies the definition, even when unchanged. A part
    // studio's is the document's current microversion.
    const first =
      pinned || input.root.kind === "assembly"
        ? {
            path: `${ONSHAPE_API_BASE_PATH}/${element}`,
            query: onshapeDefinitionQuery(input.root.kind, configuration).toString(),
          }
        : {
            path: `${ONSHAPE_API_BASE_PATH}/documents/d/${saved.documentId}/${saved.workspaceType}/${saved.workspaceId}/currentmicroversion`,
            query: "",
          };
    if (pinned) yield* progress.step("reading");
    yield* store.checkReserve();
    // `begin` chooses the access this sync reads through, among those the project allows. Every
    // later read goes through the handle it gives, and the fetch profile is that access's.
    const operation = yield* connections.begin({
      host: saved.host,
      order: onshapeAccessOrder(saved),
      ...first,
    });
    const source = saved;
    const read = Effect.fn(function* (path: string, query = "") {
      yield* store.checkReserve();
      return yield* operation.readJson({ path, query });
    });
    const definition = !pinned && input.root.kind === "assembly" ? operation.body : undefined;
    const microversionId = pinned
      ? source.workspaceId
      : definition !== undefined
        ? (yield* decodeDefinitionMicroversion(definition).pipe(
            Effect.catchTag("SchemaError", invalidResponse),
          )).rootAssembly.documentMicroversion
        : (yield* decodeMicroversion(operation.body).pipe(
            Effect.catchTag("SchemaError", invalidResponse),
          )).microversion;
    const root: CadSnapshotRoot = {
      host: source.host,
      documentId: source.documentId,
      elementId: input.root.elementId,
      kind: input.root.kind,
      configuration,
      originalRevision: { kind: source.workspaceType, id: source.workspaceId },
      microversionId,
      tessellationProfile:
        source.workspaceType === "m"
          ? ONSHAPE_TESSELLATION_PROFILE
          : onshapeBulkTessellationProfile(operation.fetchProfile),
    };
    const context = {
      root,
      rootId: snapshotRootId(root),
      projectId: input.projectId,
      snapshotId: yield* crypto.randomUUIDv4.pipe(
        Effect.map(CadSnapshotId.make),
        Effect.mapError(
          () => new OnshapeSnapshotAcquisitionError({ reason: "identity-unavailable" }),
        ),
      ),
      createdAt: DateTime.formatIso(yield* DateTime.now),
    };
    if (!pinned) return yield* acquireBulk(context, operation, definition);
    const response = operation.body;
    let draft = yield* root.kind === "assembly"
      ? parseAssemblySnapshotDraft(context, response)
      : parsePartStudioSnapshotDraft(context, response);
    const budget = yield* Effect.try({
      try: () => createCadSceneBudget(draft.nodes),
      catch: geometryFailure,
    });
    const studioRequest = (part: CadPartStudioSource) => onshapePartStudioRequest(root, part);
    if (root.kind === "assembly") draft = yield* acquireSnapshotMetadata(draft, read, response);
    const cachedAssets = new Map(
      (yield* store.findGeometry(
        draft.parts.filter((part) => part.geometryRequired).map((part) => part.geometryKey),
      )).map((asset) => [asset.geometryKey, asset]),
    );
    const assets: CadGeometryAsset[] = [];
    const required = draft.parts.filter((part) => part.geometryRequired).length;
    for (const part of draft.parts) {
      if (!part.geometryRequired) continue;
      yield* progress.step("downloading", { done: assets.length, total: required });
      const cached = cachedAssets.get(part.geometryKey);
      if (cached !== undefined) {
        yield* Effect.try({
          try: () => {
            if (!cached.complexity) throw new Error("CAD geometry metrics unavailable");
            budget.add(cached, cached.complexity);
          },
          catch: geometryFailure,
        });
        assets.push(cached);
        continue;
      }
      const request = yield* studioRequest(part.source);
      request.query.set("angleTolerance", "0.1");
      request.query.set("chordTolerance", "0.0005");
      request.query.set("rollbackBarIndex", "-1");
      request.query.set("outputSeparateFaceNodes", "false");
      request.query.set("outputFaceAppearances", "true");
      const downloaded = yield* operation.readBinary({
        path: `${request.path}/partid/${encodeURIComponent(part.source.partId)}/gltf`,
        query: request.query.toString(),
        beforeRequest: store.checkReserve(),
        beforeChunk: (receivedBytes) => store.checkReserve(receivedBytes),
      });
      const normalized = yield* normalizeCadGeometry(downloaded.bytes);
      const bytes = yield* Effect.try({
        try: () => applyOnshapeOpacity(normalized, part.metadata?.appearance),
        catch: geometryFailure,
      });
      const complexity = yield* Effect.try({
        try: () => measureCadGeometry(bytes),
        catch: geometryFailure,
      });
      const asset = {
        geometryKey: part.geometryKey,
        ...(yield* store.putAsset(bytes)),
        complexity,
      };
      yield* Effect.try({
        try: () => budget.add(asset, complexity),
        catch: geometryFailure,
      });
      assets.push(asset);
    }
    yield* progress.step("saving");
    const manifest = yield* completeSnapshotManifest(draft, assets);
    yield* store.publish(manifest);
    return manifest;
  });
  return OnshapeSnapshotAcquisition.of({
    baselines: syncState.baselines,
    acquire: (input) =>
      Effect.gen(function* () {
        const metrics: OnshapeApiMetrics = { requests: 0 };
        const start = yield* Clock.currentTimeMillis;
        return yield* store
          .withAcquisition(
            run(input).pipe(
              Effect.tap((manifest) =>
                Option.isSome(config)
                  ? prepareCadSnapshotTransfer(manifest, store, config.value.stateDir)
                  : Effect.void,
              ),
            ),
          )
          .pipe(
            Effect.provideService(OnshapeRequestMetrics, metrics),
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                yield* Effect.logInfo("Onshape CAD sync finished", {
                  projectId: input.projectId,
                  apiRequests: metrics.requests,
                  quotaCountedRequests: metrics.quotaCountedRequests ?? 0,
                  quotaObservations: metrics.quotaObservations ?? [],
                  elapsedMs: (yield* Clock.currentTimeMillis) - start,
                  result: Exit.isSuccess(exit) ? "complete" : "failed",
                });
              }),
            ),
          );
      }),
  });
});
export const layer = Layer.effect(OnshapeSnapshotAcquisition, make).pipe(
  Layer.provide(OnshapeSyncState.layer),
);
