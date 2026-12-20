import { CadFindPartsInput } from "./cadFindParts.ts";
import { CadBriefProposeInput } from "./cadBriefProposal.ts";
import { CadPartDrawingInput } from "./cadDrawing.ts";
import {
  CadCommentCategory,
  CadCommentSeverity,
  CadCommentsListInput,
  CadCommentLocateInput,
  CadCommentInspectInput,
  CadCommentsPublishToolInput,
} from "./cadComments.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CadMeasureToolInput } from "./cadMeasure.ts";
import { CadDriveOptionsInput } from "./cadDriveOptions.ts";
import { CadHash, CadSnapshotId, CadSnapshotNode, LooseCadCaptureId } from "./cad.ts";
import { CadCameraPose, CadUpdateViewInput, CadViewState } from "./cadView.ts";
import { IsoDateTime } from "./baseSchemas.ts";
import { OnshapeWorkspaceId } from "./onshape.ts";
import { LocalCadSourceStatus } from "./localCad.ts";
import {
  FeatureScriptChanges,
  FeatureScriptCheck,
  FeatureScriptCheckResult,
  NativeFeature,
} from "./featurescriptCheck.ts";

export const CadHierarchyInput = Schema.Struct({
  parentOccurrenceId: Schema.optionalKey(CadHash),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type CadHierarchyInput = typeof CadHierarchyInput.Type;
export const CadHierarchyEntry = Schema.Struct({
  occurrenceId: CadHash,
  name: Schema.String,
  kind: Schema.Literals(["assembly", "part-studio", "part", "unsupported"]),
  hasChildren: Schema.Boolean,
  visible: Schema.Boolean,
  suppressed: Schema.Boolean,
  // Parts only, when Onshape supplied them. Mass is per occurrence, not rolled up.
  material: Schema.optionalKey(Schema.String),
  massKg: Schema.optionalKey(Schema.Number),
});
export type CadHierarchyEntry = typeof CadHierarchyEntry.Type;
/** One page of one parent's children. Every entry shares `parentOccurrenceId`; null is the top level. */
export const CadHierarchyResult = Schema.Struct({
  revision: Schema.Int,
  snapshotId: CadSnapshotId,
  parentOccurrenceId: Schema.NullOr(CadHash),
  entries: Schema.Array(CadHierarchyEntry),
  nextCursor: Schema.NullOr(Schema.String),
});
export type CadHierarchyResult = typeof CadHierarchyResult.Type;
export const CAD_CHECK_NAMES = [
  "drivetrain",
  "mesh-interference",
  "overlapping-bounds",
  "coincident-instances",
  "degenerate-geometry",
  "compression",
  "travel",
] as const;
export const CadCheckName = Schema.Literals(CAD_CHECK_NAMES);
export type CadCheckName = typeof CadCheckName.Type;
const Direction3 = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);
const MovingOccurrenceIds = Schema.Array(CadHash).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
);
const MechanismName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80));
/**
 * A range of motion the designer stated, for the travel check to sweep. Mates do not reach
 * Cadsense, so the agent names what moves and how. Positions are relative to the modeled pose.
 */
