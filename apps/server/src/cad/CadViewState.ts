import {
  CAD_DEFAULT_GHOST_OPACITY,
  CadUpdateViewInput,
  CadViewError,
  CadViewState,
  projectSource,
  type CadSnapshotManifest,
  type ProjectSource,
  type ProjectSourceFields,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  indexCadSnapshot,
  isUnresolvedCadNode,
  revealCadOccurrences,
} from "@cadsense/shared/cadScene";
import { clip } from "@cadsense/shared/String";
import { localCadElementId } from "../localCad/LocalCadFiles.ts";
export { indexCadSnapshot } from "@cadsense/shared/cadScene";

const invalid = () => new CadViewError({ reason: "invalid-operation" });

/**
 * The root a thread opens when it has no saved view: the project's linked Onshape element or
 * chosen local CAD file, else its only root. The panel and agent tools share this so an agent
 * always sees what the user sees. An Onshape link without a configuration stores "", which syncs
 * as Onshape's "default". A local file links in "default", the configuration it was saved in, as
 * the project imports it. Its other SolidWorks configurations are roots of their own, chosen in
 * the panel.
 */
export const defaultCadRoot = <
  R extends { readonly elementId: string; readonly configuration: string },
>(
  project: ProjectSourceFields,
  roots: readonly R[],
): R | undefined => {
  const linked = linkedRoot(projectSource(project));
  return (
    roots.find(
      (root) =>
        linked?.elementId !== undefined &&
        root.elementId === linked.elementId &&
        root.configuration === (linked.configuration || "default"),
    ) ?? (roots.length === 1 ? roots[0] : undefined)
  );
};

/** The element and configuration a project's source names, if it names one. */
const linkedRoot = (
  source: ProjectSource,
): { readonly elementId?: string; readonly configuration: string } | undefined => {
  switch (source.kind) {
    case "onshape":
      return source.source;
    case "local-cad":
      return { elementId: localCadElementId(source.source.filePath), configuration: "default" };
    case "folder":
      return undefined;
  }
};

/**
 * Serialized budget for one page of a paged CAD tool result. It stays well under Claude's MCP
 * output limit, because Claude saves a larger result to a file that the agent can only read with a
 * shell command waiting on a permission prompt.
 */
export const CAD_TOOL_PAGE_BYTES = 32 * 1024;

/** Decodes agent input, returning the schema's field errors so the agent can correct and retry. */
export const decodeCadToolInput = <S extends Schema.Top>(schema: S, input: unknown) =>
  Schema.decodeUnknownEffect(schema)(input, { errors: "all" }).pipe(
    Effect.mapError(
      (cause) =>
        new CadViewError({ reason: "invalid-operation", details: clip(cause.message, 4000) }),
    ),
  );

/**
 * A stale expectedRevision or snapshotId. Every view update bumps the revision, so agents that read
 * it once from cad_context fall behind; the details name the current values to retry with.
 */
export const cadRevisionConflict = (current: Pick<CadViewState, "revision" | "snapshotId">) =>
  new CadViewError({
    reason: "revision-conflict",
    details: `The view is at revision ${current.revision} on snapshot ${current.snapshotId}. Retry with expectedRevision ${current.revision} and snapshotId ${current.snapshotId}.`,
  });

export const initialCadView = (snapshot: CadSnapshotManifest, revision = 0): CadViewState => ({
  rootId: snapshot.rootId,
  snapshotId: snapshot.snapshotId,
  revision,
  camera: { kind: "preset", preset: "isometric", fit: [] },
  visibility: {},
  isolatedOccurrenceIds: [],
  explosion: 0,
});

