import {
  CadUserOperationError,
  projectSource,
  type CadProjectState,
  type CadSyncRoot,
} from "@cadsense/contracts";
import type { AtomCommandResult } from "@cadsense/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";

import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";

export type CadOperationOutcome = NonNullable<CadProjectState["lastOutcome"]>;
export type CadOperationId = CadOperationOutcome["operationId"];
const isCadUserOperationError = Schema.is(CadUserOperationError);

/**
 * The root one sync downloads: the one the panel shows (`rootId`), in its own configuration.
 * Before anything is shown, or with no `rootId`, the project's own element from the catalog: a
 * local project's linked file, or the Onshape element its link named, in the project's
 * configuration. Null when there is nothing to sync.
 */
export function cadSyncTarget(project: Project, rootId: string | null): CadSyncRoot | null {
  const cad = project.cad;
  const root = cad?.roots.find((entry) => entry.rootId === rootId);
  if (root)
    return { elementId: root.elementId, kind: root.kind, configuration: root.configuration };
  const element = cad?.catalog?.sourceElement;
  if (!element) return null;
  const source = projectSource(project);
  switch (source.kind) {
    // The catalog names a local project's file even when its first import failed.
    case "local-cad":
      return { elementId: element.elementId, kind: "assembly", configuration: "default" };
    case "onshape": {
      const entry = cad?.catalog?.roots.find((item) => item.elementId === element.elementId);
      if (!entry) return null;
      return {
        elementId: entry.elementId,
        kind: entry.kind,
        configuration: source.source.configuration || "default",
      };
    }
    case "folder":
      return null;
  }
}

/**
 * What one sync of the panel does: sync a root, or first refresh the catalog of an Onshape
 * project that was never refreshed, as only the catalog says whether its linked element is an
 * Assembly or a Part Studio. Null when there is nothing to sync.
 */
export function cadSyncPlan(
  project: Project,
  rootId: string | null,
): { kind: "sync"; root: CadSyncRoot } | { kind: "discover" } | null {
  const root = cadSyncTarget(project, rootId);
  if (root) return { kind: "sync", root };
  if (project.onshapeSource?.elementId && !project.cad?.catalog) return { kind: "discover" };
  return null;
}

/**
 * The CAD version of the project's root for `root` (one element in one configuration): its
 * current snapshot's microversion, or null with none. A re-import of unchanged CAD can write a
 * new snapshot, but its microversion stays the same: the Onshape document's, or a hash of the
 * local file's bytes.
 */
export const cadRootVersion = (project: Project, root: CadSyncRoot): string | null =>
  project.cad?.roots.find(
    (entry) => entry.elementId === root.elementId && entry.configuration === root.configuration,
  )?.current?.microversionId ?? null;

/** Why the server refused to start a CAD operation. Busy and throttled are expected, so they explain. */
export function refusedDescription(cause: unknown): string {
  if (isCadUserOperationError(cause) && cause.reason === "busy")
    return "CAD is busy. Wait for agent runs and the current CAD operation to finish.";
  if (isCadUserOperationError(cause) && cause.reason === "throttled")
    return "Onshape is limiting requests. Try again in a few minutes.";
  return cause instanceof Error && cause.message ? cause.message : "The sync could not start.";
}

/**
 * A CAD operation that ended, and the project as it was then. `outcome` is its own outcome, or
 * null when it is over but the server kept none of it (`cadOperationEnd`).
 */
export interface CadOperationSettled {
  readonly outcome: CadOperationOutcome | null;
  readonly project: Project;
}

/** A started operation, with a promise of its end, or the start the server refused. */
export type CadOperationStart =
  | {
      readonly kind: "started";
      readonly operationId: CadOperationId;
      readonly settled: Promise<CadOperationSettled>;
    }
  | { readonly kind: "refused"; readonly result: AtomCommandResult<unknown, unknown> };

/** What the waiters read of a project's CAD state. */
interface WatchedCad {
  readonly operation: { readonly operationId: CadOperationId } | null;
  readonly lastOutcome: CadOperationOutcome | null;
  readonly roots: ReadonlyArray<{ readonly lastOutcome: CadOperationOutcome | null }>;
}
type CadState = WatchedCad | null | undefined;
/**
 * The outcomes the server keeps: the project's last, and each root's last. A sync's outcome
 * stays on its root after another operation, a discover or a sync of another root, replaced the
 * project's.
 */
const keptOutcomes = (cad: CadState): CadOperationOutcome[] =>
  cad
    ? [cad.lastOutcome, ...cad.roots.map((root) => root.lastOutcome)].filter(
        (outcome): outcome is CadOperationOutcome => outcome !== null,
      )
    : [];

