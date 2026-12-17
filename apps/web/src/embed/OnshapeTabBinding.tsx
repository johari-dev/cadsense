/**
 * Binds the sidebar embed to the Onshape document of the tab it sits in. `SidebarEmbedShell`
 * mounts it once per tab, so moving to another tab starts again from the top.
 * Once the app is connected it finds the project for that document, or creates one on the
 * server's built-in browser session connection, imports its CAD, then opens the project's most
 * recent thread, or a new one. The server reads the document through the tab, so no API key is
 * asked for. It creates the project only for a tab the user asked to review (`OnshapeTab.asked`),
 * and only once the tab has its name, which becomes the project's (`shouldCreateProject`). It
 * opens the thread again whenever the route is back on the index, which shows nothing here.
 *
 * Renders the import card (`EmbedSetup`: the import's progress, and the AI reviewer sign-in while
 * no provider is ready), "Review <tab>" for a followed tab with no project, the reason the
 * document could not be added with a way to try again, or nothing. The shell puts it in its Chat
 * tab, where it takes the chat's place. It shows nothing while the user reads another model's
 * thread opened from Threads (`showsOtherProjectThread`).
 */
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  type EnvironmentId,
  parseOnshapeTabUrl,
} from "@cadsense/contracts";
import { scopeProjectRef, scopeThreadRef } from "@cadsense/client-runtime/environment";
import { Button } from "@cadsense/ui/button";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { importCadStage } from "../components/onboarding/importCad.logic";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { newProjectId } from "../lib/utils";
import { resolveDefaultProviderModelSelection } from "../providerInstances";
import {
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useThreadShells,
} from "../state/entities";
import { useEnvironment } from "../state/environments";
import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../state/server";
import { squashAtomCommandFailure } from "@cadsense/client-runtime/state/runtime";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { EmbedSetup, useReviewerNeeded } from "./EmbedSetup";
import { type OnshapeTab, onshapeTabName } from "./onshapeTabStore";
import {
  bindingError,
  findOnshapeTabProject,
  nextFoundThread,
  projectThreadsNewestFirst,
  shouldCreateProject,
  shouldOpenThread,
  showsOtherProjectThread,
} from "./sidebarEmbed.logic";

/**
 * The project of an Onshape tab's document, once it has one. The one answer to "which project is
 * this tab's", for the binding below and for the shell's header, Threads tab and New thread.
 */
export function useOnshapeTabProject(tab: OnshapeTab | null) {
  const projects = useProjects();
  const url = tab?.url;
  return useMemo(() => (url ? findOnshapeTabProject(projects, url) : undefined), [projects, url]);
}

export function OnshapeTabBinding(props: {
  readonly environmentId: EnvironmentId;
  readonly tab: OnshapeTab;
  /** The routed thread or draft, with its project once known, or null. */
  readonly routeThread: Parameters<typeof showsOtherProjectThread>[0]["routeThread"];
  /** The user pressed Review on a tab the sidebar followed to: the shell marks it asked. */
  readonly onReview: () => void;
}) {
  const { environmentId, tab, routeThread, onReview } = props;
  const threads = useThreadShells();
  const navigate = useNavigate();
  // The project list is complete, and the server can take a command.
  const connected = useEnvironment(environmentId)?.connection.phase === "connected";
  const ready = useAllEnvironmentShellsBootstrapped() && connected;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const createProject = useAtomCommand(onshapeProjectEnvironment.create, { reportFailure: false });
  const startThread = useNewThreadHandler();
  const isDocument = useMemo(() => parseOnshapeTabUrl(tab.url) !== null, [tab.url]);
  // What stopped the binding at each of its two steps, and how many times the user has asked to
  // try again.
  const [createError, setCreateError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const project = useOnshapeTabProject(tab);
  const projectRef = useMemo(
    () => (project ? scopeProjectRef(project.environmentId, project.id) : null),
    [project],
  );

  // Create the project when the app is connected and the document has none, for a tab the user
  // asked to review: once, and once more for each retry. It takes the tab's name, so it waits for
  // Onshape to name the tab.
  const created = useRef(-1);
  const { url, title, asked } = tab;
  useEffect(() => {
    const create = shouldCreateProject({
      isDocument,
      ready,
      hasProject: project !== undefined,
      asked,
      named: title !== null,
      createdAttempt: created.current,
      attempt,
    });
    if (!create || title === null) return;
    created.current = attempt;
    void createProject({
      environmentId,
      input: {
        projectId: newProjectId(),
        title,
        url,
        connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
        defaultModelSelection: resolveDefaultProviderModelSelection(providers, null),
      },
    }).then((result) => {
      if (result._tag !== "Failure") return;
      const failure = squashAtomCommandFailure(result);
      setCreateError(
        failure instanceof Error
          ? failure.message
          : "Cadsense could not add this Onshape document.",
      );
    });
  }, [
    isDocument,
    ready,
    environmentId,
    project,
    createProject,
    providers,
    url,
    title,
    asked,
    attempt,
  ]);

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

  // A thread of another model that the user opened from Threads shows in the chat; the card comes
  // back when the route is on this tab's own model again. The thread the route already showed
  // when the binding started is the previous tab's, and stays covered.
  const routeKey = routeThread?.key ?? null;
  const [foundThread, setFoundThread] = useState(routeKey);
  const found = nextFoundThread(foundThread, routeKey);
  if (found !== foundThread) setFoundThread(found);
  const otherThread = showsOtherProjectThread({
    routeThread,
    tabProject: project && { environmentId: project.environmentId, projectId: project.id },
    foundThread: found,
  });

  if (otherThread) return null;
  const error = bindingError({
    isDocument,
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
        <p className="min-w-0 flex-1">{error}</p>
        {isDocument ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setCreateError(null);
              setOpenError(null);
              setAttempt((count) => count + 1);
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
  if (!project && !asked) return <ReviewPrompt tab={tab} onReview={onReview} />;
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
