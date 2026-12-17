import * as DateTime from "effect/DateTime";
// @effect-diagnostics nodeBuiltinImport:off
// Cryptographic identities are computed only at this trusted server boundary.
import * as NodeCrypto from "node:crypto";
import {
  CadRenderError,
  CadCommentError,
  CadCommentPublication,
  CadCommentPublicationKind,
  projectSource,
  CadCommentsListInput,
  type CadCommentsListResult,
  CadCommentsPublishInput,
  CadCommentLocateInput,
  CadCommentInspectInput,
  CadCommentPoint,
  CadCommentReviewInput,
  CadHash,
  CadSnapshotId,
  CadReviewLearningRemoveInput,
  CadCaptureRecord,
  CadViewState,
  CAD_COMMENTS_PUBLISHED_ACTIVITY,
  CommandId,
  EventId,
  type CadCommentsPublishedCard,
  ProjectId,
  type CadComment,
  type CadCommentsCatalog,
  cadCommentsCatalog,
  type CadCommentOutdatedReason,
  type CadCommentFix,
  type CadCommentFixRecheck,
  type CadCommentFixAttached,
  CadCommentFixOption,
  type CadCommentProposed,
  type CadCommentReceipt,
  type CadCommentTarget,
  type CadReviewLearning,
  type CadSnapshotManifest,
  type CadCommentRenderWork,
  type ThreadId,
  type TurnId,
  CAD_CAPTURE_SIZE,
} from "@cadsense/contracts";
import { workspaceImports } from "@cadsense/featurescript";
import { canonicalCadJson, cadCommentModelDescriptor } from "@cadsense/shared/cadCommentIdentity";
import { clip } from "@cadsense/shared/String";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { CadSnapshotStore } from "./CadSnapshotStore.ts";
import { CadRenderBroker } from "./CadRenderBroker.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerConfig } from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import {
  readThreadCadCommentCaptureViews,
  readThreadCadComments,
} from "./CadCommentPersistence.ts";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { pruneCadCommentEvidence } from "./CadCommentEvidence.ts";
import { cadCommentOutdatedCheck } from "./CadCommentOutdated.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import { readFeatureScriptPreviewRun } from "../featurescript/FeatureScriptPreviewRuns.ts";
import {
  FeatureScriptPreviews,
  readWorkspaceFile,
} from "../featurescript/FeatureScriptPreviews.ts";
import { localCadMicroversionId } from "../localCad/LocalCadFiles.ts";

const fail = (reason: string) => new CadCommentError({ reason });
/** A refusal the agent can act on: `details` says what to change. */
const refuse = (reason: string, details: string) => new CadCommentError({ reason, details });
/**
 * Internal input for a candidate the checks placed, not a capture pick. CadProviderTools sends it
 * for drafts with a check-proven placement; invokeCadTool never routes it, so agents cannot call it.
 */
const CadCommentPlaceInput = Schema.Struct({
  key: Schema.String,
  snapshotId: CadSnapshotId,
  placement: Schema.Struct({
    occurrenceId: CadHash,
    point: CadCommentPoint,
    normal: CadCommentPoint,
    isolate: Schema.Array(CadHash).check(Schema.isMaxLength(256)),
  }),
});
/** Stands in for a capture ID on check-placed candidates; no capture view exists for them. */
const CHECK_PLACEMENT_CAPTURE = "cad-checks";
/**
 * Why an occurrence cannot be a whole-part target, or null when it can. Smaller models often
 * target the subassembly that holds a part; naming the cause and a part inside lets them retry.
 */
const partTargetProblem = (manifest: CadSnapshotManifest, occurrenceId: string) => {
  const node = manifest.nodes.find((n) => n.id === occurrenceId);
  if (!node)
    return "No occurrence with this ID is in the inspected snapshot. Copy a part ID from cad_checks, cad_find_parts, or cad_hierarchy.";
  if (node.kind !== "part") {
    const part = manifest.nodes.find((n) => n.parentId === node.id && n.kind === "part");
    return `${node.name} is an assembly, and a part target must be one part. List its parts with cad_hierarchy {parentOccurrenceId} and target the part the comment is about${part ? `, such as ${part.name}` : ""}.`;
  }
  if (node.suppressed) return `${node.name} is suppressed in this configuration.`;
  if (
    node.sourcePartKey === null ||
    !manifest.assets.some((a) => a.geometryKey === node.sourcePartKey)
  )
    return `${node.name} has no downloaded geometry, so it cannot be a target.`;
  return null;
};
const isCommentError = Schema.is(CadCommentError);
const isRenderError = Schema.is(CadRenderError);
const isInvariantError = Schema.is(OrchestrationCommandInvariantError);
const error = (cause: unknown) =>
  isCommentError(cause)
    ? cause
    : isInvariantError(cause)
      ? fail(cause.detail)
      : isRenderError(cause)
        ? fail(`render-${cause.reason}`)
        : fail(cause instanceof Error && cause.message ? cause.message : "unavailable");
/** The statuses a preview may end with and still be a fix: its feature ran. */
const isFixStatus = Schema.is(CadCommentFixOption.fields.status);
const isPublicationKind = Schema.is(CadCommentPublicationKind);
const encodeFixOption = Schema.encodeEffect(Schema.fromJsonString(CadCommentFixOption));
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
/** A fix stores its scripts' text, so keep it to what a fix needs. */
const MAX_FIX_SOURCE_CHARACTERS = 64 * 1024;
/** One option as stored JSON, parameters and readings included; every catalog read carries it. */
const MAX_FIX_OPTION_BYTES = 256 * 1024;
/** The largest preview model a fix copies into the chat's attachments. */
const MAX_FIX_MODEL_BYTES = 50n * 1024n * 1024n;
/**
 * A comment as `cad_comments_list` gives it to agents. The fix is cut to what tells an agent one
 * exists and how it was checked; its scripts and parameters stay in the web catalog.
 */
const listedComment = (
  comment: CadComment,
): (typeof CadCommentsListResult.Type)["comments"][number] => ({
  ...comment,
  fix: comment.fix && {
    question: comment.fix.question,
    options: comment.fix.options.map(({ runId, title, status, checks }) => ({
      runId,
      title,
      status,
      checks: checks.map(({ label, before, after, passed }) => ({ label, before, after, passed })),
    })),
  },
});
/** A chat's retained evidence: `<inspectionId>.png` and `.json` for each published inspection. */
export const cadCommentEvidenceDirectory = (path: Path.Path, stateDir: string, threadId: string) =>
  path.join(stateDir, "cad", "comment-evidence", digest(threadId));
