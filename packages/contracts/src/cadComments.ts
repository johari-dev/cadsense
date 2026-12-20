import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CadHash, CadSnapshotId } from "./cad.ts";
import { CommandId, IsoDateTime, ProjectId, ThreadId, TurnId } from "./baseSchemas.ts";
import { CadViewState } from "./cadView.ts";
import {
  FeatureScriptChanges,
  FeatureScriptCheck,
  FeatureScriptCheckResult,
  NativeFeature,
} from "./featurescriptCheck.ts";

const text = (max: number) =>
  Schema.String.check(
    Schema.isNonEmpty(),
    Schema.makeFilter((s) => [...s].length <= max),
  );
const Id = text(160);
/** Why a user dismissed a finding. Also the text of the review learning it creates. */
export const CadReviewReason = text(500);
export const CadCommentPoint = Schema.Tuple([
  Schema.Number.check(Schema.isFinite()),
  Schema.Number.check(Schema.isFinite()),
  Schema.Number.check(Schema.isFinite()),
]);
export const CadCommentState = Schema.Literals(["open", "resolved", "dismissed"]);
/** Ordered from most to least consequential for the mechanism; the card sorts open findings by it. */
export const CAD_COMMENT_SEVERITIES = ["blocker", "concern", "question", "nit"] as const;
export const CadCommentSeverity = Schema.Literals(CAD_COMMENT_SEVERITIES);
export type CadCommentSeverity = typeof CadCommentSeverity.Type;
/** The lifecycle stage a finding belongs to, for filtering and counting across reviews. */
export const CadCommentCategory = Schema.Literals([
  "interference",
  "access",
  "assembly",
  "wiring",
  "structure",
  "manufacturing",
  "other",
]);
export type CadCommentCategory = typeof CadCommentCategory.Type;
/** Comments and chat cards written before these labels existed decode as null and show no label. */
const legacyNull = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(Schema.withDecodingDefault(Effect.succeed(null)));
export const CadCommentTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("point"),
    label: text(120),
    occurrenceId: CadHash,
    point: CadCommentPoint,
    normal: Schema.NullOr(CadCommentPoint),
    captureId: Id,
    inspectionId: Id,
    confirmationReason: text(1000),
  }),
  Schema.Struct({
    kind: Schema.Literal("part"),
    label: text(120),
    occurrenceId: CadHash,
    preciseLocationLimitation: text(1000),
  }),
]);
export type CadCommentTarget = typeof CadCommentTarget.Type;
export const CadCommentLink = Schema.Struct({
  kind: Schema.Literals(["correction", "follow-up"]),
  commentId: Id,
  explanation: text(1000),
});
/** Why a newer current snapshot invalidated a comment's targets. */
export const CadCommentOutdatedReason = Schema.Literals(["removed", "moved", "geometry-changed"]);
export type CadCommentOutdatedReason = typeof CadCommentOutdatedReason.Type;
/**
 * A fix option's checks read again on a newer revision of the model, after the student may have
 * applied it. `reading` is as a person would type it (`10.1 mm`), null where the measure had no
 * value there, such as a check that selects geometry the edit moved.
 */
export const CadCommentFixRecheck = Schema.Struct({
  runId: Id,
  checks: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      reading: Schema.NullOr(Schema.String),
      passed: Schema.Boolean,
    }),
  ),
});
export type CadCommentFixRecheck = typeof CadCommentFixRecheck.Type;
/** Rechecks of a comment's fix; empty when there's no fix or the revision couldn't be measured. */
const FixRechecks = Schema.Array(CadCommentFixRecheck).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
);
export const CadCommentOutdated = Schema.Struct({
  snapshotId: CadSnapshotId,
  reason: CadCommentOutdatedReason,
  /**
   * With `geometry-changed` on a comment with a fix: each option's checks read on the snapshot
   * that outdated it, when the server could measure it (a local STEP project whose file is that
   * revision). Tells the student whether the fix landed.
   */
  rechecks: FixRechecks,
});
export type CadCommentOutdated = typeof CadCommentOutdated.Type;
/** An agent's evidence that a newer snapshot addressed the finding. Only the user resolves it. */
export const CadCommentProposal = Schema.Struct({
  snapshotId: CadSnapshotId,
  explanation: text(1000),
  turnId: TurnId,
  createdAt: IsoDateTime,
});
export type CadCommentProposal = typeof CadCommentProposal.Type;
/**
 * A dialog field the student sets to add a step in Onshape, in the dialog's own words: the field's
 * label and the value as it shows there (`Radius`, `4 mm`; `Hollow`, `on`).
 */
