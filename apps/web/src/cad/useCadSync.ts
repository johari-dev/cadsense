import {
  CadUserOperationError,
  projectSource,
  type CadProjectState,
  type CadSyncRoot,
} from "@cadsense/contracts";
import type { AtomCommandResult } from "@cadsense/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useEffect, useRef } from "react";

import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";

export type CadOperationOutcome = NonNullable<CadProjectState["lastOutcome"]>;
type CadOperationId = CadOperationOutcome["operationId"];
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

/** A CAD operation the server recorded the end of, and the project as it was then. */
export interface CadOperationSettled {
  readonly outcome: CadOperationOutcome;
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

/**
 * Starts the project's CAD operations, the way the panel's Sync button and the sidebar's sync
 * before a message both do: `sync` downloads one root again, `discover` refreshes the catalog.
 * Each start resolves once the server answers it, and a started one carries `settled`, which
 * resolves when the server records that operation's outcome (`project.cad.lastOutcome`), with the
 * project as it was then. An outcome of another operation resolves nothing. A caller that goes
 * away leaves its promise pending.
 */
export function useCadSync(project: Project) {
  const start = useAtomCommand(onshapeProjectEnvironment.startCadOperation, {
    reportFailure: false,
  });
  // Operations started here, by id, until their outcome arrives.
  const waiting = useRef(new Map<CadOperationId, (settled: CadOperationSettled) => void>());
  const latest = useRef(project);
  latest.current = project;
  const outcome = project.cad?.lastOutcome ?? null;
  useEffect(() => {
    if (!outcome) return;
    const resolve = waiting.current.get(outcome.operationId);
    if (!resolve) return;
    waiting.current.delete(outcome.operationId);
    resolve({ outcome, project: latest.current });
  }, [outcome]);

  const run = async (
    input: { readonly kind: "sync"; readonly root: CadSyncRoot } | { readonly kind: "discover" },
  ): Promise<CadOperationStart> => {
    const result = await start({
      environmentId: project.environmentId,
      input: { projectId: project.id, ...input },
    });
    if (result._tag !== "Success") return { kind: "refused", result };
    const { operationId } = result.value;
    const settled = new Promise<CadOperationSettled>((resolve) => {
      // A short operation can end before its start's answer arrives.
      const known = latest.current.cad?.lastOutcome;
      if (known?.operationId === operationId) resolve({ outcome: known, project: latest.current });
      else waiting.current.set(operationId, resolve);
    });
    return { kind: "started", operationId, settled };
  };
  return {
    sync: (root: CadSyncRoot) => run({ kind: "sync", root }),
    discover: () => run({ kind: "discover" }),
  };
}
