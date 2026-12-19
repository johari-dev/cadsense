import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import {
  OnshapeWorkspaceId,
  type CadSnapshotDraft,
  type CadGeometryAsset,
  type CadSnapshotContext,
  type CadSnapshotManifest,
  ONSHAPE_API_BASE_PATH,
} from "@cadsense/contracts";
import {
  CadSceneBudgetError,
  createCadSceneBudget,
  measureCadGeometry,
} from "@cadsense/shared/cadSceneBudget";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CadGeometryError, normalizeCadGeometry } from "../cad/CadGeometry.ts";
import { applyOnshapeOpacity } from "./OnshapeGeometryAppearance.ts";
import { batchOnshapeGeometry } from "./OnshapeGeometryBatching.ts";
import { CadSnapshotStore } from "../cad/CadSnapshotStore.ts";
import { CadProgressReporter } from "../cad/CadOperationProgress.ts";
import type {
  OnshapeFetchProfile,
  OnshapeJsonMethod,
  OnshapeOperation,
  OnshapeOperationRead,
} from "./OnshapeAccess.ts";
import { readOnshapeExportGeometry } from "./OnshapeExportGeometry.ts";
import { readOnshapeThreeMf } from "./OnshapeThreeMf.ts";
import {
  completeSnapshotManifest,
  snapshotPartStudioKey,
  snapshotShapeKeys,
  parseAssemblySnapshotDraft,
  parsePartStudioSnapshotDraft,
} from "./OnshapeSnapshotManifest.ts";
import {
  acquireSnapshotMetadata,
  onshapeDefinitionQuery,
  onshapeRevisionRead,
} from "./OnshapeSnapshotMetadata.ts";
import { OnshapeSyncState } from "./OnshapeSyncState.ts";

/**
 * How part geometry is read from Part Studios, which differs by the operation's fetch profile:
 * whether the access it runs on spends a metered allowance (`OnshapeAccess.fetchProfile`).
 *
 * Metered, as with an API key: one 3MF export supplies most parts for four calls, and only parts
 * the archive cannot identify are read from their studios. The export is the slow step. Measured
 * November 2026, Onshape took 25 seconds to export a 153-part assembly and 65 for a 467-part one.
 *
 * Unmetered: every studio is read directly and the export is skipped. That costs one call per
 * studio batch, 85 and 114 calls for those two assemblies, and opened them in 15 to 23 seconds
 * and 20 to 38 seconds, against 43 and 144 with the export.
 * Direct reads use coarser tolerances than the metered fallback so the scene is no heavier than an
 * export: at these values each part has 0.9 to 1.2 times the triangles of its 3MF export.
 *
 * `concurrency` is the number of studio batches in flight. Each is one request that mostly waits
 * on Onshape's tessellation. It also bounds memory to that many responses. Metered reads stay one
 * at a time, which keeps an API key under Onshape's rate limit.
 */
const sourceGeometry = (profile: OnshapeFetchProfile) =>
  profile === "metered"
    ? { skipExport: false, concurrency: 1, angleTolerance: "0.1", chordTolerance: "0.0005" }
    : { skipExport: true, concurrency: 16, angleTolerance: "0.2", chordTolerance: "0.001" };
/** Names the tessellation in every geometry key, so assets of the two profiles never mix. */
export const onshapeBulkTessellationProfile = (profile: OnshapeFetchProfile) =>
  profile === "metered"
    ? "onshape-3mf-coarse-meters-z-up-opacity-composite-source-v5"
    : "onshape-source-angle-0.2-chord-1mm-meters-z-up-opacity-v1";
export const ONSHAPE_TRANSLATION_MAX_POLLS = 24;
const Id = Schema.String.check(Schema.isPattern(/^[a-f0-9]{24}$/));
const Translation = Schema.Struct({
  id: Id,
  requestState: Schema.Literals(["ACTIVE", "DONE", "FAILED", "CANCELLED"]),
  resultExternalDataIds: Schema.optionalKey(Schema.NullOr(Schema.Array(Id))),
  resultDocumentId: Schema.optionalKey(Schema.NullOr(Id)),
});
const decodeTranslation = Schema.decodeUnknownEffect(Translation);
const decodePin = Schema.decodeUnknownEffect(Schema.Struct({ microversion: OnshapeWorkspaceId }));