/** One started operation a caller waits on. */
interface CadOperationWatch {
  readonly operationId: CadOperationId;
  /** The outcomes kept when the operation was asked for: none of them is its end. */
  readonly before: ReadonlySet<CadOperationId>;
  /** Whether the project has shown the operation running. */
  seenRunning: boolean;
}

/**
 * How the watched operation stands in `cad`: its own outcome, "running", "lost" when it is over
 * but the server kept no outcome of it, or null while the project does not show it yet.
 *
 * A project runs one operation at a time, so the operation is over once the project showed it
 * running and no longer does, or keeps an outcome newer than the ask. So a client that missed
 * the end (it reconnected after the desktop ran another sync of the same root) still learns it.
 */
function cadOperationEnd(
  cad: CadState,
  watch: CadOperationWatch,
): CadOperationOutcome | "running" | "lost" | null {
  const kept = keptOutcomes(cad);
  const own = kept.find((outcome) => outcome.operationId === watch.operationId);
  if (own) return own;
  if (cad?.operation?.operationId === watch.operationId) return "running";
  if (watch.seenRunning || kept.some((outcome) => !watch.before.has(outcome.operationId)))
    return "lost";
  return null;
}

/**
 * The started operations callers wait on, settled from each project update (`update`). Each
 * waiter settles once, with its own outcome or with none (`cadOperationEnd`), and the project
 * that showed it.
 */
export function cadOperationWaiters<P extends { readonly cad?: CadState } = Project>() {
  type Settled = { readonly outcome: CadOperationOutcome | null; readonly project: P };
  const waiting = new Map<
    CadOperationId,
    { readonly watch: CadOperationWatch; readonly resolve: (settled: Settled) => void }
  >();
  /** Settles `watch` if `project` shows its end. Whether it settled. */
  const settle = (watch: CadOperationWatch, resolve: (settled: Settled) => void, project: P) => {
    const end = cadOperationEnd(project.cad, watch);
    if (end === "running") watch.seenRunning = true;
    if (end === null || end === "running") return false;
    waiting.delete(watch.operationId);
    resolve({ outcome: end === "lost" ? null : end, project });
    return true;
  };
  return {
    /** The ids of the outcomes `project` keeps, taken before an operation is asked for. */
    kept: (project: P): ReadonlySet<CadOperationId> =>
      new Set(keptOutcomes(project.cad).map((outcome) => outcome.operationId)),
    /** The end of `operationId`. `project` is the latest: a short operation may be over already. */
    wait: (operationId: CadOperationId, before: ReadonlySet<CadOperationId>, project: P) =>
      new Promise<Settled>((resolve) => {
        const watch: CadOperationWatch = { operationId, before, seenRunning: false };
        if (!settle(watch, resolve, project)) waiting.set(operationId, { watch, resolve });
      }),
    /** Settles every waiter whose end `project` shows. */
    update: (project: P) => {
      for (const { watch, resolve } of [...waiting.values()]) settle(watch, resolve, project);
    },
  };
}

/**
 * Starts the project's CAD operations, the way the panel's Sync button and the sidebar's sync
 * before a message both do: `sync` downloads one root again, `discover` refreshes the catalog.
 * Each start resolves once the server answers it, and a started one carries `settled`, which
 * resolves once the project shows that operation's end (`cadOperationWaiters`), with the project
 * as it was then. A caller that goes away leaves its promise pending.
 */
export function useCadSync(project: Project) {
  const start = useAtomCommand(onshapeProjectEnvironment.startCadOperation, {
    reportFailure: false,
  });
  const [waiters] = useState(() => cadOperationWaiters<Project>());
  const latest = useRef(project);
  latest.current = project;
  const cad = project.cad;
  useEffect(() => {
    waiters.update(latest.current);
  }, [cad]);

  const run = async (
    input: { readonly kind: "sync"; readonly root: CadSyncRoot } | { readonly kind: "discover" },
  ): Promise<CadOperationStart> => {
    const before = waiters.kept(latest.current);
    const result = await start({
      environmentId: project.environmentId,
      input: { projectId: project.id, ...input },
    });
    if (result._tag !== "Success") return { kind: "refused", result };
    const { operationId } = result.value;
    return {
      kind: "started",
      operationId,
      settled: waiters.wait(operationId, before, latest.current),
    };
  };
  return {
    sync: (root: CadSyncRoot) => run({ kind: "sync", root }),
    discover: () => run({ kind: "discover" }),
  };
}
