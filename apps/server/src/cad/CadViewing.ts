import { measureCad } from "./CadMeasure.ts";
import { CadDriveCatalog } from "./CadDriveCatalog.ts";
import { readCadDriveOptions } from "./CadDriveOptions.ts";
import { findCadParts } from "./CadFindParts.ts";
import { CadComments, type CadCommentDelivery } from "./CadComments.ts";
import {
  hasCadSource,
  CAD_PART_DRAWING_ACTIVITY,
  CAD_PLATE_DXF_ACTIVITY,
  CadPartDrawingInput,
  type CadPartDrawingCard,
  CadViewError,
  CadViewState,
  CadUpdateViewInput,
  CadCaptureInput,
  CadAgentContextId,
  CadDiffInput,
  CadRenderError,
  CAD_FEATURESCRIPT_PREVIEWED_ACTIVITY,
  CAD_BRIEF_PROPOSAL_MAX_LINES,
  CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY,
  CAD_BRIEF_PROPOSED_ACTIVITY,
  CadBriefProposalId,
  CadBriefProposeInput,
  type CadBriefProposalResolveInput,
  type CadBriefProposalResolveResult,
  CommandId,
  EventId,
  type CadFeatureScriptPreviewCard,
  type CadDiffResult,
  type CadDiffSnapshot,
  type CadRetainedSnapshot,
  type CadViewerSession,
  type CadChecksResult,
  type CadContextResult,
  type CadHierarchyResult,
  type CadMeasureResult,
  type CadDriveOptionsResult,
  type CadFindPartsResult,
  type CadSnapshotManifest,
  type OrchestrationCommand,
  type ThreadId,
  type TurnId,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { CadSnapshotStore } from "./CadSnapshotStore.ts";
import { LocalCadImport } from "../localCad/LocalCadImport.ts";
import { CadCaptureArtifacts, type CadCaptureDelivery } from "./CadCaptureArtifacts.ts";
import {
  findCadSession,
  readCadBriefActivities,
  readCadSession,
  readCadUserView,
} from "./CadSessionPersistence.ts";
import {
  cadRevisionConflict,
  decodeCadToolInput,
  defaultCadRoot,
  initialCadView,
  rebaseCadView,
  updateCadView,
  indexCadSnapshot,
} from "./CadViewState.ts";
import { partFrame, type Vec3 } from "@cadsense/shared/cadPartFrame";
import { readCadHierarchy } from "./CadHierarchy.ts";
import {
  glbExtents,
  partName,
  resolveDrawingSheets,
  shopRoute,
  type ShopRoute,
} from "@cadsense/shared/cadDrawing";
import { readCadDesignBrief, resolveCadDesignBriefPath } from "./CadDesignBrief.ts";
import {
  applyBriefProposal,
  briefChangeConflict,
  briefLinesOf,
  briefProposalsOf,
  checkBriefProposal,
  mergeBriefProposals,
} from "./CadBriefProposal.ts";
import {
  loadCadBounds,
  loadCadMeshes,
  readCadChecks,
  readCadTriangleMesh,
  type CadBounds,
  type CadCheckRuns,
} from "./CadChecks.ts";
import {
  cadDiffSnapshot,
  chooseCadDiffBase,
  diffCadManifests,
  pageCadDiff,
  retainedCadCandidates,
  type CadDiff,
} from "./CadDiff.ts";
import { readThreadCadComments } from "./CadCommentPersistence.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeCadToolActivity, type CadToolActivityState } from "./CadToolActivity.ts";
import {
  FeatureScriptPreviews,
  type FeatureScriptPreviewDelivery,
} from "../featurescript/FeatureScriptPreviews.ts";

const unavailable = () => new CadViewError({ reason: "capability-unavailable" });
const conflict = () => new CadViewError({ reason: "revision-conflict" });
const decodeView = Schema.decodeUnknownEffect(CadViewState);
export interface CadAgentTools {
  readonly comments?: (
    name: string,
    input: unknown,
  ) => Effect.Effect<CadCommentDelivery, CadViewError>;
  readonly context: () => Effect.Effect<typeof CadContextResult.Type, CadViewError>;
  readonly hierarchy: (input: unknown) => Effect.Effect<CadHierarchyResult, CadViewError>;
  readonly checks: (input: unknown) => Effect.Effect<CadChecksResult, CadViewError>;
  readonly diff: (input: unknown) => Effect.Effect<CadDiffResult, CadViewError>;
  readonly measure: (input: unknown) => Effect.Effect<CadMeasureResult, CadViewError>;
  readonly findParts: (input: unknown) => Effect.Effect<CadFindPartsResult, CadViewError>;
  readonly driveOptions: (input: unknown) => Effect.Effect<CadDriveOptionsResult, CadViewError>;
  readonly updateView: (input: unknown) => Effect.Effect<CadViewState, CadViewError>;
  readonly capture: (input: unknown) => Effect.Effect<CadCaptureDelivery, CadViewError>;
  /** Posts a part drawing card to the chat; the web draws the sheets. */
  readonly partDrawing: (input: unknown) => Effect.Effect<unknown, CadViewError>;
  /** Posts a plate export card to the chat; the web reads the plates and writes their DXFs. */
  readonly plateDxf: (input: unknown) => Effect.Effect<unknown, CadViewError>;
  readonly featureScriptPreview: (
    input: unknown,
  ) => Effect.Effect<FeatureScriptPreviewDelivery, CadViewError>;
  /** Posts a design brief proposal card for the student to save or dismiss. */
  readonly briefPropose: (input: unknown) => Effect.Effect<unknown, CadViewError>;
}
export interface CadViewingShape {
  readonly watchActivity: (threadId: ThreadId) => Stream.Stream<CadToolActivityState>;
  /** childKey is issued by the trusted app adapter, never a model-authored argument. */
  readonly resolveContext: (
    threadId: ThreadId,
    childKey?: string,
  ) => Effect.Effect<CadAgentContextId, CadViewError>;
  /** Enclose the trusted native run/child lifetime, not individual tool calls. No CAD is loaded until a tool runs. */
  readonly withActivation: <A, E, R>(
    contextId: CadAgentContextId,
    use: (tools: CadAgentTools) => Effect.Effect<A, E, R>,
    turnId?: TurnId,
  ) => Effect.Effect<A, E | CadViewError, R>;
  readonly saveUserView: (
    threadId: ThreadId,
    expectedRevision: number | null,
    view: unknown,
  ) => Effect.Effect<CadViewState, CadViewError>;
  readonly getUserView: (threadId: ThreadId) => Effect.Effect<CadViewState | null, CadViewError>;
  /**
   * Saves or dismisses a brief proposal. The first decision stands: a repeat returns it and writes
   * nothing, so a double click or a save racing a dismiss changes the brief at most once.
   */
  readonly resolveBriefProposal: (
    input: CadBriefProposalResolveInput,
  ) => Effect.Effect<CadBriefProposalResolveResult, CadViewError>;
}
export class CadViewing extends Context.Service<CadViewing, CadViewingShape>()(
  "@cadsense/server/cad/CadViewing",
) {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  const query = yield* ProjectionSnapshotQuery;
  const store = yield* CadSnapshotStore;
  const localImport = yield* LocalCadImport;
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const artifacts = yield* Effect.serviceOption(CadCaptureArtifacts);
  const driveCatalog = yield* Effect.serviceOption(CadDriveCatalog);
  const commentService = yield* Effect.serviceOption(CadComments);
  const featureScriptPreviews = yield* Effect.serviceOption(FeatureScriptPreviews);
  const active = new Set<string>();
  const activity = yield* makeCadToolActivity;
  const db = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(unavailable));
  const commandId = crypto.randomUUIDv4.pipe(
    Effect.map(CommandId.make),
    Effect.mapError(unavailable),
  );
  const dispatch = (command: OrchestrationCommand) =>
    engine
      .dispatch(command)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "OrchestrationCommandInvariantError" &&
          error.detail === "CAD revision conflict."
            ? conflict()
            : unavailable(),
        ),
      );
  const projectFor = Effect.fn("CadViewing.projectFor")(function* (threadId: ThreadId) {
    const thread = yield* query.getThreadShellById(threadId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(thread)) return yield* unavailable();
    const project = yield* query
      .getProjectShellById(thread.value.projectId)
      .pipe(Effect.mapError(unavailable));
    if (
      Option.isNone(project) ||
      !hasCadSource(project.value) ||
      project.value.cad?.enabled === false ||
      project.value.cad?.operation
    )
      return yield* unavailable();
    return project.value;
  });
  const resolveContext = Effect.fn("CadViewing.resolveContext")(function* (
    threadId: ThreadId,
    childKey?: string,
  ) {
    yield* projectFor(threadId);
    const existing = yield* db(findCadSession(threadId, childKey ?? null));
    if (existing) return existing.contextId;
    const contextId = yield* crypto.randomUUIDv4.pipe(
      Effect.map(CadAgentContextId.make),
      Effect.mapError(unavailable),
    );
    yield* dispatch({
      type: "thread.cad.context.ensure",
      commandId: yield* commandId,
      threadId,
      contextId,
      childKey: childKey ?? null,
    });
    const session = yield* db(findCadSession(threadId, childKey ?? null));
    if (!session) return yield* unavailable();
    return session.contextId;
  });
  const invalid = (details: string) => new CadViewError({ reason: "invalid-operation", details });
  const withBriefFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const threadDetail = Effect.fn("CadViewing.threadDetail")(function* (threadId: ThreadId) {
    const thread = yield* query.getThreadDetailById(threadId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(thread)) return yield* unavailable();
    return thread.value;
  });
  /** One proposal or decision at a time, so checks and writes see each other's activities. */
  const briefLock = yield* Semaphore.make(1);
  const resolveBriefProposal: CadViewingShape["resolveBriefProposal"] = (input) =>
    briefLock.withPermits(1)(
      Effect.gen(function* () {
        const project = yield* projectFor(input.threadId);
        const proposals = briefProposalsOf(yield* db(readCadBriefActivities(input.threadId)));
        const card = proposals.cards.get(input.proposalId);
        if (!card) return yield* invalid("This chat has no such brief proposal.");
        const prior = proposals.outcomes.get(input.proposalId);
        if (prior)
          return {
            outcome: prior,
            path: card.path,
            contents: null,
            applied: proposals.applied.get(input.proposalId) ?? null,
          };
        let contents: string | null = null;
        let applied: number | null = null;
        let briefPath = card.path;
        if (input.decision === "save") {
          const target = yield* withBriefFs(resolveCadDesignBriefPath(project.workspaceRoot)).pipe(
            Effect.mapError(unavailable),
          );
          if (!target)
            return yield* invalid("The brief path in cadsense.json leaves the workspace.");
          briefPath = target.relativePath;
          const current = yield* fileSystem.readFileString(target.absolutePath).pipe(
            Effect.map((text): string | null => text),
            Effect.catchIf(
              (cause) => cause.reason._tag === "NotFound",
              () => Effect.succeed(null),
            ),
            Effect.mapError(unavailable),
          );
          // Applying is idempotent, so a save whose decision fails to record below can be retried.
          ({ contents, applied } = applyBriefProposal(current, card));
          yield* fileSystem
            .makeDirectory(path.dirname(target.absolutePath), { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(target.absolutePath, contents)))
            .pipe(Effect.mapError(unavailable));
        }
        const outcome = input.decision === "save" ? ("saved" as const) : ("dismissed" as const);
        const id = yield* commandId;
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        yield* dispatch({
          type: "thread.activity.append",
          commandId: id,
          threadId: input.threadId,
          activity: {
            id: EventId.make(`cad-brief-resolved-${id}`),
            tone: "info",
            kind: CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY,
            summary:
              outcome === "saved" ? "Saved design brief changes" : "Dismissed design brief changes",
            payload: {
              proposalId: input.proposalId,
              outcome,
              ...(applied === null ? {} : { applied }),
            },
            // Filed under the proposal's turn, so a client that loads that turn's page gets the
            // card and its decision together.
            turnId: proposals.turnIds.get(input.proposalId) ?? null,
            createdAt,
          },
          createdAt,
        });
        return { outcome, path: briefPath, contents, applied };
      }),
    );
  const getUserView = (threadId: ThreadId) =>
    db(readCadUserView(threadId)).pipe(Effect.map((row) => row?.view ?? null));
  const saveUserView = Effect.fn("CadViewing.saveUserView")(function* (
    threadId: ThreadId,
    expectedRevision: number | null,
    input: unknown,
  ) {
    const view = yield* decodeView(input).pipe(
      Effect.mapError(() => new CadViewError({ reason: "invalid-operation" })),
    );
    yield* projectFor(threadId);
    yield* store
      .withPinned(view.snapshotId, (snapshot) =>
        Effect.gen(function* () {
          if (snapshot.rootId !== view.rootId) return yield* unavailable();
          const ids = indexCadSnapshot(snapshot).nodes;
          if (
            [
              ...Object.keys(view.visibility),
              ...view.isolatedOccurrenceIds,
              ...(view.highlightedOccurrenceIds ?? []),
              ...(view.ghost?.occurrenceIds ?? []),
              ...(view.camera.fit ?? []),
            ].some((id) => !ids.has(id))
          )
            return yield* new CadViewError({ reason: "invalid-operation" });
          yield* dispatch({
            type: "thread.cad.user-view.set",
            commandId: yield* commandId,
            threadId,
            expectedRevision,
            view,
          });
        }),
      )
      .pipe(Effect.mapError((error) => (error._tag === "CadViewError" ? error : unavailable())));
    return view;
  });
  const withActivation: CadViewingShape["withActivation"] = (contextId, use, turnId) =>
    Effect.scoped(
      Effect.gen(function* () {
        const activationScope = yield* Scope.Scope;
        yield* Effect.acquireRelease(
          Effect.gen(function* () {
            if (active.has(contextId)) return yield* unavailable();
            active.add(contextId);
          }),
          () =>
            Effect.sync(() => {
              active.delete(contextId);
            }),
        );
        const session = yield* db(readCadSession(contextId));
        if (!session) return yield* unavailable();
        const fifo = yield* Semaphore.make(1);
        let currentSession: CadViewerSession = session;
        let open = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            open = false;
          }),
        );
        type Binding = {
          snapshot: CadSnapshotManifest;
          scope: Scope.Closeable;
          readAsset: (sha256: string) => Effect.Effect<Uint8Array, CadRenderError>;
        };
        let binding: Binding | null = null;
        const bind = Effect.fn("CadViewing.bind")(function* (snapshotId: string) {
          if (binding?.snapshot.snapshotId === snapshotId) return binding;
          const scope = yield* Scope.make();
          yield* Scope.addFinalizer(activationScope, Scope.close(scope, Exit.void));
          const ready = yield* Deferred.make<Omit<Binding, "scope">, CadViewError>();
          yield* store
            .withPinned(snapshotId, (snapshot, readAsset) =>
              Deferred.succeed(ready, {
                snapshot,
                readAsset: (hash) =>
                  readAsset(hash).pipe(
                    Effect.mapError(() => new CadRenderError({ reason: "unavailable" })),
                  ),
              }).pipe(Effect.andThen(Effect.never)),
            )
            .pipe(
              Effect.catch(() => Deferred.fail(ready, unavailable())),
              Effect.forkIn(scope),
            );
          const result = yield* Deferred.await(ready).pipe(
            Effect.tapError(() => Scope.close(scope, Exit.void)),
          );
          return { ...result, scope };
        });
        const persist = Effect.fn("CadViewing.persist")(function* (view: CadViewState) {
          yield* dispatch({
            type: "thread.cad.view.set",
            commandId: yield* commandId,
            threadId: session.threadId,
            contextId,
            expectedRevision: currentSession.revision,
            view,
          });
          currentSession = { ...currentSession, revision: view.revision, view };
        });
        const availableRoots = Effect.fn("CadViewing.availableRoots")(function* () {
          const project = yield* projectFor(session.threadId);
          return {
            project,
            roots: project.cad?.roots.filter((root) => root.current !== null) ?? [],
          };
        });
        const initialize = Effect.fn("CadViewing.initialize")(function* () {
          if (!open) return yield* unavailable();
          if (binding && currentSession.view) return { binding, state: currentSession.view };
          const { project, roots } = yield* availableRoots();
          const saved = currentSession.view ?? (yield* getUserView(session.threadId));
          const selected = saved
            ? roots.find((root) => root.rootId === saved.rootId)
            : defaultCadRoot(project, roots);
          if (!selected?.current) return null;
          const next = yield* bind(selected.current.snapshotId).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (!next) return null;
          const revision =
            currentSession.revision === null
              ? 0
              : currentSession.view?.snapshotId !== next.snapshot.snapshotId
                ? currentSession.revision + 1
                : currentSession.revision;
          const state = saved
            ? { ...rebaseCadView(saved, next.snapshot), revision }
            : initialCadView(next.snapshot, revision);
          if (!currentSession.view || currentSession.view.snapshotId !== state.snapshotId)
            yield* persist(state);
          binding = next;
          return { binding: next, state };
        });
        const context: CadAgentTools["context"] = () =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const initialized = yield* initialize();
              const state = initialized?.state ?? null;
              const { project, roots } = yield* availableRoots();
              const designBrief = yield* readCadDesignBrief(project.workspaceRoot).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              );
              // Sync is refused while the agent runs, so it can only tell the user the file moved on.
              const localFileStatus =
                project.localCadSource && state
                  ? yield* localImport.sourceStatus(project, state.rootId)
                  : null;
              return {
                state,
                revision: state?.revision ?? currentSession.revision ?? 0,
                ...(localFileStatus ? { localFileStatus } : {}),
                designBrief: designBrief && { path: designBrief.path, bytes: designBrief.bytes },
                roots: roots.map((root) => ({
                  rootId: root.rootId,
                  kind: root.kind,
                  name:
                    project.cad?.catalog?.roots.find((item) => item.elementId === root.elementId)
                      ?.name ?? (root.kind === "assembly" ? "Assembly" : "Part Studio"),
                })),
              };
            }),
          );
        const hierarchy: CadAgentTools["hierarchy"] = (input) =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const initialized = yield* initialize();
              if (!initialized) return yield* unavailable();
              const { binding, state } = initialized;
              return yield* readCadHierarchy(indexCadSnapshot(binding.snapshot), state, input);
            }),
          );
        // Bounds are content-addressed by asset hash, so one activation reads each GLB at most once.
        // cad_checks and cad_find_parts share this cache.
        const boundsCache = new Map<string, CadBounds | null>();
        // Part mesh extents for shop routing, read the way the web panels read them so a card and
        // its panel always route a part the same way. Keyed by mesh hash.
        const extentsCache = new Map<string, Vec3 | null>();
        // A full robot's pass takes minutes, so paging and repeat calls reuse it.
        const checkRuns: CadCheckRuns = new Map();
        const checks: CadAgentTools["checks"] = (input) =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const initialized = yield* initialize();
              if (!initialized) return yield* unavailable();
              const { binding, state } = initialized;
              const readAsset = (sha256: string) =>
                binding.readAsset(sha256).pipe(Effect.mapError(unavailable));
              return yield* readCadChecks(
                binding.snapshot,
                state,
                {
                  bounds: (keys) => loadCadBounds(binding.snapshot, readAsset, boundsCache, keys),
                  // Triangles are only needed while intersecting, so they are read once per pass, not cached.
                  meshes: (keys) => loadCadMeshes(binding.snapshot, readAsset, keys),
                },
                input,
                checkRuns,
              );
            }),
          );
        // Diffs and manifest headers are cached for this activation so paging never reloads a snapshot.
        const diffs = new Map<string, CadDiff>();
        const headers = new Map<string, CadDiffSnapshot>();
        const diff: CadAgentTools["diff"] = (input) =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const requested = yield* decodeCadToolInput(CadDiffInput, input);
              const initialized = yield* initialize();
              if (!initialized) return yield* unavailable();
              const selected = initialized.binding.snapshot;
              const rootId = selected.rootId;
              const { roots } = yield* availableRoots();
              const lineage = roots.find((root) => root.rootId === rootId);
              const comments = yield* db(readThreadCadComments(session.threadId));
              const candidates = retainedCadCandidates(lineage, comments, rootId);
              for (const [snapshotId, entry] of candidates)
                if (entry.header) headers.set(snapshotId, entry.header);
              const loaded = new Map<string, CadSnapshotManifest>([
                [selected.snapshotId, selected],
              ]);
              const retainedList = () =>
                [...candidates.keys()].filter((id) => headers.has(id)).join(", ") || "none";
              const load = Effect.fn("CadViewing.diff.load")(function* (
                field: "baseSnapshotId" | "targetSnapshotId",
                snapshotId: string,
              ) {
                const cached = loaded.get(snapshotId);
                if (cached) return cached;
                const manifest = yield* store
                  .withPinned(snapshotId, (manifest) => Effect.succeed(manifest))
                  .pipe(
                    Effect.mapError(
                      () =>
                        new CadViewError({
                          reason: "invalid-operation",
                          details: `${field} is not a retained snapshot. Retained snapshots of this root: ${retainedList()}.`,
                        }),
                    ),
                  );
                if (manifest.rootId !== rootId)
                  return yield* new CadViewError({
                    reason: "invalid-operation",
                    details: `${field} belongs to a different root than the selected one.`,
                  });
                loaded.set(snapshotId, manifest);
                headers.set(snapshotId, cadDiffSnapshot(manifest));
                return manifest;
              });
              const retained: CadRetainedSnapshot[] = [];
              for (const [snapshotId, entry] of candidates) {
                const header =
                  headers.get(snapshotId) ??
                  // A comment snapshot that vanished from disk is not offered as a base.
                  (yield* load("baseSnapshotId", snapshotId).pipe(
                    Effect.map(cadDiffSnapshot),
                    Effect.orElseSucceed(() => null),
                  ));
                if (header)
                  retained.push({
                    ...header,
                    retainedBy: entry.retainedBy,
                    commentNumbers: entry.commentNumbers,
                  });
              }
              retained.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
              const targetId = requested.targetSnapshotId ?? selected.snapshotId;
              const targetHeader =
                headers.get(targetId) ?? cadDiffSnapshot(yield* load("targetSnapshotId", targetId));
              let baseId = requested.baseSnapshotId;
              let baseSelection = "Requested baseSnapshotId.";
              if (baseId === undefined) {
                const chosen = chooseCadDiffBase(retained, targetHeader);
                if (!chosen)
                  return yield* new CadViewError({
                    reason: "invalid-operation",
                    details: `No retained snapshot of this root was created before the target, so this is the first review of this model; inspect it in full. Retained snapshots: ${retained.map((snapshot) => `${snapshot.snapshotId} (${snapshot.retainedBy.join(", ")})`).join(", ") || "none"}.`,
                  });
                baseId = chosen.snapshot.snapshotId;
                baseSelection = chosen.reason;
              } else if (!retained.some((snapshot) => snapshot.snapshotId === baseId))
                baseSelection =
                  "Requested baseSnapshotId. It is not retained for this root and may disappear after the next sync.";
              if (baseId === targetId)
                return yield* new CadViewError({
                  reason: "invalid-operation",
                  details: "baseSnapshotId and targetSnapshotId are the same snapshot.",
                });
              const pair = `${baseId}:${targetId}`;
              let computed = diffs.get(pair);
              if (!computed) {
                const target = yield* load("targetSnapshotId", targetId);
                const base = yield* load("baseSnapshotId", baseId);
                computed = diffCadManifests(base, target);
                diffs.set(pair, computed);
              }
              const page = yield* pageCadDiff(computed, baseId, targetId, requested);
              return {
                rootId,
                base: headers.get(baseId)!,
                target: targetHeader,
                baseSelection,
                counts: computed.counts,
                ...page,
                retainedSnapshots: retained,
              };
            }),
          );
        const measure: CadAgentTools["measure"] = (input) =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const initialized = yield* initialize();
              if (!initialized) return yield* unavailable();
              return yield* measureCad(
                initialized.binding.snapshot,
                initialized.state,
                input,
                initialized.binding.readAsset,
              );
            }),
          );
        // Triangles feed axis fits only when the input names parts, so they are read per call.
        const driveOptions: CadAgentTools["driveOptions"] = (input) =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const initialized = yield* initialize();
              if (!initialized || Option.isNone(driveCatalog)) return yield* unavailable();
              const { binding, state } = initialized;
              const readAsset = (sha256: string) =>
                binding.readAsset(sha256).pipe(Effect.mapError(unavailable));
              return yield* readCadDriveOptions(
                binding.snapshot,
                state,
                (keys) => loadCadMeshes(binding.snapshot, readAsset, keys),
                driveCatalog.value.current,
                input,
              );
            }),
          );
        const findParts: CadAgentTools["findParts"] = (input) =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const initialized = yield* initialize();
              if (!initialized) return yield* unavailable();
              const { binding, state } = initialized;
              const readAsset = (sha256: string) =>
                binding.readAsset(sha256).pipe(Effect.mapError(unavailable));
              return yield* findCadParts(
                binding.snapshot,
                state,
                (keys) => loadCadBounds(binding.snapshot, readAsset, boundsCache, keys),
                input,
              );
            }),
          );
        // Shop drawings and plate exports share one flow: resolve the selection, route each part by
        // its mesh, keep the parts this tool handles, and post a card that opens them in the panel.
        const openShopCard = (input: unknown, mode: "drawing" | "dxf") =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const initialized = yield* initialize();
              if (!initialized) return yield* unavailable();
              const request = yield* decodeCadToolInput(CadPartDrawingInput, input);
              const { snapshot } = initialized.binding;
              if (request.snapshotId !== snapshot.snapshotId)
                return yield* cadRevisionConflict(initialized.state);
              const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
              const unknown = request.occurrenceIds.filter((id) => {
                const node = nodes.get(id);
                return !node || node.suppressed || node.kind === "unsupported";
              });
              if (unknown.length > 0)
                return yield* new CadViewError({
                  reason: "invalid-operation",
                  details: `occurrenceIds must be unsuppressed part, assembly, or Part Studio occurrences from cad_hierarchy or cad_find_parts: ${unknown.join(", ")}`,
                });
              const candidates = resolveDrawingSheets(snapshot, request.occurrenceIds);
              const isGroup = request.occurrenceIds.some((id) => nodes.get(id)?.kind !== "part");
              // Parts named one by one are kept as asked; an assembly keeps the parts this tool
              // handles: drawings for stock parts, exports for plates. Only those parts' meshes are
              // read, and their extents are cached across calls.
              const routed = yield* Effect.forEach(candidates, (candidate) =>
                Effect.gen(function* () {
                  if (candidate.named) return { candidate, route: "named" as const };
                  let extents = extentsCache.get(candidate.sha256);
                  if (extents === undefined) {
                    const bytes = yield* initialized.binding
                      .readAsset(candidate.sha256)
                      .pipe(Effect.mapError(unavailable));
                    const mesh = readCadTriangleMesh(bytes);
                    extents = mesh
                      ? partFrame(mesh.positions, mesh.indices).size
                      : glbExtents(bytes);
                    extentsCache.set(candidate.sha256, extents);
                  }
                  return { candidate, route: shopRoute(candidate.material, extents) };
                }),
              );
              const keep = (route: ShopRoute | "named") =>
                route === "named" || route === (mode === "dxf" ? "cnc" : "drawing");
              const kept = routed
                .filter((entry) => keep(entry.route))
                .map((entry) => entry.candidate);
              const qtyOf = (route: ShopRoute) =>
                routed
                  .filter((entry) => entry.route === route && !keep(entry.route))
                  .reduce((sum, entry) => sum + entry.candidate.qty, 0);
              const skipped = { cnc: qtyOf("cnc"), print: qtyOf("print") };
              const needsDrawing = qtyOf("drawing");
              if (kept.length === 0)
                return yield* new CadViewError({
                  reason: "invalid-operation",
                  details:
                    mode === "dxf"
                      ? `None of the selected parts is a plate. ${needsDrawing} part instances need shop drawings (cad_part_drawing) and ${skipped.print} are printed.`
                      : `Nothing in the selection needs a drawing: bought parts are skipped, ${skipped.cnc} plate instances are cut from sheet (cad_plate_dxf), and ${skipped.print} printed part instances go to the printer.`,
                });
              const first = nodes.get(request.occurrenceIds[0]!)!;
              const noun = `${mode === "dxf" ? "plate" : "part"}${kept.length === 1 ? "" : "s"}`;
              const title =
                request.title ??
                (request.occurrenceIds.length === 1 ? partName(first) : `${kept.length} ${noun}`);
              const card: CadPartDrawingCard = {
                snapshotId: snapshot.snapshotId,
                occurrenceIds: [...request.occurrenceIds],
                title,
                sheets: kept.map((part) => ({
                  name: part.name,
                  qty: part.qty,
                  material: part.material,
                })),
                ...(mode === "drawing" && isGroup && skipped.cnc + skipped.print > 0
                  ? { skipped }
                  : {}),
              };
              const createdAt = DateTime.formatIso(yield* DateTime.now);
              const id = yield* commandId;
              yield* dispatch({
                type: "thread.activity.append",
                commandId: id,
                threadId: session.threadId,
                activity: {
                  id: EventId.make(`cad-${mode}-${id}`),
                  tone: "info",
                  kind: mode === "dxf" ? CAD_PLATE_DXF_ACTIVITY : CAD_PART_DRAWING_ACTIVITY,
                  summary:
                    mode === "dxf"
                      ? `DXF: ${title}`
                      : kept.length === 1
                        ? `Part drawing: ${title}`
                        : `Part drawings: ${title}`,
                  payload: card,
                  turnId: turnId ?? null,
                  createdAt,
                },
                createdAt,
              });
              return mode === "dxf"
                ? {
                    opened: true,
                    title,
                    plates: card.sheets,
                    note: "The plates are open in the user's DXF panel: a preview of each plate's outline, holes, cutouts, and pockets, and a DXF download with each feature type on its own layer. Cadsense makes no toolpaths or G-code: the user picks tools, feeds, and cut order in their own CAM or laser program and checks the part there before cutting. Reply in two or three sentences: what you opened and anything to check before cutting, such as features open only on the bottom face. Do not describe the card or panel.",
                  }
                : {
                    opened: true,
                    title,
                    sheets: card.sheets,
                    notDrawn: { platesForTheRouter: skipped.cnc, printedParts: skipped.print },
                    note: "The sheets are open in the user's Part drawing panel, where they can fill in the title block and print. Dimensions come from this model; tap sizes are guessed from hole diameters and the user confirms them there. Reply in two or three sentences: what you drew and anything the shop should know, such as a material that needs a decision. Do not describe the card or panel, and do not repeat dimensions.",
                  };
            }),
          );
        const partDrawing: CadAgentTools["partDrawing"] = (input) => openShopCard(input, "drawing");
        const plateDxf: CadAgentTools["plateDxf"] = (input) => openShopCard(input, "dxf");
        const updateView: CadAgentTools["updateView"] = (input) =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              let initialized = yield* initialize();
              const { roots } = yield* availableRoots();
              // Load only roots explicitly requested by the validated batch, never every cached root.
              const update = yield* decodeCadToolInput(CadUpdateViewInput, input);
              if (
                update.expectedRevision !==
                (initialized?.state.revision ?? currentSession.revision ?? 0)
              )
                return yield* initialized ? cadRevisionConflict(initialized.state) : conflict();
              const candidates: Binding[] = [];
              const result = yield* Effect.exit(
                Effect.gen(function* () {
                  if (!initialized) {
                    const first = update.operations[0];
                    if (first?.type !== "select-root") return yield* unavailable();
                    const root = roots.find((root) => root.rootId === first.rootId);
                    if (!root?.current) return yield* unavailable();
                    const candidate = yield* bind(root.current.snapshotId);
                    candidates.push(candidate);
                    initialized = {
                      binding: candidate,
                      state: initialCadView(candidate.snapshot, currentSession.revision ?? 0),
                    };
                  }
                  const snapshots = new Map([
                    [initialized.binding.snapshot.rootId, initialized.binding.snapshot],
                  ]);
                  for (const operation of update.operations)
                    if (operation.type === "select-root" && !snapshots.has(operation.rootId)) {
                      const root = roots.find((root) => root.rootId === operation.rootId);
                      if (!root?.current) return yield* unavailable();
                      const candidate = yield* bind(root.current.snapshotId);
                      candidates.push(candidate);
                      snapshots.set(root.rootId, candidate.snapshot);
                    }
                  const state = yield* updateCadView(initialized.state, update, snapshots);
                  yield* persist(state);
                  const next =
                    candidates.find(
                      (candidate) => candidate.snapshot.snapshotId === state.snapshotId,
                    ) ?? initialized.binding;
                  if (next !== initialized.binding)
                    yield* Scope.close(initialized.binding.scope, Exit.void);
                  binding = next;
                  return state;
                }),
              );
              for (const candidate of candidates)
                if (candidate !== binding) yield* Scope.close(candidate.scope, Exit.void);
              return yield* result;
            }),
          );
        const capture: CadAgentTools["capture"] = (input) =>
          fifo.withPermits(1)(
            Effect.gen(function* () {
              const requested = yield* decodeCadToolInput(CadCaptureInput, input);
              const initialized = yield* initialize();
              if (!initialized || turnId === undefined || Option.isNone(artifacts))
                return yield* unavailable();
              if (initialized.state.revision !== requested.expectedRevision)
                return yield* cadRevisionConflict(initialized.state);
              return yield* artifacts.value.capture({
                sessionId: contextId,
                runId: turnId,
                threadId: session.threadId,
                turnId,
                manifest: initialized.binding.snapshot,
                state: initialized.state,
                readAsset: initialized.binding.readAsset,
              });
            }),
          );
        // Previews read the workspace and run locally; they don't touch the view, so skip the FIFO.
        const featureScriptPreview: CadAgentTools["featureScriptPreview"] = (input) =>
          Effect.gen(function* () {
            if (!open || Option.isNone(featureScriptPreviews)) return yield* unavailable();
            const project = yield* projectFor(session.threadId);
            const delivery = yield* featureScriptPreviews.value.preview(
              project.workspaceRoot,
              input,
              session.threadId,
            );
            if (delivery.card) yield* recordFeatureScriptPreview(delivery.card);
            const { card: _card, ...forAgent } = delivery;
            return forAgent;
          });
        const briefPropose: CadAgentTools["briefPropose"] = (input) =>
          briefLock.withPermits(1)(
            Effect.gen(function* () {
              if (!open) return yield* unavailable();
              if (session.childKey !== null)
                return yield* invalid(
                  "Only the main agent can propose brief changes. Report what the user said instead.",
                );
              const proposal = yield* decodeCadToolInput(CadBriefProposeInput, input);
              const project = yield* projectFor(session.threadId);
              const thread = yield* threadDetail(session.threadId);
              const target = yield* withBriefFs(
                resolveCadDesignBriefPath(project.workspaceRoot),
              ).pipe(Effect.mapError(unavailable));
              if (!target)
                return yield* invalid("The brief path in cadsense.json leaves the workspace.");
              const brief = yield* withBriefFs(readCadDesignBrief(project.workspaceRoot));
              const proposals = briefProposalsOf(
                yield* db(readCadBriefActivities(session.threadId)),
              );
              const problem = checkBriefProposal(proposal, {
                userMessages: thread.messages
                  .filter((message) => message.role === "user")
                  .map((message) => message.text),
                briefLines: brief ? briefLinesOf(brief.content) : [],
                dismissed: proposals.dismissed,
              });
              if (problem) return yield* invalid(problem);
              const merged = mergeBriefProposals(proposals.open, proposal);
              // The undecided card's changes are saved with the new ones, so they must not clash.
              const conflict = briefChangeConflict(merged);
              if (conflict) return yield* invalid(conflict);
              const total = merged.add.length + merged.remove.length + merged.replace.length;
              if (total > CAD_BRIEF_PROPOSAL_MAX_LINES)
                return yield* invalid(
                  `With the student's undecided card this would be ${total} changes, over ${CAD_BRIEF_PROPOSAL_MAX_LINES}. Leave the brief for now.`,
                );
              const id = yield* commandId;
              const createdAt = DateTime.formatIso(yield* DateTime.now);
              yield* dispatch({
                type: "thread.activity.append",
                commandId: id,
                threadId: session.threadId,
                activity: {
                  id: EventId.make(`cad-brief-proposed-${id}`),
                  tone: "info",
                  kind: CAD_BRIEF_PROPOSED_ACTIVITY,
                  summary: "Proposed design brief changes",
                  payload: {
                    proposalId: CadBriefProposalId.make(id),
                    path: target.relativePath,
                    ...merged,
                  },
                  turnId: turnId ?? null,
                  createdAt,
                },
                createdAt,
              });
              // The new card carries the old one's changes, so the old card steps aside. Appended
              // after the new card, so a failure here leaves both visible rather than neither.
              const superseded = proposals.open;
              if (superseded) {
                const resolvedId = yield* commandId;
                yield* dispatch({
                  type: "thread.activity.append",
                  commandId: resolvedId,
                  threadId: session.threadId,
                  activity: {
                    id: EventId.make(`cad-brief-resolved-${resolvedId}`),
                    tone: "info",
                    kind: CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY,
                    summary: "Folded design brief changes into a newer proposal",
                    payload: { proposalId: superseded.proposalId, outcome: "superseded" },
                    turnId: proposals.turnIds.get(superseded.proposalId) ?? null,
                    createdAt,
                  },
                  createdAt,
                });
              }
              return {
                proposed: true,
                note: superseded
                  ? "The student had not decided your earlier proposal, so this card carries its changes too and replaces it. Do not describe it or ask about it."
                  : "The student sees the proposal as a card under your reply and decides. Do not describe it or ask about it.",
              };
            }),
          );
        /** Shows the preview as a card in the chat. Display only, so failures never fail the tool. */
        const recordFeatureScriptPreview = (card: CadFeatureScriptPreviewCard) =>
          Effect.gen(function* () {
            const id = yield* commandId;
            const createdAt = DateTime.formatIso(yield* DateTime.now);
            const name = card.typeName ?? card.path.split("/").at(-1) ?? card.path;
            yield* dispatch({
              type: "thread.activity.append",
              commandId: id,
              threadId: session.threadId,
              activity: {
                id: EventId.make(`cad-featurescript-${id}`),
                tone: "info",
                kind: CAD_FEATURESCRIPT_PREVIEWED_ACTIVITY,
                summary: `Previewed ${name}: ${card.status}`,
                payload: card,
                turnId: turnId ?? null,
                createdAt,
              },
              createdAt,
            });
          }).pipe(
            Effect.catch(() =>
              Effect.logWarning("FeatureScript preview chat activity was not recorded", {
                threadId: session.threadId,
              }),
            ),
          );
        const commentActivation =
          turnId && Option.isSome(commentService)
            ? yield* commentService.value
                .activate(session.threadId, contextId, turnId)
                .pipe(Effect.mapError(unavailable))
            : null;
        return yield* use({
          ...(commentActivation
            ? {
                comments: (name: string, input: unknown) =>
                  activity.track(
                    session.threadId,
                    turnId,
                    commentActivation.invoke(name, input).pipe(
                      Effect.catch((cause) =>
                        Effect.succeed({
                          result: {
                            error: cause.reason,
                            ...(cause.details === undefined ? {} : { details: cause.details }),
                          },
                        }),
                      ),
                    ),
                  ),
              }
            : {}),
          context: () => activity.track(session.threadId, turnId, context()),
          hierarchy: (input) => activity.track(session.threadId, turnId, hierarchy(input)),
          checks: (input) => activity.track(session.threadId, turnId, checks(input)),
          diff: (input) => activity.track(session.threadId, turnId, diff(input)),
          measure: (input) => activity.track(session.threadId, turnId, measure(input)),
          findParts: (input) => activity.track(session.threadId, turnId, findParts(input)),
          driveOptions: (input) => activity.track(session.threadId, turnId, driveOptions(input)),
          updateView: (input) => activity.track(session.threadId, turnId, updateView(input)),
          capture: (input) => activity.track(session.threadId, turnId, capture(input)),
          partDrawing: (input) => activity.track(session.threadId, turnId, partDrawing(input)),
          plateDxf: (input) => activity.track(session.threadId, turnId, plateDxf(input)),
          featureScriptPreview: (input) =>
            activity.track(session.threadId, turnId, featureScriptPreview(input)),
          briefPropose: (input) => activity.track(session.threadId, turnId, briefPropose(input)),
        });
      }),
    );
  return CadViewing.of({
    resolveContext,
    withActivation,
    saveUserView,
    getUserView,
    resolveBriefProposal,
    watchActivity: activity.watch,
  });
});
export const layer = Layer.effect(CadViewing, make);
