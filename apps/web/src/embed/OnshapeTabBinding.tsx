/**
 * Binds the sidebar embed to the Onshape document of the tab it sits in. `SidebarEmbedShell`
 * mounts it once per tab, so moving to another tab starts again from the top.
 * Once the app is connected it finds the project for that document, or creates one on the
 * server's built-in browser session connection, imports its CAD, then opens a new thread in it. The server reads
 * the document through the tab, so no API key is asked for.
 *
 * Renders the import's progress, the reason the document could not be added, or nothing.
 */
import { BROWSER_SESSION_ONSHAPE_CONNECTION_ID, type EnvironmentId } from "@cadsense/contracts";
import { scopeProjectRef } from "@cadsense/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ImportCadStep } from "../components/onboarding/ImportCadStep";
import { importCadStage } from "../components/onboarding/importCad.logic";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { newProjectId } from "../lib/utils";
import { resolveDefaultProviderModelSelection } from "../providerInstances";
import { useAllEnvironmentShellsBootstrapped, useProjects } from "../state/entities";
import { useEnvironment } from "../state/environments";
import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../state/server";
import { squashAtomCommandFailure } from "@cadsense/client-runtime/state/runtime";
import { useAtomCommand } from "../state/use-atom-command";

/** The document, workspace and tab ids in an Onshape document address. */
const ONSHAPE_TAB = /\/documents\/([0-9a-f]{24})\/[wvm]\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i;

export function OnshapeTabBinding(props: {
  readonly environmentId: EnvironmentId;
  readonly tab: { readonly url: string; readonly title: string };
}) {
  const { environmentId, tab } = props;
  const projects = useProjects();
  // The project list is complete, and the server can take a command.
  const connected = useEnvironment(environmentId)?.connection.phase === "connected";
  const ready = useAllEnvironmentShellsBootstrapped() && connected;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const createProject = useAtomCommand(onshapeProjectEnvironment.create, { reportFailure: false });
  const startThread = useNewThreadHandler();
  const [error, setError] = useState<string | null>(null);
  const ids = useMemo(() => ONSHAPE_TAB.exec(tab.url), [tab.url]);

  const project = ids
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
  const projectRef = useMemo(
    () => (project ? scopeProjectRef(project.environmentId, project.id) : null),
    [project],
  );

  // Create the project once, when the app is connected and the document has none.
  const creating = useRef(false);
  useEffect(() => {
    if (!ids || !ready || project || creating.current) return;
    creating.current = true;
    void createProject({
      environmentId,
      input: {
        projectId: newProjectId(),
        title: tab.title,
        url: tab.url,
        connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
        defaultModelSelection: resolveDefaultProviderModelSelection(providers, null),
      },
    }).then((result) => {
      if (result._tag !== "Failure") return;
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? failure.message
          : "Cadsense could not add this Onshape document.",
      );
    });
  }, [ids, ready, environmentId, project, createProject, providers, tab]);

  // A new project imports its CAD first, with the desktop's own import step, which starts the
  // import, shows its progress, and offers a retry when it fails.
  const imported = project ? importCadStage(project).kind === "done" : false;

  // Open a new thread in the project once its CAD is in, once per load.
  const opening = useRef(false);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!projectRef || !imported || opening.current) return;
    opening.current = true;
    void startThread(projectRef).then(() => setOpened(true));
  }, [projectRef, imported, startThread]);

  if (error)
    return (
      <p role="alert" className="shrink-0 px-3 py-2 text-[12.5px] text-destructive">
        {error}
      </p>
    );
  // Until the document's own thread is open, this takes the chat's place (see "Sidebar embed" in
  // index.css), so the chat of another model never shows under this document's name.
  if (opened) return null;
  return (
    <div data-embed-import className="shrink-0 px-3 py-3 text-[13px]">
      {project && !imported ? (
        <ImportCadStep project={project} />
      ) : (
        <p className="py-8 text-center text-muted-foreground">Opening this document…</p>
      )}
    </div>
  );
}