export const CadTravelRange = Schema.Union([
  Schema.Struct({
    motion: Schema.Literal("rotate"),
    name: Schema.optionalKey(MechanismName),
    // Assemblies or parts that move together; everything else in the root stays put.
    movingOccurrenceIds: MovingOccurrenceIds,
    // A shaft, bearing, or tube on the pivot. Its fitted axis closest to `axis` is the hinge line.
    pivotOccurrenceId: CadHash,
    // World direction of the hinge. Positive angles turn by the right-hand rule about it.
    axis: Direction3,
    fromDegrees: Schema.Finite.check(Schema.isBetween({ minimum: -360, maximum: 360 })),
    toDegrees: Schema.Finite.check(Schema.isBetween({ minimum: -360, maximum: 360 })),
  }),
  Schema.Struct({
    motion: Schema.Literal("slide"),
    name: Schema.optionalKey(MechanismName),
    movingOccurrenceIds: MovingOccurrenceIds,
    // World direction of travel; positive positions move along it.
    direction: Direction3,
    fromMeters: Schema.Finite.check(Schema.isBetween({ minimum: -3, maximum: 3 })),
    toMeters: Schema.Finite.check(Schema.isBetween({ minimum: -3, maximum: 3 })),
  }),
]);
export type CadTravelRange = typeof CadTravelRange.Type;
/** How far each roller or wheel should press into the game piece, as the designer stated it. */
export const CadCompressionIntent = Schema.Struct({
  minimumMeters: Schema.Finite.check(Schema.isBetween({ minimum: -0.1, maximum: 0.5 })),
  maximumMeters: Schema.Finite.check(Schema.isBetween({ minimum: -0.1, maximum: 0.5 })),
});
export type CadCompressionIntent = typeof CadCompressionIntent.Type;
export const CadChecksInput = Schema.Struct({
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  checks: Schema.optionalKey(Schema.Array(CadCheckName).check(Schema.isMinLength(1))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  // Stated intent. Without `checks`, only the checks that read it run; with `checks`, each adds
  // its check to the selection.
  compression: Schema.optionalKey(CadCompressionIntent),
  travel: Schema.optionalKey(
    Schema.Array(CadTravelRange).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  ),
});
export type CadChecksInput = typeof CadChecksInput.Type;
const CadCheckOccurrence = Schema.Struct({ occurrenceId: CadHash, name: Schema.String });
const Meters3 = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]);
/** Deterministic leads for the agent to verify visually. Every number is in meters. */
export const CadCheckFinding = Schema.Union([
  Schema.Struct({
    check: Schema.Literal("mesh-interference"),
    occurrences: Schema.Array(CadCheckOccurrence),
    // Cubic meters of solid shared by both parts, from exact mesh booleans.
    intersectionVolume: Schema.Number,
    // Intersection volume divided by the smaller solid's volume.
    intersectionFraction: Schema.Number,
    // Both parts sit in one subassembly below the root, such as a vendor kit's own screw and nut.
    withinSubassembly: Schema.Boolean,
    // The overlap in plain words: a likely duplicate, a collision, or a usually intended overlap.
    reading: Schema.String,
  }),
  Schema.Struct({
    check: Schema.Literal("drivetrain"),
    kind: Schema.Literals([
      "power-path",
      "unpowered",
      "gear-mesh",
      "loop",
      "loop-length",
      "shaft-support",
      "stacked-shafts",
      "motor-mount",
      "collision",
    ]),
    // True when the drive will not work as modeled; false for traced facts such as ratios.
    problem: Schema.Boolean,
    summary: Schema.String,
    occurrences: Schema.Array(CadCheckOccurrence),
  }),
  Schema.Struct({
    check: Schema.Literal("overlapping-bounds"),
    occurrences: Schema.Array(CadCheckOccurrence),
    overlapSize: Meters3,
    overlapVolume: Schema.Number,
    // Overlap volume divided by the smaller box volume; 1 means one box lies inside the other.
    overlapFraction: Schema.Number,
    contained: Schema.Boolean,
  }),
  Schema.Struct({
    check: Schema.Literal("coincident-instances"),
    occurrences: Schema.Array(CadCheckOccurrence),
    maxDeviation: Schema.Number,
  }),
  Schema.Struct({
    check: Schema.Literal("degenerate-geometry"),
    occurrences: Schema.Array(CadCheckOccurrence),
    size: Schema.NullOr(Meters3),
  }),
  Schema.Struct({
    check: Schema.Literal("compression"),
    // The roller or wheel, then the game piece.
    occurrences: Schema.Array(CadCheckOccurrence),
    // How far the roller reaches into the piece as modeled; negative is the gap between them.
    depth: Schema.Number,
    // Whether depth falls in the stated compression; null when none was stated.
    withinIntent: Schema.NullOr(Schema.Boolean),
    reading: Schema.String,
  }),
  Schema.Struct({
    check: Schema.Literal("travel"),
    // sweep: what was swept. collision: a part that stays put and is hit inside the stated range.
    // stop: the first part hit past one end. no-stop: nothing in the model stops the motion past
    // that end.
    kind: Schema.Literals(["sweep", "collision", "stop", "no-stop"]),
    // True only for a collision inside the stated range.
    problem: Schema.Boolean,
    // First and last sampled positions with the contact, in degrees for rotate and meters for
    // slide; null for sweep and no-stop.
    positions: Schema.NullOr(Schema.Tuple([Schema.Number, Schema.Number])),
    summary: Schema.String,
    // collision and stop: the part hit, then the moving parts that reach it, deepest first.
    // sweep and no-stop: what was asked to move, then the pivot.
    occurrences: Schema.Array(CadCheckOccurrence),
  }),
]);
export type CadCheckFinding = typeof CadCheckFinding.Type;
const Point3 = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]);
/**
 * A ready cad_comments_publish item for one defect the checks proved. The agent may reword or drop
 * it. `placements` is server-internal: where the checks proved the defect is, one per affected
 * part, which the provider turns into inspected point targets before the agent sees the draft. The
 * agent sees point targets (with inspection images) or the whole-part targets.
 */
