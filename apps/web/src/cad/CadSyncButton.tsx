import {
  isSolidWorksFile,
  projectSource,
  type CadSyncRoot,
  type LocalCadSourceStatus,
} from "@cadsense/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@cadsense/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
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
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";
import { cadSyncBlocker } from "./CadProjectState";
import { CadSyncApiBadge, CadSyncProgressDescription } from "./CadSyncToast";
import type * as CadSyncSentences from "./CadSyncToast.logic";
import {
  cadRootVersion,
  cadSyncPlan,
  cadSyncTarget,
  refusedDescription,
  useCadSync,
  type CadOperationOutcome,
} from "./useCadSync";

type CadOperationId = CadOperationOutcome["operationId"];
type ToastId = ReturnType<typeof toastManager.add>;

/** Why a refreshed catalog leaves nothing to sync for the project's linked Onshape element. */
function unsyncableDescription(project: Project): string {
  return project.cad?.catalog?.sourceElement?.status === "missing"
    ? "The Onshape tab this project links to is no longer in the document. Choose CAD in project settings."
    : "The Onshape tab this project links to is not an Assembly or Part Studio. Choose CAD in project settings.";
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
 * so the button shows its label in the accent color until the first download. It starts and
 * awaits its operations with `useCadSync`, which the sidebar's sync before a message shares.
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
  const cadSync = useCadSync(project);
  const threads = useThreadShells();
  const showApiCalls = useClientSettings((settings) => settings.showOnshapeSyncApiCalls);
  const sourceStatus = useLocalSourceStatus(project, rootId);
  // The Onshape sync this button started and its loading toast, until its outcome replaces it.
  const [running, setRunning] = useState<{
    operationId: CadOperationId;
    toastId: ToastId;
  } | null>(null);
  // A catalog refresh this button started, until its outcome.
  const [discovering, setDiscovering] = useState(false);
  const cad = project.cad;
  // A loading toast that no outcome replaced yet. Closed if the button goes away first, as nothing
  // would end its spinner.
  const loadingToast = useRef<ToastId | null>(null);
  useEffect(
    () => () => {
      if (loadingToast.current) toastManager.close(loadingToast.current);
    },
    [],
  );
  const nameOf = (root: CadSyncRoot, from: Project = project) =>
    from.cad?.catalog?.roots.find((entry) => entry.elementId === root.elementId)?.name ??
    from.localCadSource?.filePath ??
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
  // `from` is the project as it is now: after a catalog refresh, newer than this render's.
  const sync = async (root: CadSyncRoot, from: Project = project) => {
    const name = nameOf(root, from);
    const before = cadRootVersion(from, root);
    const started = await cadSync.sync(root);
    if (started.kind === "refused") return refused(name, started.result);
    const toastId =
      projectSource(project).kind === "onshape"
        ? toastManager.add({
            type: "loading",
            title: `Syncing ${name}`,
            description: "Checking Onshape for changes.",
          })
        : null;
    loadingToast.current = toastId;
    if (toastId) setRunning({ operationId: started.operationId, toastId });
    const { outcome, project: after } = await started.settled;
    setRunning(null);
    loadingToast.current = null;
    // Replaces the loading toast in place, so one toast follows the sync from start to end.
    const show = (options: Parameters<typeof toastManager.add>[0]) => {
      if (toastId) toastManager.update(toastId, options);
      else toastManager.add(options);
    };
    // Cancelled, or over with no outcome the server kept (`useCadSync`): nothing to say.
    if (outcome === null || (outcome.status !== "failed" && outcome.status !== "succeeded")) {
      if (toastId) toastManager.close(toastId);
      return;
    }
    const finish = (sentences: typeof CadSyncSentences | null) => {
      // A finished sync says only that it worked. One that spent an API key's calls carries the
      // "API" badge; a browser sync none. An error toast keeps its plain text, which its copy
      // button copies.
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
      else if (cadRootVersion(after, root) === before)
        show({
          type: "info",
          title: `${name} is already up to date`,
          ...(outcome.apiCalls?.route === "api-key"
            ? { description: metered("Nothing changed in Onshape.") }
            : {}),
        });
      else
        show({
          type: "success",
          title: `${name} synced`,
          description: metered("Sync completed successfully."),
        });
    };
    // The sentences load with the first finished sync, so they stay out of the app's first chunk.
    import("./CadSyncToast.logic").then(finish, () => finish(null));
  };
  const discover = async () => {
    const started = await cadSync.discover();
    if (started.kind === "refused") return refused("CAD", started.result);
    setDiscovering(true);
    const { outcome, project: after } = await started.settled;
    setDiscovering(false);
    if (outcome?.status === "failed")
      toastManager.add({
        type: "error",
        title: "Could not sync CAD",
        description: outcome.reason ?? "The CAD catalog could not be refreshed.",
      });
    if (outcome?.status !== "succeeded") return;
    // The refreshed catalog now says which kind the linked element is, so the sync can start.
    const root = cadSyncTarget(after, rootId);
    if (root) void sync(root, after);
    else
      toastManager.add({
        type: "error",
        title: "Could not sync CAD",
        description: unsyncableDescription(after),
      });
  };

  const plan = cadSyncPlan(project, rootId);
  if (!plan) return null;
  const root = plan.kind === "sync" ? plan.root : null;
  const name = root ? nameOf(root) : "CAD";
  const local = projectSource(project).kind === "local-cad";
  const solidWorks = local && isSolidWorksFile(name);
  const syncing = cad?.operation?.kind === "sync" || discovering;
  const blocker = cadSyncBlocker(project, threads);
  const changed = !syncing && sourceStatus === "changed";
  // The accent label marks a sync the panel is asking for: the first one, or a changed file.
  const highlighted = !syncing && (prompted || changed);
  return (
    <>
      {running ? (
        <CadSyncProgressToast
          environmentId={project.environmentId}
          operationId={running.operationId}
          toastId={running.toastId}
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
                ? `Download ${name} from Onshape${root && cadRootVersion(project, root) ? " again" : ""}`
                : solidWorks
                  ? `Convert ${name} with SolidWorks again after saving it`
                  : `Import ${name} again after re-exporting it`)}
        </TooltipPopup>
      </Tooltip>
    </>
  );
}