export const CadCommentFixInput = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  /**
   * For a selection the student makes on the last step: its letter (`a`, `b`, ...), which the
   * preview draws as a badge on the faces or edges to pick. Null for other inputs.
   */
  pick: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type CadCommentFixInput = typeof CadCommentFixInput.Type;
// Fixes stored before steps carried their inputs decode with none.
const FixInputs = Schema.Array(CadCommentFixInput).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
);
/**
 * One feature of a fix. A native step is one of Onshape's own features, which the student adds from
 * the toolbar and keeps editing like any other; a custom step is a script feature, which fixes use
 * only when no native feature can make the change. `inputs` is what the student sets in the dialog.
 * `parameters` (the FeatureScript expressions it ran with) and a custom step's `source` (its file's
 * text as it ran) are the record of what was checked: nothing reruns a stored fix.
 */
export const CadCommentFixStep = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("native"),
    feature: NativeFeature,
    typeName: Schema.String,
    parameters: Schema.Record(Schema.String, Schema.String),
    inputs: FixInputs,
  }),
  Schema.Struct({
    kind: Schema.Literal("custom"),
    path: Schema.String,
    feature: Schema.String,
    typeName: Schema.String,
    parameters: Schema.Record(Schema.String, Schema.String),
    inputs: FixInputs,
    source: Schema.String,
  }),
]);
export type CadCommentFixStep = typeof CadCommentFixStep.Type;
/**
 * One way to fix a finding: a FeatureScript preview whose checks all passed. `image` (PNG) and
 * `model` (GLB, `.bin`) are attachments of the chat, so they load in it and go with it.
 */
export const CadCommentFixOption = Schema.Struct({
  runId: Id,
  title: text(160),
  /** What choosing this option costs, when there are several. */
  tradeoff: Schema.NullOr(text(500)),
  /** The one the agent would choose, when there are several; the card tags it and opens on it. */
  recommended: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The features to add, in order. Checks read the model just before the last one and after it. */
  steps: Schema.Array(CadCommentFixStep).check(Schema.isMinLength(1)),
  /**
   * The workspace STEP file it ran on and its SHA-256 then. `revision` is the CAD revision a local
   * project imports those bytes as (its snapshot root's `microversionId`): the fix's geometry is in
   * that model's world coordinates, so the viewer draws it only on a model of that revision.
   */
  base: Schema.NullOr(
    Schema.Struct({
      path: Schema.String,
      sha256: Schema.String,
      revision: Schema.NullOr(Schema.String),
    }),
  ),
  status: Schema.Literals(["OK", "INFO", "WARNING"]),
  checks: Schema.Array(FeatureScriptCheckResult).check(Schema.isMinLength(1)),
  /**
   * The checks as the agent wrote them, in the order of `checks`, so a newer revision can be
   * measured the same way (see {@link CadCommentFixRecheck}). Empty on fixes stored before.
   */
  measures: Schema.Array(FeatureScriptCheck).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  changes: Schema.NullOr(FeatureScriptChanges),
  image: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
});
export type CadCommentFixOption = typeof CadCommentFixOption.Type;
/**
 * A suggested fix for a finding: one option, or several that trade off differently with a
 * `question` saying what the user decides between them. Reviewing the finding keeps it as a record
 * of what was suggested, and a later fix replaces it.
 */
