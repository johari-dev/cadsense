import {
  CadUserOperationError,
  isSolidWorksFile,
  projectSource,
  type CadProjectState,
  type CadUserStartInput,
  type LocalCadSourceStatus,
} from "@cadsense/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@cadsense/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useRef, useState } from "react";
import { ArrowsClockwiseIcon } from "@cadsense/ui/icons";

import { Button } from "@cadsense/ui/button";
import { toastManager } from "../components/ui/toast";
import { useClientSettings } from "../hooks/useSettings";
import { cadProgressEnvironment } from "../state/cadProgress";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";
import { useThreadShells } from "../state/entities";
import { localCadProjectEnvironment } from "../state/localCadProjects";
import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";
import { cadSyncBlocker } from "./CadProjectState";
import { CadSyncApiBadge, CadSyncProgressDescription } from "./CadSyncToast";
import type * as CadSyncSentences from "./CadSyncToast.logic";

type CadSyncRoot = Extract<CadUserStartInput, { kind: "sync" }>["root"];
type CadOperationId = NonNullable<CadProjectState["lastOutcome"]>["operationId"];
type ToastId = ReturnType<typeof toastManager.add>;
const isCadUserOperationError = Schema.is(CadUserOperationError);

/**
 * The root one click syncs: the one the panel shows, in its own configuration. Before anything is
 * shown, the project's own element from the catalog: a local project's linked file, or the Onshape
 * element its link named, in the project's configuration. Null when the panel has nothing to sync.
 */