export class OnshapeExportError extends Schema.TaggedErrorClass<OnshapeExportError>()(
  "OnshapeExportError",
  {
    reason: Schema.Literals([
      "invalid-response",
      "translation-failed",
      "translation-pending",
      "revision-changed",
    ]),
  },
) {}
const invalid = () => new OnshapeExportError({ reason: "invalid-response" });
const isGeometryError = Schema.is(CadGeometryError);
const geometryFailure = (error: unknown) =>
  isGeometryError(error)
    ? error
    : new CadGeometryError({
        reason: error instanceof CadSceneBudgetError ? error.reason : "invalid-geometry",
      });

const decodeElements = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({ id: Schema.String, elementType: Schema.String, microversionId: Id }),
  ).check(Schema.isMaxLength(10_000)),
);
const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
/**
 * A revision for each Part Studio that changes whenever its parts can change. A studio's own
 * element microversion already changes with its features, part properties, Feature Studio
 * code, and studios it derives from; nothing else changes it, including assembly edits
 * (measured November 2026). Element kinds not measured, such as Variable Studios and imported
 * files, count toward every studio.
 */
const studioRevisions = (response: unknown) =>
  Option.map(decodeElements(response), (elements) => {
    const measured = new Set(["PARTSTUDIO", "FEATURESTUDIO", "ASSEMBLY", "BILLOFMATERIALS"]);
    const shared = sha256(
      elements
        .filter((element) => !measured.has(element.elementType))
        .map((element) => `${element.id}:${element.microversionId}`)
        .sort()
        .join(","),
    );
    return Object.fromEntries(
      elements
        .filter((element) => element.elementType === "PARTSTUDIO")
        .map((element) => [element.id, sha256(`${element.microversionId}:${shared}`)]),
    );
  });
type DraftPart = CadSnapshotDraft["parts"][number];
type PartMetadata = NonNullable<DraftPart["metadata"]>;
const partsByKey = (draft: CadSnapshotDraft): ReadonlyMap<string, DraftPart> =>
  new Map(draft.parts.map((part) => [part.geometryKey, part]));
/** A part evaluated at the root document's workspace, whose geometry key changes with every edit. */
const isWorkspacePart = (part: DraftPart, documentId: string) =>
  part.source.documentId === documentId && part.source.documentVersion === null;
const sourcePartKey = (part: DraftPart) =>
  JSON.stringify([
    part.source.elementId,
    part.source.fullConfiguration || part.source.configuration || "default",
    part.source.partId,
  ]);
/**
 * Geometry and metadata of the previous snapshot's parts whose sources did not change,
 * under this draft's geometry keys. Versioned parts keep their keys. Workspace parts match
 * by studio, configuration, and part ID when their studio revision is unchanged.
 */
const carryForward = (
  previous: CadSnapshotManifest,
  draft: CadSnapshotDraft,
  current: Readonly<Record<string, string>>,
  earlier: Readonly<Record<string, string>>,
) => {
  const assets = new Map(previous.assets.map((asset) => [asset.geometryKey, asset]));
  const byKey = new Map<string, { asset: CadGeometryAsset; metadata: PartMetadata }>();
  const bySource = new Map<string, { asset: CadGeometryAsset; metadata: PartMetadata }>();
  for (const part of previous.parts) {
    const asset = assets.get(part.geometryKey);
    if (!asset?.complexity || !part.metadata) continue;
    const entry = { asset, metadata: part.metadata };
    if (isWorkspacePart(part, previous.root.documentId)) bySource.set(sourcePartKey(part), entry);
    else byKey.set(part.geometryKey, entry);
  }
  const carried = new Map<string, { asset: CadGeometryAsset; metadata: PartMetadata }>();
  for (const part of draft.parts) {
    if (!part.geometryRequired) continue;
    const studio = part.source.elementId;
    const entry = !isWorkspacePart(part, draft.root.documentId)
      ? byKey.get(part.geometryKey)
      : current[studio] !== undefined && current[studio] === earlier[studio]
        ? bySource.get(sourcePartKey(part))
        : undefined;
    if (entry)
      carried.set(part.geometryKey, {
        asset: { ...entry.asset, geometryKey: part.geometryKey },
        metadata: entry.metadata,
      });
  }
  return carried;
};
/** Opacity and composite handling are baked into an asset, so both must match to reuse it. */
const sameLook = (a: DraftPart["metadata"] | undefined, b: DraftPart["metadata"] | undefined) =>
  a?.bodyType === b?.bodyType && NodeUtil.isDeepStrictEqual(a?.appearance, b?.appearance);
