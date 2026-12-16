/**
 * Binds the sidebar embed to the Onshape document of the tab it sits in. `SidebarEmbedShell`
 * mounts it once per tab, so moving to another tab starts again from the top.
 * Once the app is connected it finds the project for that document, or creates one on the
 * server's built-in browser session connection, imports its CAD, then opens the project's most
 * recent thread, or a new one. The server reads the document through the tab, so no API key is
 * asked for. It creates the project only once the tab has its name, which becomes the project's,
 * and opens the thread again whenever the route is back on the index, which shows nothing here.
 *
 * Renders the import's progress, the reason the document could not be added with a way to try
 * again, or nothing. The shell puts it in its Chat tab, where it takes the chat's place.
 */
import { BROWSER_SESSION_ONSHAPE_CONNECTION_ID, type EnvironmentId } from "@cadsense/contracts";
import { scopeProjectRef, scopeThreadRef } from "@cadsense/client-runtime/environment";
import { Button } from "@cadsense/ui/button";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ImportCadStep } from "../components/onboarding/ImportCadStep";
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
import type { OnshapeTab } from "./embedMode";
import { bindingError, shouldOpenThread } from "./sidebarEmbed.logic";

/**
 * The document, workspace and tab ids in an Onshape document address. The tab's id is optional,
 * as it is for the server (`OnshapeSourceUrl.ts`): a link to a document names no tab.
 */
const ONSHAPE_TAB = /\/documents\/([0-9a-f]{24})\/[wvm]\/([0-9a-f]{24})(?:\/e\/([0-9a-f]{24}))?/i;

/**
 * The project of an Onshape tab's document, once it has one. The one answer to "which project is
 * this tab's", for the binding below and for the shell's header, Threads tab and New thread.
 */
export function useOnshapeTabProject(tab: OnshapeTab | null) {
  const projects = useProjects();
  const url = tab?.url;
  const ids = useMemo(() => (url ? ONSHAPE_TAB.exec(url) : null), [url]);
  return ids
    ? projects.find((candidate) => {
        const source = candidate.onshapeSource;
        return (
          source !== undefined &&
          source.documentId === ids[1] &&
          source.workspaceId === ids[2] &&
          source.elementId === ids[3]
        );
      })
    : undefined;
}

export function OnshapeTabBinding(props: {
  readonly environmentId: EnvironmentId;
  readonly tab: OnshapeTab;
}) {
  const { environmentId, tab } = props;
  const threads = useThreadShells();
  const navigate = useNavigate();
  // The project list is complete, and the server can take a command.
  const connected = useEnvironment(environmentId)?.connection.phase === "connected";
  const ready = useAllEnvironmentShellsBootstrapped() && connected;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const createProject = useAtomCommand(onshapeProjectEnvironment.create, { reportFailure: false });
  const startThread = useNewThreadHandler();
  const ids = useMemo(() => ONSHAPE_TAB.exec(tab.url), [tab.url]);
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

  // Create the project when the app is connected and the document has none: once, and once
  // more for each retry. It takes the tab's name, so it waits for Onshape to name the tab.
  const created = useRef(-1);
  const { url, title } = tab;
  useEffect(() => {
    if (!ids || !ready || project || title === null || created.current === attempt) return;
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
  }, [ids, ready, environmentId, project, createProject, providers, url, title, attempt]);

  // A new project imports its CAD first, with the desktop's own import step, which starts the
  // import, shows its progress, and offers a retry when it fails.
  const imported = project ? importCadStage(project).kind === "done" : false;

  // Once the CAD is in, open the project's chat: its most recent thread, so a reload of the
  // frame returns to the conversation, or a new one if it has none. `shouldOpenThread` says when.
  const atIndex = useLocation({ select: (location) => location.pathname === "/" });
  const openedAttempt = useRef(-1);
  const opening = useRef(false);
  const [opened, setOpened] = useState(false);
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
    const latest = threads
      .filter(
        (thread) =>
          thread.environmentId === projectRef.environmentId &&
          thread.projectId === projectRef.projectId &&
          thread.archivedAt === null,
      )
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    void (
      latest
        ? navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(latest.environmentId, latest.id)),
          })
        : startThread(projectRef)
    )
      .then(
        () => setOpened(true),
        () => setOpenError("Cadsense could not open a thread for this document."),
      )
      .finally(() => {
        opening.current = false;
      });
  }, [projectRef, imported, ready, threads, navigate, startThread, attempt, atIndex, openError]);

  const error = bindingError({
    isDocument: ids !== null,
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
        {ids ? (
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
  // index.css), so the chat of another model never shows under this document's name.
  if (opened) return null;
  return (
    <div data-embed-import className="min-h-0 flex-1 overflow-y-auto px-3 py-3 text-[13px]">
      {project && !imported ? (
        <ImportCadStep project={project} />
      ) : (
        <p className="py-8 text-center text-muted-foreground">Opening this document…</p>
      )}
    </div>
  );
}
