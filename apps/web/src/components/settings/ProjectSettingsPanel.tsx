import { useAtomValue } from "@effect/atom-react";
import { useRemoveCadProject } from "../../cad/useRemoveCadProject";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@cadsense/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@cadsense/client-runtime/state/runtime";
import {
  hasCadSource,
  projectSource,
  type ModelSelection,
  type ProjectSource,
  type ProviderDriverKind,
} from "@cadsense/contracts";
import { createModelSelection } from "@cadsense/shared/model";
import { useCanGoBack, useNavigate } from "@tanstack/react-router";
import { FolderOpenIcon, GearSixIcon as SettingsIcon, TrashIcon as Trash2Icon } from "~/lib/icons";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { isCadProjectRunActive } from "../../cad/CadProjectState";
import { isElectron } from "../../env";
import { usePrimarySettings } from "../../hooks/useSettings";
import { releaseProjectDraftUploads } from "../../lib/composerDraftUploads";
import { readLocalApi } from "../../localApi";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionForInstance,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  resolveDefaultProviderModelSelection,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { useProjects, useThreadShells } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { primaryServerProvidersAtom } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Project } from "../../types";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { DesignBriefSettings } from "../designBrief/DesignBriefEntry";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { OnshapeProjectSettings } from "./OnshapeProjectSettings";
import { CadProjectSettings } from "./CadProjectSettings";
import { CadReviewLearnings } from "./CadReviewLearnings";
import { projectRemovalConfirmation } from "../confirmations";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";

/** What removing each kind of project deletes and keeps. */
const REMOVE_DESCRIPTIONS: Record<ProjectSource["kind"], string> = {
  onshape:
    "Preserves threads and captures. Choose whether to delete downloaded CAD or workspace files.",
  "local-cad":
    "Preserves threads and captures. Choose whether to delete imported CAD. Files in the folder are not touched.",
  folder: "Deletes this project's threads without touching its files.",
};

function projectKey(project: Project): string {
  return scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
}

function useSettingsProject(key: string): Project | null {
  const projects = useProjects();
  return projects.find((project) => projectKey(project) === key) ?? null;
}

export function ProjectSettingsPage({ projectKey: selectedProjectKey }: { projectKey: string }) {
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  const project = useSettingsProject(selectedProjectKey);
  const previousProject = useRef<Project | null>(null);
  useEffect(() => {
    const previous = previousProject.current;
    previousProject.current = project;
    if (!project && previous && projectKey(previous) === selectedProjectKey) {
      void navigate({
        to: "/",
        search: hasCadSource(previous) ? { settings: "archived" } : {},
        ...(hasCadSource(previous) ? { hash: "cad-storage" } : {}),
        replace: true,
      });
    }
  }, [navigate, project, selectedProjectKey]);
  const close = useCallback(() => {
    if (canGoBack) {
      window.history.back();
      return;
    }
    void navigate({ to: "/" });
  }, [canGoBack, navigate]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close]);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden bg-background text-foreground isolate">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron}>
          <WorkspaceBreadcrumb ariaLabel="Project settings breadcrumb">
            <WorkspaceBreadcrumbItem>Projects</WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem>
              {project?.title ?? "Unavailable project"}
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        {project ? (
          <ProjectSettingsPanel key={projectKey(project)} project={project} />
        ) : (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
            This project is no longer available.
          </div>
        )}
      </div>
    </SidebarInset>
  );
}