const uuid = () => NodeCrypto.randomUUID();
// Include recovery guidance in responses: resumed providers can retain older descriptions.
const inputGuidance = (schema: Schema.Top) =>
  schema === CadCommentPublication
    ? 'New item: {kind:"new",publicationKey,inspectedSnapshotId,title,body,severity,category,targets:[{kind:"point",label,candidateId,inspectionId,confirmationReason}]}. severity is blocker|concern|question|nit; category is interference|access|assembly|wiring|structure|manufacturing|other. Use snapshotId from the inspected capture. Precise targets require locate then visual verification of inspect. Whole-part fallback target: {kind:"part",label,occurrenceId,preciseLocationLimitation}, inside targets. Reuse item: {kind:"reuse",publicationKey,inspectedSnapshotId,reuseCommentId}. Resolution proposal: {kind:"propose-resolve",publicationKey,inspectedSnapshotId,commentId,explanation}. Suggested fix: {kind:"propose-fix",publicationKey,inspectedSnapshotId,commentId,options:[{runId,title,tradeoff?,recommended?}],question?}, runId from a cad_featurescript_preview whose checks all passed and at least one did not pass before the fix; with several options, question, a tradeoff on every option, and recommended:true on exactly one are required.'
    : schema === CadCommentLocateInput
      ? `Input: {captureId,picks:[{pickKey,intendedOccurrenceId,x,y}]}. Use x/y in original ${CAD_CAPTURE_SIZE.width} by ${CAD_CAPTURE_SIZE.height} image pixels, not pixelX/pixelY.`
      : "";
const decode = <S extends Schema.Top>(schema: S, input: unknown) =>
  Schema.decodeUnknownEffect(schema)(input, { errors: "all" }).pipe(
    Effect.mapError(
      (cause) =>
        new CadCommentError({
          reason: "invalid-input",
          details: [clip(cause.message, 6000), inputGuidance(schema)].filter(Boolean).join("\n"),
        }),
    ),
  );
export interface CadCommentDelivery {
  readonly result: unknown;
  readonly png?: Uint8Array;
}
export interface CadCommentActivation {
  readonly invoke: (
    name: string,
    input: unknown,
  ) => Effect.Effect<CadCommentDelivery, CadCommentError>;
}
export class CadComments extends Context.Service<
  CadComments,
  {
    readonly activate: (
      threadId: ThreadId,
      contextId: string,
      turnId: TurnId,
    ) => Effect.Effect<CadCommentActivation, CadCommentError, Scope.Scope>;
    readonly watch: (threadId: ThreadId) => Stream.Stream<CadCommentsCatalog, CadCommentError>;
    readonly review: (
      input: typeof CadCommentReviewInput.Type,
    ) => Effect.Effect<CadComment, CadCommentError>;
    readonly learnings: (
      projectId: ProjectId,
    ) => Stream.Stream<readonly CadReviewLearning[], CadCommentError>;
    readonly removeLearning: (
      input: typeof CadReviewLearningRemoveInput.Type,
    ) => Effect.Effect<void, CadCommentError>;
  }