export const CadCommentFix = Schema.Struct({
  options: Schema.Array(CadCommentFixOption).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  question: Schema.NullOr(text(1000)),
  turnId: TurnId,
  createdAt: IsoDateTime,
});
export type CadCommentFix = typeof CadCommentFix.Type;
export const CadComment = Schema.Struct({
  id: Id,
  threadId: ThreadId,
  rootId: CadHash,
  snapshotId: CadSnapshotId,
  modelKey: CadHash,
  modelDescriptor: Schema.String,
  title: text(160),
  body: text(4000),
  severity: legacyNull(CadCommentSeverity),
  category: legacyNull(CadCommentCategory),
  targets: Schema.Array(CadCommentTarget).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  link: Schema.NullOr(CadCommentLink),
  state: CadCommentState,
  version: Schema.Int,
  /** Present only while the latest review carried a reason; reopening clears it. */
  reviewReason: Schema.optionalKey(CadReviewReason),
  number: Schema.Int,
  createdAt: IsoDateTime,
  turnId: TurnId,
  // Projection state beside review state. Records written before these fields decode as null.
  outdated: Schema.NullOr(CadCommentOutdated).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  proposal: Schema.NullOr(CadCommentProposal).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  fix: Schema.NullOr(CadCommentFix).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type CadComment = typeof CadComment.Type;
/** The kinds of item a `cad_comments_publish` call carries. */
export const CadCommentPublicationKind = Schema.Literals([
  "new",
  "reuse",
  "propose-resolve",
  "propose-fix",
]);
export type CadCommentPublicationKind = typeof CadCommentPublicationKind.Type;
/**
 * Chat record of one `cad_comments_publish` call: the findings that became comments and the
 * items the server rejected. Replayed publications are omitted because they were already shown.
 */
export const CadCommentsPublishedCard = Schema.Struct({
  published: Schema.Array(
    Schema.Struct({
      publicationKey: Schema.String,
      commentId: CadComment.fields.id,
      number: CadComment.fields.number,
      title: CadComment.fields.title,
      severity: CadComment.fields.severity,
      category: CadComment.fields.category,
      location: Schema.String,
    }),
  ),
  rejected: Schema.Array(
    Schema.Struct({
      publicationKey: Schema.String,
      /** The rejected item's kind; null on cards recorded before it was kept. */
      kind: Schema.NullOr(CadCommentPublicationKind).pipe(
        Schema.withDecodingDefault(Effect.succeed(null)),
      ),
      title: Schema.NullOr(Schema.String),
      reason: Schema.String,
    }),
  ),
  proposed: Schema.Array(
    Schema.Struct({
      publicationKey: Schema.String,
      commentId: CadComment.fields.id,
      number: CadComment.fields.number,
      title: CadComment.fields.title,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** Findings that got a suggested fix. */
  fixes: Schema.Array(
    Schema.Struct({
      publicationKey: Schema.String,
      commentId: CadComment.fields.id,
      number: CadComment.fields.number,
      title: CadComment.fields.title,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type CadCommentsPublishedCard = typeof CadCommentsPublishedCard.Type;
export const CAD_COMMENTS_PUBLISHED_ACTIVITY = "cad.comments.published";

const { modelDescriptor: _modelDescriptor, ...summaryFields } = CadComment.fields;
export const CadCommentsCatalog = Schema.Struct({
  comments: Schema.Array(Schema.Struct(summaryFields)),
  modelDescriptors: Schema.Record(Schema.String, Schema.String),
  /**
   * The agent's captured view for each point target's `captureId`, with its resolved camera.
   * Locating the point proved it visible from that view, so the viewer replays it on selection.
   */
  captureViews: Schema.Record(Schema.String, CadViewState),
});
export type CadCommentsCatalog = typeof CadCommentsCatalog.Type;
/** A manifest descriptor is shared by every finding on that model, rather than repeated per item. */
export const cadCommentsCatalog = (
  comments: readonly CadComment[],
  captureViews: CadCommentsCatalog["captureViews"],
): CadCommentsCatalog => ({
  comments: comments.map(({ modelDescriptor: _descriptor, ...comment }) => comment),
  modelDescriptors: Object.fromEntries(comments.map((c) => [c.modelKey, c.modelDescriptor])),
  captureViews,
});
export const CadCommentPublication = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("new"),
    publicationKey: Id,
    inspectedSnapshotId: CadSnapshotId,
    title: text(160),
    body: text(4000),
    severity: CadCommentSeverity,
    category: CadCommentCategory,
    targets: Schema.Array(
      Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("point"),
          label: text(120),
          candidateId: Id,
          inspectionId: Id,
          confirmationReason: text(1000),
        }),
        Schema.Struct({
          kind: Schema.Literal("part"),
          label: text(120),
          occurrenceId: CadHash,
          preciseLocationLimitation: text(1000),
        }),
      ]),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    link: Schema.optionalKey(Schema.NullOr(CadCommentLink)),
  }),
  Schema.Struct({
    kind: Schema.Literal("reuse"),
    publicationKey: Id,
    inspectedSnapshotId: CadSnapshotId,
    reuseCommentId: Id,
  }),
  Schema.Struct({
    kind: Schema.Literal("propose-resolve"),
    publicationKey: Id,
    inspectedSnapshotId: CadSnapshotId,
    commentId: Id,
    explanation: text(1000),
  }),
  Schema.Struct({
    kind: Schema.Literal("propose-fix"),
    publicationKey: Id,
    inspectedSnapshotId: CadSnapshotId,
    commentId: Id,
    /**
     * Previews (`runId` from cad_featurescript_preview) whose checks all passed, at least one of
     * them having failed before the fix. Several are a choice for the user: each needs its
     * `tradeoff`, each a different run, and exactly one is `recommended`.
     */
    options: Schema.Array(
      Schema.Struct({
        runId: Id,
        title: text(160),
        tradeoff: Schema.optionalKey(text(500)),
        recommended: Schema.optionalKey(Schema.Boolean),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    /** Required with several options: what the user decides between them. */
    question: Schema.optionalKey(text(1000)),
  }),
]);
export type CadCommentPublication = typeof CadCommentPublication.Type;
export const CadCommentsListInput = Schema.Struct({
  rootId: Schema.optionalKey(CadHash),
  modelKey: Schema.optionalKey(CadHash),
  state: Schema.optionalKey(CadCommentState),
  cursor: Schema.optionalKey(Id),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
/**
 * A comment's fix as `cad_comments_list` gives it to agents: that one exists, its options and how
 * each was checked. The steps, scripts and parameters stay in the catalog the app reads.
 */
export const CadCommentFixSummary = Schema.Struct({
  question: CadCommentFix.fields.question,
  options: Schema.Array(
    Schema.Struct({
      runId: CadCommentFixOption.fields.runId,
      title: CadCommentFixOption.fields.title,
      status: CadCommentFixOption.fields.status,
      checks: Schema.Array(
        Schema.Struct({
          label: FeatureScriptCheckResult.fields.label,
          before: FeatureScriptCheckResult.fields.before,
          after: FeatureScriptCheckResult.fields.after,
          passed: FeatureScriptCheckResult.fields.passed,
        }),
      ),
    }),
  ),
});
export const CadCommentsListResult = Schema.Struct({
  comments: Schema.Array(
    Schema.Struct({ ...CadComment.fields, fix: Schema.NullOr(CadCommentFixSummary) }),
  ),
  catalogVersion: Schema.Int,
  nextCursor: Schema.NullOr(Schema.String),
});
export const CadCommentsPublishInput = Schema.Struct({
  expectedCatalogVersion: Schema.Int,
  items: Schema.Array(Schema.Unknown).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export const CadCommentsPublishToolInput = Schema.Struct({
  // Filled from the current catalog when left out.
  expectedCatalogVersion: Schema.optionalKey(Schema.Int),
  items: Schema.optionalKey(Schema.Array(CadCommentPublication).check(Schema.isMaxLength(20))),
  // cad_checks drafts to publish exactly as offered, by publicationKey. CadProviderTools expands them.
  publishDrafts: Schema.optionalKey(Schema.Array(Id).check(Schema.isMaxLength(20))),
  // cad_checks drafts the agent leaves unpublished, with its reason. CadProviderTools reads
  // and strips these; the comment service never sees them.
  declinedDrafts: Schema.optionalKey(
    Schema.Array(Schema.Struct({ publicationKey: Id, explanation: text(1000) })).check(
      Schema.isMaxLength(20),
    ),
  ),
});
export const CadCommentPick = Schema.Struct({
  pickKey: Id,
  intendedOccurrenceId: CadHash,
  x: Schema.Number.check(Schema.isFinite()),
  y: Schema.Number.check(Schema.isFinite()),
});
export const CadCommentLocateInput = Schema.Struct({
  captureId: Id.pipe(Schema.brand("CadCaptureId")),
  picks: Schema.Array(CadCommentPick).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export const CadCommentInspectInput = Schema.Struct({
  candidateIds: Schema.Array(Id).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export const CadCommentReviewInput = Schema.Struct({
  threadId: ThreadId,
  commentId: Id,
  expectedVersion: Schema.Int,
  state: CadCommentState,
  reason: Schema.optionalKey(CadReviewReason),
  commandId: CommandId,
});
/**
 * User feedback the project keeps from dismissals with a reason. Agents receive every learning
 * with the review guidance so later reviews do not repeat findings the user rejected.
 */
export const CadReviewLearning = Schema.Struct({
  id: Id,
  projectId: ProjectId,
  text: CadReviewReason,
  sourceCommentId: Id,
  sourceThreadId: ThreadId,
  createdAt: IsoDateTime,
});
export type CadReviewLearning = typeof CadReviewLearning.Type;
/** Oldest learnings beyond this count are dropped per project. */
export const CAD_REVIEW_LEARNINGS_LIMIT = 50;
export const CadReviewLearningRemoveInput = Schema.Struct({
  projectId: ProjectId,
  learningId: Id,
  commandId: CommandId,
});
export const CadReviewLearningRemoveCommand = Schema.Struct({
  ...CadReviewLearningRemoveInput.fields,
  type: Schema.Literal("project.cad.review-learning.remove"),
});
export const CadReviewLearningAdded = Schema.Struct({
  projectId: ProjectId,
  learning: CadReviewLearning,
});
export const CadReviewLearningRemoved = Schema.Struct({
  projectId: ProjectId,
  learningId: Id,
});
export const CadCommentReceipt = Schema.Struct({
  key: Id,
  hash: CadHash,
  commentId: Id,
  threadId: ThreadId,
});
export type CadCommentReceipt = typeof CadCommentReceipt.Type;
export const CadCommentProposed = Schema.Struct({ commentId: Id, proposal: CadCommentProposal });
export type CadCommentProposed = typeof CadCommentProposed.Type;
const Proposals = Schema.Array(CadCommentProposed).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
);
/** A fix attached to a comment by one commit. */
export const CadCommentFixAttached = Schema.Struct({ commentId: Id, fix: CadCommentFix });
export type CadCommentFixAttached = typeof CadCommentFixAttached.Type;
const Fixes = Schema.Array(CadCommentFixAttached).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
);
export const CadCommentsCommitCommand = Schema.Struct({
  type: Schema.Literal("thread.cad.comments.commit"),
  commandId: CommandId,
  threadId: ThreadId,
  expectedCatalogVersion: Schema.Int,
  comments: Schema.Array(CadComment),
  receipts: Schema.Array(CadCommentReceipt),
  proposals: Proposals,
  fixes: Fixes,
});
/**
 * Internal command from the comments service after a snapshot becomes current for a root: each
 * open comment on that root with its recomputed reason, null when its targets are unchanged.
 */
export const CadCommentsOutdateCommand = Schema.Struct({
  type: Schema.Literal("thread.cad.comments.outdate"),
  commandId: CommandId,
  threadId: ThreadId,
  snapshotId: CadSnapshotId,
  entries: Schema.Array(
    Schema.Struct({
      commentId: Id,
      reason: Schema.NullOr(CadCommentOutdatedReason),
      /** See {@link CadCommentOutdated}. */
      rechecks: FixRechecks,
    }),
  ),
});
export const CadCommentReviewCommand = Schema.Struct({
  ...CadCommentReviewInput.fields,
  type: Schema.Literal("thread.cad.comment.review"),
  payloadHash: CadHash,
});
export const CadCommentsCommitted = Schema.Struct({
  threadId: ThreadId,
  comments: Schema.Array(CadComment),
  receipts: Schema.Array(CadCommentReceipt),
  proposals: Proposals,
  fixes: Fixes,
});
/** Only comments whose annotation changed are listed. */
export const CadCommentsOutdated = Schema.Struct({
  threadId: ThreadId,
  snapshotId: CadSnapshotId,
  entries: Schema.Array(
    Schema.Struct({ commentId: Id, outdated: Schema.NullOr(CadCommentOutdated) }),
  ),
});
export const CadCommentReviewed = Schema.Struct({
  threadId: ThreadId,
  commentId: Id,
  state: CadCommentState,
  version: Schema.Int,
  reason: Schema.optionalKey(CadReviewReason),
  commandId: CommandId,
  payloadHash: CadHash,
});
export class CadCommentError extends Schema.TaggedErrorClass<CadCommentError>()("CadCommentError", {
  reason: Schema.String,
  details: Schema.optionalKey(Schema.String),
  currentComment: Schema.optionalKey(CadComment),
}) {}

/** Optional renderer work runs against the capture's frozen view, never the user's later view. */
export const CadCommentRenderWork = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("locate"), picks: Schema.Array(CadCommentPick) }),
  Schema.Struct({
    kind: Schema.Literal("inspect"),
    targets: Schema.Array(
      Schema.Struct({ candidateId: Id, occurrenceId: CadHash, point: CadCommentPoint }),
    ),
  }),
]);
export type CadCommentRenderWork = typeof CadCommentRenderWork.Type;
export const CadCommentRenderHit = Schema.Struct({
  pickKey: Id,
  reason: Schema.String,
  occurrenceId: Schema.NullOr(CadHash),
  point: Schema.NullOr(CadCommentPoint),
  normal: Schema.NullOr(CadCommentPoint),
  // The image pixel a locate candidate came from, when the pick missed and a nearby pixel hit.
  pixel: Schema.optionalKey(
    Schema.Tuple([Schema.Number.check(Schema.isFinite()), Schema.Number.check(Schema.isFinite())]),
  ),
});
export type CadCommentRenderHit = typeof CadCommentRenderHit.Type;
