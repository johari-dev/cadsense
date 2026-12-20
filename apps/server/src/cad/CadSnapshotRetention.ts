import type { CadSnapshotId, ProjectId } from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { CadSnapshotStore } from "./CadSnapshotStore.ts";

/**
 * Current and rollback pointers own retention. The store independently fences active pins and
 * acquisitions.
 *
 * `baselines` are snapshots a sync keeps as the base of its next one: the last snapshot each
 * Onshape route made of a root (`OnshapeSnapshotAcquisition.baselines`). A route's next sync of
 * an edit takes every part that did not change from it, so without it that sync downloads the
 * whole model again. One is kept while its root is a root of a project that is not removed, so a
 * root keeps at most two more snapshots than its current and rollback ones, one for each route.
 */
export const pruneCadSnapshots = Effect.fn("pruneCadSnapshots")(function* (
  projectId?: ProjectId,
  baselines: readonly string[] = [],
) {
  const store = yield* CadSnapshotStore;
  const query = yield* ProjectionSnapshotQuery;
  // Enumerate first: a concurrently published snapshot cannot become a deletion candidate.
  const stored = yield* store.list();
  const model = yield* query.getCommandReadModel();
  const protectedIds = model.projects
    // Removal records the user's keep-or-delete choice in `cad.storage`, and a removed project keeps
    // what it chose. A deleted local CAD project without that record was deleted outright, which
    // only older event logs hold (`project.delete` now refuses one), so its snapshots are garbage.
    .filter((project) => !(project.localCadSource && project.deletedAt && !project.cad?.storage))
    .flatMap(
      (project) =>
        project.cad?.roots.flatMap((root) =>
          [root.current?.snapshotId, root.rollback?.snapshotId].filter(
            (id): id is CadSnapshotId => id !== undefined,
          ),
        ) ?? [],
    );
  // A comment keeps the snapshot it was made on while its thread stays and its project's CAD does:
  // an active project, or a removed one whose removal kept its CAD. Deleting the CAD takes them.
  const keepsCad = new Set(
    model.projects
      .filter(
        (project) =>
          project.deletedAt === null ||
          (project.cad?.storage !== undefined && !project.cad.storage.deleteCad),
      )
      .map((project) => project.id),
  );
  for (const comment of model.cadComments ?? []) {
    const thread = model.threads.find((t) => t.id === comment.threadId && t.deletedAt === null);
    if (thread && keepsCad.has(thread.projectId)) protectedIds.push(comment.snapshotId);
  }
  const liveRoots = new Set(
    model.projects
      .filter((project) => project.deletedAt === null)
      .flatMap(
        (project) => project.cad?.roots.map((root) => `${project.id}\0${root.rootId}`) ?? [],
      ),
  );
  const held = new Set(baselines);
  for (const snapshot of stored)
    if (held.has(snapshot.snapshotId) && liveRoots.has(`${snapshot.projectId}\0${snapshot.rootId}`))
      protectedIds.push(snapshot.snapshotId);
  const protectedSet = new Set(protectedIds);
  const operatingProjects = new Set(
    model.projects.filter((project) => project.cad?.operation).map((project) => project.id),
  );
  const obsolete = stored.filter(
    (snapshot) =>
      (projectId === undefined || snapshot.projectId === projectId) &&
      !operatingProjects.has(snapshot.projectId) &&
      !protectedSet.has(snapshot.snapshotId),
  );
  if (obsolete.length > 0)
    yield* store.remove(
      obsolete.map((snapshot) => snapshot.snapshotId),
      protectedIds,
    );
});
