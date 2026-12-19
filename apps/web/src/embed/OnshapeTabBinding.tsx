/**
 * Binds the sidebar embed to the Onshape tab it sits in. `SidebarEmbedShell` mounts it once per
 * tab and configuration (`tabKey`), so moving to another starts again from the top.
 *
 * The server says which project the tab belongs to (`useOnshapeTabProject`). When it has none,
 * the binding asks the server to open one, which the server makes on its built-in browser
 * session connection: only for a tab the user asked to review (`OnshapeTab.asked`), and only once
 * the tab has its name, which a new project takes (`shouldCreateProject`). The server reads the
 * document through the tab, so no API key is asked for. Then the binding imports the project's
 * CAD and opens its most recent thread, or a new one. It opens the thread again whenever the
 * route is back on the index, which shows nothing here.
 *
 * Renders the import card (`EmbedSetup`: the import's progress, and the AI reviewer sign-in while
 * no provider is ready), "Review <tab>" for a followed tab with no project, the reason the
 * document could not be added with a way to try again, or nothing. The shell puts it in its Chat
 * tab, where it takes the chat's place. It shows nothing while the user reads another model's
 * thread opened from Threads (`showsOtherProjectThread`).
 */
import type { EnvironmentId } from "@cadsense/contracts";
import { scopeProjectRef, scopeThreadRef } from "@cadsense/client-runtime/environment";
import { Button } from "@cadsense/ui/button";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { importCadStage } from "../components/onboarding/importCad.logic";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { resolveDefaultProviderModelSelection } from "../providerInstances";
import {
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useThreadShells,
} from "../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../state/server";
import { squashAtomCommandFailure } from "@cadsense/client-runtime/state/runtime";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { EmbedSetup, useReviewerNeeded } from "./EmbedSetup";
import { type OnshapeTab, onshapeTabName } from "./onshapeTabStore";
import {
  bindingError,
  projectThreadsNewestFirst,
  shouldCreateProject,
  shouldOpenThread,
  tabLookupFailure,
  tabProject,
} from "./sidebarEmbed.logic";

/** Read while the sidebar is on no Onshape tab: nothing was asked. */
const NO_TAB_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("web-onshape-tab-project:no-tab"),
);

/**
 * The project of an Onshape tab, as the server answers it for the tab's address
 * (`onshape.projects.findForTab`). The one answer to "which project is this tab's": the shell
 * reads it once, for its header, Threads tab, New thread and full tab, and hands it to the
 * binding below. The app compares no Onshape ids of its own.
 *
 * The server is asked when the sidebar comes to a tab, and again whenever the app's list of
 * projects changes, because a project added or removed anywhere may be this tab's. `ask` asks
 * once more, for "Try again". See `tabProject` for `project` and `none`, and `tabLookupFailure`
 * for `failure`.
 */
export function useOnshapeTabProject(tab: OnshapeTab | null) {
  const environmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const registry = useContext(RegistryContext);
  const url = tab?.url;
  const answerAtom = useMemo(
    () =>
      url && environmentId
        ? onshapeProjectEnvironment.forTab({ environmentId, input: { url } })
        : NO_TAB_ATOM,
    [url, environmentId],
  );
  const result = useAtomValue(answerAtom);
  const ask = useCallback(() => registry.refresh(answerAtom), [registry, answerAtom]);
  const listed = useMemo(
    () => projects.map((project) => `${project.environmentId}/${project.id}`).join(" "),
    [projects],
  );
  useEffect(() => {
    // An answer kept from an earlier visit to this tab, or from before the list changed, may be
    // out of date. A tab never asked about is being asked now.
    if (registry.get(answerAtom)._tag !== "Initial") registry.refresh(answerAtom);
  }, [registry, answerAtom, listed]);
  return useMemo(
    () => ({
      ...tabProject({
        environmentId,
        answer: Option.getOrNull(AsyncResult.value(result)),
        projects,
      }),
      failure: result._tag === "Failure" ? tabLookupFailure(Cause.squash(result.cause)) : null,
      ask,
    }),
    [environmentId, result, projects, ask],
  );
}

