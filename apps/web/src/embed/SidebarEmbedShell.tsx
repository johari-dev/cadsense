/**
 * The app's layout as a sidebar inside another page (see `embedMode.ts`): a header as tall as the
 * desktop's top bar (the document's name, "Opened in <configuration>" for a tab opened in one,
 * and the open thread's title), then one column with a tab for each entry of `TABS`. Chat is the routed chat
 * view, unchanged. Model is the desktop's right panel (`EmbedPanelSlot`): the model over its
 * comments, or a drawing or file a card opened. Comments lists the active thread's CAD comments
 * with the agent's picture of each, read without the model (`EmbedComments`). Threads is the
 * desktop's thread sidebar, with the project first and every other project collapsed under it
 * (`EmbedThreads`).
 *
 * In an Onshape tab the project is the one the server names for that tab's address
 * (`useOnshapeTabProject`), and no other: the Threads tab, New thread and "Open in a full tab"
 * never fall back to another project while the server is asked, or while the document is added
 * and imported. That setup shows in the Chat tab, in the chat's place.
 *
 * The chat stays mounted under the other tabs, so its scroll position and draft survive a switch.
 */
import type { ScopedThreadRef } from "@cadsense/contracts";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@cadsense/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@cadsense/client-runtime/state/runtime";
import { Button } from "@cadsense/ui/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@cadsense/ui/tabs";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@cadsense/ui/tooltip";
import {
  ArrowSquareOutIcon,
  DotsThreeIcon,
  GearSixIcon,
  NotePencilIcon,
  XIcon,
} from "@cadsense/ui/icons";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useCadComments } from "../cad/useCadComments";
import { resolveRenameCommit } from "../components/chat/ChatHeader";
import { importCadStage } from "../components/onboarding/importCad.logic";
import { settingsLocation } from "../components/settings/settingsLocation";
import { toastManager } from "../components/ui/toast";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useProject, useThreadShell, useThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { EmbedComments } from "./EmbedComments";
import { EmbedDesktopUpdate } from "./EmbedDesktopUpdate";
import { closeSidebar, openInFullTab, reportSidebarReady } from "./embedHost";
import { EmbedPanelSlot, EmbedPanelTitleSlot } from "./EmbedPanelSlot";
import { openedInConfiguration } from "./openedInConfiguration";
import { nextBoundTab, onshapeTabName, shownOnshapeTab, tabKey } from "./onshapeTabStore";
import { OnshapeTabBinding, useOnshapeTabProject } from "./OnshapeTabBinding";
import {
  fullTabTarget,
  isThreadRunning,
  nextFoundThread,
  projectThreadsNewestFirst,
  showsOtherProjectThread,
} from "./sidebarEmbed.logic";
import { EmbedThreads } from "./EmbedThreads";

/**
 * The shell's tabs, in the order they show. A new tab is an entry here, a panel for it in
 * `SidebarEmbedShell`, and a count in `counts` there if it has one.
 */
const TABS = [
  { value: "chat", label: "Chat" },
  { value: "model", label: "Model" },
  { value: "comments", label: "Comments" },
  { value: "threads", label: "Threads" },
] as const;
type Tab = (typeof TABS)[number]["value"];