export const CadCheckDraft = Schema.Struct({
  kind: Schema.Literal("new"),
  publicationKey: Schema.String,
  inspectedSnapshotId: CadSnapshotId,
  title: Schema.String,
  body: Schema.String,
  severity: CadCommentSeverity,
  category: CadCommentCategory,
  targets: Schema.Array(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("part"),
        label: Schema.String,
        occurrenceId: CadHash,
        preciseLocationLimitation: Schema.String,
      }),
      Schema.Struct({
        kind: Schema.Literal("point"),
        label: Schema.String,
        candidateId: Schema.String,
        inspectionId: Schema.String,
        confirmationReason: Schema.String,
      }),
    ]),
  ),
  placements: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        // A surface point in the occurrence's own coordinates and the world direction to view it from.
        occurrenceId: CadHash,
        point: Point3,
        normal: Point3,
        // Parts the inspection view shows; everything else is hidden.
        isolate: Schema.Array(CadHash),
        // Where the marker sits, in words, for the agent to confirm against the image.
        expected: Schema.String,
      }),
    ),
  ),
});
export type CadCheckDraft = typeof CadCheckDraft.Type;
export const CadChecksResult = Schema.Struct({
  revision: Schema.Int,
  snapshotId: CadSnapshotId,
  checks: Schema.Array(CadCheckName),
  // What each selected check does and does not prove, stated once per page rather than per finding.
  explanations: Schema.Record(Schema.String, Schema.String),
  findings: Schema.Array(CadCheckFinding),
  // First page only, when the checks proved defects: one publishable item per defect.
  drafts: Schema.optionalKey(Schema.Array(CadCheckDraft)),
  // Which inspection image attached to this result shows each point-target draft's marker.
  draftImages: Schema.optionalKey(
    Schema.Array(Schema.Struct({ publicationKey: Schema.String, image: Schema.Int })),
  ),
  nextCursor: Schema.NullOr(Schema.String),
  summary: Schema.Struct({
    totalFindings: Schema.Int,
    partOccurrences: Schema.Int,
    boundsUnknown: Schema.Int,
    // Parts whose mesh is not a closed solid, so mesh-interference cannot clear or report them.
    meshUnknown: Schema.Int,
    pairsEvaluated: Schema.Int,
    pairBudget: Schema.Int,
    budgetExhausted: Schema.Boolean,
    // Modeled game pieces the compression check measured against; present when it ran.
    gamePieces: Schema.optionalKey(Schema.Int),
  }),
});
export type CadChecksResult = typeof CadChecksResult.Type;
export const CadContextResult = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  state: Schema.NullOr(CadViewState),
  /** The workspace design brief as it is on disk now, or null when the project has none. */
  designBrief: Schema.NullOr(
    Schema.Struct({
      path: Schema.String,
      bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  roots: Schema.Array(
    Schema.Struct({
      rootId: CadHash,
      name: Schema.String,
      kind: Schema.Literals(["assembly", "part-studio"]),
    }),
  ),
  /**
   * For a local CAD file only: whether the file on disk still matches the shown snapshot. When it
   * is "changed", the model is older than the file and the user has to press Sync to import it.
   */
  localFileStatus: Schema.optionalKey(LocalCadSourceStatus),
});
export const CadCaptureInput = Schema.Struct({
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export const CadCaptureResult = Schema.Struct({
  captureId: LooseCadCaptureId,
  rootId: CadHash,
  snapshotId: CadSnapshotId,
  revision: Schema.Int,
  artifact: Schema.Struct({
    path: Schema.String,
    mimeType: Schema.Literal("image/png"),
    width: Schema.Int.check(Schema.isGreaterThan(0)),
    height: Schema.Int.check(Schema.isGreaterThan(0)),
    byteLength: Schema.Int.check(Schema.isGreaterThan(0)),
    createdAt: IsoDateTime,
  }),
  summary: Schema.String,
});

/** Both snapshot IDs default: target to the selected root's current snapshot, base to the newest earlier retained one. */
export const CadDiffInput = Schema.Struct({
  baseSnapshotId: Schema.optionalKey(CadSnapshotId),
  targetSnapshotId: Schema.optionalKey(CadSnapshotId),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type CadDiffInput = typeof CadDiffInput.Type;
export const CadDiffChange = Schema.Literals([
  "moved",
  "geometry-changed",
  "renamed",
  "suppression-changed",
  "visibility-changed",
]);
export type CadDiffChange = typeof CadDiffChange.Type;
/** One occurrence path matched across both snapshots. Added and removed entries carry no changes. */
export const CadDiffEntry = Schema.Struct({
  status: Schema.Literals(["added", "removed", "modified"]),
  occurrencePath: CadSnapshotNode.fields.occurrencePath,
  name: Schema.String,
  previousName: Schema.NullOr(Schema.String),
  kind: CadSnapshotNode.fields.kind,
  baseOccurrenceId: Schema.NullOr(CadHash),
  targetOccurrenceId: Schema.NullOr(CadHash),
  changes: Schema.Array(CadDiffChange),
});
export type CadDiffEntry = typeof CadDiffEntry.Type;
export const CadDiffCounts = Schema.Struct({
  added: Schema.Int,
  removed: Schema.Int,
  modified: Schema.Int,
  moved: Schema.Int,
  geometryChanged: Schema.Int,
  renamed: Schema.Int,
  suppressionChanged: Schema.Int,
  visibilityChanged: Schema.Int,
  unchanged: Schema.Int,
});
export type CadDiffCounts = typeof CadDiffCounts.Type;
export const CadDiffSnapshot = Schema.Struct({
  snapshotId: CadSnapshotId,
  createdAt: IsoDateTime,
  microversionId: OnshapeWorkspaceId,
});
export type CadDiffSnapshot = typeof CadDiffSnapshot.Type;
/** Retention keeps the root's current and rollback snapshots and any this chat's comments inspected. */
export const CadRetainedSnapshot = Schema.Struct({
  ...CadDiffSnapshot.fields,
  retainedBy: Schema.Array(Schema.Literals(["current", "rollback", "comments"])),
  commentNumbers: Schema.Array(Schema.Int),
});
export type CadRetainedSnapshot = typeof CadRetainedSnapshot.Type;
export const CadDiffResult = Schema.Struct({
  rootId: CadHash,
  base: CadDiffSnapshot,
  target: CadDiffSnapshot,
  baseSelection: Schema.String,
  counts: CadDiffCounts,
  entries: Schema.Array(CadDiffEntry),
  nextCursor: Schema.NullOr(Schema.String),
  retainedSnapshots: Schema.Array(CadRetainedSnapshot),
});
export type CadDiffResult = typeof CadDiffResult.Type;

const WorkspaceFile = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
/** A step names a workspace script or one of Onshape's features: one of them, never both. */
const pathOrNative = Schema.makeFilter(
  (step: { readonly path?: string; readonly native?: string }) =>
    (step.path === undefined) !== (step.native === undefined) ||
    "Give path or native: path for a workspace script, native for one of Onshape's features.",
);
/**
 * One feature to run, with inputs as FeatureScript expressions: a feature in a workspace `.fs`
 * file (`path`, `feature`), or one of Onshape's own features by name (`native`).
 */
export const CadFeatureScriptPreviewStep = Schema.Struct({
  path: Schema.optionalKey(WorkspaceFile),
  native: Schema.optionalKey(NativeFeature),
  feature: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  parameters: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isMaxLength(256)),
      // A list input is one expression; a hundred picked waypoints are about 12 KB.
      Schema.String.check(Schema.isMaxLength(64 * 1024)),
    ),
  ),
}).check(pathOrNative);
export type CadFeatureScriptPreviewStep = typeof CadFeatureScriptPreviewStep.Type;
/**
 * The file a step's feature is defined in, as runs report it: its workspace file, or std's own for
 * a native feature, which has no workspace file to open.
 */
export const featureScriptStepPath = (step: {
  readonly path?: string;
  readonly native?: NativeFeature;
}): string => (step.native === undefined ? (step.path ?? "") : `onshape/std/${step.native}.fs`);
export const FEATURESCRIPT_PREVIEW_VIEWS = ["iso", "top", "front", "right"] as const;
/** Runs `before` features, then this one, locally on top of an optional workspace STEP `base`. */
export const CadFeatureScriptPreviewInput = Schema.Struct({
  ...CadFeatureScriptPreviewStep.fields,
  before: Schema.optionalKey(
    Schema.Array(CadFeatureScriptPreviewStep).check(Schema.isMaxLength(16)),
  ),
  base: Schema.optionalKey(WorkspaceFile),
  view: Schema.optionalKey(Schema.Literals(FEATURESCRIPT_PREVIEW_VIEWS)),
  /** Requirements read before and after this feature; a fix needs at least one, all passing. */
  checks: Schema.optionalKey(Schema.Array(FeatureScriptCheck).check(Schema.isMaxLength(10))),
}).check(pathOrNative);
export type CadFeatureScriptPreviewInput = typeof CadFeatureScriptPreviewInput.Type;
export const FEATURESCRIPT_PREVIEW_STATUSES = [
  "OK",
  "INFO",
  "WARNING",
  "ERROR",
  "INVALID",
  "STOPPED",
] as const;
export type FeatureScriptPreviewStatus = (typeof FEATURESCRIPT_PREVIEW_STATUSES)[number];
/** A line in a workspace script; line and column start at 1. */
export const FeatureScriptLocation = Schema.Struct({
  path: Schema.String,
  line: Schema.Int,
  column: Schema.Int,
});
export type FeatureScriptLocation = typeof FeatureScriptLocation.Type;
/**
 * The first thing that went wrong: a syntax error, the cause of the first failed feature, or why the
 * preview stopped. A failure inside std is located at the user's line that called into it.
 */
export const FeatureScriptFailure = Schema.Struct({
  message: Schema.String,
  location: Schema.NullOr(FeatureScriptLocation),
  /** The local runtime can't run something the script calls, such as `opImportForeign`. */
  unsupported: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type FeatureScriptFailure = typeof FeatureScriptFailure.Type;
export const CadFeatureScriptPreviewResult = Schema.Struct({
  /**
   * The worst feature status. INVALID: the script didn't load (syntax errors, a missing feature, a
   * bad parameter or base file). STOPPED: the preview timed out or its worker crashed.
   */
  status: Schema.Literals(FEATURESCRIPT_PREVIEW_STATUSES),
  /**
   * This run, for `cad_comments_publish` to attach as a fix. Null when it ran for no chat, or its record
   * could not be written. Runs
   * are kept until 50 newer ones replace them.
   */
  runId: Schema.NullOr(Schema.String),
  /** Inputs, outcome and cause per feature, and the resulting solids, as plain text. */
  summary: Schema.String,
  failure: Schema.NullOr(FeatureScriptFailure),
  changes: Schema.NullOr(FeatureScriptChanges),
  /** The input's checks, in order, read before and after the feature. */
  checks: Schema.Array(FeatureScriptCheckResult),
  features: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      feature: Schema.String,
      typeName: Schema.String,
      status: Schema.Literals(["OK", "INFO", "WARNING", "ERROR", "NOT_RUN"]),
      message: Schema.NullOr(Schema.String),
      cause: Schema.NullOr(Schema.String),
    }),
  ),
  solids: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      createdBy: Schema.String,
      /** The name the script gave it with setProperty. */
      name: Schema.NullOr(Schema.String),
      volumeMm3: Schema.Number,
      /** Axis-aligned bounding box. */
      boundsMm: Schema.Struct({
        min: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
        max: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
      }),
      faces: Schema.Int,
      edges: Schema.Int,
      vertices: Schema.Int,
    }),
  ),
  /** PNGs of every view, result.glb and report.json, when the features ran. */
  artifacts: Schema.NullOr(
    Schema.Struct({
      directory: Schema.String,
      image: Schema.String,
      view: Schema.Literals(FEATURESCRIPT_PREVIEW_VIEWS),
    }),
  ),
});
export type CadFeatureScriptPreviewResult = typeof CadFeatureScriptPreviewResult.Type;

