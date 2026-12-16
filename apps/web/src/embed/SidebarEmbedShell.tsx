/**
 * The app's layout as a sidebar inside another page (see `embedMode.ts`): one column with three
 * tabs. Chat is the routed chat view, unchanged. Comments lists the active thread's CAD comments
 * with the agent's picture of each, to resolve, dismiss or discuss beside the model. Threads lists
 * the project's threads.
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
import {
  ArrowSquareOutIcon,
  ChatCircleIcon,
  CheckIcon,
  NotePencilIcon,
  XIcon,
} from "@cadsense/ui/icons";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/unstable/reactivity";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useAssetUrls } from "../assets/assetUrls";
import { SeverityBadge } from "../cad/CadCommentsCard";
import { useCadCommentReviewStore } from "../cad/cadCommentReviewStore";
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
  openInFullTab,
  reportSidebarReady,
  readShownOnshapeTab,
  subscribeShownOnshapeTab,
} from "./embedMode";
import { OnshapeTabBinding } from "./OnshapeTabBinding";
import { formatRelativeTimeLabel } from "../timestampFormat";

type Tab = "chat" | "comments" | "threads";

export function SidebarEmbedShell({ children }: { readonly children: ReactNode }) {
  const [tab, setTab] = useState<Tab>("chat");
  // The Onshape page shows its loading mark until now.
  useEffect(reportSidebarReady, []);
  const { activeThread, activeDraftThread, defaultProjectRef, handleNewThread, routeThreadRef } =
    useHandleNewThread();
  const environmentId =
    routeThreadRef?.environmentId ??
    activeDraftThread?.environmentId ??
    defaultProjectRef?.environmentId;
  const projectId =
    activeThread?.projectId ?? activeDraftThread?.projectId ?? defaultProjectRef?.projectId;
  const projectRef = environmentId && projectId ? scopeProjectRef(environmentId, projectId) : null;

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
  const [askedComment, setAskedComment] = useState<string | null>(null);
  useEffect(() => {
    if (request === null || !routeThreadRef) return;
    setAskedComment(request || null);
    setTab("comments");
    useCadCommentReviewStore.getState().consume(routeThreadRef);
  }, [request, routeThreadRef]);

  const project = useProject(projectRef);
  // The shell, not the full thread: this shell is always mounted and must not re-render for
  // every streamed token.
  const activeShell = useThreadShell(routeThreadRef);
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  // The Onshape tab the sidebar is on (`boundTab`) follows the tab the page shows (`shownTab`).
  // While the agent works on the open thread it stays, and the user is asked instead.
  const shownTab = useSyncExternalStore(subscribeShownOnshapeTab, readShownOnshapeTab);
  const [boundTab, setBoundTab] = useState(shownTab);
  const running =
    activeShell?.session?.status === "running" || activeShell?.session?.status === "starting";
  useEffect(
    () =>
      subscribeShownOnshapeTab(() => {
        const next = readShownOnshapeTab();
        if (!next) return;
        // The same tab again only brings a new name for it.
        const same = boundTab !== null && onshapeTabKey(next) === onshapeTabKey(boundTab);
        if (same || !running) setBoundTab(next);
        if (!same && !running) setTab("chat");
      }),
    [running, boundTab],
  );
  const elsewhere =
    shownTab && boundTab && onshapeTabKey(shownTab) !== onshapeTabKey(boundTab) ? shownTab : null;

  const tabButton = (value: Tab, label: string, count?: number) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === value}
      data-embed-tab={value}
      className={cn(
        "-mb-px flex cursor-pointer items-center gap-1.5 border-b-2 px-2.5 pt-1.5 pb-2 text-[12.5px] outline-none focus-visible:text-foreground",
        tab === value
          ? "border-foreground font-semibold text-foreground"
          : "border-transparent text-muted-foreground hover:text-foreground",
      )}
      onClick={() => setTab(value)}
    >
      {label}
      {count ? (
        <span className="rounded-full bg-muted px-1.5 text-[11px] leading-4 font-normal text-muted-foreground tabular-nums">
          {count}
        </span>
      ) : null}
    </button>
  );

  return (
    <div data-embed-shell className="flex h-dvh min-h-0 w-full flex-col bg-background">
      <header className="flex shrink-0 items-center gap-2 py-2 pr-2 pl-3">
        <img src="/app-icon.png" alt="" className="size-5.5 shrink-0 rounded-md" />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-[13px] font-semibold">
            {/* In an Onshape tab the sidebar is about that tab's document, also while it imports. */}
            {boundTab?.title ?? project?.title ?? "Cadsense"}
          </div>
          {activeShell ? (
            <div className="truncate text-[11px] text-muted-foreground">{activeShell.title}</div>
          ) : null}
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="New thread"
          disabled={!projectRef}
          onClick={() => {
            if (!projectRef) return;
            setTab("chat");
            void handleNewThread(projectRef);
          }}
        >
          <NotePencilIcon className="size-4" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Open in a full tab"
          onClick={openInFullTab}
        >
          <ArrowSquareOutIcon className="size-4" />
        </Button>
        {closeSidebar ? (
          <Button size="icon-xs" variant="ghost" aria-label="Close Cadsense" onClick={closeSidebar}>
            <XIcon className="size-4" />
          </Button>
        ) : null}
      </header>
      <div
        role="tablist"
        aria-label="Cadsense"
        className="flex shrink-0 items-center gap-0.5 border-b border-border pr-1.5 pl-2"
      >
        {tabButton("chat", "Chat")}
        {routeThreadRef ? (
          <CommentsTabButton threadRef={routeThreadRef} render={tabButton} />
        ) : (
          tabButton("comments", "Comments")
        )}
        {tabButton("threads", "Threads", threads.length)}
      </div>
      {elsewhere && boundTab ? (
        <div
          role="status"
          data-embed-switch
          className="flex shrink-0 items-center gap-2 border-b border-border py-1.5 pr-2 pl-3 text-[12.5px] text-muted-foreground"
        >
          <p className="min-w-0 flex-1">
            This sidebar is on <span className="text-foreground">{boundTab.title}</span>. Switch to{" "}
            <span className="text-foreground">{elsewhere.title}</span>?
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
      {/* In an Onshape tab, the sidebar follows that tab's document. A new tab starts the binding
          again: its project, its import, its thread. */}
      {boundTab && primaryEnvironmentId ? (
        <OnshapeTabBinding
          key={onshapeTabKey(boundTab)}
          environmentId={primaryEnvironmentId}
          tab={boundTab}
        />
      ) : null}
      <div className="relative min-h-0 flex-1">
        <div data-embed-panel="chat" className="absolute inset-0 flex" hidden={tab !== "chat"}>
          {children}
        </div>
        {tab === "comments" ? (
          <div data-embed-panel="comments" className="absolute inset-0 overflow-y-auto">
            {routeThreadRef ? (
              <CommentsList
                threadRef={routeThreadRef}
                asked={askedComment}
                onDiscuss={() => setTab("chat")}
              />
            ) : (
              <EmptyNote>Comments appear here once a review publishes them.</EmptyNote>
            )}
          </div>
        ) : null}
        {tab === "threads" ? (
          <div data-embed-panel="threads" className="absolute inset-0 overflow-y-auto p-2">
            {threads.length === 0 ? <EmptyNote>No threads yet.</EmptyNote> : null}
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
          </div>
        ) : null}
      </div>
    </div>
  );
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

/** The Comments tab, with its count of open comments. */
function CommentsTabButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly render: (value: Tab, label: string, count?: number) => ReactNode;
}) {
  const open = useThreadComments(props.threadRef).filter((comment) => comment.state === "open");
  return props.render("comments", "Comments", open.length);
}

function CommentsList(props: {
  readonly threadRef: ScopedThreadRef;
  /** The comment the chat asked to see, which gets a highlight. */
  readonly asked: string | null;
  readonly onDiscuss: () => void;
}) {
  const { threadRef, asked } = props;
  const comments = useThreadComments(threadRef);
  const [filter, setFilter] = useState<"open" | "reviewed">("open");
  const lists = {
    open: comments
      .filter((comment) => comment.state === "open")
      .toSorted((a, b) => a.number - b.number),
    reviewed: comments.filter((comment) => comment.state !== "open"),
  };
  // Shows the asked comment's list once, when it is asked for. The user's own choice of filter
  // stays after that, so this must not run again when the comments change.
  const reviewed = useRef(lists.reviewed);
  reviewed.current = lists.reviewed;
  useEffect(() => {
    if (asked && reviewed.current.some((comment) => comment.id === asked)) setFilter("reviewed");
  }, [asked]);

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
