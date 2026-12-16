/**
 * The app's layout as a sidebar inside another page (see `embedMode.ts`): a header as tall as the
 * desktop's top bar, then one column with a tab for each entry of `TABS`. Chat is the routed chat
 * view, unchanged. Comments lists the active thread's CAD comments with the agent's picture of
 * each, to resolve, dismiss or discuss beside the model. Threads lists the project's threads.
 *
 * In an Onshape tab the project is that tab's document's (`useOnshapeTabProject`), from the first
 * render: the Threads tab and New thread never fall back to another project while the document
 * is added and imported. That setup shows in the Chat tab, in the chat's place.
 *
 * The chat stays mounted under the other tabs, so its scroll position and draft survive a switch.
 */
import { useAtomValue } from "@effect/atom-react";
import type { AssetResource, CadComment, ScopedThreadRef } from "@cadsense/contracts";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@cadsense/client-runtime/environment";
import { Button } from "@cadsense/ui/button";
import { cn } from "@cadsense/ui/cn";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@cadsense/ui/tabs";
import {
  ArrowSquareOutIcon,
  ChatCircleIcon,
  CheckIcon,
  GearSixIcon,
  NotePencilIcon,
  XIcon,
} from "@cadsense/ui/icons";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/unstable/reactivity";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useAssetUrls } from "../assets/assetUrls";
import { SeverityBadge } from "../cad/CadCommentsCard";
import { useCadCommentReviewStore } from "../cad/cadCommentReviewStore";
import { importCadStage } from "../components/onboarding/importCad.logic";
import { settingsLocation } from "../components/settings/settingsLocation";
import { useDiscussCadComment } from "../cad/useDiscussCadComment";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { newCommandId } from "../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { cadPanelEnvironment } from "../state/cadPanel";
import { useProject, useThreadShell, useThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  closeSidebar,
  onshapeTabKey,
  onshapeTabName,
  openInFullTab,
  reportSidebarReady,
  readShownOnshapeTab,
  subscribeShownOnshapeTab,
} from "./embedMode";
import { OnshapeTabBinding, useOnshapeTabProject } from "./OnshapeTabBinding";
import { filterForAsked, fullTabTarget } from "./sidebarEmbed.logic";
import { formatRelativeTimeLabel } from "../timestampFormat";

/**
 * The shell's tabs, in the order they show. A new tab is an entry here, a panel for it in
 * `SidebarEmbedShell`, and a count in `counts` there if it has one.
 */