/** Live tool feedback includes the rendered pose; historical capture records keep their own pose. */
export const CadCaptureToolResult = Schema.Struct({
  ...CadCaptureResult.fields,
  cameraPose: CadCameraPose,
});

/**
 * Provider adapters share this closed set. Remote CAD operations are deliberately absent. Each
 * input must encode as a plain JSON object schema (no top-level union); the server's
 * cadToolDefinitions refuses anything else.
 */
export const CAD_TOOL_INPUTS = {
  cad_comments_list: CadCommentsListInput,
  cad_comment_locate: CadCommentLocateInput,
  cad_comment_inspect: CadCommentInspectInput,
  cad_comments_publish: CadCommentsPublishToolInput,
  // cad_context takes no arguments. An empty Struct would encode as "object or array".
  cad_context: Schema.Record(Schema.String, Schema.Unknown),
  cad_hierarchy: CadHierarchyInput,
  cad_checks: CadChecksInput,
  cad_diff: CadDiffInput,
  cad_measure: CadMeasureToolInput,
  cad_find_parts: CadFindPartsInput,
  cad_drive_options: CadDriveOptionsInput,
  cad_update_view: CadUpdateViewInput,
  cad_capture: CadCaptureInput,
  cad_part_drawing: CadPartDrawingInput,
  cad_featurescript_preview: CadFeatureScriptPreviewInput,
  cad_brief_propose: CadBriefProposeInput,
} as const;
