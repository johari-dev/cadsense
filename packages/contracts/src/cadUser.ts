import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";
import { CadOperationId } from "./cadLifecycle.ts";
import { CadRootKind } from "./cad.ts";
import { OnshapeElementId, OnshapeWorkspaceId } from "./onshape.ts";

/** One root a sync downloads: an element of the document, in one configuration. */
export const CadSyncRoot = Schema.Struct({
  elementId: OnshapeElementId,
  kind: CadRootKind,
  configuration: Schema.String.check(Schema.isMaxLength(4096)),
});
export type CadSyncRoot = typeof CadSyncRoot.Type;

export const CadUserStartInput = Schema.Union([
  Schema.Struct({ projectId: ProjectId, kind: Schema.Literal("discover") }),
  Schema.Struct({ projectId: ProjectId, kind: Schema.Literal("sync"), root: CadSyncRoot }),
]);
export type CadUserStartInput = typeof CadUserStartInput.Type;
export const CadUserOperationInput = Schema.Struct({
  projectId: ProjectId,
  operationId: CadOperationId,
});
export const CadUserStartResult = Schema.Struct({ operationId: CadOperationId });
export const CadUserEnabledInput = Schema.Struct({ projectId: ProjectId, enabled: Schema.Boolean });
export class CadUserOperationError extends Schema.TaggedErrorClass<CadUserOperationError>()(
  "CadUserOperationError",
  {
    reason: Schema.Literals([
      "busy",
      "throttled",
      "not-found",
      "unavailable",
      "invalid-root",
      "disk-space",
      "operation-failed",
    ]),
  },
) {}

/**
 * Asks whether an Onshape project's document changed since `root`'s current snapshot, through a
 * browser only. The sidebar asks it before it sends a message.
 */
export const OnshapeSourceCheckInput = Schema.Struct({ projectId: ProjectId, root: CadSyncRoot });
export type OnshapeSourceCheckInput = typeof OnshapeSourceCheckInput.Type;

/**
 * Why a check could not tell:
 *
 * - "no-browser": the project reads with a key only, or no browser could serve the read. A key
 *   is never asked, as the check would spend it on every message.
 * - "no-snapshot": the root has no current snapshot to compare with, or the project is gone.
 * - "failed": the browser's read failed, or took too long.
 */
export const OnshapeSourceUnknownReason = Schema.Literals(["no-browser", "no-snapshot", "failed"]);
export type OnshapeSourceUnknownReason = typeof OnshapeSourceUnknownReason.Type;

/**
 * Whether the document changed since the root's current snapshot. "changed" and "unchanged" name
 * the Onshape revision (the document's microversion) the check read, so a client can remember the
 * revision it was told about. "unknown" says why it could not tell.
 */
export const OnshapeSourceCheckResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["changed", "unchanged"]),
    revision: OnshapeWorkspaceId,
  }),
  Schema.Struct({ status: Schema.Literal("unknown"), reason: OnshapeSourceUnknownReason }),
]);
export type OnshapeSourceCheckResult = typeof OnshapeSourceCheckResult.Type;