export function OnshapeTabBinding(props: {
  readonly environmentId: EnvironmentId;
  readonly tab: OnshapeTab;
  /** The server's answer for `tab`, which the shell reads (`useOnshapeTabProject`). */
  readonly tabProject: ReturnType<typeof useOnshapeTabProject>;
  /**
   * The chat shows a thread of another model, opened from Threads (the shell decides, with
   * `showsOtherProjectThread`): the card steps aside.
   */
  readonly otherThread: boolean;
  /** The user pressed Review on a tab the sidebar followed to: the shell marks it asked. */
  readonly onReview: () => void;
}) {
  const { environmentId, tab, otherThread, onReview } = props;
  const { project, none, failure, ask } = props.tabProject;
  const threads = useThreadShells();
  const navigate = useNavigate();
  // The project list is complete, and the server can take a command.
  const connected = useEnvironment(environmentId)?.connection.phase === "connected";
  const ready = useAllEnvironmentShellsBootstrapped() && connected;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const openProject = useAtomCommand(onshapeProjectEnvironment.openForTab, {
    reportFailure: false,
  });
  const startThread = useNewThreadHandler();
  // What stopped the binding at each of its two steps, and how many times the user has asked to
  // try again.
  const [createError, setCreateError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const projectRef = useMemo(
    () => (project ? scopeProjectRef(project.environmentId, project.id) : null),
    [project],
  );

  // Ask the server to open the tab's project when it has said the tab has none, for a tab the
  // user asked to review: once, and once more for each retry. A new project takes the tab's
  // name, so this waits for Onshape to name the tab. The server answers every sidebar that asks
  // for one tab with the same project, so a second sidebar on this tab gets no refusal.
  const created = useRef(-1);
  const { url, title, asked } = tab;
  useEffect(() => {
    const create = shouldCreateProject({
      ready,
      noProject: none,
      asked,
      named: title !== null,
      createdAttempt: created.current,
      attempt,
    });
    if (!create || title === null) return;
    created.current = attempt;
    void openProject({
      environmentId,
      input: {
        url,
        title,
        defaultModelSelection: resolveDefaultProviderModelSelection(providers, null),
      },
    }).then((result) => {
      if (result._tag !== "Failure") return;
      const cause = squashAtomCommandFailure(result);
      setCreateError(
        cause instanceof Error ? cause.message : "Cadsense could not add this Onshape document.",
      );
    });
  }, [ready, environmentId, none, openProject, providers, url, title, asked, attempt]);

  // A new project imports its CAD first, with the desktop's own import step, which starts the
  // import, shows its progress, and offers a retry when it fails.
  const imported = project ? importCadStage(project).kind === "done" : false;

  // Once the CAD is in, open the project's chat: its most recent thread, so a reload of the
  // frame returns to the conversation, or a new one if it has none. `shouldOpenThread` says when.
  const atIndex = useLocation({ select: (location) => location.pathname === "/" });
  const openedAttempt = useRef(-1);
  const opening = useRef(false);
  const [opened, setOpened] = useState(false);
  // Whether the thread it opened already existed: then the user has history to read.
  const [reopened, setReopened] = useState(false);
  useEffect(() => {
    if (
      !projectRef ||
      !shouldOpenThread({
        hasProject: projectRef !== null,
        imported,
        ready,
        opening: opening.current,
        failed: openError !== null,
        openedAttempt: openedAttempt.current,
        attempt,
        atIndex,
      })
    )
      return;
    openedAttempt.current = attempt;
    opening.current = true;
    const latest = projectThreadsNewestFirst(threads, projectRef)[0];
    void (
      latest
        ? navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(latest.environmentId, latest.id)),
          })
        : startThread(projectRef)
    )
      .then(
        () => {
          setReopened(latest !== undefined);
          setOpened(true);
        },
        () => setOpenError("Cadsense could not open a thread for this document."),
      )
      .finally(() => {
        opening.current = false;
      });
  }, [projectRef, imported, ready, threads, navigate, startThread, attempt, atIndex, openError]);

  // Over a new thread, the card also stays while no AI reviewer is ready, so the composer it covers
  // can run once it goes. A reopened thread shows at once, with its history: there the chat's own
  // provider banner asks for the sign-in. Once gone the card stays gone.
  const reviewerNeeded = useReviewerNeeded(environmentId);
  const [chatShown, setChatShown] = useState(false);
  if (opened && (reopened || !reviewerNeeded) && !chatShown) setChatShown(true);

  if (otherThread) return null;
  const error = bindingError({
    lookup: failure,
    hasProject: project !== undefined,
    createError,
    openError,
  });
  if (error)
    return (
      <div
        role="alert"
        data-embed-import
        className="flex shrink-0 items-center gap-2 px-3 py-2 text-[12.5px] text-destructive"
      >
        <p className="min-w-0 flex-1">{error.message}</p>
        {error.retry ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setCreateError(null);
              setOpenError(null);
              setAttempt((count) => count + 1);
              ask();
            }}
          >
            Try again
          </Button>
        ) : null}
      </div>
    );
  // Until the document's own thread is open, this takes the chat's place (see "Sidebar embed" in
  // index.css), so the chat of another model shows under this document's name only when the user
  // picked it.
  if (chatShown || (opened && (reopened || !reviewerNeeded))) return null;
  // Review only once the server has said the tab has no project. Until it answers, the card's
  // "Opening this document" stands in, as it does while a project is being made.
  if (none && !asked) return <ReviewPrompt tab={tab} onReview={onReview} />;
  return <EmbedSetup environmentId={environmentId} project={project} />;
}

/**
 * In the import card's place, for a tab the open sidebar followed to that has no project yet.
 * Nothing is added or downloaded until the user presses Review.
 */
function ReviewPrompt({
  tab,
  onReview,
}: {
  readonly tab: OnshapeTab;
  readonly onReview: () => void;
}) {
  return (
    <div
      data-embed-import
      data-embed-review
      className="min-h-0 flex-1 overflow-y-auto px-3 py-3 text-[13px]"
    >
      <h2 className="truncate font-medium text-sm">{onshapeTabName(tab)}</h2>
      <p className="mt-1 mb-3 text-muted-foreground text-xs">
        Cadsense hasn't reviewed this tab. Review downloads its CAD from Onshape and opens a chat
        about it.
      </p>
      <Button size="sm" className="max-w-full" onClick={onReview}>
        <span className="truncate">
          {tab.title === null ? "Review this tab" : `Review ${tab.title}`}
        </span>
      </Button>
    </div>
  );
}