>()("@cadsense/server/cad/CadComments") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient,
    query = yield* ProjectionSnapshotQuery,
    engine = yield* OrchestrationEngineService;
  const store = yield* CadSnapshotStore,
    broker = yield* CadRenderBroker,
    fs = yield* FileSystem.FileSystem,
    path = yield* Path.Path,
    config = yield* ServerConfig,
    analytics = yield* AnalyticsService;
  const activeEvidence = new Set<string>();
  const evidenceRoot = path.join(config.stateDir, "cad", "comment-evidence");
  yield* forkParked(
    pruneCadCommentEvidence(evidenceRoot, activeEvidence).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("CAD comment evidence recovery remains pending", cause),
      ),
    ),
  );
  const removeDeletedEvidence = Effect.gen(function* () {
    const model = yield* query.getCommandReadModel();
    for (const thread of model.threads)
      if (
        thread.deletedAt !== null ||
        model.projects.some((p) => p.id === thread.projectId && p.deletedAt !== null)
      )
        yield* fs.remove(cadCommentEvidenceDirectory(path, config.stateDir, thread.id), {
          recursive: true,
          force: true,
        });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("CAD comment evidence cleanup remains pending", cause),
    ),
  );
  const events = yield* engine.subscribeDomainEvents;
  yield* forkParked(
    Stream.fromSubscription(events).pipe(
      Stream.filter((e) => e.type === "thread.deleted" || e.type === "project.deleted"),
      Stream.runForEach(() => removeDeletedEvidence),
    ),
  );
  // Current snapshot last compared per project root, so unrelated CAD state changes cost nothing.
  const compared = new Map<string, string>();
  // Measures a fix's checks on a newer revision; without it, fixes are never rechecked.
  const previews = yield* Effect.serviceOption(FeatureScriptPreviews);
  /** Whether any option of `fix` can be measured again: it ran on a workspace file, with checks. */
  const measurable = (fix: CadCommentFix | null) =>
    fix?.options.some((option) => option.base !== null && option.measures.length > 0) ?? false;
  /**
   * Annotates open comments on each root whose current snapshot changed since the last pass, or
   * only the given comments when they were just published against an older snapshot. A comment
   * whose geometry changed and that has a fix gets the fix's checks read on the current revision
   * (`rechecks`), again on each newer snapshot, so the student sees whether the fix landed.
   */
  const reconcileOutdated = Effect.fn("CadComments.reconcileOutdated")(
    function* (projectId: ProjectId, only?: ReadonlySet<string>) {
      const model = yield* query.getCommandReadModel();
      const project = model.projects.find((p) => p.id === projectId && p.deletedAt === null);
      if (!project?.cad) return;
      // Only a local STEP project's revision is a file the server can read and measure.
      const local = projectSource(project).kind === "local-cad";
      const threads = new Set(
        model.threads
          .filter((t) => t.projectId === projectId && t.deletedAt === null)
          .map((t) => t.id),
      );
      const manifests = new Map<string, CadSnapshotManifest | null>();
      const load = Effect.fn("CadComments.loadManifest")(function* (snapshotId: string) {
        const cached = manifests.get(snapshotId);
        if (cached !== undefined) return cached;
        const loaded = yield* store
          .withPinned(snapshotId, (m) => Effect.succeed(m))
          .pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("CAD comment snapshot unavailable for outdated check", {
                snapshotId,
                cause,
              }),
            ),
            Effect.option,
          );
        manifests.set(snapshotId, Option.getOrNull(loaded));
        return Option.getOrNull(loaded);
      });
      // Each fix base read once per pass, with the revision a local project imports it as.
      const bases = new Map<string, { bytes: Uint8Array; revision: string } | null>();
      const readBase = Effect.fn("CadComments.readFixBase")(function* (relative: string) {
        const cached = bases.get(relative);
        if (cached !== undefined) return cached;
        const file = yield* readWorkspaceFile(
          { fs, path },
          project.workspaceRoot,
          "base",
          relative,
        ).pipe(Effect.option);
        const read = Option.isSome(file)
          ? { bytes: file.value.bytes, revision: localCadMicroversionId(file.value.bytes) }
          : null;
        bases.set(relative, read);
        return read;
      });
      /**
       * Each option of `fix` with its checks read on `revision`, from the workspace file it ran on
       * when that file is the revision (a local STEP project, after the student re-exported it).
       * An option that can't be measured has no recheck; nothing here fails the annotation.
       */
      const recheck = Effect.fn("CadComments.recheckFix")(function* (
        fix: CadCommentFix,
        revision: string,
      ) {
        const rechecks: CadCommentFixRecheck[] = [];
        if (Option.isNone(previews) || !local) return rechecks;
        for (const option of fix.options) {
          const scope = option.steps.at(-1);
          if (!option.base || option.measures.length === 0 || !scope) continue;
          const base = yield* readBase(option.base.path);
          if (base?.revision !== revision) continue;
          const checks = yield* previews.value
            .measure({ base: base.bytes, checks: option.measures, scope })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("CAD comment fix was not rechecked", {
                  runId: option.runId,
                  cause,
                }),
              ),
              Effect.option,
            );
          if (Option.isSome(checks)) rechecks.push({ runId: option.runId, checks: checks.value });
        }
        return rechecks;
      });
      for (const root of project.cad.roots) {
        const head = root.current;
        const key = `${projectId}:${root.rootId}`;
        if (!head || (!only && compared.get(key) === head.snapshotId)) continue;
        const current = head.snapshotId;
        const to = yield* load(current);
        if (!to) continue;
        const entries = new Map<
          ThreadId,
          {
            commentId: string;
            reason: CadCommentOutdatedReason | null;
            rechecks: readonly CadCommentFixRecheck[];
          }[]
        >();
        // One cad_diff per (comment snapshot, current snapshot) pair, shared by its comments.
        const checks = new Map<string, ReturnType<typeof cadCommentOutdatedCheck>>();
        for (const comment of model.cadComments ?? []) {
          if (
            comment.state !== "open" ||
            comment.rootId !== root.rootId ||
            !threads.has(comment.threadId) ||
            (only && !only.has(comment.id))
          )
            continue;
          let reason: CadCommentOutdatedReason | null = null;
          if (comment.snapshotId !== current) {
            let check = checks.get(comment.snapshotId);
            if (!check) {
              const from = yield* load(comment.snapshotId);
              if (!from) continue;
              check = cadCommentOutdatedCheck(from, to);
              checks.set(comment.snapshotId, check);
            }
            reason = check(comment);
          }
          // Still changed, on a newer snapshot: a fix may have landed there, so read it again.
          const remeasure =
            reason === "geometry-changed" &&
            comment.outdated?.snapshotId !== current &&
            local &&
            measurable(comment.fix);
          if (reason === (comment.outdated?.reason ?? null) && !remeasure) continue;
          const rechecks =
            reason === "geometry-changed" && comment.fix
              ? yield* recheck(comment.fix, head.microversionId)
              : [];
          entries.set(comment.threadId, [
            ...(entries.get(comment.threadId) ?? []),
            { commentId: comment.id, reason, rechecks },
          ]);
        }
        for (const [threadId, list] of entries)
          yield* engine
            .dispatch({
              type: "thread.cad.comments.outdate",
              commandId: CommandId.make(uuid()),
              threadId,
              snapshotId: current,
              entries: list,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("CAD comment outdated annotation was not recorded", {
                  threadId,
                  cause,
                }),
              ),
            );
        if (!only) compared.set(key, current);
      }
    },
    Effect.catch((cause) => Effect.logWarning("CAD comment outdated check remains pending", cause)),
  );
  const snapshotChanges = yield* engine.subscribeDomainEvents;
  yield* forkParked(
    Effect.gen(function* () {
      const model = yield* query.getCommandReadModel();
      for (const project of model.projects) yield* reconcileOutdated(project.id);
    }).pipe(
      Effect.andThen(
        Stream.fromSubscription(snapshotChanges).pipe(
          Stream.runForEach((e) =>
            e.type === "project.cad-state-set"
              ? reconcileOutdated(e.payload.projectId)
              : e.type === "thread.cad-comments-committed" && e.payload.comments.length
                ? Effect.gen(function* () {
                    const model = yield* query.getCommandReadModel();
                    const thread = model.threads.find((t) => t.id === e.payload.threadId);
                    if (thread)
                      yield* reconcileOutdated(
                        thread.projectId,
                        new Set(e.payload.comments.map((c) => c.id)),
                      );
                  })
                : Effect.void,
          ),
        ),
      ),
    ),
  );
  const owner = Effect.fn("CadComments.owner")(function* (threadId: ThreadId) {
    const rows =
      yield* sql`SELECT project_id FROM projection_threads WHERE thread_id=${threadId} AND deleted_at IS NULL`;
    if (!rows[0]) return yield* fail("comment-unavailable");
    const projectId = yield* decode(ProjectId, rows[0].project_id);
    const project = yield* query.getProjectShellById(projectId);
    if (Option.isNone(project)) return yield* fail("comment-unavailable");
    return project.value;
  });
  const read = Effect.fn("CadComments.read")(function* (threadId: ThreadId) {
    yield* owner(threadId);
    return yield* readThreadCadComments(threadId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  });
  // Captures are durable, so a catalog read replays the view behind every point target.
  const catalog = Effect.fn("CadComments.catalog")(function* (threadId: ThreadId) {
    const comments = yield* read(threadId);
    const views = yield* readThreadCadCommentCaptureViews(threadId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    return cadCommentsCatalog(comments, views);
  });
  const watch = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const events = yield* engine.subscribeDomainEvents;
        return Stream.concat(
          Stream.fromEffect(catalog(threadId)),
          Stream.fromSubscription(events).pipe(
            Stream.filter(
              (e) =>
                e.type === "project.deleted" ||
                (e.aggregateId === threadId &&
                  (e.type === "thread.cad-comments-committed" ||
                    e.type === "thread.cad-comment-reviewed" ||
                    e.type === "thread.cad-comments-outdated" ||
                    e.type === "thread.deleted")),
            ),
            Stream.mapEffect(() => catalog(threadId)),
          ),
        );
      }),
    ).pipe(Stream.mapError(error));
  const review = Effect.fn("CadComments.review")(function* (
    rawInput: typeof CadCommentReviewInput.Type,
  ) {
    // A whitespace-only reason is no reason: it neither persists nor becomes a learning.
    const { reason: rawReason, ...rest } = rawInput;
    const reason = rawReason?.trim();
    const input = { ...rest, ...(reason ? { reason } : {}) };
    yield* owner(input.threadId);
    const model = yield* query.getCommandReadModel();
    const hash = digest(
      canonicalCadJson({
        commentId: input.commentId,
        expectedVersion: input.expectedVersion,
        state: input.state,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      }),
    );
    const prior = model.cadCommentReviews?.find((r) => r.commandId === input.commandId);
    if (prior && (prior.threadId !== input.threadId || prior.payloadHash !== hash))
      return yield* fail("idempotency-conflict");
    if (!prior)
      yield* engine
        .dispatch({ ...input, type: "thread.cad.comment.review", payloadHash: hash })
        .pipe(
          Effect.tap(() =>
            input.state === "resolved"
              ? analytics.count("cad_comments_resolved")
              : input.state === "dismissed"
                ? analytics.count("cad_comments_dismissed")
                : Effect.void,
          ),
          Effect.catch((cause) =>
            Effect.gen(function* () {
              const currentComment = (yield* read(input.threadId)).find(
                (c) => c.id === input.commentId,
              );
              const failure = error(cause);
              return yield* new CadCommentError({
                ...failure,
                ...(currentComment ? { currentComment } : {}),
              });
            }),
          ),
        );
    const result = (yield* read(input.threadId)).find((c) => c.id === input.commentId);
    if (!result) return yield* fail("comment-unavailable");
    return prior ? { ...result, state: prior.state, version: prior.version } : result;
  }, Effect.mapError(error));
  const readLearnings = Effect.fn("CadComments.readLearnings")(function* (projectId: ProjectId) {
    if (Option.isNone(yield* query.getProjectShellById(projectId)))
      return yield* fail("project-unavailable");
    return yield* query.getCadReviewLearnings(projectId);
  });
  const learnings = (projectId: ProjectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const events = yield* engine.subscribeDomainEvents;
        return Stream.concat(
          Stream.fromEffect(readLearnings(projectId)),
          Stream.fromSubscription(events).pipe(
            Stream.filter(
              (e) =>
                e.aggregateId === projectId &&
                (e.type === "project.cad-review-learning-added" ||
                  e.type === "project.cad-review-learning-removed" ||
                  e.type === "project.deleted"),
            ),
            Stream.mapEffect(() => readLearnings(projectId)),
          ),
        );
      }),
    ).pipe(Stream.mapError(error));
  const removeLearning = Effect.fn("CadComments.removeLearning")(function* (
    input: typeof CadReviewLearningRemoveInput.Type,
  ) {
    yield* readLearnings(input.projectId);
    yield* engine.dispatch({ ...input, type: "project.cad.review-learning.remove" });
  }, Effect.mapError(error));

  const activate = Effect.fn("CadComments.activate")(function* (
    threadId: ThreadId,
    contextId: string,
    turnId: TurnId,
  ) {
    yield* owner(threadId);
    const scope = yield* Scope.Scope;
    const creationSequence = Effect.gen(function* () {
      const rows =
        yield* sql`SELECT MAX(sequence) AS sequence FROM orchestration_events WHERE stream_id=${threadId} AND event_type='thread.created'`;
      return rows[0]?.sequence;
    });
    const incarnation = yield* creationSequence;
    const checkOwner = Effect.gen(function* () {
      yield* owner(threadId);
      if ((yield* creationSequence) !== incarnation) return yield* fail("comment-unavailable");
    });
    const deleted = yield* Deferred.make<never, CadCommentError>();
    const lifecycle = yield* engine.subscribeDomainEvents;
    yield* Stream.fromSubscription(lifecycle).pipe(
      Stream.filter(
        (e) =>
          (e.aggregateId === threadId &&
            (e.type === "thread.deleted" || e.type === "thread.created")) ||
          e.type === "project.deleted",
      ),
      Stream.runForEach(() =>
        checkOwner.pipe(Effect.catch(() => Deferred.fail(deleted, fail("comment-unavailable")))),
      ),
      Effect.forkIn(scope),
    );
    type Binding = {
      manifest: CadSnapshotManifest;
      readAsset: (hash: string) => Effect.Effect<Uint8Array, CadCommentError>;
    };
    const bindings = new Map<string, Binding>();
    type Candidate = {
      id: string;
      captureId: string;
      state: CadViewState;
      binding: Binding;
      occurrenceId: string;
      point: readonly [number, number, number];
      normal: readonly [number, number, number] | null;
      inspectionIds: Set<string>;
    };
    const candidates = new Map<string, Candidate>();
    const evidenceDirectory = cadCommentEvidenceDirectory(path, config.stateDir, threadId);
    const evidenceIds = new Set<string>();
    const cleanupEvidence = Effect.gen(function* () {
      const model = yield* query.getCommandReadModel();
      const live = model.threads.some(
        (t) =>
          t.id === threadId &&
          t.deletedAt === null &&
          model.projects.some((p) => p.id === t.projectId && p.deletedAt === null),
      );
      const retained = new Set(
        (model.cadComments ?? [])
          .filter((c) => live && c.threadId === threadId)
          .flatMap((c) => c.targets.flatMap((t) => (t.kind === "point" ? [t.inspectionId] : []))),
      );
      for (const id of evidenceIds)
        if (!retained.has(id))
          for (const extension of ["png", "json"])
            yield* fs.remove(path.join(evidenceDirectory, `${id}.${extension}`), { force: true });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not clean unpublished CAD comment evidence", cause),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          for (const id of evidenceIds) activeEvidence.delete(id);
        }),
      ),
    );
    yield* Effect.addFinalizer(() => cleanupEvidence);
    let active = true;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = false;
        candidates.clear();
        bindings.clear();
      }),
    );
    const bind = Effect.fn("CadComments.bind")(function* (snapshotId: string) {
      const existing = bindings.get(snapshotId);
      if (existing) return existing;
      const project = yield* owner(threadId);
      const session =
        yield* sql`SELECT view_json FROM projection_cad_sessions WHERE context_id=${contextId} AND thread_id=${threadId}`;
      const saved = session[0]?.view_json;
      const view = saved ? yield* decode(Schema.fromJsonString(CadViewState), saved) : null;
      const ownCaptures =
        yield* sql`SELECT capture_id FROM projection_cad_captures WHERE thread_id=${threadId} AND json_extract(record_json,'$.capture.snapshotId')=${snapshotId} LIMIT 1`;
      if (
        view?.snapshotId !== snapshotId &&
        !ownCaptures.length &&
        !project.cad?.roots.some(
          (r) => r.current?.snapshotId === snapshotId || r.rollback?.snapshotId === snapshotId,
        )
      )
        return yield* fail("snapshot-unavailable");
      const ready = yield* Deferred.make<Binding, CadCommentError>();
      yield* store
        .withPinned(snapshotId, (manifest, readAsset) =>
          Effect.gen(function* () {
            if (manifest.projectId !== project.id) return yield* fail("snapshot-unavailable");
            // Verify every asset before acknowledging a retained, durable model.
            for (const asset of manifest.assets) yield* readAsset(asset.sha256);
            yield* Deferred.succeed(ready, {
              manifest,
              readAsset: (hash) => readAsset(hash).pipe(Effect.mapError(error)),
            });
            return yield* Effect.never;
          }),
        )
        .pipe(
          Effect.catch((cause) => Deferred.fail(ready, error(cause))),
          Effect.forkIn(scope),
        );
      const result = yield* Deferred.await(ready);
      bindings.set(snapshotId, result);
      return result;
    });
    const render = Effect.fn("CadComments.render")(function* (
      binding: Binding,
      state: CadViewState,
      commentWork: CadCommentRenderWork,
    ) {
      return yield* broker.capture({
        threadId,
        sessionId: contextId,
        runId: turnId,
        manifest: binding.manifest,
        state,
        commentWork,
        readAsset: (hash) =>
          binding
            .readAsset(hash)
            .pipe(Effect.mapError(() => new CadRenderError({ reason: "unavailable" }))),
      });
    });
    const list = Effect.fn("CadComments.list")(function* (input: unknown) {
      const request = yield* decode(CadCommentsListInput, input);
      const all = yield* read(threadId);
      const version = all.length;
      const filterHash = digest(
        canonicalCadJson({
          rootId: request.rootId,
          modelKey: request.modelKey,
          state: request.state,
        }),
      );
      let after = 0;
      if (request.cursor) {
        const pieces = request.cursor.split(":");
        if (pieces[0] !== String(version) || pieces[2] !== filterHash)
          return yield* fail("catalog-changed");
        after = Number(pieces[1]);
        if (!Number.isSafeInteger(after) || after < 0) return yield* fail("invalid-cursor");
      }
      const selected = all
        .filter(
          (c) =>
            (!request.rootId || c.rootId === request.rootId) &&
            (!request.modelKey || c.modelKey === request.modelKey) &&
            (!request.state || c.state === request.state),
        )
        .sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
      const page = selected.filter((c) => c.number > after).slice(0, request.limit ?? 50);
      const last = page.at(-1);
      return {
        result: {
          comments: page.map(listedComment),
          catalogVersion: version,
          nextCursor:
            last && selected.some((c) => c.number > last.number)
              ? `${version}:${last.number}:${filterHash}`
              : null,
        },
      };
    });
    const locate = Effect.fn("CadComments.locate")(function* (input: unknown) {
      const request = yield* decode(CadCommentLocateInput, input);
      const rows =
        yield* sql`SELECT record_json,view_json FROM projection_cad_captures WHERE capture_id=${request.captureId} AND thread_id=${threadId}`;
      if (!rows[0]) return yield* fail("capture-unavailable");
      const record = yield* decode(Schema.fromJsonString(CadCaptureRecord), rows[0].record_json);
      const state = yield* decode(Schema.fromJsonString(CadViewState), rows[0].view_json);
      if (new Set(request.picks.map((p) => p.pickKey)).size !== request.picks.length)
        return yield* fail("duplicate-pick-key");
      const binding = yield* bind(record.capture.snapshotId);
      const rendered = yield* render(binding, state, { kind: "locate", picks: request.picks });
      const results = (rendered.receipt.commentHits ?? []).map((hit) => {
        if (hit.reason !== "candidate" || !hit.point || !hit.occurrenceId) return hit;
        const pick = request.picks.find((p) => p.pickKey === hit.pickKey);
        if (
          !pick ||
          pick.intendedOccurrenceId !== hit.occurrenceId ||
          !binding.manifest.nodes.some((n) => n.id === hit.occurrenceId && n.kind === "part")
        )
          return { ...hit, reason: "invalid-render-result" };
        const id = uuid();
        candidates.set(id, {
          id,
          captureId: request.captureId,
          state,
          binding,
          occurrenceId: hit.occurrenceId,
          point: hit.point,
          normal: hit.normal,
          inspectionIds: new Set(),
        });
        return { ...hit, candidateId: id };
      });
      return { result: { ...CAD_CAPTURE_SIZE, results }, png: rendered.png };
    });
    const inspect = Effect.fn("CadComments.inspect")(function* (input: unknown) {
      const request = yield* decode(CadCommentInspectInput, input);
      if (new Set(request.candidateIds).size !== request.candidateIds.length)
        return yield* fail("duplicate-candidate");
      const selected: Candidate[] = [];
      for (const id of request.candidateIds) {
        const c = candidates.get(id);
        if (!c) return yield* fail("candidate-expired");
        selected.push(c);
      }
      const first = selected[0]!;
      if (selected.some((c) => c.state.snapshotId !== first.state.snapshotId))
        return yield* fail("mixed-revision");
      const rendered = yield* render(first.binding, first.state, {
        kind: "inspect",
        targets: selected.map((c) => ({
          candidateId: c.id,
          occurrenceId: c.occurrenceId,
          point: c.point,
        })),
      });
      const inspectionId = uuid();
      yield* checkOwner;
      const file = path.join(evidenceDirectory, `${inspectionId}.png`);
      evidenceIds.add(inspectionId);
      activeEvidence.add(inspectionId);
      yield* fs.makeDirectory(evidenceDirectory, { recursive: true });
      yield* fs.writeFileString(
        path.join(evidenceDirectory, `${inspectionId}.json`),
        canonicalCadJson({
          schemaVersion: 1,
          captureConvention: "cad-capture-v1",
          inspectionId,
          threadId,
          turnId,
          snapshotId: first.state.snapshotId,
          sourceViews: selected.map((c) => ({
            candidateId: c.id,
            captureId: c.captureId,
            state: c.state,
            occurrenceId: c.occurrenceId,
            point: c.point,
          })),
          inspectionCamera: rendered.receipt.pose,
          hits: rendered.receipt.commentHits,
        }),
        { flag: "wx" },
      );
      yield* fs.writeFile(file, rendered.png, { flag: "wx" });
      yield* checkOwner.pipe(
        Effect.onError(() =>
          Effect.all([
            fs.remove(file, { force: true }),
            fs.remove(file.replace(/\.png$/, ".json"), { force: true }),
          ]).pipe(Effect.ignore),
        ),
      );
      for (const c of selected)
        if (rendered.receipt.commentHits?.some((h) => h.pickKey === c.id && h.reason === "visible"))
          c.inspectionIds.add(inspectionId);
      return {
        result: {
          inspectionId,
          artifact: { path: file, mimeType: "image/png", ...CAD_CAPTURE_SIZE },
          results: rendered.receipt.commentHits?.map((h, i) => ({ ...h, marker: i + 1 })),
          summary:
            "Verify each yellow marker's surface and depth. Publish verified holes as separate precise comments. Inspect remaining red/occluded candidates individually to choose a better angle; if still uncertain, capture a closer alternate view and locate a reliable rim. A render error is a technical failure: retry inspection before whole-part fallback. Previously verified candidates remain usable during this turn.",
        },
        png: rendered.png,
      };
    });
    /**
     * Registers a check-proven surface point as a candidate and inspects it. The inspection view
     * shows only the given parts and starts from the placement's view direction. Returns the
     * inspection ID only when the marker is visible, so a hidden point cannot be published.
     */
    const place = Effect.fn("CadComments.place")(function* (input: unknown) {
      const request = yield* decode(CadCommentPlaceInput, input);
      const binding = yield* bind(request.snapshotId);
      const { occurrenceId, point, normal, isolate } = request.placement;
      const node = binding.manifest.nodes.find((n) => n.id === occurrenceId && n.kind === "part");
      if (!node) return yield* fail("occurrence-unavailable");
      const m = node.transform;
      const row = (r: number) =>
        m[r]! * point[0] + m[r + 1]! * point[1] + m[r + 2]! * point[2] + m[r + 3]!;
      const world = [row(0), row(4), row(8)] as const;
      // Occurrence transforms are rigid, so the transpose carries a world normal into part space.
      const column = (c: number) =>
        m[c]! * normal[0] + m[c + 4]! * normal[1] + m[c + 8]! * normal[2];
      const local = [column(0), column(1), column(2)] as const;
      const length = Math.hypot(...local) || 1;
      const state: CadViewState = {
        rootId: binding.manifest.rootId,
        snapshotId: binding.manifest.snapshotId,
        revision: 0,
        camera: {
          kind: "pose",
          pose: {
            position: [
              world[0] + normal[0] * 0.3,
              world[1] + normal[1] * 0.3,
              world[2] + normal[2] * 0.3,
            ],
            target: world,
            up: Math.abs(normal[2]) > 0.99 ? [0, 1, 0] : [0, 0, 1],
            projection: "perspective",
            zoom: 1,
          },
          fit: null,
        },
        visibility: {},
        isolatedOccurrenceIds: isolate,
        explosion: 0,
      };
      const id = uuid();
      candidates.set(id, {
        id,
        captureId: CHECK_PLACEMENT_CAPTURE,
        state,
        binding,
        occurrenceId,
        point,
        normal: [local[0] / length, local[1] / length, local[2] / length],
        inspectionIds: new Set(),
      });
      const inspected = yield* inspect({ candidateIds: [id] });
      const visible = candidates.get(id)?.inspectionIds.has(inspected.result.inspectionId) ?? false;
      return {
        result: { candidateId: id, inspectionId: visible ? inspected.result.inspectionId : null },
        png: inspected.png,
      };
    });
    /** Where a fix option's model is kept among the chat's attachments. */
    const fixModelFile = (modelId: string) => path.join(config.attachmentsDir, `${modelId}.bin`);
    const publish = Effect.fn("CadComments.publish")(function* (input: unknown) {
      const request = yield* decode(CadCommentsPublishInput, input);
      const project = yield* owner(threadId);
      const model = yield* query.getCommandReadModel();
      const existing = (model.cadComments ?? []).filter((c) => c.threadId === threadId);
      const comments: CadComment[] = [],
        receipts: CadCommentReceipt[] = [],
        proposals: CadCommentProposed[] = [],
        fixes: CadCommentFixAttached[] = [];
      // Attachment IDs of fix models no stored fix names: every model this call copies until the
      // commit succeeds, then the ones whose fix lost. They are removed however the call ends.
      const unreferenced: string[] = [];
      const fixModels = { unreferenced };
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          fixModels.unreferenced,
          (modelId) => fs.remove(fixModelFile(modelId), { force: true }).pipe(Effect.ignore),
          { discard: true },
        ),
      );
      const results: {
        publicationKey: string;
        commentId?: string;
        reason?: string;
        replayed?: boolean;
        placement?: string;
      }[] = [];
      const seen = new Set<string>();
      // Titles and kinds of rejected items, when the agent supplied them, so chat can name what
      // failed and say whether it was a finding or a fix.
      const titles = new Map<string, string>();
      const kinds = new Map<string, CadCommentPublicationKind>();
      // Reused findings already appeared in an earlier turn, so chat does not count them as written.
      const reusedKeys = new Set<string>();
      // Proposals and fixes change no comment text; chat lists them apart from written findings.
      const proposedKeys = new Set<string>();
      const fixKeys = new Set<string>();
      for (const raw of request.items) {
        const key =
          typeof raw === "object" && raw !== null && "publicationKey" in raw
            ? raw.publicationKey
            : null;
        if (typeof key !== "string") continue;
        if (seen.has(key)) return yield* fail("duplicate-publication-key");
        seen.add(key);
        const title =
          typeof raw === "object" && raw !== null && "title" in raw ? raw.title : undefined;
        if (typeof title === "string" && title.trim()) titles.set(key, clip(title.trim(), 160));
        const kind =
          typeof raw === "object" && raw !== null && "kind" in raw ? raw.kind : undefined;
        if (isPublicationKind(kind)) kinds.set(key, kind);
      }
      for (const raw of request.items) {
        yield* Effect.gen(function* () {
          const item = yield* decode(CadCommentPublication, raw);
          const hash = digest(
            canonicalCadJson(item.kind === "new" ? { ...item, link: item.link ?? null } : item),
          );
          const prior = model.cadCommentReceipts?.find(
            (r) => r.threadId === threadId && r.key === item.publicationKey,
          );
          if (prior) {
            if (prior.hash !== hash) return yield* fail("idempotency-conflict");
            results.push({
              publicationKey: item.publicationKey,
              commentId: prior.commentId,
              replayed: true,
            });
            return;
          }
          if (existing.length !== request.expectedCatalogVersion)
            return yield* fail("catalog-changed");
          const binding = yield* bind(item.inspectedSnapshotId);
          const descriptor = cadCommentModelDescriptor(binding.manifest),
            modelKey = digest(descriptor);
          let commentId: string;
          if (item.kind === "reuse") {
            const old = existing.find(
              (c) =>
                c.id === item.reuseCommentId &&
                c.modelKey === modelKey &&
                c.modelDescriptor === descriptor,
            );
            if (!old) return yield* fail("model-equivalence-unverified");
            commentId = old.id;
            reusedKeys.add(item.publicationKey);
          } else if (item.kind === "propose-resolve") {
            const old = existing.find((c) => c.id === item.commentId);
            if (!old) return yield* fail("comment-unavailable");
            if (old.state !== "open") return yield* fail("comment-not-open");
            // Evidence must come from a later revision of the same root than the finding describes.
            const original = yield* store
              .withPinned(old.snapshotId, (m) => Effect.succeed(m.createdAt))
              .pipe(Effect.mapError(() => fail("snapshot-unavailable")));
            if (
              binding.manifest.rootId !== old.rootId ||
              Date.parse(binding.manifest.createdAt) <= Date.parse(original)
            )
              return yield* fail("snapshot-not-newer");
            commentId = old.id;
            proposals.push({
              commentId,
              proposal: {
                snapshotId: item.inspectedSnapshotId,
                explanation: item.explanation,
                turnId,
                createdAt: DateTime.formatIso(yield* DateTime.now),
              },
            });
            proposedKeys.add(item.publicationKey);
          } else if (item.kind === "propose-fix") {
            const old = existing.find((c) => c.id === item.commentId);
            if (!old) return yield* fail("comment-unavailable");
            if (old.state !== "open")
              return yield* refuse(
                "comment-not-open",
                "The user reviewed this comment; don't attach a fix.",
              );
            if (binding.manifest.rootId !== old.rootId)
              return yield* refuse("snapshot-other-root", "Use a snapshot of the comment's model.");
            // Several options are a choice for the user: what it decides, what each costs, which
            // one the agent would choose, and options that differ.
            if (item.options.length > 1 && item.question === undefined)
              return yield* refuse(
                "question-required",
                "Several options need question: what the user decides.",
              );
            if (
              item.options.length > 1 &&
              item.options.some((option) => option.tradeoff === undefined)
            )
              return yield* refuse(
                "tradeoff-required",
                "Each option needs tradeoff: what choosing it costs.",
              );
            if (
              item.options.length > 1 &&
              item.options.filter((option) => option.recommended === true).length !== 1
            )
              return yield* refuse(
                "recommendation-required",
                "Several options need recommended: true on exactly one, the one you would choose.",
              );
            if (new Set(item.options.map((option) => option.runId)).size < item.options.length)
              return yield* refuse("duplicate-option", "Each option needs its own preview run.");
            // Every option is checked before any model is copied, so a refused option leaves
            // nothing behind for the ones before it.
            // One option is the fix itself, so its recommendation is implicit and stored as false.
            const several = item.options.length > 1;
            const checked = yield* Effect.forEach(item.options, (option) =>
              checkedFixOption(option, several && option.recommended === true),
            );
            const options = yield* Effect.forEach(checked, (option) =>
              withFixModel(option, fixModels.unreferenced),
            );
            commentId = old.id;
            fixes.push({
              commentId,
              fix: {
                options,
                question: item.question ?? null,
                turnId,
                createdAt: DateTime.formatIso(yield* DateTime.now),
              },
            });
            fixKeys.add(item.publicationKey);
          } else {
            if (
              item.link &&
              !existing.some(
                (c) => c.id === item.link?.commentId && c.rootId === binding.manifest.rootId,
              )
            )
              return yield* fail("invalid-comment-link");
            const targets: CadCommentTarget[] = [];
            for (const target of item.targets) {
              if (target.kind === "part") {
                const problem = partTargetProblem(binding.manifest, target.occurrenceId);
                if (problem)
                  return yield* new CadCommentError({
                    reason: "occurrence-unavailable",
                    details: problem,
                  });
                targets.push(target);
              } else {
                const c = candidates.get(target.candidateId);
                if (!c) return yield* fail("candidate-expired");
                if (c.state.snapshotId !== item.inspectedSnapshotId)
                  return yield* fail("mixed-revision");
                if (!c.inspectionIds.has(target.inspectionId))
                  return yield* fail("inspection-required");
                targets.push({
                  kind: "point",
                  label: target.label,
                  occurrenceId: c.occurrenceId,
                  point: c.point,
                  normal: c.normal,
                  captureId: c.captureId,
                  inspectionId: target.inspectionId,
                  confirmationReason: target.confirmationReason,
                });
              }
            }
            commentId = uuid();
            comments.push({
              id: commentId,
              threadId,
              rootId: binding.manifest.rootId,
              snapshotId: binding.manifest.snapshotId,
              modelKey,
              modelDescriptor: descriptor,
              title: item.title,
              body: item.body,
              severity: item.severity,
              category: item.category,
              targets,
              link: item.link ?? null,
              state: "open",
              version: 0,
              number: existing.length + comments.length + 1,
              createdAt: DateTime.formatIso(yield* DateTime.now),
              turnId,
              outdated: null,
              proposal: null,
              fix: null,
            });
          }
          receipts.push({ threadId, key: item.publicationKey, hash, commentId });
          results.push({
            publicationKey: item.publicationKey,
            commentId,
            replayed: false,
            placement: project.cad?.roots.some(
              (r) => r.current?.snapshotId === item.inspectedSnapshotId,
            )
              ? "currentForRoot"
              : "historicalForRoot",
          });
        }).pipe(
          Effect.catch((cause) =>
            Effect.sync(() => {
              const failure = error(cause);
              results.push({
                publicationKey:
                  typeof raw === "object" && raw !== null && "publicationKey" in raw
                    ? String(raw.publicationKey)
                    : "invalid",
                reason: failure.reason,
                ...(failure.details === undefined ? {} : { details: failure.details }),
              });
            }),
          ),
        );
      }
      if (receipts.length)
        yield* engine
          .dispatch({
            type: "thread.cad.comments.commit",
            commandId: CommandId.make(uuid()),
            threadId,
            expectedCatalogVersion: request.expectedCatalogVersion,
            comments,
            receipts,
            proposals,
            fixes,
          })
          .pipe(
            // The commit stored the last fix given for each comment. The models of the fix it
            // replaced, and of earlier fixes for the same comment in this call, have no use now.
            Effect.tap(() =>
              Effect.sync(() => {
                const stored = new Map(fixes.map(({ commentId, fix }) => [commentId, fix]));
                const kept = new Set(
                  [...stored.values()].flatMap((fix) => fix.options.map((option) => option.model)),
                );
                const replaced = existing.flatMap((comment) =>
                  stored.has(comment.id) ? (comment.fix?.options ?? []) : [],
                );
                fixModels.unreferenced = [
                  ...replaced.flatMap((option) => (option.model === null ? [] : [option.model])),
                  ...fixModels.unreferenced,
                ].filter((modelId) => !kept.has(modelId));
              }),
            ),
            Effect.uninterruptible,
            // `comments` holds only new findings; reused ones arrive as receipts.
            Effect.tap(() => analytics.count("cad_comments_published", comments.length)),
            Effect.catch((cause) =>
              Effect.sync(() => {
                const failure = error(cause);
                for (const result of results) {
                  if (result.replayed === false) {
                    delete result.commentId;
                    delete result.placement;
                    result.reason = failure.reason;
                  }
                }
              }),
            ),
          );
      const latest = yield* read(threadId);
      const currentProject = yield* owner(threadId);
      const delivered = [];
      for (const result of results) {
        const comment = latest.find((c) => c.id === result.commentId);
        if (!comment) {
          delivered.push(result);
          continue;
        }
        const currentId = currentProject.cad?.roots.find((r) => r.rootId === comment.rootId)
          ?.current?.snapshotId;
        let placement = "historicalForRoot";
        if (currentId) {
          const current = yield* bind(currentId).pipe(Effect.option);
          if (
            Option.isSome(current) &&
            cadCommentModelDescriptor(current.value.manifest) === comment.modelDescriptor
          )
            placement = "currentForRoot";
        }
        const sequence =
          yield* sql`SELECT sequence FROM projection_cad_comments WHERE comment_id=${comment.id}`;
        delivered.push({
          ...result,
          placement,
          state: comment.state,
          reviewVersion: comment.version,
          originalSequence: sequence[0]?.sequence,
        });
      }
      yield* recordPublication(
        results.filter((result) => !reusedKeys.has(result.publicationKey)),
        latest,
        titles,
        kinds,
        proposedKeys,
        fixKeys,
      );
      return { result: { results: delivered, catalogVersion: latest.length } };
    }, Effect.scoped);
    /**
     * One option of a suggested fix, from the preview run it cites: only this chat's runs whose
     * feature ran, whose checks all passed, and where at least one check did not pass before the
     * fix, so the checks show the fix made the difference. A check with no reading before the fix
     * counts as not passing there: that is how geometry the fix creates is checked, such as the
     * radius of a fillet's faces. Reads the run record only; `withFixModel` adds the model once
     * every option of the fix is accepted. The checks' definitions go with it as `measures`, so
     * the server can read them again on a newer revision of the model.
     */
    const checkedFixOption = Effect.fn("CadComments.checkedFixOption")(function* (
      option: { readonly runId: string; readonly title: string; readonly tradeoff?: string },
      recommended: boolean,
    ) {
      const found = yield* readFeatureScriptPreviewRun(
        { fs, path, attachmentsDir: config.attachmentsDir },
        option.runId,
      );
      if (Option.isNone(found) || found.value.record.threadId !== threadId)
        return yield* refuse(
          "preview-unavailable",
          `${option.runId}: no preview from this chat. Use the runId cad_featurescript_preview returned; older runs are removed as newer ones are made, so preview again if this one is gone.`,
        );
      const { record, directory } = found.value;
      const { steps, status } = record;
      if (steps.length === 0 || !isFixStatus(status))
        return yield* refuse(
          "preview-failed",
          `${option.runId}: the preview ended ${status}. Fix it and preview it again.`,
        );
      if (record.checks.length === 0)
        return yield* refuse(
          "checks-required",
          `${option.runId}: no checks. A fix needs checks that state the finding's requirement. Preview again with checks.`,
        );
      const failing = record.checks.filter((check) => !check.passed);
      if (failing.length)
        return yield* refuse(
          "checks-failing",
          `${option.runId}: failing checks. ${failing
            .map(
              (check) =>
                `${check.label}: ${check.after ?? "no reading"}${check.failure ? ` (${check.failure})` : ""}`,
            )
            .join("; ")}`,
        );
      if (record.checks.every((check) => check.passedBefore))
        return yield* refuse(
          "checks-prove-nothing",
          `${option.runId}: only checks that already passed before the fix. Write a check that states the finding and preview again: it must pass after the fix and not before, where it either fails or has no reading because it measures geometry the fix creates.`,
        );
      for (const step of steps) {
        if (step.kind !== "custom") continue;
        const modules = workspaceImports(step.source);
        if (modules.length)
          return yield* refuse(
            "script-imports-workspace",
            `${option.runId}: ${step.path} imports ${modules.join(", ")}, and a fix stores only the script's own file. Inline that code into the script, or use a native step, and preview again.`,
          );
      }
      if (
        steps.reduce((sum, step) => sum + (step.kind === "custom" ? step.source.length : 0), 0) >
        MAX_FIX_SOURCE_CHARACTERS
      )
        return yield* refuse(
          "script-too-large",
          `${option.runId}: use native steps or a shorter script (64 KB max).`,
        );
      const fix = {
        runId: record.runId,
        title: option.title,
        tradeoff: option.tradeoff ?? null,
        recommended,
        steps,
        base: record.base,
        status,
        checks: record.checks,
        measures: record.measures,
        changes: record.changes,
        image: record.image,
        model: null,
      } satisfies CadCommentFixOption;
      const bytes = new TextEncoder().encode(yield* encodeFixOption(fix)).length;
      if (bytes > MAX_FIX_OPTION_BYTES)
        return yield* refuse(
          "fix-too-large",
          `${option.runId} stores ${Math.ceil(bytes / 1024)} KiB of steps, parameters and readings; a fix option holds ${MAX_FIX_OPTION_BYTES / 1024} KiB. Shorten its parameters or scripts and preview again.`,
        );
      return { fix, glb: path.join(directory, "result.glb") };
    });
    /**
     * Copies an accepted option's model into the chat's attachments, since run directories are
     * pruned; the image already is one, from the run's chat card. Only a regular file within the
     * size limit is copied, never a link out of the run directory; otherwise the fix has no model.
     * The model's ID is added to `copies` before the copy starts, so the caller removes the file
     * when the fix isn't stored and also when the copy fails or is interrupted part-way.
     */
    const withFixModel = Effect.fn("CadComments.withFixModel")(function* (
      { fix, glb }: { readonly fix: CadCommentFixOption; readonly glb: string },
      copies: string[],
    ) {
      const modelId = createAttachmentId(threadId);
      if (modelId === null) return fix;
      // `stat` follows links, so a link is told apart by `readLink` succeeding.
      const linked = yield* fs.readLink(glb).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      const info = yield* fs.stat(glb).pipe(Effect.option);
      if (
        linked ||
        Option.isNone(info) ||
        info.value.type !== "File" ||
        info.value.size > MAX_FIX_MODEL_BYTES
      )
        return fix;
      copies.push(modelId);
      return yield* fs.copyFile(glb, fixModelFile(modelId)).pipe(
        Effect.as({ ...fix, model: modelId } satisfies CadCommentFixOption),
        Effect.orElseSucceed(() => fix),
      );
    });
    /** Appends the chat activity for this call. Display only, so failures never fail the tool. */
    const recordPublication = (
      results: ReadonlyArray<{
        publicationKey: string;
        commentId?: string;
        reason?: string;
        replayed?: boolean;
      }>,
      latest: readonly CadComment[],
      titles: ReadonlyMap<string, string>,
      kinds: ReadonlyMap<string, CadCommentPublicationKind>,
      proposedKeys: ReadonlySet<string>,
      fixKeys: ReadonlySet<string>,
    ) =>
      Effect.gen(function* () {
        const committed = (result: (typeof results)[number]) =>
          result.replayed === false ? latest.find((c) => c.id === result.commentId) : undefined;
        /** The committed findings these publication keys proposed something for. */
        const named = (keys: ReadonlySet<string>) =>
          results.flatMap((result) => {
            const comment = keys.has(result.publicationKey) ? committed(result) : undefined;
            return comment
              ? [
                  {
                    publicationKey: result.publicationKey,
                    commentId: comment.id,
                    number: comment.number,
                    title: comment.title,
                  },
                ]
              : [];
          });
        const card: CadCommentsPublishedCard = {
          published: results.flatMap((result) => {
            const comment =
              proposedKeys.has(result.publicationKey) || fixKeys.has(result.publicationKey)
                ? undefined
                : committed(result);
            return comment
              ? [
                  {
                    publicationKey: result.publicationKey,
                    commentId: comment.id,
                    number: comment.number,
                    title: comment.title,
                    severity: comment.severity,
                    category: comment.category,
                    location: comment.targets[0]?.label ?? "",
                  },
                ]
              : [];
          }),
          rejected: results.flatMap((result) =>
            result.reason === undefined
              ? []
              : [
                  {
                    publicationKey: result.publicationKey,
                    kind: kinds.get(result.publicationKey) ?? null,
                    title: titles.get(result.publicationKey) ?? null,
                    reason: result.reason,
                  },
                ],
          ),
          proposed: named(proposedKeys),
          fixes: named(fixKeys),
        };
        if (
          !card.published.length &&
          !card.rejected.length &&
          !card.proposed.length &&
          !card.fixes.length
        )
          return;
        const count = (n: number, noun: string, plural = `${noun}s`) =>
          `${n} ${n === 1 ? noun : plural}`;
        const summary = [
          card.published.length ? `wrote ${count(card.published.length, "comment")}` : "",
          card.proposed.length ? `proposed ${count(card.proposed.length, "resolution")}` : "",
          // Two fixes for one comment in a batch leave one: the later replaces the earlier.
          card.fixes.length
            ? `suggested ${count(new Set(card.fixes.map((fix) => fix.commentId)).size, "fix", "fixes")}`
            : "",
        ]
          .filter(Boolean)
          .join(", ");
        const id = uuid();
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        yield* engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(id),
          threadId,
          activity: {
            id: EventId.make(`cad-comments-${id}`),
            tone: "info",
            kind: CAD_COMMENTS_PUBLISHED_ACTIVITY,
            summary: summary
              ? summary.charAt(0).toUpperCase() + summary.slice(1)
              : "Comments not published",
            payload: card,
            turnId,
            createdAt,
          },
          createdAt,
        });
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("CAD comment chat activity was not recorded", { threadId }),
        ),
      );
    return {
      invoke: (name: string, input: unknown) =>
        Effect.suspend((): Effect.Effect<CadCommentDelivery, CadCommentError> => {
          if (!active) return Effect.fail(fail("candidate-expired"));
          switch (name) {
            case "cad_comments_list":
              return list(input).pipe(Effect.mapError(error));
            case "cad_comment_locate":
              return locate(input).pipe(Effect.mapError(error));
            case "cad_comment_inspect":
              return inspect(input).pipe(Effect.mapError(error));
            case "cad_comment_place":
              return place(input).pipe(Effect.mapError(error));
            case "cad_comments_publish":
              return publish(input).pipe(Effect.mapError(error));
            default:
              return Effect.fail(fail("capability-unavailable"));
          }
        }).pipe(
          Effect.andThen((delivery) => checkOwner.pipe(Effect.as(delivery))),
          Effect.raceFirst(Deferred.await(deleted)),
          Effect.onError(() =>
            checkOwner.pipe(
              Effect.catch(() => cleanupEvidence),
              Effect.ignore,
            ),
          ),
          Effect.mapError(error),
        ),
    };
  }, Effect.mapError(error));
  return CadComments.of({ activate, watch, review, learnings, removeLearning });
});
export const layer = Layer.effect(CadComments, make);