const MAX_BATCH_PARTS = 64;
const MAX_BATCH_QUERY = 6000;
const sourceQuery = (profile: OnshapeFetchProfile, draft: CadSnapshotDraft, part: DraftPart) => {
  const { angleTolerance, chordTolerance } = sourceGeometry(profile);
  const query = new URLSearchParams({
    configuration: part.source.fullConfiguration || part.source.configuration || "default",
    angleTolerance,
    chordTolerance,
    rollbackBarIndex: "-1",
    outputSeparateFaceNodes: "false",
    outputFaceAppearances: "true",
  });
  if (part.source.documentId !== draft.root.documentId)
    query.set("linkDocumentId", draft.root.documentId);
  return query;
};
/**
 * Source-geometry requests for parts: one per Part Studio, split to bound URL size and
 * response memory. Each batch is one request unless the response omits a part.
 */
export const sourceGeometryBatches = (
  profile: OnshapeFetchProfile,
  draft: CadSnapshotDraft,
  parts: readonly DraftPart[],
) => {
  const studios = new Map<string, DraftPart[]>();
  for (const part of parts) {
    const key = snapshotPartStudioKey(part.source);
    studios.set(key, [...(studios.get(key) ?? []), part]);
  }
  const batches: DraftPart[][] = [];
  for (const members of studios.values()) {
    let batch: DraftPart[] = [];
    let length = sourceQuery(profile, draft, members[0]!).toString().length;
    const base = length;
    for (const part of members) {
      const added = encodeURIComponent(part.source.partId).length + 8;
      if (
        batch.length === MAX_BATCH_PARTS ||
        (batch.length > 0 && length + added > MAX_BATCH_QUERY)
      ) {
        batches.push(batch);
        batch = [];
        length = base;
      }
      batch.push(part);
      length += added;
    }
    batches.push(batch);
  }
  return batches;
};