const TABS = [
  { value: "chat", label: "Chat" },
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
  const shownTab = useSyncExternalStore(subscribeShownOnshapeTab, readShownOnshapeTab);
  const [boundTab, setBoundTab] = useState(shownTab);
  const boundProject = useOnshapeTabProject(boundTab);

  // In an Onshape tab the sidebar is about that tab's document only, and has no project until
  // the document has one. Elsewhere it is about the open thread's project.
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
    () =>
      shells
        .filter(
          (thread) =>
            thread.environmentId === environmentId &&
            thread.projectId === projectId &&
            thread.archivedAt === null,
        )
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [shells, environmentId, projectId],
  );

  // The desktop's right panel has no room here, so it stays closed whenever something opens it
  // (a thread with CAD opens it on its own).
  const panelOpen = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, routeThreadRef).isOpen,
  );
  useEffect(() => {
    if (panelOpen && routeThreadRef) useRightPanelStore.getState().close(routeThreadRef);
  }, [panelOpen, routeThreadRef]);

  // "Open comments in CAD" in the chat asks the CAD panel for its comments, or for one of them.
  // Here the Comments tab answers: it takes the request and highlights that comment.
  const threadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const request = useCadCommentReviewStore((state) =>
    threadKey !== null && threadKey in state.pending ? (state.pending[threadKey]?.id ?? "") : null,
  );
  // Each ask counts, so asking for the same comment again shows it again.
  const [asked, setAsked] = useState<AskedComment>({ id: null, ask: 0 });
  useEffect(() => {
    if (request === null || !routeThreadRef) return;
    setAsked((last) => ({ id: request || null, ask: last.ask + 1 }));
    setTab("comments");
    useCadCommentReviewStore.getState().consume(routeThreadRef);
  }, [request, routeThreadRef]);

  const project = useProject(projectRef);
  // The shell, not the full thread: this shell is always mounted and must not re-render for
  // every streamed token.
  const activeShell = useThreadShell(routeThreadRef);
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const running =
    activeShell?.session?.status === "running" || activeShell?.session?.status === "starting";
  useEffect(
    () =>
      subscribeShownOnshapeTab(() => {
        const next = readShownOnshapeTab();
        if (!next) return;
        // The same tab again only brings a new name for it: Onshape named it late, or the user
        // renamed it.
        const same = boundTab !== null && onshapeTabKey(next) === onshapeTabKey(boundTab);
        if (same || !running) setBoundTab(next);
        if (!same && !running) setTab("chat");
      }),
    [running, boundTab],
  );
  const elsewhere =
    shownTab && boundTab && onshapeTabKey(shownTab) !== onshapeTabKey(boundTab) ? shownTab : null;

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

  return (
    <div
      data-embed-shell
      // The Onshape tab the shell is on and the project it uses for it, for the end-to-end run.
      data-embed-onshape-tab={boundTab ? onshapeTabKey(boundTab) : undefined}
      data-embed-project={projectRef?.projectId}
      className="flex h-dvh min-h-0 w-full flex-col bg-background"
    >
      <header className="flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 pr-2 pl-3">
        <img src="/app-icon.png" alt="" className="size-5.5 shrink-0 rounded-md" />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-sm font-medium text-foreground">
            {/* In an Onshape tab the sidebar is about that tab's document, also while it imports. */}
            {boundTab
              ? (boundTab.title ?? project?.title ?? onshapeTabName(boundTab))
              : (project?.title ?? "Cadsense")}
          </div>
          {activeShell ? (
            <div className="truncate text-[11px] text-muted-foreground">{activeShell.title}</div>
          ) : null}
        </div>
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
          if (next) setTab(next.value);
        }}
      >
        <TabsList aria-label="Cadsense" className="pr-1.5 pl-2">
          {TABS.map(({ value, label }) => (
            <TabsTab key={value} value={value} data-embed-tab={value}>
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
                key={onshapeTabKey(boundTab)}
                environmentId={primaryEnvironmentId}
                tab={boundTab}
              />
            ) : null}
            <div data-embed-chat className="flex min-h-0 flex-1">
              {children}
            </div>
          </TabsPanel>
          <TabsPanel
            value="comments"
            data-embed-panel="comments"
            className="absolute inset-0 overflow-y-auto"
          >
            {routeThreadRef ? (
              <CommentsList
                threadRef={routeThreadRef}
                asked={asked}
                onDiscuss={() => setTab("chat")}
              />
            ) : (
              <EmptyNote>Comments appear here once a review publishes them.</EmptyNote>
            )}
          </TabsPanel>
          <TabsPanel
            value="threads"
            data-embed-panel="threads"
            className="absolute inset-0 overflow-y-auto p-2"
          >
            {threads.length === 0 ? (
              <EmptyNote>
                {projectRef ? "No threads yet." : "Threads appear here once this document is open."}
              </EmptyNote>
            ) : null}
            {threads.map((thread) => (
              <ThreadRow
                key={thread.id}
                title={thread.title}
                updatedAt={thread.updatedAt}
                running={
                  thread.session?.status === "running" || thread.session?.status === "starting"
                }
                active={thread.id === routeThreadRef?.threadId}
                threadRef={scopeThreadRef(thread.environmentId, thread.id)}
                onOpen={() => setTab("chat")}
              />
            ))}
          </TabsPanel>
        </div>
      </Tabs>
    </div>
  );
}

/** The number beside a tab's name. Nothing for zero. */
const TabCount = ({ count }: { readonly count: number }) =>
  count ? (
    <span className="rounded-full bg-muted px-1.5 text-[11px] leading-4 font-normal text-muted-foreground tabular-nums">
      {count}
    </span>
  ) : null;

/** The comment the chat asked to see, and which ask this is. */
interface AskedComment {
  readonly id: string | null;
  readonly ask: number;
}

const EmptyNote = ({ children }: { readonly children: ReactNode }) => (
  <p className="px-6 py-10 text-center text-[13px] text-muted-foreground">{children}</p>
);

