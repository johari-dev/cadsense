import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@cadsense/client-runtime/state/runtime";
import {
  CadUserOperationError,
  isSolidWorksFile,
  projectSource,
  type CadUserStartInput,
} from "@cadsense/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { onshapeProjectEnvironment } from "../../state/onshapeProjects";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Project } from "../../types";
import { Button } from "@cadsense/ui/button";
import { Input } from "@cadsense/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@cadsense/ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const size = (bytes: number) =>
  bytes < 1024 ** 2 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
const timestamp = (value: string) => new Date(value).toLocaleString();
const isCadUserOperationError = Schema.is(CadUserOperationError);

/** Wording that differs between Onshape documents and local CAD files in a project folder. */
const COPY = {
  onshape: {
    sectionRow: "Downloaded CAD",
    sectionDescription:
      "Snapshots are local and read-only. Only you can refresh the CAD catalog or sync a snapshot. Each action uses Onshape API requests.",
    refresh: "Refresh CAD catalog",
    refreshing: "Refreshing CAD catalog…",
    syncing: "Syncing CAD snapshot…",
    refreshed: (at: string) => `Catalog refreshed ${at}`,
    rootLabel: "CAD root",
    choose: "Choose CAD",
    syncSelected: "Sync snapshot",
    emptyCatalog: "No Assembly or Part Studio roots were found in this CAD document.",
    noCatalog:
      "Refresh the CAD catalog to choose an Assembly or Part Studio. Nothing is downloaded automatically.",
    synced: "Synced",
    missing: "No snapshot downloaded",
    discoverDone: "CAD catalog refreshed.",
    syncDone: "CAD snapshot synced.",
    off: "CAD access is off. Your source, downloaded data, and saved views are kept.",
    unchanged: "Existing downloaded CAD is unchanged.",
  },
  local: {
    sectionRow: "CAD file",
    sectionDescription:
      "Imports are read-only and stay on this machine. Sync again after re-exporting the file.",
    refresh: "Rescan folder",
    refreshing: "Scanning folder…",
    syncing: "Importing CAD…",
    refreshed: (at: string) => `Folder scanned ${at}`,
    rootLabel: "Other CAD file",
    choose: "Choose a file",
    syncSelected: "Import",
    emptyCatalog: "No STEP, IGES, or SolidWorks files are in this folder.",
    noCatalog: "Rescan the folder to import another CAD file.",
    synced: "Imported",
    missing: "Not imported",
    discoverDone: "Folder scanned.",
    syncDone: "CAD imported.",
    off: "CAD access is off. Your file, imported data, and saved views are kept.",
    unchanged: "Existing imported CAD is unchanged.",
  },
} as const;

/** A linked SolidWorks file converts with the SolidWorks on this machine, so the wording says so. */
const SOLIDWORKS_COPY = {
  ...COPY.local,
  sectionDescription:
    "Imports are read-only and stay on this machine. SolidWorks opens a copy of the file to convert it, so it needs to be installed here. Sync again after saving the file.",
  syncing: "Converting with SolidWorks…",
};