export function SidebarEmbedShell({ children }: { readonly children: ReactNode }) {
  const [tab, setTab] = useState<Tab>("chat");
  // The Onshape page shows its loading mark until now.
  useEffect(reportSidebarReady, []);
  const navigate = useNavigate();
  const { activeThread, activeDraftThread, defaultProjectRef, handleNewThread, routeThreadRef } =
    useHandleNewThread();

  // The Onshape tab the sidebar is on (`boundTab`) follows the tab the page shows (`shownTab`).
  // While the agent works on the open thread it stays, and the user is asked instead.
  const shownTab = useSyncExternalStore(shownOnshapeTab.subscribe, shownOnshapeTab.read);
  const [boundTab, setBoundTab] = useState(shownTab);
  const boundTabProject = useOnshapeTabProject(boundTab);
  const boundProject = boundTabProject.project;

  // In an Onshape tab the sidebar is about that tab's project only, and has none until the
  // server names one. Elsewhere it is about the open thread's project.
  const routeEnvironmentId =
    routeThreadRef?.environmentId ??
    activeDraftThread?.environmentId ??
    defaultProjectRef?.environmentId;
  const routeProjectId =
    activeThread?.projectId ?? activeDraftThread?.projectId ?? defaultProjectRef?.projectId;
  const environmentId = boundTab ? boundProject?.environmentId : routeEnvironmentId;
  const projectId = boundTab ? boundProject?.id : routeProjectId;
  const projectRef = environmentId && projectId ? scopeProjectRef(environmentId, projectId) : null;
  // A thread on a document whose CAD is not in yet would be an empty draft with nothing to review.
  const newThreadProjectRef =
    boundTab && (!boundProject || importCadStage(boundProject).kind !== "done") ? null : projectRef;

  const shells = useThreadShells();
  const threads = useMemo(
    () => projectThreadsNewestFirst(shells, { environmentId, projectId }),
    [shells, environmentId, projectId],
  );

  // The Model tab is the desktop's right panel (ChatView renders it into `EmbedPanelSlot`), so
  // the tab shows exactly while the open thread's panel is open. Something in the thread opening
  // the panel (a drawing or file card, "Open in model", "Open comments in CAD") shows the tab;
  // leaving the tab closes it. A panel left open from before (an earlier visit, the desktop
  // layout in another tab) closes instead of taking the user away from the chat.
  const panelRef = useMemo(
    () =>
      routeThreadRef ??
      (activeDraftThread
        ? scopeThreadRef(activeDraftThread.environmentId, activeDraftThread.threadId)
        : null),
    [routeThreadRef, activeDraftThread],
  );
  const panelKey = panelRef ? scopedThreadKey(panelRef) : null;
  // The routed thread or draft and its own project (no default), for the Onshape tab's binding.
  const routeThreadProjectId = activeThread?.projectId ?? activeDraftThread?.projectId;
  const routeThread = useMemo(
    () =>
      panelRef && panelKey
        ? {
            key: panelKey,
            environmentId: panelRef.environmentId,
            projectId: routeThreadProjectId,
          }
        : null,
    [panelRef, panelKey, routeThreadProjectId],
  );
  const panelOpen = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, panelRef).isOpen,
  );
  const lastPanel = useRef({ key: panelKey, open: panelOpen });
  useEffect(() => {
    const last = lastPanel.current;
    lastPanel.current = { key: panelKey, open: panelOpen };
    if (!panelRef) return;
    const opened = last.key === panelKey && !last.open;
    if (panelOpen && tab !== "model") {
      if (opened) setTab("model");
      else useRightPanelStore.getState().close(panelRef);
    } else if (!panelOpen && tab === "model" && !opened) setTab("chat");
  }, [panelRef, panelKey, panelOpen, tab]);
  const selectTab = (next: Tab) => {
    if (next === "model" && panelRef) useRightPanelStore.getState().show(panelRef);
    setTab(next);
  };
  const modelShown = tab === "model" && panelOpen;
  // A drawing, file or other page in the Model tab puts "Back to <model> / <page>" in the
  // header. The document's name then gives it the width.
  const panelPicked = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, panelRef).section,
  );
  const pageInModel = panelPicked !== null && panelPicked !== "cad";

  const project = useProject(projectRef);
  // The shell, not the full thread: this shell is always mounted and must not re-render for
  // every streamed token.
  const activeShell = useThreadShell(routeThreadRef);

  // In an Onshape tab, a thread of another model that the user opened from Threads shows in the
  // chat in place of the tab's import card, and the header names that model. The card comes back
  // when the route is on the tab's own model again. The thread the route showed when the sidebar
  // moved to this tab is the previous tab's, and stays covered.
  const boundKey = boundTab ? tabKey(boundTab) : null;
  const routeKey = routeThread?.key ?? null;
  const [found, setFound] = useState({ tab: boundKey, thread: routeKey });
  const foundThread = nextFoundThread(found.tab === boundKey ? found.thread : routeKey, routeKey);
  if (found.tab !== boundKey || found.thread !== foundThread)
    setFound({ tab: boundKey, thread: foundThread });
  const otherThread =
    boundTab !== null &&
    showsOtherProjectThread({
      routeThread,
      tabProject: boundProject && {
        environmentId: boundProject.environmentId,
        projectId: boundProject.id,
      },
      foundThread,
    });
  const otherProject = useProject(
    otherThread && routeThread?.projectId
      ? scopeProjectRef(routeThread.environmentId, routeThread.projectId)
      : null,
  );

  // The header names the open thread only when the chat shows it: this project's, or another
  // model's opened from Threads. While a followed tab waits for Review, the route still shows the
  // previous tab's thread under the chat's cover.
  const headerThread =
    activeShell &&
    routeThreadRef &&
    (otherThread ||
      (activeShell.environmentId === environmentId && activeShell.projectId === projectId))
      ? { ref: routeThreadRef, title: activeShell.title }
      : null;
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const running = isThreadRunning(activeShell);
  useEffect(
    () =>
      shownOnshapeTab.subscribe(() => {
        const next = nextBoundTab(boundTab, shownOnshapeTab.read(), running);
        setBoundTab(next.tab);
        if (next.moved) setTab("chat");
      }),
    [running, boundTab],
  );
  const elsewhere = shownTab && boundTab && tabKey(shownTab) !== tabKey(boundTab) ? shownTab : null;

  // "Open in a full tab" opens a thread, the open one or from a draft the project's latest, or
  // the app's index while a document is set up.
  const router = useRouter();
  const atIndex = useLocation({ select: (location) => location.pathname === "/" });
  const fullTab = fullTabTarget({
    routeThread: routeThreadRef,
    atIndex,
    projectThreads: threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
  });

  const counts: Partial<Record<Tab, ReactNode>> = {
    comments: routeThreadRef ? <OpenCommentsCount threadRef={routeThreadRef} /> : null,
    threads: <TabCount count={threads.length} />,
  };
  const documentName = otherThread
    ? (otherProject?.title ?? "Cadsense")
    : boundTab
      ? (boundTab.title ?? project?.title ?? onshapeTabName(boundTab))
      : (project?.title ?? "Cadsense");
  // The configuration the tab was opened in, under the document's name. Not another model's.
  const configuration = boundTab && !otherThread ? openedInConfiguration(boundTab) : null;

  return (
    <div
      data-embed-shell
      // The Onshape tab and configuration the shell is on (`tabKey`), and the project it uses for
      // it, for the end-to-end runs.
      data-embed-onshape-tab={boundTab ? tabKey(boundTab) : undefined}
      data-embed-project={projectRef?.projectId}
      className="flex h-dvh min-h-0 w-full flex-col bg-background"
    >
      <header className="flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 pr-2 pl-3">
        <img src="/app-icon.png" alt="" className="size-5.5 shrink-0 rounded-md" />
        {modelShown ? (
          // The Model tab's title row joins the header, so only the tabs sit above the model:
          // the document's name, which gives up width first, then the scene picker, Sync and
          // the brief (see EmbedPanelSlot).
          <>
            {pageInModel ? null : (
              <h1 className="flex max-w-[45%] min-w-12 shrink-[3] basis-auto text-sm font-medium text-foreground">
                <span className="truncate">{documentName}</span>
              </h1>
            )}
            <EmbedPanelTitleSlot className="flex h-full min-w-0 flex-auto items-center" />
          </>
        ) : (
          <div className="min-w-0 flex-1 leading-tight">
            {/* In an Onshape tab the sidebar is about that tab's document, also while it imports. */}
            <div className="truncate text-sm font-medium text-foreground">{documentName}</div>
            {/* "Opened in": the sidebar knows the configuration the tab was opened in, and not
                a later change in Onshape's Configurations panel. Three lines fit the 52 px. */}
            {configuration ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <div
                      data-embed-configuration
                      className="truncate text-[11px] text-tertiary-foreground"
                    />
                  }
                >
                  Opened in <span className="text-secondary-label">{configuration}</span>
                </TooltipTrigger>
                <TooltipPopup side="bottom" align="start" className="max-w-96">
                  Opened in {configuration}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            {headerThread ? (
              <ThreadTitleMenu
                key={scopedThreadKey(headerThread.ref)}
                threadRef={headerThread.ref}
                title={headerThread.title}
                project={otherThread ? otherProject : project}
              />
            ) : null}
          </div>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="New thread"
          disabled={!newThreadProjectRef}
          onClick={() => {
            if (!newThreadProjectRef) return;
            setTab("chat");
            void handleNewThread(newThreadProjectRef);
          }}
        >
          <NotePencilIcon className="size-4" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Settings"
          onClick={() => void navigate(settingsLocation("general"))}
        >
          <GearSixIcon className="size-4" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Open in a full tab"
          // A draft is in this frame's storage only. A full tab has nothing to open until the
          // project has a thread.
          disabled={!fullTab}
          onClick={() => {
            if (!fullTab) return;
            openInFullTab(
              fullTab === "index"
                ? "/"
                : router.buildLocation({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(fullTab),
                  }).pathname,
            );
          }}
        >
          <ArrowSquareOutIcon className="size-4" />
        </Button>
        {closeSidebar ? (
          <Button size="icon-xs" variant="ghost" aria-label="Close Cadsense" onClick={closeSidebar}>
            <XIcon className="size-4" />
          </Button>
        ) : null}
      </header>
      <Tabs
        className="flex-1"
        value={tab}
        onValueChange={(value: unknown) => {
          const next = TABS.find((candidate) => candidate.value === value);
          if (next) selectTab(next.value);
        }}
      >
        {/* A compact row: with the 52 px header, 79 px of chrome sit above the model. */}
        <TabsList aria-label="Cadsense" className="pr-1.5 pl-2">
          {TABS.map(({ value, label }) => (
            <TabsTab
              key={value}
              value={value}
              data-embed-tab={value}
              className="py-1"
              // The model belongs to a thread.
              disabled={value === "model" && !panelRef}
            >
              {label}
              {counts[value]}
            </TabsTab>
          ))}
        </TabsList>
        {elsewhere && boundTab ? (
          <div
            role="status"
            data-embed-switch
            className="flex shrink-0 items-center gap-2 border-b border-border py-1.5 pr-2 pl-3 text-[12.5px] text-muted-foreground"
          >
            <p className="min-w-0 flex-1">
              This sidebar is on <span className="text-foreground">{onshapeTabName(boundTab)}</span>
              . Switch to <span className="text-foreground">{onshapeTabName(elsewhere)}</span>?
            </p>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setBoundTab(elsewhere);
                setTab("chat");
              }}
            >
              Switch
            </Button>
          </div>
        ) : null}
        <EmbedDesktopUpdate />
        <div className="relative min-h-0 flex-1">
          <TabsPanel
            value="chat"
            keepMounted
            data-embed-panel="chat"
            className="absolute inset-0 flex flex-col"
          >
            {/* In an Onshape tab, the sidebar follows that tab's document. A new tab starts the
                binding again: its project, its import, its thread. Until that thread is open its
                setup takes the chat's place (see "Sidebar embed" in index.css). It lives in this
                panel, mounted under the other tabs, so it keeps working while they show. */}
            {boundTab && primaryEnvironmentId ? (
              <OnshapeTabBinding
                key={tabKey(boundTab)}
                environmentId={primaryEnvironmentId}
                tab={boundTab}
                tabProject={boundTabProject}
                otherThread={otherThread}
                onReview={() => setBoundTab((tab) => tab && { ...tab, asked: true })}
              />
            ) : null}
            <div data-embed-chat className="flex min-h-0 flex-1">
              {children}
            </div>
          </TabsPanel>
          <TabsPanel
            value="model"
            data-embed-panel="model"
            className="absolute inset-0 flex flex-col"
          >
            {/* Mounted only while the tab shows, so a hidden tab holds no CAD scene. */}
            <EmbedPanelSlot className="flex min-h-0 flex-1 flex-col" />
          </TabsPanel>
          <TabsPanel
            value="comments"
            data-embed-panel="comments"
            className="absolute inset-0 flex flex-col"
          >
            {routeThreadRef && activeShell ? (
              <EmbedComments
                threadRef={routeThreadRef}
                projectId={activeShell.projectId}
                onDiscussed={() => setTab("chat")}
              />
            ) : (
              <EmptyNote>Comments appear here once a review publishes them.</EmptyNote>
            )}
          </TabsPanel>
          <TabsPanel
            value="threads"
            data-embed-panel="threads"
            className="absolute inset-0 flex flex-col"
          >
            <EmbedThreads
              projectRef={projectRef}
              note={boundTab ? "This tab" : null}
              onClose={() => setTab("chat")}
            />
          </TabsPanel>
        </div>
      </Tabs>
    </div>
  );
}