/** The thread's comments, as the CAD panel reads them. */
function useThreadComments(threadRef: ScopedThreadRef): ReadonlyArray<CadComment> {
  const state = useAtomValue(
    cadPanelEnvironment.comments({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  return useMemo(
    () =>
      AsyncResult.isSuccess(state)
        ? state.value.comments.map((comment) => ({
            ...comment,
            modelDescriptor: state.value.modelDescriptors[comment.modelKey] ?? "",
          }))
        : [],
    [state],
  );
}

/** The Comments tab's count: the thread's open comments. */
function OpenCommentsCount({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const open = useThreadComments(threadRef).filter((comment) => comment.state === "open");
  return <TabCount count={open.length} />;
}

function CommentsList(props: {
  readonly threadRef: ScopedThreadRef;
  /** The comment the chat asked to see, which gets a highlight. */
  readonly asked: AskedComment;
  readonly onDiscuss: () => void;
}) {
  const { threadRef } = props;
  const { id: asked, ask } = props.asked;
  const comments = useThreadComments(threadRef);
  const [filter, setFilter] = useState<"open" | "reviewed">("open");
  const lists = {
    open: comments
      .filter((comment) => comment.state === "open")
      .toSorted((a, b) => a.number - b.number),
    reviewed: comments.filter((comment) => comment.state !== "open"),
  };
  // Shows the asked comment's list once for each ask, as soon as that comment has loaded. The
  // user's own choice of filter stays after that: later changes to the comments move nothing.
  const shownAsk = useRef(0);
  useEffect(() => {
    if (!asked || shownAsk.current === ask) return;
    const list = filterForAsked(asked, comments);
    if (list === null) return;
    shownAsk.current = ask;
    setFilter(list);
  }, [asked, ask, comments]);

  // One picture per comment: the view the agent captured for its first point location.
  const shown = lists[filter];
  const captureIds = shown.map(
    (comment) => comment.targets.find((target) => target.kind === "point")?.captureId ?? null,
  );
  const captureKey = captureIds.join(",");
  const resources = useMemo(
    (): AssetResource[] =>
      captureKey
        .split(",")
        .filter(Boolean)
        .map((captureId) => ({
          _tag: "attachment",
          attachmentId: `cad-${captureId}`,
          fileName: "CAD capture.png",
          mimeType: "image/png",
        })),
    [captureKey],
  );
  const urls = useAssetUrls(threadRef.environmentId, resources);
  const pictureOf = (index: number) => {
    const captureId = captureIds[index];
    if (!captureId) return null;
    return urls[captureIds.filter(Boolean).indexOf(captureId)] ?? null;
  };

  const review = useAtomCommand(cadPanelEnvironment.review, { reportFailure: false });
  const discuss = useDiscussCadComment(threadRef);
  const [failed, setFailed] = useState<string | null>(null);
  const setState = async (comment: CadComment, state: CadComment["state"]) => {
    setFailed(null);
    const result = await review({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        commentId: comment.id,
        expectedVersion: comment.version,
        state,
        commandId: newCommandId(),
      },
    });
    if (result._tag === "Failure") setFailed(comment.id);
  };

  return (
    <div className="flex flex-col gap-2.5 p-3">
      <div
        className="flex items-center gap-1 text-[11.5px]"
        role="tablist"
        aria-label="Comment state"
      >
        {(["open", "reviewed"] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={filter === value}
            className={cn(
              "cursor-pointer rounded-md px-1.5 py-0.5 capitalize",
              filter === value ? "font-semibold text-foreground" : "text-muted-foreground",
            )}
            onClick={() => setFilter(value)}
          >
            {value} {lists[value].length}
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <EmptyNote>
          {filter === "open" ? "No open comments on this thread." : "Nothing reviewed yet."}
        </EmptyNote>
      ) : null}
      {shown.map((comment, index) => {
        const picture = pictureOf(index);
        return (
          <article
            key={comment.id}
            data-embed-comment={comment.number}
            className={cn(
              "overflow-hidden rounded-xl border bg-card",
              comment.id === asked ? "border-ring" : "border-border",
            )}
          >
            {picture ? (
              <img
                src={picture}
                alt={`The agent's view of comment ${comment.number}`}
                className="h-32 w-full bg-muted object-cover"
              />
            ) : null}
            <div className="flex flex-col gap-1.5 px-3 pt-2.5 pb-2">
              <h3 className="flex items-start gap-2 text-[13px] leading-snug font-semibold">
                <span className="mt-px">
                  <SeverityBadge comment={comment} />
                </span>
                {comment.title}
              </h3>
              <p className="text-[12.5px] leading-relaxed text-secondary-label whitespace-pre-wrap">
                {comment.body}
              </p>
              <p className="truncate text-[11px] text-muted-foreground">
                {comment.targets.map((target) => target.label).join(" · ")}
              </p>
              <div className="-ml-1.5 flex items-center gap-1">
                {comment.state === "open" ? (
                  <>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => void setState(comment, "resolved")}
                    >
                      <CheckIcon className="size-3.5" />
                      Resolve
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => void setState(comment, "dismissed")}
                    >
                      Dismiss
                    </Button>
                  </>
                ) : (
                  <Button size="xs" variant="ghost" onClick={() => void setState(comment, "open")}>
                    Reopen
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    discuss(comment);
                    props.onDiscuss();
                  }}
                >
                  <ChatCircleIcon className="size-3.5" />
                  Discuss
                </Button>
              </div>
              {failed === comment.id ? (
                <p role="alert" className="text-[11.5px] text-destructive">
                  Could not update this comment. Try again.
                </p>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}

function ThreadRow(props: {
  readonly title: string;
  readonly updatedAt: string;
  readonly running: boolean;
  readonly active: boolean;
  readonly threadRef: ScopedThreadRef;
  readonly onOpen: () => void;
}) {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      data-embed-thread
      aria-current={props.active ? "true" : undefined}
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-accent",
        props.active && "bg-accent",
      )}
      onClick={() => {
        props.onOpen();
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(props.threadRef),
        });
      }}
    >
      {props.running ? <span className="size-1.5 shrink-0 rounded-full bg-info" /> : null}
      <span className="min-w-0 flex-1 truncate">{props.title}</span>
      <span className="shrink-0 text-[11px] text-muted-foreground">
        {formatRelativeTimeLabel(props.updatedAt)}
      </span>
    </button>
  );
}