/** One export job per root, with bounded polling and durable resume on the next explicit sync. */
export const makeBulkAcquisition = Effect.gen(function* () {
  const state = yield* OnshapeSyncState;
  const store = yield* CadSnapshotStore;
  /** Geometry for one batch of parts from one Part Studio, pinned to each part's revision. */
  const fetchSourceGeometry = Effect.fn(function* (
    operation: OnshapeOperation,
    draft: CadSnapshotDraft,
    batch: readonly DraftPart[],
  ) {
    const first = batch[0]!.source;
    const linked = first.documentId !== draft.root.documentId;
    // Never publish an incomplete scene: a linked part must be pinned to a version.
    if (linked && !first.documentVersion)
      return yield* new OnshapeExportError({ reason: "invalid-response" });
    const revision = `${linked ? "v" : "m"}/${linked ? first.documentVersion : first.documentMicroversion}`;
    const geometry = new Map<string, Uint8Array>();
    if (batch.length > 1) {
      const query = sourceQuery(operation.fetchProfile, draft, batch[0]!);
      for (const part of batch) query.append("partId", part.source.partId);
      const response = yield* operation
        .readBinary({
          path: `${ONSHAPE_API_BASE_PATH}/partstudios/d/${first.documentId}/${revision}/e/${first.elementId}/gltf`,
          query: query.toString(),
          beforeRequest: store.checkReserve(),
          beforeChunk: (bytes) => store.checkReserve(bytes),
        })
        .pipe(
          Effect.catchTag("OnshapeResponseError", (error) =>
            error.reason === "too-large" || error.reason === "timeout"
              ? Effect.void
              : Effect.fail(error),
          ),
        );
      if (response) {
        const bytes = yield* normalizeCadGeometry(response.bytes);
        // Synchronous studio exports identify source part IDs, not assembly paths.
        const studio = yield* Effect.try({
          try: () =>
            readOnshapeExportGeometry(
              { ...draft, root: { ...draft.root, kind: "part-studio" }, parts: [...batch] },
              bytes,
              true,
            ),
          catch: geometryFailure,
        });
        for (const part of batch)
          if (studio.has(part.geometryKey))
            geometry.set(
              part.geometryKey,
              yield* Effect.try({
                try: () => studio.extract(part.geometryKey),
                catch: geometryFailure,
              }),
            );
      }
    }
    // A failed or partial batch falls back only for its unresolved parts.
    for (const part of batch) {
      if (geometry.has(part.geometryKey)) continue;
      const response = yield* operation.readBinary({
        path: `${ONSHAPE_API_BASE_PATH}/parts/d/${part.source.documentId}/${revision}/e/${part.source.elementId}/partid/${encodeURIComponent(part.source.partId)}/gltf`,
        query: sourceQuery(operation.fetchProfile, draft, part).toString(),
        beforeRequest: store.checkReserve(),
        beforeChunk: (bytes) => store.checkReserve(bytes),
      });
      geometry.set(part.geometryKey, yield* normalizeCadGeometry(response.bytes));
    }
    return geometry;
  });
  /** Stores one part's geometry as a two-sided asset with its authored opacity. */
  const storeAsset = Effect.fn(function* (part: DraftPart, extracted: Uint8Array) {
    const batched = yield* Effect.try({
      try: () =>
        applyOnshapeOpacity(
          batchOnshapeGeometry(extracted, { doubleSided: true }),
          part.metadata?.appearance,
        ),
      catch: geometryFailure,
    });
    const bytes = yield* normalizeCadGeometry(batched);
    const complexity = yield* Effect.try({
      try: () => measureCadGeometry(bytes),
      catch: geometryFailure,
    });
    return { ...(yield* store.putAsset(bytes)), geometryKey: part.geometryKey, complexity };
  });
  /**
   * Fetches and stores the source geometry of `batches`, several at a time. `onAsset` receives
   * each stored part in no fixed order. `beforeBatch` runs as each batch starts, for progress.
   *
   * `described` gives the parts as stored, with the metadata their look comes from, by geometry
   * key: `draft`'s own parts unless given. A batch waits for it only once its geometry is in, so
   * the download can start while the metadata still loads.
   */
  const fetchAndStore = <E, R>(
    operation: OnshapeOperation,
    draft: CadSnapshotDraft,
    batches: readonly (readonly DraftPart[])[],
    beforeBatch: Effect.Effect<void>,
    onAsset: (asset: Effect.Success<ReturnType<typeof storeAsset>>) => Effect.Effect<void, E, R>,
    described: Effect.Effect<ReadonlyMap<string, DraftPart>> = Effect.succeed(partsByKey(draft)),
  ) =>
    Effect.forEach(
      batches,
      (batch) =>
        Effect.gen(function* () {
          yield* beforeBatch;
          const geometry = yield* fetchSourceGeometry(operation, draft, batch);
          const parts = yield* described;
          for (const part of batch)
            yield* onAsset(
              yield* storeAsset(
                parts.get(part.geometryKey) ?? part,
                geometry.get(part.geometryKey)!,
              ),
            );
        }),
      { concurrency: sourceGeometry(operation.fetchProfile).concurrency, discard: true },
    );
  /**
   * `operation` is the sync, on the access `OnshapeConnections.begin` chose for it. `definition`
   * is the root assembly definition the caller already read at this revision.
   */
  return Effect.fn("OnshapeBulkAcquisition.acquire")(function* (
    context: CadSnapshotContext,
    operation: OnshapeOperation,
    definition?: unknown,
  ) {
    const { root } = context;
    const progress = yield* CadProgressReporter;
    // One checkpoint for each fetch profile of a root. A project's syncs change access from one
    // to the next (`OnshapeConnections.begin`), and the profiles tessellate differently, so the
    // geometry of one is no baseline for the other. With one checkpoint for both, a browser sync of an
    // edit would replace the key's: the key's next sync would have nothing to carry forward, and
    // an export the key had not finished would be submitted again, all on metered calls.
    //
    // A route's checkpoint names a snapshot only while the store still has it, which retention
    // decides (`pruneCadSnapshots`). Retention keeps the snapshot each complete checkpoint names
    // (`OnshapeSyncState.baselines`) beside a root's current and rollback ones, so a route finds
    // its own snapshot after any number of syncs on the other route. Without that, two syncs on
    // the other route that both changed the root pruned it, and the route's next sync of an edit
    // downloaded the whole model again: 28 calls in 10 seconds on a real model, measured December
    // 2026, where its baseline needs 2. A route whose snapshot is gone anyway syncs in full.
    //
    // A model that did not change gets no second snapshot when the route changes: the sync keeps
    // the one the other route made of this revision (`elsewhere`, below).
    //
    // Each checkpoint keeps the name earlier versions gave it when they kept one per route: the
    // key's (metered) has no suffix, and the browser's (unmetered) is named after its route.
    const profile = operation.fetchProfile;
    const checkpointKey = (of: OnshapeFetchProfile) =>
      NodeCrypto.createHash("sha256")
        .update(context.projectId)
        .update("\0")
        .update(context.rootId)
        .update(of === "metered" ? "" : "\0browser-session")
        .digest("hex");
    const cacheKey = checkpointKey(profile);
    // What the other route last made of this root. When that is this revision, this sync keeps
    // it (see below). A checkpoint that cannot be read is no reason to fail this route's sync.
    const elsewhere = yield* state
      .withEntry(checkpointKey(profile === "metered" ? "unmetered" : "metered"), (entry) =>
        entry.read(),
      )
      .pipe(Effect.orElseSucceed(() => null));
    const revisionKey = NodeCrypto.createHash("sha256")
      .update(cacheKey)
      .update(root.microversionId)
      .update(root.tessellationProfile)
      .digest("hex");
    const read = Effect.fn(function* (request: OnshapeOperationRead & OnshapeJsonMethod) {
      yield* store.checkReserve();
      return yield* operation.readJson(request);
    });
    const pin = () =>
      read(
        onshapeRevisionRead({
          documentId: root.documentId,
          workspaceType: root.originalRevision.kind,
          workspaceId: root.originalRevision.id,
        }),
      ).pipe(
        Effect.flatMap(decodePin),
        Effect.mapError((error) => (error._tag === "SchemaError" ? invalid() : error)),
      );
    return yield* state.withEntry(cacheKey, (entry) =>
      Effect.gen(function* () {
        let checkpoint = yield* entry.read();
        let initialStatus: typeof Translation.Type | undefined;
        // The last snapshot of this root published on this route. A changed revision may reuse
        // its geometry and metadata, so it stays on disk until a newer checkpoint replaces it.
        const last = checkpoint?.phase === "complete" ? checkpoint : null;
        // Studio revisions at this revision, recorded with every later checkpoint.
        let studios = checkpoint?.revisionKey === revisionKey ? checkpoint.studios : undefined;
        // Stored assets that stand in for unchanged sources, keyed by this draft's geometry keys.
        let reusable = new Map<string, CadGeometryAsset>();
        if (checkpoint?.revisionKey !== revisionKey) {
          if (checkpoint !== null && checkpoint.phase !== "complete") yield* entry.clear();
          checkpoint = null;
        }
        if (checkpoint?.phase === "complete") {
          const previous = yield* store.load(checkpoint.snapshotId).pipe(Effect.option);
          if (
            previous._tag === "Some" &&
            previous.value.projectId === context.projectId &&
            previous.value.rootId === context.rootId &&
            previous.value.root.microversionId === root.microversionId &&
            previous.value.root.tessellationProfile === root.tessellationProfile
          )
            return previous.value;
          yield* entry.clear();
          checkpoint = null;
        }
        // The other route already made a snapshot of this revision: the model did not change
        // since, so the root keeps that snapshot, for the one read that told the revision. A
        // second snapshot in this route's tessellation would be the same model again under
        // other geometry keys, at the cost of every read of a first sync.
        if (elsewhere?.phase === "complete") {
          const same = yield* store.load(elsewhere.snapshotId).pipe(Effect.option);
          if (
            same._tag === "Some" &&
            same.value.projectId === context.projectId &&
            same.value.rootId === context.rootId &&
            same.value.root.microversionId === root.microversionId
          )
            return same.value;
        }
        // A failed export keeps the last published snapshot as this root's reuse baseline.
        const abandonExport = () => (last === null ? entry.clear() : entry.write(last));
        // What says a part is the same shape in another snapshot, of either route. A part of the
        // root's own workspace is also known by its studio's revision, when that was read.
        const shapeKeysOf = (part: DraftPart) =>
          snapshotShapeKeys(
            part.source,
            isWorkspacePart(part, root.documentId) ? studios?.[part.source.elementId] : undefined,
          );
        const complete = Effect.fn(function* (draft: CadSnapshotDraft, assets: CadGeometryAsset[]) {
          yield* progress.step("saving");
          const partOrder = new Map(draft.parts.map((part, index) => [part.geometryKey, index]));
          assets.sort((a, b) => partOrder.get(a.geometryKey)! - partOrder.get(b.geometryKey)!);
          const manifest: CadSnapshotManifest = yield* completeSnapshotManifest(
            {
              ...draft,
              parts: draft.parts.map((part) => ({ ...part, shapeKeys: shapeKeysOf(part) })),
            },
            assets,
          );
          yield* store.publish(manifest);
          yield* entry.write({
            phase: "complete",
            revisionKey,
            snapshotId: manifest.snapshotId,
            ...(studios === undefined ? {} : { studios }),
          });
          return manifest;
        });
        if (checkpoint === null) {
          yield* progress.step("reading");
          const response =
            definition ??
            (yield* read({
              path: `${ONSHAPE_API_BASE_PATH}/${root.kind === "assembly" ? "assemblies" : "parts"}/d/${root.documentId}/m/${root.microversionId}/e/${root.elementId}`,
              query: onshapeDefinitionQuery(root.kind, root.configuration).toString(),
            }));
          let draft = yield* root.kind === "assembly"
            ? parseAssemblySnapshotDraft(context, response)
            : parsePartStudioSnapshotDraft(context, response);
          const budget = yield* Effect.try({
            try: () => createCadSceneBudget(draft.nodes),
            catch: geometryFailure,
          });
          const required = draft.parts.filter((part) => part.geometryRequired);
          // Linked parts keep their geometry keys across workspace edits and projects.
          reusable = new Map(
            (yield* store.findGeometry(required.map((part) => part.geometryKey)))
              .filter((asset) => asset.complexity !== undefined)
              .map((asset) => [asset.geometryKey, asset]),
          );
          let carried = new Map<string, { asset: CadGeometryAsset; metadata: PartMetadata }>();
          // Parts stored while the BOM loaded, by geometry key.
          const fetched = new Map<string, CadGeometryAsset>();
          if (root.kind === "assembly") {
            // Workspace keys change with every edit, so unchanged studios are found by their
            // revisions instead. Read them when a workspace part needs geometry, or to keep this
            // root's baseline when another root already stored every part at this revision.
            // Without them, the next sync of an edit fetches every studio again. A metered sync
            // reads them for that only when its last snapshot had them, which keeps a key's first
            // sync at the calls it made before; an unmetered one always does, for one quick read.
            const workspace = required.filter((part) => isWorkspacePart(part, root.documentId));
            if (
              workspace.some((part) => !reusable.has(part.geometryKey)) ||
              (workspace.length > 0 && (last?.studios !== undefined || profile === "unmetered"))
            )
              studios = Option.getOrUndefined(
                studioRevisions(
                  yield* read({
                    path: `${ONSHAPE_API_BASE_PATH}/documents/d/${root.documentId}/m/${root.microversionId}/elements`,
                    query: "withThumbnails=false",
                  }).pipe(Effect.catchTag("OnshapeResponseError", () => Effect.succeed(null))),
                ),
              );
            const previous =
              last === null
                ? Option.none()
                : yield* store.load(last.snapshotId).pipe(Effect.option);
            if (
              Option.isSome(previous) &&
              previous.value.projectId === context.projectId &&
              previous.value.rootId === context.rootId &&
              previous.value.root.tessellationProfile === root.tessellationProfile
            )
              carried = carryForward(previous.value, draft, studios ?? {}, last?.studios ?? {});
            // Metadata lives with each part's source: a studio revision changes with part
            // properties too, and linked versions never change. So a part whose source is as a
            // stored snapshot has it keeps that snapshot's look: the last one's, or for a part
            // that was not in it, such as one unsuppressed again, any snapshot's that has its
            // shape key (`findShapes`, which reads the store's manifests, only for such parts).
            // Its geometry comes too when that snapshot is in this tessellation. A shape key
            // names the studio at its revision, so a studio that moved finds nothing.
            // Read the BOM only when some part's source is in no stored snapshot.
            const looks = new Map<string, PartMetadata>();
            const absent = required.filter((part) => !carried.has(part.geometryKey));
            if (absent.length > 0) {
              const stored = yield* store.findShapes(
                absent.flatMap(shapeKeysOf),
                root.tessellationProfile,
              );
              for (const part of absent) {
                const shapes = shapeKeysOf(part).flatMap((key) => stored.get(key) ?? []);
                const found = shapes.find((shape) => shape.asset) ?? shapes[0];
                if (found?.asset)
                  carried.set(part.geometryKey, {
                    asset: { ...found.asset, geometryKey: part.geometryKey },
                    metadata: found.metadata,
                  });
                else if (found) looks.set(part.geometryKey, found.metadata);
              }
            }
            for (const [key, { metadata }] of carried) looks.set(key, metadata);
            if (required.length > 0 && required.every((part) => looks.has(part.geometryKey)))
              draft = {
                ...draft,
                parts: draft.parts.map((part) => {
                  const metadata = looks.get(part.geometryKey);
                  return metadata ? { ...part, metadata } : part;
                }),
              };
            else {
              const metadata = acquireSnapshotMetadata(
                draft,
                (path, query = "") => read({ path, query }),
                response,
              );
              // The definition names every part, and the BOM adds only how each looks. A profile
              // that never exports fetches what is neither stored nor carried while the BOM
              // loads, which took 6.4 of a 19.7 second first import of a real model (measured
              // December 2026), and stores each part once its look is known.
              const early = sourceGeometry(profile).skipExport
                ? required.filter(
                    (part) => !reusable.has(part.geometryKey) && !carried.has(part.geometryKey),
                  )
                : [];
              if (early.length === 0) draft = yield* metadata;
              else {
                const described = yield* Deferred.make<ReadonlyMap<string, DraftPart>>();
                [draft] = yield* Effect.all(
                  [
                    metadata.pipe(
                      Effect.tap((withMetadata) =>
                        Deferred.succeed(described, partsByKey(withMetadata)),
                      ),
                    ),
                    fetchAndStore(
                      operation,
                      draft,
                      sourceGeometryBatches(profile, draft, early),
                      Effect.suspend(() =>
                        progress.step("downloading", {
                          done: required.length - early.length + fetched.size,
                          total: required.length,
                        }),
                      ),
                      (asset) => Effect.sync(() => fetched.set(asset.geometryKey, asset)),
                      Deferred.await(described),
                    ),
                  ],
                  { concurrency: 2 },
                );
              }
            }
            const parts = partsByKey(draft);
            for (const [key, { asset, metadata }] of carried)
              if (!reusable.has(key) && sameLook(metadata, parts.get(key)?.metadata))
                reusable.set(key, asset);
          }
          for (const [key, asset] of fetched) reusable.set(key, asset);
          const missing = draft.parts.filter(
            (part) => part.geometryRequired && !reusable.has(part.geometryKey),
          );
          const batches = sourceGeometryBatches(profile, draft, missing);
          // An export costs a submission, a status poll, the download, and for a workspace a
          // revision check, plus fallbacks. Fetch missing sources directly when that costs no
          // more, and always when calls are unmetered, because the export is the slow step.
          if (
            sourceGeometry(profile).skipExport ||
            batches.length <= (root.originalRevision.kind === "w" ? 4 : 3)
          ) {
            const assets: CadGeometryAsset[] = [];
            for (const part of draft.parts) {
              const asset = reusable.get(part.geometryKey);
              if (!part.geometryRequired || !asset) continue;
              yield* Effect.try({
                try: () => budget.add(asset, asset.complexity!),
                catch: geometryFailure,
              });
              assets.push(asset);
            }
            yield* fetchAndStore(
              operation,
              draft,
              batches,
              Effect.suspend(() =>
                progress.step("downloading", { done: assets.length, total: required.length }),
              ),
              (asset) =>
                Effect.try({
                  try: () => {
                    budget.add(asset, asset.complexity);
                    assets.push(asset);
                  },
                  catch: geometryFailure,
                }),
            );
            return yield* complete(draft, assets);
          }
          yield* progress.step("exporting");
          const translation = yield* read({
            method: "POST",
            query: "",
            path: `${ONSHAPE_API_BASE_PATH}/${root.kind === "assembly" ? "assemblies" : "partstudios"}/d/${root.documentId}/${root.originalRevision.kind}/${root.originalRevision.id}/e/${root.elementId}/translations`,
            body: {
              storeInDocument: false,
              notifyUser: false,
              grouping: true,
              formatName: "3MF",
              resolution: "coarse",
              unit: "METER",
              allowFaultyParts: true,
              configuration: root.configuration,
              correlationId: revisionKey,
            },
          }).pipe(
            Effect.flatMap(decodeTranslation),
            Effect.mapError((error) => (error._tag === "SchemaError" ? invalid() : error)),
            Effect.tap((translation) =>
              entry.write({
                phase: "exporting",
                revisionKey,
                draft,
                translationId: translation.id,
                ...(studios === undefined ? {} : { studios }),
              }),
            ),
            // Finish the bounded submission and save its job ID even if the caller cancels.
            Effect.uninterruptible,
          );
          checkpoint = {
            phase: "exporting",
            revisionKey,
            draft,
            translationId: translation.id,
            ...(studios === undefined ? {} : { studios }),
          };
          initialStatus = translation;
        }
        if (checkpoint.phase === "exporting") {
          // A resumed export reports here; a new one already did before submitting it.
          yield* progress.step("exporting");
          let exported: { readonly externalId: string; readonly documentId: string } | null = null;
          let status = initialStatus;
          for (let attempt = 0; attempt < ONSHAPE_TRANSLATION_MAX_POLLS; attempt++) {
            if (status === undefined || status.requestState === "ACTIVE") {
              // Check a resumed job immediately; give a new translation time to finish before polling.
              if (status !== undefined || attempt > 0)
                yield* Effect.sleep(`${Math.min(20 * 2 ** attempt, 30)} seconds`);
              status = yield* read({
                path: `${ONSHAPE_API_BASE_PATH}/translations/${checkpoint.translationId}`,
                query: "",
              }).pipe(
                Effect.flatMap(decodeTranslation),
                Effect.mapError((error) => (error._tag === "SchemaError" ? invalid() : error)),
              );
            }
            if (status.id !== checkpoint.translationId) return yield* invalid();
            if (status.requestState === "FAILED" || status.requestState === "CANCELLED") {
              yield* abandonExport();
              return yield* new OnshapeExportError({ reason: "translation-failed" });
            }
            if (status.requestState === "DONE") {
              if (
                status.resultExternalDataIds?.length !== 1 ||
                (status.resultDocumentId && status.resultDocumentId !== root.documentId)
              )
                return yield* invalid();
              exported = {
                externalId: status.resultExternalDataIds[0]!,
                documentId: root.documentId,
              };
              break;
            }
          }
          if (exported === null)
            return yield* new OnshapeExportError({ reason: "translation-pending" });
          // Async export only accepts w/v. A workspace must still match the immutable definition.
          // Workspace BOM and definition reads cannot replace this: a workspace BOM reports no
          // microversion, and a definition costs the same single request.
          if (
            root.originalRevision.kind === "w" &&
            (yield* pin()).microversion !== root.microversionId
          ) {
            yield* abandonExport();
            return yield* new OnshapeExportError({ reason: "revision-changed" });
          }
          yield* progress.step("downloading", { done: 0 });
          // Report each further MiB, not each chunk.
          let reportedBytes = 0;
          const downloaded = yield* operation.readBinary({
            bulkExport: true,
            path: `${ONSHAPE_API_BASE_PATH}/documents/d/${exported.documentId}/externaldata/${exported.externalId}`,
            query: "",
            beforeRequest: store.checkReserve(),
            beforeChunk: (bytes) =>
              store.checkReserve(bytes).pipe(
                Effect.andThen(
                  bytes - reportedBytes < 1024 ** 2
                    ? Effect.void
                    : Effect.suspend(() => {
                        reportedBytes = bytes;
                        return progress.step("downloading", { done: bytes });
                      }),
                ),
              ),
          });
          checkpoint = yield* entry.saveDownload(
            checkpoint.draft,
            revisionKey,
            downloaded.bytes,
            studios,
          );
        }
        const bytes = yield* entry.readDownload(checkpoint);
        const geometry = yield* Effect.try({
          // Keep uniquely identified archive geometry. Only ambiguous, omitted, merged, or
          // composite sources need the pinned Part Studio fallback below.
          try: () => readOnshapeThreeMf(checkpoint.draft, bytes, undefined, true),
          catch: geometryFailure,
        });
        // 3MF exports paint composite faces that inherit a constituent body color with a
        // fixed near-white, so composites always use source part geometry instead.
        const fromArchive = (part: DraftPart) =>
          geometry.has(part.geometryKey) && part.metadata?.bodyType !== "composite";
        const draft = checkpoint.draft;
        const budget = yield* Effect.try({
          try: () => createCadSceneBudget(draft.nodes),
          catch: geometryFailure,
        });
        // Geometry keys pin the source revision, so a stored asset is the same geometry.
        // A resumed export has no pre-export reuse, so it looks stored assets up again.
        const cached = new Map([
          ...(yield* store.findGeometry(
            draft.parts
              .filter((part) => part.geometryRequired && !fromArchive(part))
              .map((part) => part.geometryKey),
          ))
            .filter((asset) => asset.complexity !== undefined)
            .map((asset) => [asset.geometryKey, asset] as const),
          ...reusable,
        ]);
        const required = draft.parts.filter((part) => part.geometryRequired).length;
        const assets: CadGeometryAsset[] = [];
        const add = (asset: CadGeometryAsset) =>
          Effect.try({
            try: () => {
              budget.add(asset, asset.complexity!);
              assets.push(asset);
            },
            catch: geometryFailure,
          });
        const missing: DraftPart[] = [];
        for (const part of draft.parts) {
          if (!part.geometryRequired) continue;
          yield* progress.step("building", { done: assets.length, total: required });
          if (fromArchive(part)) {
            const extracted = yield* Effect.try({
              try: () => geometry.extract(part.geometryKey),
              catch: geometryFailure,
            });
            yield* add(yield* storeAsset(part, extracted));
            continue;
          }
          const reused = cached.get(part.geometryKey);
          if (reused) yield* add(reused);
          else missing.push(part);
        }
        // Bulk exports can omit bodies. Fetch only absent source geometry, a few batches in
        // memory at a time, pinned to its inspected revision; never publish an incomplete scene.
        yield* fetchAndStore(
          operation,
          draft,
          sourceGeometryBatches(profile, draft, missing),
          Effect.suspend(() => progress.step("building", { done: assets.length, total: required })),
          add,
        );
        return yield* complete(draft, assets);
      }),
    );
  });
});