/** The complete batch is evaluated privately; callers persist only the returned successful state. */
export const updateCadView = Effect.fn("updateCadView")(function* (
  current: CadViewState,
  input: unknown,
  snapshots: ReadonlyMap<string, CadSnapshotManifest>,
) {
  const update = yield* decodeCadToolInput(CadUpdateViewInput, input);
  if (update.expectedRevision !== current.revision) return yield* cadRevisionConflict(current);
  let state = current;
  let snapshot = snapshots.get(state.rootId);
  if (!snapshot || snapshot.snapshotId !== state.snapshotId)
    return yield* new CadViewError({ reason: "capability-unavailable" });
  let index = indexCadSnapshot(snapshot);
  for (const [position, operation] of update.operations.entries()) {
    const unknown =
      "occurrenceIds" in operation
        ? operation.occurrenceIds.filter((id) => !index.nodes.has(id))
        : [];
    if (unknown.length > 0)
      return yield* new CadViewError({
        reason: "invalid-operation",
        details: `operations[${position}] has occurrence IDs not in the selected root: ${unknown.slice(0, 5).join(", ")}. Read IDs from cad_hierarchy.`,
      });
    switch (operation.type) {
      case "select-root": {
        snapshot = snapshots.get(operation.rootId);
        if (!snapshot) return yield* new CadViewError({ reason: "capability-unavailable" });
        if (snapshot.snapshotId !== state.snapshotId)
          state = initialCadView(snapshot, current.revision);
        index = indexCadSnapshot(snapshot);
        break;
      }
      case "camera-preset":
        state = {
          ...state,
          camera: {
            kind: "preset",
            preset: operation.preset === "iso" ? "isometric" : operation.preset,
            fit: [],
          },
        };
        break;
      case "camera-pose":
        state = { ...state, camera: { kind: "pose", pose: operation.pose, fit: null } };
        break;
      case "fit":
        state = { ...state, camera: { ...state.camera, fit: operation.occurrenceIds } };
        break;
      case "show":
      case "hide": {
        const visibility = { ...state.visibility };
        for (const id of index.subtree(operation.occurrenceIds))
          visibility[id] = operation.type === "show";
        state = { ...state, visibility };
        break;
      }
      case "isolate": {
        const visibility = revealCadOccurrences(index, state, operation.occurrenceIds);
        state = {
          ...state,
          visibility,
          isolatedOccurrenceIds: [...new Set(operation.occurrenceIds)],
        };
        break;
      }
      case "reset-visibility":
        state = { ...state, visibility: {}, isolatedOccurrenceIds: [] };
        break;
      case "highlight":
        state = { ...state, highlightedOccurrenceIds: [...new Set(operation.occurrenceIds)] };
        break;
      case "ghost":
        // Empty occurrenceIds clears ghosting, so it needs no opacity.
        state = {
          ...state,
          ghost:
            operation.occurrenceIds.length === 0
              ? null
              : {
                  occurrenceIds: [...new Set(operation.occurrenceIds)],
                  opacity: operation.opacity ?? CAD_DEFAULT_GHOST_OPACITY,
                },
        };
        break;
      case "section":
        state = { ...state, sectionPlanes: operation.planes };
        break;
      case "reset-inspection":
        state = { ...state, highlightedOccurrenceIds: [], ghost: null, sectionPlanes: [] };
        break;
      case "explode":
        state = { ...state, explosion: operation.amount };
        break;
    }
  }
  if (!Number.isSafeInteger(current.revision + 1)) return yield* invalid();
  return { ...state, revision: current.revision + 1 };
});

/** Idle views adopt a newer root without retaining obsolete occurrence references or geometry pins. */
export const rebaseCadView = (state: CadViewState, snapshot: CadSnapshotManifest): CadViewState => {
  if (state.rootId !== snapshot.rootId) return initialCadView(snapshot, state.revision);
  // An instance the import could not resolve keeps its ID but has no geometry, so a view must not
  // stay isolated or framed on it.
  const ids = new Set(
    snapshot.nodes.filter((node) => !isUnresolvedCadNode(node)).map((node) => node.id),
  );
  const fit = state.camera.fit;
  const framingLost = fit !== null && fit.some((id) => !ids.has(id));
  return {
    ...state,
    snapshotId: snapshot.snapshotId,
    ...(state.highlightedOccurrenceIds
      ? { highlightedOccurrenceIds: state.highlightedOccurrenceIds.filter((id) => ids.has(id)) }
      : {}),
    ...(state.ghost
      ? {
          ghost: {
            ...state.ghost,
            occurrenceIds: state.ghost.occurrenceIds.filter((id) => ids.has(id)),
          },
        }
      : {}),
    visibility: Object.fromEntries(Object.entries(state.visibility).filter(([id]) => ids.has(id))),
    isolatedOccurrenceIds: state.isolatedOccurrenceIds.filter((id) => ids.has(id)),
    camera: framingLost ? { kind: "preset", preset: "isometric", fit: [] } : state.camera,
  };
};