function cadSyncTarget(project: Project, rootId: string | null): CadSyncRoot | null {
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
 * What one click on the panel's Sync button does: sync a root, or first refresh the catalog of an
 * Onshape project that was never refreshed, as only the catalog says whether its linked element is
 * an Assembly or a Part Studio. Null when the panel has nothing to sync.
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

/** Why a refreshed catalog leaves nothing to sync for the project's linked Onshape element. */
function unsyncableDescription(project: Project): string {
  return project.cad?.catalog?.sourceElement?.status === "missing"
    ? "The Onshape tab this project links to is no longer in the document. Choose CAD in project settings."
    : "The Onshape tab this project links to is not an Assembly or Part Studio. Choose CAD in project settings.";
}

/** Why the server refused to start a CAD operation. Busy and throttled are expected, so they explain. */
export function refusedDescription(cause: unknown): string {
  if (isCadUserOperationError(cause) && cause.reason === "busy")
    return "CAD is busy. Wait for agent runs and the current CAD operation to finish.";
  if (isCadUserOperationError(cause) && cause.reason === "throttled")
    return "Onshape is limiting requests. Try again in a few minutes.";
  return cause instanceof Error && cause.message ? cause.message : "The sync could not start.";
}

/** Keeps a running Onshape sync's loading toast on the step the server reports. */
function CadSyncProgressToast({
  environmentId,
  operationId,
  toastId,
  showApiCalls,
  onshapeHost,
}: {
  environmentId: Project["environmentId"];
  operationId: CadOperationId;
  toastId: ToastId;
  showApiCalls: boolean;
  onshapeHost: string | undefined;
}) {
  const state = useAtomValue(cadProgressEnvironment.watch({ environmentId, input: {} }));
  const progress = AsyncResult.isSuccess(state)
    ? state.value.find((entry) => entry.operationId === operationId)
    : undefined;
  useEffect(() => {
    if (!progress) return;
    toastManager.update(toastId, {
      description: (
        <CadSyncProgressDescription
          progress={progress}
          showApiCalls={showApiCalls}
          onshapeHost={onshapeHost}
        />
      ),
    });
  }, [progress, toastId, showApiCalls, onshapeHost]);
  return null;
}

/**
 * Asks the server whether the local file behind `rootId` changed on disk since its current snapshot.
 * Checks when the shown snapshot changes and whenever the window comes back into focus, which is
 * when someone returns from saving in their CAD program. The answer belongs to the snapshot it was
 * asked about, so a sync never shows the previous snapshot's answer. Null for Onshape projects.
 */
function useLocalSourceStatus(
  project: Project,
  rootId: string | null,
): LocalCadSourceStatus | null {
  const check = useAtomCommand(localCadProjectEnvironment.checkSource, { reportFailure: false });
  const snapshotId =
    project.cad?.roots.find((entry) => entry.rootId === rootId)?.current?.snapshotId ?? null;
  const local = projectSource(project).kind === "local-cad";
  const [answer, setAnswer] = useState<{
    snapshotId: string;
    status: LocalCadSourceStatus;
  } | null>(null);
  useEffect(() => {
    if (!local || !rootId || !snapshotId) return;
    let stale = false;
    const run = async () => {
      const result = await check({
        environmentId: project.environmentId,
        input: { projectId: project.id, rootId },
      });
      if (!stale && result._tag === "Success")
        setAnswer({ snapshotId, status: result.value.status });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void run();
    };
    void run();
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stale = true;
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [check, local, project.environmentId, project.id, rootId, snapshotId]);
  return answer?.snapshotId === snapshotId ? answer.status : null;
}

/**
 * Syncs the CAD the panel shows with one click: downloads it again from Onshape, or re-imports a
 * local file after it was re-exported (a SolidWorks file converts with SolidWorks again). When a
 * local file changed on disk since its import, the button reads "Sync changes" in the accent color. It is
 * disabled while any chat in the project runs, as the server would refuse the sync, and its tooltip
 * names those chats. While an Onshape sync runs, a loading toast shows its step. Once the server
 * records the outcome of a sync it started, that toast (a new one for a local file) says whether
 * the model changed, stayed the same, or failed and why, with one sentence on how it reached
 * Onshape or why it stopped (`CadSyncToast.logic.ts`): through the browser, or with which API key
 * and how many of its yearly calls are left. The running count of calls shows in the loading toast
 * only with `showOnshapeSyncApiCalls`. For an
 * Onshape project that was never refreshed, the click refreshes the catalog and then syncs the
 * linked element. Renders nothing
 * without a root to sync. While `prompted`, the panel's empty state tells the user to press Sync,
 * so the button shows its label in the accent color until the first download.
 */
export function CadSyncButton({
  project,
  rootId,
  disabled,
  prompted,
}: {
  project: Project;
  rootId: string | null;
  disabled: boolean;
  prompted: boolean;
}) {
  const start = useAtomCommand(onshapeProjectEnvironment.startCadOperation, {
    reportFailure: false,
  });
  const threads = useThreadShells();
  const showApiCalls = useClientSettings((settings) => settings.showOnshapeSyncApiCalls);
  const sourceStatus = useLocalSourceStatus(project, rootId);
  // The operation this button started, until the server records its outcome.
  const [started, setStarted] = useState<
    | {
        kind: "sync";
        operationId: CadOperationId;
        root: CadSyncRoot;
        name: string;
        before: string | null;
        // The loading toast of an Onshape sync. Local imports report no progress.
        toastId: ToastId | null;
      }
    | { kind: "discover"; operationId: CadOperationId }
    | null
  >(null);
  const cad = project.cad;
  const outcome = cad?.lastOutcome;
  // A loading toast that no outcome replaced yet. Closed if the button goes away first, as nothing
  // would end its spinner.
  const loadingToast = useRef<ToastId | null>(null);
  useEffect(
    () => () => {
      if (loadingToast.current) toastManager.close(loadingToast.current);
    },
    [],
  );
  /**
   * The CAD version of `root`'s current snapshot (a root is one element in one configuration). A
   * re-import of unchanged CAD can write a new snapshot, but its microversion stays the same: the
   * Onshape document's, or a hash of the local file's bytes.
   */
  const currentVersion = (root: CadSyncRoot) =>
    cad?.roots.find(
      (entry) => entry.elementId === root.elementId && entry.configuration === root.configuration,
    )?.current?.microversionId ?? null;
  const startedVersion = started?.kind === "sync" ? currentVersion(started.root) : null;
  const nameOf = (root: CadSyncRoot) =>
    cad?.catalog?.roots.find((entry) => entry.elementId === root.elementId)?.name ??
    project.localCadSource?.filePath ??
    "CAD";
  /** The toast for a start the server refused, from the start command's settled result. */
  const refused = (name: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: `Could not sync ${name}`,
      description: refusedDescription(squashAtomCommandFailure(result)),
    });
  };
  const sync = async (root: CadSyncRoot) => {
    const name = nameOf(root);
    const before = currentVersion(root);
    const result = await start({
      environmentId: project.environmentId,
      input: { projectId: project.id, kind: "sync", root },
    });
    if (result._tag !== "Success") return refused(name, result);
    const toastId =
      projectSource(project).kind === "onshape"
        ? toastManager.add({
            type: "loading",
            title: `Syncing ${name}`,
            description: "Checking Onshape for changes.",
          })
        : null;
    loadingToast.current = toastId;
    setStarted({
      kind: "sync",
      operationId: result.value.operationId,
      root,
      name,
      before,
      toastId,
    });
  };
  const discover = async () => {
    const result = await start({
      environmentId: project.environmentId,
      input: { projectId: project.id, kind: "discover" },
    });
    if (result._tag === "Success")
      setStarted({ kind: "discover", operationId: result.value.operationId });
    else refused("CAD", result);
  };
  useEffect(() => {
    if (!started || !outcome || outcome.operationId !== started.operationId) return;
    setStarted(null);
    if (started.kind === "discover") {
      if (outcome.status === "failed")
        toastManager.add({
          type: "error",
          title: "Could not sync CAD",
          description: outcome.reason ?? "The CAD catalog could not be refreshed.",
        });
      if (outcome.status !== "succeeded") return;
      // The refreshed catalog now says which kind the linked element is, so the sync can start.
      const root = cadSyncTarget(project, rootId);
      if (root) void sync(root);
      else
        toastManager.add({
          type: "error",
          title: "Could not sync CAD",
          description: unsyncableDescription(project),
        });
      return;
    }
    const { toastId } = started;
    loadingToast.current = null;
    // Replaces the loading toast in place, so one toast follows the sync from start to end.
    const show = (options: Parameters<typeof toastManager.add>[0]) => {
      if (toastId) toastManager.update(toastId, options);
      else toastManager.add(options);
    };
    if (outcome.status !== "failed" && outcome.status !== "succeeded") {
      if (toastId) toastManager.close(toastId);
      return;
    }
    const { name, before } = started;
    // Every chat's saved view of this root moves to the new snapshot (`rebaseCadView`).
    const text = "Chats showing it now show the new revision.";
    const finish = (sentences: typeof CadSyncSentences | null) => {
      // How the sync reached Onshape, in one sentence. None for local CAD.
      const route =
        sentences && outcome.apiCalls ? sentences.cadSyncRouteSentence(outcome.apiCalls) : null;
      // A sync that spent an API key's calls carries the "API" badge; a browser sync none. An
      // error toast keeps its plain text, which its copy button copies.
      const metered = (description: string) =>
        outcome.apiCalls?.route === "api-key" ? (
          <span className="flex items-start gap-1.5">
            <CadSyncApiBadge host={project.onshapeSource?.host} />
            <span>{description}</span>
          </span>
        ) : (
          description
        );
      if (outcome.status === "failed")
        show({
          type: "error",
          title: `Could not sync ${name}`,
          description: sentences
            ? sentences.cadSyncFailureText(outcome, "The sync failed.")
            : (outcome.reason ?? "The sync failed."),
        });
      else if (startedVersion === before)
        show({
          type: "info",
          title: `${name} is already up to date`,
          ...(route ? { description: metered(route) } : {}),
        });
      else
        show({
          type: "success",
          title: `${name} synced`,
          description: route ? metered(`${text} ${route}`) : text,
        });
    };
    // The sentences load with the first finished sync, so they stay out of the app's first chunk.
    import("./CadSyncToast.logic").then(finish, () => finish(null));
  }, [started, outcome, startedVersion]);

  const plan = cadSyncPlan(project, rootId);
  if (!plan) return null;
  const root = plan.kind === "sync" ? plan.root : null;
  const name = root ? nameOf(root) : "CAD";
  const local = projectSource(project).kind === "local-cad";
  const solidWorks = local && isSolidWorksFile(name);
  const syncing = cad?.operation?.kind === "sync" || started?.kind === "discover";
  const blocker = cadSyncBlocker(project, threads);
  const changed = !syncing && sourceStatus === "changed";
  // The accent label marks a sync the panel is asking for: the first one, or a changed file.
  const highlighted = !syncing && (prompted || changed);
  return (
    <>
      {started?.kind === "sync" && started.toastId ? (
        <CadSyncProgressToast
          environmentId={project.environmentId}
          operationId={started.operationId}
          toastId={started.toastId}
          showApiCalls={showApiCalls}
          onshapeHost={project.onshapeSource?.host}
        />
      ) : null}
      <Tooltip>
        {/* A disabled button gets no pointer events, so the span carries the tooltip. */}
        <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
          {/* A muted icon beside the model name, like the header's other controls. It shows a
            label while it runs, and an accent label while the empty state points at it ("Sync")
            or the local file changed on disk ("Sync changes"). */}
          <Button
            size={syncing || highlighted ? "xs" : "icon-xs"}
            variant="ghost-muted"
            className={
              highlighted
                ? "[--control-icon-color:currentColor] bg-(--accent-text)/14 text-(--accent-text) [:hover,[data-pressed]]:bg-(--accent-text)/22 [:hover,[data-pressed]]:text-(--accent-text)"
                : undefined
            }
            aria-label={syncing || highlighted ? undefined : "Sync"}
            disabled={disabled || blocker !== null}
            onClick={() => void (root ? sync(root) : discover())}
          >
            <ArrowsClockwiseIcon />
            {syncing
              ? local
                ? solidWorks
                  ? "Converting…"
                  : "Importing…"
                : "Syncing…"
              : changed
                ? "Sync changes"
                : prompted
                  ? "Sync"
                  : null}
          </Button>
        </TooltipTrigger>
        <TooltipPopup>
          {blocker ??
            (changed
              ? `${name} changed on disk since it was imported. Sync to import the new version.`
              : !local
                ? `Download ${name} from Onshape${root && currentVersion(root) ? " again" : ""}`
                : solidWorks
                  ? `Convert ${name} with SolidWorks again after saving it`
                  : `Import ${name} again after re-exporting it`)}
        </TooltipPopup>
      </Tooltip>
    </>
  );
}
