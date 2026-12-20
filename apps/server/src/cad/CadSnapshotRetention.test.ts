import {
  CadOperationId,
  CadSnapshotId,
  initialCadProjectState,
  OnshapeElementId,
  OnshapeWorkspaceId,
  ProjectId,
  type OrchestrationReadModel,
} from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { CadSnapshotStore, CadSnapshotStoreError } from "./CadSnapshotStore.ts";
import { pruneCadSnapshots } from "./CadSnapshotRetention.ts";

const unused = () => Effect.die("Unexpected test operation");
const projectId = ProjectId.make("retained-project");
const otherId = ProjectId.make("other-project");
const now = "2026-09-05T00:00:00Z";
const snapshot = {
  current: CadSnapshotId.make("00000000-0000-4000-8000-000000000001"),
  rollback: CadSnapshotId.make("00000000-0000-4000-8000-000000000002"),
  obsolete: CadSnapshotId.make("00000000-0000-4000-8000-000000000003"),
  other: CadSnapshotId.make("00000000-0000-4000-8000-000000000004"),
};
const metadata = (snapshotId: CadSnapshotId) => ({
  snapshotId,
  microversionId: OnshapeWorkspaceId.make("a".repeat(24)),
  createdAt: now,
  manifestBytes: 1,
  assetBytes: 0,
});
const model: OrchestrationReadModel = {
  snapshotSequence: 0,
  updatedAt: now,
  threads: [],
  projects: [
    {
      id: projectId,
      title: "CAD",
      workspaceRoot: "C:/cad",
      defaultModelSelection: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: now,
      cad: {
        ...initialCadProjectState(),
        roots: [
          {
            rootId: "1".repeat(64),
            elementId: OnshapeElementId.make("a".repeat(24)),
            configuration: "default",
            kind: "assembly",
            current: metadata(snapshot.current),
            rollback: metadata(snapshot.rollback),
            lastOutcome: null,
          },
        ],
      },
    },
  ],
};
const run = (input: {
  operating?: boolean;
  pinned?: boolean;
  targetOnly?: boolean;
  /** The project is not removed, and its root is the one every listed snapshot is of. */
  active?: boolean;
  baselines?: readonly string[];
}) => {
  const removed: string[] = [];
  const protectedIds: string[] = [];
  const query = ProjectionSnapshotQuery.of({
    getCadReviewLearnings: () => Effect.succeed([]),
    getCommandReadModel: () =>
      Effect.succeed(
        input.operating
          ? {
              ...model,
              projects: model.projects.map((project) => ({
                ...project,
                cad: {
                  ...project.cad!,
                  operation: {
                    operationId: CadOperationId.make("00000000-0000-4000-8000-000000000005"),
                    kind: "sync",
                    root: null,
                    startedAt: now,
                  },
                },
              })),
            }
          : input.active
            ? {
                ...model,
                projects: model.projects.map((project) => ({
                  ...project,
                  deletedAt: null,
                  cad: {
                    ...project.cad!,
                    roots: project.cad!.roots.map((root) => ({ ...root, rootId: "root" })),
                  },
                })),
              }
            : model,
      ),
    getProjectShellById: unused,
    getActiveProjectIdByOnshapeSource: unused,
    getSnapshot: unused,
    getShellSnapshot: unused,
    listPendingOnshapeProjects: unused,
    getArchivedShellSnapshot: unused,
    searchThreads: unused,
    getSnapshotSequence: unused,
    getCounts: unused,
    getActiveProjectByWorkspaceRoot: unused,
    getFirstActiveThreadIdByProjectId: unused,
    getThreadShellById: unused,
    getThreadMessage: unused,
    getThreadDetailById: unused,
    getThreadDetailSnapshot: unused,
  });
  const store = CadSnapshotStore.of({
    checkReserve: unused,
    findGeometry: unused,
    findShapes: unused,
    putAsset: unused,
    putThumbnail: unused,
    publish: unused,
    load: unused,
    readAsset: unused,
    withPinned: unused,
    withAcquisition: (effect) => effect,
    list: () =>
      Effect.succeed(
        Object.values(snapshot).map((snapshotId) => ({
          snapshotId,
          projectId: snapshotId === snapshot.other ? otherId : projectId,
          rootId: "root",
          createdAt: now,
          byteLength: 1,
        })),
      ),
    remove: (ids, protectedSnapshots) =>
      Effect.gen(function* () {
        protectedIds.push(...protectedSnapshots);
        if (input.pinned) return yield* new CadSnapshotStoreError({ reason: "busy" });
        removed.push(...ids);
      }),
  });
  return {
    removed,
    protectedIds,
    effect: pruneCadSnapshots(input.targetOnly ? projectId : undefined, input.baselines).pipe(
      Effect.provideService(CadSnapshotStore, store),
      Effect.provideService(ProjectionSnapshotQuery, query),
    ),
  };
};

it.effect("retains current and rollback even for removed projects whose data was kept", () =>
  Effect.gen(function* () {
    const h = run({ targetOnly: true });
    yield* h.effect;
    assert.deepEqual(h.removed, [snapshot.obsolete]);
    assert.deepEqual(h.protectedIds, [snapshot.current, snapshot.rollback]);
  }),
);
it.effect("retains a sync's baseline while its root is a root of a project not removed", () =>
  Effect.gen(function* () {
    const h = run({ targetOnly: true, active: true, baselines: [snapshot.obsolete] });
    yield* h.effect;
    // Nothing else of the project is obsolete, so retention removes nothing.
    assert.deepEqual(h.removed, []);
  }),
);
it.effect("does not retain a baseline of a removed project or of another project's root", () =>
  Effect.gen(function* () {
    const removed = run({ targetOnly: true, baselines: [snapshot.obsolete] });
    yield* removed.effect;
    assert.deepEqual(removed.removed, [snapshot.obsolete]);
    // `other` is of a project that has no such root.
    const elsewhere = run({ active: true, baselines: [snapshot.other] });
    yield* elsewhere.effect;
    assert.sameMembers(elsewhere.removed, [snapshot.obsolete, snapshot.other]);
  }),
);
it.effect("does not collect a project's publication while its operation is still reserved", () =>
  Effect.gen(function* () {
    const h = run({ operating: true });
    yield* h.effect;
    assert.deepEqual(h.removed, [snapshot.other]);
  }),
);
it.effect("defers collection when a snapshot remains actively pinned", () =>
  Effect.gen(function* () {
    const h = run({ pinned: true });
    assert.equal((yield* h.effect.pipe(Effect.flip))._tag, "CadSnapshotStoreError");
    assert.deepEqual(h.removed, []);
  }),
);
