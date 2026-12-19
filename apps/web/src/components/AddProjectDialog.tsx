import { settingsLocation } from "./settings/settingsLocation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@cadsense/client-runtime/environment";
import { squashAtomCommandFailure } from "@cadsense/client-runtime/state/runtime";
import type { ProjectId } from "@cadsense/contracts";
import { CaretRightIcon, CubeIcon, FolderIcon } from "@cadsense/ui/icons";
import { CAD_FILE_FILTERS } from "../cad/CadFilePrompt";
import { onOpenCommandPalette } from "../commandPaletteBus";
import { desktopLocalBackendId } from "../connection/desktopLocal";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { platform } from "../platform";
import { findProjectByPath, inferProjectTitleFromPath } from "../lib/projectPaths";
import { newProjectId } from "../lib/utils";
import { resolveDefaultProviderModelSelection } from "../providerInstances";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../state/environments";
import { useProjects, useThreadShells } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { onshapeProjectEnvironment } from "../state/onshapeProjects";
import { localCadProjectEnvironment } from "../state/localCadProjects";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { OnshapeProjectCreateForm } from "./OnshapeProjectCreateForm";
import { LocalCadProjectCreateForm } from "./LocalCadProjectCreateForm";
import { Button } from "@cadsense/ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "@cadsense/ui/dialog";
import { DialogRows } from "@cadsense/ui/dialog-rows";
import { Input } from "@cadsense/ui/input";

/** Native folder and file pickers browse the desktop app's local backend, so they need it. */
function canPickNativelyOn(environment: EnvironmentPresentation | undefined) {
  return (
    !!environment &&
    environment.connection.phase === "connected" &&
    (environment.entry.target._tag === "PrimaryConnectionTarget" ||
      desktopLocalBackendId(environment.entry.target) !== null)
  );
}

/** Where the native pickers open, and which backend they browse, for `environment`. */
function pickerOptions(environment: EnvironmentPresentation) {
  const backendId = desktopLocalBackendId(environment.entry.target);
  return {
    ...(backendId ? { targetEnvironmentId: backendId } : {}),
    initialPath:
      environment.serverConfig?.settings?.addProjectBaseDirectory ||
      (environment.serverConfig?.environment.platform.os === "windows" ? "C:\\" : "~/"),
  };
}

/**
 * The desktop app's file dialog for picking a CAD file on `environment`'s machine, or null where
 * there is none: a browser, or a remote or disconnected backend. The picker resolves to the chosen
 * path, or null when cancelled.
 */
export function nativeCadFilePicker(
  environment: EnvironmentPresentation | undefined,
): (() => Promise<string | null>) | null {
  if (platform.kind !== "desktop" || !environment || !canPickNativelyOn(environment)) return null;
  return async () =>
    (await platform.dialogs.pickFile({
      ...pickerOptions(environment),
      filters: CAD_FILE_FILTERS,
    })) ?? null;
}

