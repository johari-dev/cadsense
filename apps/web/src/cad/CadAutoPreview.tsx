import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@cadsense/client-runtime/environment";
import type { ScopedThreadRef } from "@cadsense/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { useLayoutEffect } from "react";
import { cadPanelEnvironment } from "../state/cadPanel";
import { useRightPanelStore } from "../rightPanelStore";
import type { Project } from "../types";
import { CadPanel } from "./CadPanel";
import { CadFloatingPreview } from "./CadFloatingPreview";
import { useCadFloatingStore } from "./cadFloatingStore";
import { cadActivityIndicator } from "./CadActivityIndicator";
import { useCadCommentReviewStore } from "./cadCommentReviewStore";

// Threads whose CAD panel was considered for auto-opening this session. The right panel
// store drops a thread's state once it empties, so without this the panel could reopen
// on a later view update or visit after the user moved away from it.
const autoOpenedThreads = new Set<string>();

/** Watch metadata even when CAD is closed; only mount the renderer when it is shown. */
export function CadAutoPreview({
  project,
  threadRef,
  runId,
  inPanel,
  panelPresent,
  bottomInset,
  modelTab = false,
}: {
  project: Project;
  threadRef: ScopedThreadRef;
  runId: string | null;
  inPanel: boolean;
  panelPresent: boolean;
  bottomInset: number;
  /**
   * The model has a tab of its own (the Onshape sidebar's Model tab). Then a thread's first view
   * does not open the panel, which would take the user away from the chat, and the agent's CAD
   * work never floats a view over the chat. The chat's comment cards and the Model tab show it.
   */
  modelTab?: boolean;
}) {
  const state = useAtomValue(
    cadPanelEnvironment.watch({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, projectId: project.id },
    }),
  );
  const data = AsyncResult.isSuccess(state) ? state.value : null;
  const visible = useCadFloatingStore(
    (store) => store.byThread[scopedThreadKey(threadRef)]?.visible ?? false,
  );
  useLayoutEffect(() => {
    const key = scopedThreadKey(threadRef);
    if (modelTab || autoOpenedThreads.has(key)) return;
    if (!data?.view || !project.cad?.roots.some((root) => root.current)) return;
    autoOpenedThreads.add(key);
    const panels = useRightPanelStore.getState();
    if (!panels.byThreadKey[key]) panels.open(threadRef, "cad");
  }, [modelTab, data?.view, project.cad?.roots, threadRef]);
  const activityTurn = data?.agentActivityTurnId ?? null;
  const noticeRun = runId ?? activityTurn;
  useLayoutEffect(() => {
    if (noticeRun && activityTurn && (data?.agentControlling || activityTurn === runId)) {
      useCadFloatingStore.getState().observe(threadRef, noticeRun, inPanel);
      // A fast first tool may finish before the floating renderer mounts.
      const key = scopedThreadKey(threadRef);
      cadActivityIndicator.observe(key, true, "preview");
      cadActivityIndicator.observe(key, !!data?.agentControlling, "preview");
      return () => cadActivityIndicator.observe(key, false, "preview");
    }
  }, [activityTurn, noticeRun, runId, data?.agentControlling, inPanel, threadRef]);
  const close = () => useCadFloatingStore.getState().dismiss(threadRef, noticeRun);
  if (modelTab || !visible || panelPresent || inPanel) return null;
  return (
    <CadFloatingPreview
      bottomInset={bottomInset}
      onClose={close}
      onDock={() => {
        close();
        useRightPanelStore.getState().open(threadRef, "cad");
      }}
    >
      <CadPanel
        compact
        project={project}
        threadRef={threadRef}
        onOpenComments={(target) => {
          useCadCommentReviewStore.getState().request(threadRef, target);
          close();
          useRightPanelStore.getState().open(threadRef, "cad");
        }}
      />
    </CadFloatingPreview>
  );
}