/**
 * The open thread's title under the document's name. It opens the thread's action menu (rename,
 * pin, archive, delete, copy), the one the desktop's chat header opens, which the sidebar hides.
 * Rename edits the title here, in place. The shell keys it by thread, so a rename in progress
 * ends when the thread changes.
 */
function ThreadTitleMenu({
  threadRef,
  title,
  project,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly project: ReturnType<typeof useProject>;
}) {
  const [renaming, setRenaming] = useState(false);
  // Enter and Escape end the rename before the input's blur, which must not commit again.
  const ended = useRef(false);
  const startRename = useCallback(() => {
    ended.current = false;
    setRenaming(true);
  }, []);
  const { openMenu } = useThreadActionMenu({
    threadRef,
    projectCwd: project?.workspaceRoot ?? null,
    onshapeSource: project?.onshapeSource,
    onStartRename: startRename,
  });
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const commit = (value: string) => {
    ended.current = true;
    setRenaming(false);
    const resolution = resolveRenameCommit({ title: value, originalTitle: title });
    if (resolution.action === "reject-empty") {
      toastManager.add({ type: "warning", title: "Thread title cannot be empty" });
      return;
    }
    if (resolution.action === "noop") return;
    void updateThreadMetadata({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, title: resolution.title },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Failed to rename thread",
        description: error instanceof Error ? error.message : "An error occurred.",
      });
    });
  };
  if (renaming)
    return (
      <input
        autoFocus
        aria-label="Thread title"
        className="block w-full min-w-0 rounded-sm bg-transparent text-[11px] text-foreground outline-none ring-1 ring-ring/50 focus:ring-ring"
        defaultValue={title}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={(event) => {
          if (!ended.current) commit(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") commit(event.currentTarget.value);
          else if (event.key === "Escape") {
            ended.current = true;
            setRenaming(false);
          }
        }}
      />
    );
  return (
    <button
      type="button"
      aria-label={`Thread actions for ${title}`}
      aria-haspopup="menu"
      data-embed-thread-menu
      className="flex max-w-full min-w-0 cursor-pointer items-center gap-0.5 rounded-sm text-left text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        openMenu({ x: box.left, y: box.bottom + 4 });
      }}
    >
      <span className="truncate">{title}</span>
      <DotsThreeIcon className="size-3.5 shrink-0" aria-hidden />
    </button>
  );
}

/** The number beside a tab's name. Nothing for zero. */
const TabCount = ({ count }: { readonly count: number }) =>
  count ? (
    <span className="rounded-full bg-muted px-1.5 text-[11px] leading-4 font-normal text-muted-foreground tabular-nums">
      {count}
    </span>
  ) : null;

const EmptyNote = ({ children }: { readonly children: ReactNode }) => (
  <p className="px-6 py-10 text-center text-[13px] text-muted-foreground">{children}</p>
);

/** The Comments tab's count: the thread's open comments. */
function OpenCommentsCount({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { comments } = useCadComments(threadRef);
  return <TabCount count={comments.filter((comment) => comment.state === "open").length} />;
}