export function CadProjectSettings({
  project,
  runActive,
}: {
  project: Project;
  runActive: boolean;
}) {
  const start = useAtomCommand(onshapeProjectEnvironment.startCadOperation, {
    reportFailure: false,
  });
  const cancel = useAtomCommand(onshapeProjectEnvironment.cancelCadOperation, {
    reportFailure: false,
  });
  const setEnabled = useAtomCommand(onshapeProjectEnvironment.setCadEnabled, {
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [elementId, setElementId] = useState<string | null>(null);
  const [configuration, setConfiguration] = useState(
    project.onshapeSource?.configuration || "default",
  );
  const source = projectSource(project);
  const local = source.kind === "local-cad";
  const copy =
    source.kind !== "local-cad"
      ? COPY.onshape
      : isSolidWorksFile(source.source.filePath)
        ? SOLIDWORKS_COPY
        : COPY.local;
  const cad = project.cad;
  // When Onshape asked the access the last operation would have used to wait. Shown until then,
  // and it holds nothing back: the server fails a start at once, with no call, only while the
  // access it would choose still waits, and a project switched to another access can sync now.
  const retryAt = cad?.lastOutcome?.retryAt;
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(
      () => setClock(Date.now()),
      Math.max(0, Date.parse(retryAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [retryAt]);
  const waiting = !!retryAt && Date.parse(retryAt) > clock;
  const enabled = cad?.enabled !== false;
  const operation = cad?.operation;
  const locked =
    runActive || pending || !!operation || project.onshapeSource?.managedWorkspaceReady === false;
  const selected = cad?.catalog?.roots.find((root) => root.elementId === elementId);
  // Onshape roots and SolidWorks files have configurations. STEP and IGES files do not.
  const configurable = !local || (selected !== undefined && isSolidWorksFile(selected.name));
  /** The catalog's name for a root: the workspace-relative path, for a local file. */
  const rootName = (rootElementId: string) =>
    cad?.catalog?.roots.find((root) => root.elementId === rootElementId)?.name;
  const remoteLocked = locked || !enabled;
  const perform = async (action: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await action();
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        setError(
          isCadUserOperationError(cause) && cause.reason === "busy"
            ? "CAD is busy. Wait for agent runs and the current operation to finish."
            : `The CAD action could not be completed. ${copy.unchanged}`,
        );
      }
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };
  const sync = (root: Extract<CadUserStartInput, { kind: "sync" }>["root"]) => {
    if (remoteLocked) return;
    void perform(() =>
      start({
        environmentId: project.environmentId,
        input: { projectId: project.id, kind: "sync", root },
      }),
    );
  };
  return (
    <SettingsSection title="CAD">
      <SettingsRow
        title={copy.sectionRow}
        description={
          source.kind === "local-cad" ? (
            <>
              <span className="break-all font-mono text-xs">{source.source.filePath}</span>
              <br />
              {copy.sectionDescription}
            </>
          ) : (
            copy.sectionDescription
          )
        }
        control={
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => {
                if (locked) return;
                void perform(() =>
                  setEnabled({
                    environmentId: project.environmentId,
                    input: { projectId: project.id, enabled: !enabled },
                  }),
                );
              }}
            >
              {enabled ? "Turn off CAD" : "Turn on CAD"}
            </Button>
            <Button
              size="sm"
              disabled={remoteLocked}
              onClick={() => {
                if (remoteLocked) return;
                void perform(() =>
                  start({
                    environmentId: project.environmentId,
                    input: { projectId: project.id, kind: "discover" },
                  }),
                );
              }}
            >
              {copy.refresh}
            </Button>
          </div>
        }
      />
      <div className="space-y-4 px-4 pb-4">
        {waiting && retryAt ? (
          <p role="status" className="text-sm text-muted-foreground">
            Onshape asked Cadsense to wait until {timestamp(retryAt)} before it syncs the same way
            again. No automatic retry is scheduled.
          </p>
        ) : null}
        {runActive ? (
          <p role="status" className="text-sm text-muted-foreground">
            CAD controls are locked while an agent run is active in this project.
          </p>
        ) : null}
        {!enabled ? <p className="text-sm text-muted-foreground">{copy.off}</p> : null}
        {operation ? (
          <div
            role="status"
            className="flex items-center justify-between gap-3 rounded-md border p-3 text-sm"
          >
            <span>{operation.kind === "discover" ? copy.refreshing : copy.syncing}</span>
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() =>
                void perform(() =>
                  cancel({
                    environmentId: project.environmentId,
                    input: { projectId: project.id, operationId: operation.operationId },
                  }),
                )
              }
            >
              Cancel
            </Button>
          </div>
        ) : null}
        {cad?.catalog ? (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              {copy.refreshed(timestamp(cad.catalog.refreshedAt))}
            </p>
            <div
              className={
                configurable
                  ? "grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
                  : "grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end"
              }
            >
              <div className="space-y-1.5">
                <span className="text-sm font-medium">{copy.rootLabel}</span>
                <Select
                  value={elementId}
                  onValueChange={setElementId}
                  disabled={locked || !enabled}
                >
                  <SelectTrigger aria-label={copy.rootLabel}>
                    <SelectValue placeholder={copy.choose}>{selected?.name}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {cad.catalog.roots.map((root) => (
                      <SelectItem key={root.elementId} value={root.elementId}>
                        {local
                          ? root.name
                          : `${root.name} · ${root.kind === "assembly" ? "Assembly" : "Part Studio"}`}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {configurable ? (
                <label className="space-y-1.5 text-sm font-medium">
                  Configuration
                  <Input
                    value={configuration}
                    maxLength={4096}
                    disabled={locked || !enabled}
                    onChange={(event) => setConfiguration(event.target.value)}
                    placeholder="default"
                  />
                </label>
              ) : null}
              <Button
                disabled={remoteLocked || !selected}
                onClick={() => {
                  if (selected)
                    sync({
                      elementId: selected.elementId,
                      kind: selected.kind,
                      configuration: configurable ? configuration || "default" : "default",
                    });
                }}
              >
                {copy.syncSelected}
              </Button>
            </div>
            {cad.catalog.roots.length === 0 ? (
              <p className="text-sm text-muted-foreground">{copy.emptyCatalog}</p>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{copy.noCatalog}</p>
        )}
        {cad?.roots.map((root) => (
          <div
            key={root.rootId}
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
          >
            <div className="min-w-0 space-y-1">
              <p className="break-words text-sm font-medium">
                {rootName(root.elementId) ??
                  (root.kind === "assembly" ? "Assembly" : "Part Studio")}
                {/* The linked file, in the configuration the project imports it in. */}
                {local &&
                cad.catalog?.sourceElement?.elementId === root.elementId &&
                root.configuration === "default" ? (
                  <span className="ml-2 text-xs font-normal text-muted-foreground">Default</span>
                ) : null}
              </p>
              {!local || isSolidWorksFile(rootName(root.elementId) ?? "") ? (
                <p className="break-all text-xs text-muted-foreground">
                  Configuration: {root.configuration}
                </p>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {root.current
                  ? // When the last sync succeeded. The snapshot's own time is older after a sync
                    // that found nothing changed, and is all a root from before `syncedAt` has.
                    `${copy.synced} ${timestamp(root.syncedAt ?? root.current.createdAt)} · ${size(root.current.assetBytes + root.current.manifestBytes)}`
                  : copy.missing}
              </p>
              {root.rollback ? (
                <p className="text-xs text-muted-foreground">
                  One previous snapshot retained for recovery.
                </p>
              ) : null}
              {root.lastOutcome?.reason ? (
                <p className="max-w-xl text-xs text-muted-foreground">{root.lastOutcome.reason}</p>
              ) : null}
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={remoteLocked}
              onClick={() =>
                sync({
                  elementId: root.elementId,
                  kind: root.kind,
                  configuration: root.configuration,
                })
              }
            >
              Sync
            </Button>
          </div>
        ))}
        {!operation && cad?.lastOutcome ? (
          <p role="status" className="text-sm text-muted-foreground">
            {cad.lastOutcome.reason ??
              (cad.lastOutcome.kind === "discover" ? copy.discoverDone : copy.syncDone)}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </SettingsSection>
  );
}