export function ProjectSettingsPanel({ project }: { project: Project }) {
  const navigate = useNavigate();
  const settings = usePrimarySettings();
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const threads = useThreadShells();
  const cadRunActive = isCadProjectRunActive(project, threads);
  const cadBusy = hasCadSource(project) && (cadRunActive || !!project.cad?.operation);
  const source = projectSource(project);
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const openInFileManager = useAtomCommand(shellEnvironment.openInFileManager, {
    reportFailure: false,
  });
  const nameEditedRef = useRef(false);

  const reportFailure = useCallback(
    (title: string, result: AtomCommandResult<unknown, unknown>) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
    [],
  );

  const update = useCallback(
    async (input: Partial<Pick<Project, "title" | "defaultModelSelection">>) => {
      const result = mapAtomCommandResult(
        await updateProject({
          environmentId: project.environmentId,
          input: { projectId: project.id, ...input },
        }),
        () => undefined,
      );
      reportFailure("Failed to update project", result);
      return result;
    },
    [project.environmentId, project.id, reportFailure, updateProject],
  );

  const storedSelection = project.defaultModelSelection;
  const defaultSelection = resolveDefaultProviderModelSelection(serverProviders, storedSelection);
  // The stored model can be an alias ("sonnet") or one this CLI cannot run. Show what a new thread
  // would start with, which the composer resolves the same way.
  const resolvedSelection = defaultSelection && {
    ...defaultSelection,
    model:
      resolveAppModelSelectionForInstance(
        defaultSelection.instanceId,
        settings,
        serverProviders,
        defaultSelection.model,
      ) ?? defaultSelection.model,
  };
  const resolvedInstanceId = resolvedSelection?.instanceId ?? null;
  const resolvedModel = resolvedSelection?.model ?? null;
  const instanceEntries = useMemo(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(deriveProviderInstanceEntries(serverProviders), settings),
      ),
    [serverProviders, settings],
  );
  const modelOptionsByInstance = useMemo(
    () =>
      getCustomModelOptionsByInstance(settings, serverProviders, resolvedInstanceId, resolvedModel),
    [resolvedInstanceId, resolvedModel, serverProviders, settings],
  );
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === resolvedInstanceId);
  const setDefaultModel = useCallback(
    (selection: ModelSelection | null) => void update({ defaultModelSelection: selection }),
    [update],
  );

  const removeCadProject = useRemoveCadProject();
  const removeProject = useCallback(async () => {
    if (cadBusy) return;
    // CAD projects are removed through CAD storage, which keeps their threads for a restore.
    if (hasCadSource(project)) {
      const result = await removeCadProject(project);
      if (result?._tag === "Failure") reportFailure("Failed to remove project", result);
      return;
    }
    const api = readLocalApi();
    if (!api) return;
    const projectThreads = threads.filter(
      (thread) => thread.environmentId === project.environmentId && thread.projectId === project.id,
    );
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(
        projectRemovalConfirmation({
          title: project.title,
          location: project.workspaceRoot,
          threadCount: projectThreads.length,
        }),
      ),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return;

    const result = mapAtomCommandResult(
      await deleteProject({
        environmentId: project.environmentId,
        input: { projectId: project.id, ...(projectThreads.length > 0 ? { force: true } : {}) },
      }),
      () => undefined,
    );
    if (result._tag === "Failure") {
      reportFailure("Failed to remove project", result);
      return;
    }

    const ref = scopeProjectRef(project.environmentId, project.id);
    releaseProjectDraftUploads(
      ref,
      projectThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
    );
    const drafts = useComposerDraftStore.getState();
    const projectDraft = drafts.getDraftThreadByProjectRef(ref);
    if (projectDraft) drafts.clearDraftThread(projectDraft.draftId);
    drafts.clearProjectDraftThreadId(ref);
    void navigate({ to: "/", replace: true });
  }, [cadBusy, deleteProject, navigate, project, reportFailure, threads, removeCadProject]);

  const showInExplorer = useCallback(async () => {
    const result = await openInFileManager({
      environmentId: project.environmentId,
      input: { cwd: project.workspaceRoot },
    });
    reportFailure("Unable to open Explorer", result);
  }, [openInFileManager, project.environmentId, project.workspaceRoot, reportFailure]);

  return (
    <>
      <SettingsPageContainer>
        {/* A full page, unlike the settings dialog's tabs: cap it at the chat column's width
            (MessagesTimeline's 40.8rem) so rows read at the same measure as the chat. */}
        <div className="mx-auto w-full max-w-[40.8rem]">
          <SettingsSection title="Project" icon={<SettingsIcon className="size-4" />}>
            <SettingsRow
              title="Name"
              description="Shown in the sidebar and thread list."
              control={
                <Input
                  key={`${projectKey(project)}:${project.title}`}
                  className="w-full sm:w-64"
                  aria-label="Project name"
                  defaultValue={project.title}
                  onChange={() => {
                    nameEditedRef.current = true;
                  }}
                  onBlur={(event) => {
                    if (!nameEditedRef.current) return;
                    nameEditedRef.current = false;
                    const title = event.currentTarget.value.trim();
                    if (!title) {
                      event.currentTarget.value = project.title;
                      toastManager.add({ type: "warning", title: "Project name cannot be empty" });
                      return;
                    }
                    void update({ title });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
              }
            />
            {source.kind !== "onshape" && (
              <SettingsRow
                title="Folder"
                description={project.workspaceRoot}
                control={
                  <Button variant="outline" type="button" onClick={() => void showInExplorer()}>
                    <FolderOpenIcon />
                    Open in Explorer
                  </Button>
                }
              />
            )}
          </SettingsSection>

          {source.kind === "onshape" && (
            <OnshapeProjectSettings project={project} source={source.source} busy={cadBusy} />
          )}
          {hasCadSource(project) && (
            <>
              <CadProjectSettings project={project} runActive={cadRunActive} />
              <DesignBriefSettings project={project} />
              <CadReviewLearnings project={project} />
            </>
          )}

          <SettingsSection title="New threads">
            <SettingsRow
              title="Model"
              description="New threads in this project start with this model."
              resetAction={
                storedSelection !== null ? (
                  <SettingResetButton
                    label="project default model"
                    onClick={() => setDefaultModel(null)}
                  />
                ) : null
              }
              control={
                resolvedSelection && activeEntry ? (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <ProviderModelPicker
                      activeInstanceId={resolvedSelection.instanceId}
                      model={resolvedSelection.model}
                      instanceEntries={instanceEntries}
                      modelOptionsByInstance={modelOptionsByInstance}
                      triggerVariant="outline"
                      onInstanceModelChange={(instanceId, model) =>
                        setDefaultModel(createModelSelection(instanceId, model))
                      }
                    />
                    <TraitsPicker
                      provider={activeEntry.driverKind as ProviderDriverKind}
                      models={activeEntry.models}
                      model={resolvedSelection.model}
                      prompt=""
                      onPromptChange={() => undefined}
                      modelOptions={resolvedSelection.options ?? []}
                      allowPromptInjectedEffort={false}
                      triggerVariant="outline"
                      onModelOptionsChange={(options) =>
                        setDefaultModel(
                          createModelSelection(
                            resolvedSelection.instanceId,
                            resolvedSelection.model,
                            options,
                          ),
                        )
                      }
                    />
                  </div>
                ) : (
                  <span className="text-sm text-muted-foreground">No providers available</span>
                )
              }
            />
          </SettingsSection>

          <SettingsSection title="Danger zone">
            <SettingsRow
              title="Remove project"
              description={REMOVE_DESCRIPTIONS[source.kind]}
              control={
                <Button
                  variant="destructive-outline"
                  disabled={cadBusy}
                  onClick={() => void removeProject()}
                >
                  <Trash2Icon />
                  Remove project
                </Button>
              }
            />
          </SettingsSection>
        </div>
      </SettingsPageContainer>
    </>
  );
}