export function AddProjectDialog() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"onshape" | "local-cad" | "folder" | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const environment = environments.find((item) => item.environmentId === (selectedId ?? primaryId));
  const projects = useProjects();
  const threads = useThreadShells();
  const navigate = useNavigate();
  const { handleNewThread } = useHandleNewThread();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const createOnshapeProject = useAtomCommand(onshapeProjectEnvironment.create, {
    reportFailure: false,
  });
  const createLocalCadProject = useAtomCommand(localCadProjectEnvironment.create, {
    reportFailure: false,
  });
  const canPickNatively = canPickNativelyOn(environment);
  // A browser has no folder dialog, so the folder's path is typed and the server checks it.
  const typesFolderPath = platform.kind === "browser";
  const canAddFolder = typesFolderPath
    ? environment?.connection.phase === "connected"
    : canPickNatively;

  useEffect(
    () =>
      onOpenCommandPalette((detail) => {
        if (detail.open !== "add-project" || busyRef.current) return;
        setKind(detail.kind ?? null);
        setSelectedId(null);
        setError(null);
        setOpen(true);
      }),
    [],
  );

  /** Opens the project's most recent chat, or a new one when it has none. */
  async function openProject(projectId: ProjectId) {
    if (!environment) return;
    const latest = threads
      .filter(
        (thread) =>
          thread.environmentId === environment.environmentId &&
          thread.projectId === projectId &&
          thread.archivedAt === null,
      )
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (latest)
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environment.environmentId, latest.id)),
      });
    else await handleNewThread(scopeProjectRef(environment.environmentId, projectId));
  }

  /**
   * Adds the folder a native dialog picks, or the one at `typedPath`. A typed path must already
   * exist, so a typo fails on the server and does not create a folder.
   */
  async function addFolder(typedPath?: string) {
    if (!environment || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const cwd = typedPath ?? (await platform.dialogs.pickFolder(pickerOptions(environment)));
      if (!cwd) return;
      const normalize = (path: string) =>
        environment.serverConfig?.environment.platform.os === "windows" ? path.toLowerCase() : path;
      const existing = projects.find(
        (project) =>
          project.environmentId === environment.environmentId &&
          normalize(project.workspaceRoot) === normalize(cwd),
      );
      const projectId = existing?.id ?? newProjectId();
      if (!existing) {
        const result = await createProject({
          environmentId: environment.environmentId,
          input: {
            projectId,
            title: inferProjectTitleFromPath(cwd),
            workspaceRoot: cwd,
            createWorkspaceRootIfMissing: typedPath === undefined,
            defaultModelSelection: resolveDefaultProviderModelSelection(
              environment.serverConfig?.providers ?? [],
              null,
            ),
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      }
      await openProject(projectId);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to add project.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (busyRef.current) {
          details.cancel();
          return;
        }
        setOpen(next);
      }}
    >
      <DialogPopup aria-label="Add project">
        <DialogHeader className="flex-row items-center gap-3">
          <DialogTitle className="flex-1">
            {kind === "onshape"
              ? "New Onshape project"
              : kind === "local-cad"
                ? "New CAD project"
                : kind === "folder"
                  ? "Add folder"
                  : "Add project"}
          </DialogTitle>
          {environments.length > 1 && (
            <select
              aria-label="Project environment"
              disabled={busy}
              value={environment?.environmentId ?? ""}
              onChange={(event) => setSelectedId(event.target.value)}
              className="h-7 max-w-40 truncate rounded-md border border-input bg-transparent px-2 text-xs text-muted-foreground"
            >
              {environments.map((item) => (
                <option key={item.environmentId} value={item.environmentId}>
                  {item.label}
                </option>
              ))}
            </select>
          )}
        </DialogHeader>
        {kind === "onshape" && environment ? (
          <OnshapeProjectCreateForm
            key={environment.environmentId}
            environmentId={environment.environmentId}
            environmentLabel={environment.label}
            connected={environment.connection.phase === "connected"}
            onCancel={() => setKind(null)}
            onConfigure={() => {
              setOpen(false);
              void navigate({
                ...settingsLocation("integrations", environment.environmentId),
              });
            }}
            onCreate={async (input) => {
              busyRef.current = true;
              setBusy(true);
              try {
                const result = await createOnshapeProject({
                  environmentId: environment.environmentId,
                  input: {
                    ...input,
                    projectId: newProjectId(),
                    defaultModelSelection: resolveDefaultProviderModelSelection(
                      environment.serverConfig?.providers ?? [],
                      null,
                    ),
                  },
                });
                if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                await handleNewThread(
                  scopeProjectRef(environment.environmentId, result.value.projectId),
                );
                setOpen(false);
                return null;
              } catch (cause) {
                return cause instanceof Error ? cause.message : "Unable to add Onshape project.";
              } finally {
                busyRef.current = false;
                setBusy(false);
              }
            }}
          />
        ) : kind === "local-cad" && environment ? (
          <LocalCadProjectCreateForm
            key={environment.environmentId}
            environmentId={environment.environmentId}
            environmentLabel={environment.label}
            connected={environment.connection.phase === "connected"}
            pickFile={nativeCadFilePicker(environment)}
            folderHasProject={(workspaceRoot) =>
              findProjectByPath(
                projects.filter((project) => project.environmentId === environment.environmentId),
                workspaceRoot,
              ) !== undefined
            }
            onCancel={() => setKind(null)}
            onCreate={async (input) => {
              busyRef.current = true;
              setBusy(true);
              try {
                const result = await createLocalCadProject({
                  environmentId: environment.environmentId,
                  input: {
                    ...input,
                    projectId: newProjectId(),
                    defaultModelSelection: resolveDefaultProviderModelSelection(
                      environment.serverConfig?.providers ?? [],
                      null,
                    ),
                  },
                });
                if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                // The server reuses the project that already reviews this file, which may have chats.
                await openProject(result.value.projectId);
                setOpen(false);
                return null;
              } catch (cause) {
                return cause instanceof Error ? cause.message : "Unable to add local CAD project.";
              } finally {
                busyRef.current = false;
                setBusy(false);
              }
            }}
          />
        ) : kind === "folder" && environment ? (
          <FolderPathForm
            key={environment.environmentId}
            environmentLabel={environment.label}
            placeholder={
              environment.serverConfig?.environment.platform.os === "windows"
                ? "C:\\Users\\me\\robot"
                : "~/robot"
            }
            busy={busy}
            error={error}
            onCancel={() => {
              setError(null);
              setKind(null);
            }}
            onSubmit={(path) => void addFolder(path)}
          />
        ) : (
          <div className="grid gap-3 px-5 pb-5">
            <DialogRows>
              <ProjectKindRow
                icon={<CubeIcon className="size-4" />}
                label="CAD file"
                detail="A STEP, IGES or SolidWorks file"
                disabled={busy || !environment || environment.connection.phase !== "connected"}
                onClick={() => setKind("local-cad")}
              />
              <ProjectKindRow
                icon={<img src="/onshape.svg" alt="" className="size-4" />}
                label="Onshape document"
                detail="Paste a link. Uses no API requests."
                disabled={busy || !environment || environment.connection.phase !== "connected"}
                onClick={() => setKind("onshape")}
              />
              <ProjectKindRow
                icon={<FolderIcon className="size-4" />}
                label="Folder"
                detail={
                  typesFolderPath || canPickNatively
                    ? "Chat about files, with no CAD import"
                    : "Needs the desktop app"
                }
                disabled={busy || !canAddFolder}
                onClick={() => {
                  if (typesFolderPath) setKind("folder");
                  else void addFolder();
                }}
              />
            </DialogRows>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
        )}
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Takes a folder's path as text, for a host with no folder dialog. The path is on the environment's
 * machine and the server checks that it exists.
 */
function FolderPathForm(props: {
  environmentLabel: string;
  placeholder: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onSubmit: (path: string) => void;
}) {
  const id = useId();
  const [path, setPath] = useState("");
  return (
    <form
      className="space-y-4 px-5 pb-5"
      aria-label="Add folder"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (path.trim() && !props.busy) props.onSubmit(path.trim());
      }}
    >
      <p className="text-sm text-muted-foreground">
        On {props.environmentLabel}. Chat about the files in a folder, with no CAD import.
      </p>
      <div className="space-y-1.5">
        <label className="text-sm font-medium" htmlFor={`${id}-folder`}>
          Folder path
        </label>
        <Input
          id={`${id}-folder`}
          autoFocus
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder={props.placeholder}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      {props.error && (
        <p role="alert" className="text-sm text-destructive">
          {props.error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={props.busy} onClick={props.onCancel}>
          Back
        </Button>
        <Button type="submit" disabled={props.busy || !path.trim()}>
          {props.busy ? "Adding…" : "Add folder"}
        </Button>
      </div>
    </form>
  );
}

/** One kind of project in the add-project chooser: an icon tile, a name, and one line on what it is. */
function ProjectKindRow(props: {
  icon: ReactNode;
  label: string;
  detail: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      className="flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent">
        {props.icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{props.label}</span>
        <span className="block text-xs text-muted-foreground">{props.detail}</span>
      </span>
      <CaretRightIcon className="size-4 shrink-0 text-tertiary-foreground" />
    </button>
  );
}
