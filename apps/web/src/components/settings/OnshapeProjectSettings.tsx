import { settingsLocation } from "./settingsLocation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@cadsense/client-runtime/state/runtime";
import {
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  OnshapeAccessMode,
  type OnshapeProjectAccess,
  type OnshapeProjectSource,
  isBrowserSessionConnectionId,
  isOnshapeProjectError,
  onshapeAccessModeUsesBrowser,
  onshapeProjectAccess,
  onshapeSyncBeforeSend,
  type OnshapeSyncBeforeSend,
} from "@cadsense/contracts";
import { PlusIcon } from "@cadsense/ui/icons";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useRef, useState } from "react";

import { onshapeProjectUrl } from "../../lib/onshapeProjects";
import { onshapeProjectEnvironment } from "../../state/onshapeProjects";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Project } from "../../types";
import { Button } from "@cadsense/ui/button";
import { cn } from "@cadsense/ui/cn";
import { Radio, RadioGroup } from "@cadsense/ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@cadsense/ui/select";
import { Switch } from "@cadsense/ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useOnshapeConnectionsController } from "./useOnshapeConnectionsController";

const isAccessMode = Schema.is(OnshapeAccessMode);

/** The three ways a project's syncs reach Onshape, in the order the settings list them. */
const MODES = [
  {
    mode: "browser-then-key",
    label: "Browser first, then an API key",
    hint: "Uses your Onshape tab when one is open, and the key when none is.",
  },
  {
    mode: "browser-only",
    label: "Browser only",
    hint: "Never uses an API key. Syncs need this document open in Onshape.",
  },
  {
    mode: "key-only",
    label: "API key only",
    hint: "Works with no tab open. Every call counts.",
  },
] as const satisfies ReadonlyArray<{
  readonly mode: OnshapeAccessMode;
  readonly label: string;
  readonly hint: string;
}>;

/** One string per access, to tell a choice from the saved one. */
const accessKey = (access: OnshapeProjectAccess) =>
  access.mode === "browser-only" ? access.mode : `${access.mode}:${access.connectionId}`;

/**
 * A project's Onshape settings: its fixed source, and how its syncs reach Onshape. Picking a mode,
 * or another key for the selected one, saves it at once with `onshape.projects.setAccess`. A mode
 * that uses a key is offered only with an API key saved for the project's host, and a mode that
 * uses the browser only on `https://cad.onshape.com`, as the server refuses the rest. Elsewhere
 * the saved mode reads as API key only (`onshapeProjectAccess`).
 *
 * A project the sidebar made has the built-in browser connection and no mode the user chose
 * (`accessMode` absent), so it reads as Browser only (`onshapeProjectAccess`) and says so. The
 * server keeps no other mark of where a project was made: a project the desktop added on the
 * built-in connection reads the same.
 *
 * "Sync before each message" is the sidebar's choice when the document changed before a message
 * (`onshapeSyncBeforeSend`): off asks, on syncs without asking. The sidebar's "Always" turns it
 * on. It saves at once with `onshape.projects.setSyncBeforeSend`, even while CAD runs, and is off
 * and fixed for a key-only project, which the sidebar never checks.
 */
export function OnshapeProjectSettings({
  project,
  source,
  busy = false,
}: {
  project: Project;
  source: OnshapeProjectSource;
  busy?: boolean;
}) {
  const catalog = useOnshapeConnectionsController(project.environmentId);
  const setSyncBeforeSend = useAtomCommand(onshapeProjectEnvironment.setSyncBeforeSend, {
    reportFailure: false,
  });
  const setAccess = useAtomCommand(onshapeProjectEnvironment.setAccess, {
    reportFailure: false,
  });
  const saved = onshapeProjectAccess(source);
  // The choice being saved, or saved and not yet in `source`, with the saved access it replaces.
  const [choice, setChoice] = useState<{
    readonly access: OnshapeProjectAccess;
    readonly from: string;
  } | null>(null);
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = choice !== null && choice.from === accessKey(saved) ? choice.access : saved;

  const unavailable = !catalog.hasListData || catalog.listError !== null;
  const keys = catalog.connections.filter(
    (connection) =>
      connection.host === source.host && !isBrowserSessionConnectionId(connection.connectionId),
  );
  const keysKnown = !unavailable;
  const noKeys = keysKnown && keys.length === 0;
  const browserReadable = source.host === ONSHAPE_PUBLIC_STACK_ORIGIN;
  const locked = busy || pending || catalog.pendingKey !== null;
  // The key a key mode starts with: the one the project names, else the host's first.
  const startingKey =
    (shown.mode === "browser-only"
      ? undefined
      : keys.find((connection) => connection.connectionId === shown.connectionId)) ?? keys[0];
  const sidebarMade =
    source.accessMode === undefined && isBrowserSessionConnectionId(source.connectionId);
  const keyMissing =
    keysKnown &&
    saved.mode !== "browser-only" &&
    !keys.some((connection) => connection.connectionId === saved.connectionId);

  /** Why a mode cannot be chosen now, shown beside it, or null when it can. */
  const blocked = (mode: OnshapeAccessMode): { readonly reason: string | null } | null => {
    if (onshapeAccessModeUsesBrowser(mode) && !browserReadable)
      return { reason: "Only on cad.onshape.com" };
    if (mode === "browser-only") return null;
    if (!keysKnown) return { reason: null };
    return noKeys ? { reason: "Needs an API key" } : null;
  };

  const save = async (access: OnshapeProjectAccess) => {
    if (locked || pendingRef.current || accessKey(access) === accessKey(saved)) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    setChoice({ access, from: accessKey(saved) });
    try {
      const result = await setAccess({
        environmentId: project.environmentId,
        input: { projectId: project.id, access },
      });
      if (result._tag === "Failure") {
        setChoice(null);
        if (!isAtomCommandInterrupted(result)) {
          const cause = squashAtomCommandFailure(result);
          setError(
            isOnshapeProjectError(cause)
              ? cause.message
              : "Could not change how this project reaches Onshape. Try again.",
          );
        }
      }
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  // "Sync before each message": the sidebar's choice before it sends. The sidebar checks through
  // the browser only, so a key-only project never asks and the switch does nothing there.
  const savedSyncBeforeSend = onshapeSyncBeforeSend(source);
  const [syncChoice, setSyncChoice] = useState<{
    readonly value: OnshapeSyncBeforeSend;
    readonly from: OnshapeSyncBeforeSend;
  } | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const syncPendingRef = useRef(false);
  const shownSyncBeforeSend =
    syncChoice !== null && syncChoice.from === savedSyncBeforeSend
      ? syncChoice.value
      : savedSyncBeforeSend;
  const checksInSidebar = onshapeAccessModeUsesBrowser(saved.mode);
  const saveSyncBeforeSend = async (value: OnshapeSyncBeforeSend) => {
    if (syncPendingRef.current || value === savedSyncBeforeSend) return;
    syncPendingRef.current = true;
    setSyncError(null);
    setSyncChoice({ value, from: savedSyncBeforeSend });
    try {
      const result = await setSyncBeforeSend({
        environmentId: project.environmentId,
        input: { projectId: project.id, syncBeforeSend: value },
      });
      if (result._tag === "Failure") {
        setSyncChoice(null);
        if (!isAtomCommandInterrupted(result)) {
          const cause = squashAtomCommandFailure(result);
          setSyncError(
            isOnshapeProjectError(cause) ? cause.message : "Could not save this choice. Try again.",
          );
        }
      }
    } finally {
      syncPendingRef.current = false;
    }
  };

  const chooseMode = (value: unknown) => {
    if (!isAccessMode(value) || blocked(value) !== null) return;
    if (value === "browser-only") return void save({ mode: value });
    if (startingKey) void save({ mode: value, connectionId: startingKey.connectionId });
  };

  return (
    <SettingsSection title="Onshape project">
      <SettingsRow
        title="CAD source"
        description="This project's source is fixed. Add another Onshape project to use a different source."
        control={
          <span className="max-w-full break-all text-xs text-muted-foreground sm:max-w-96">
            {onshapeProjectUrl(source)}
          </span>
        }
      />
      <SettingsRow
        title="How syncs reach Onshape"
        description="Your browser tab is not counted by Onshape. An API key works without a tab open, and every call counts toward its yearly limit."
      >
        <RadioGroup
          aria-label="How syncs reach Onshape"
          value={shown.mode}
          disabled={locked}
          onValueChange={chooseMode}
          className="mt-2.5 mb-2 gap-0 overflow-hidden rounded-xl border border-border"
        >
          {MODES.map(({ mode, label, hint }) => {
            const block = blocked(mode);
            const selected = shown.mode === mode;
            return (
              <div
                key={mode}
                data-access-mode={mode}
                className={cn(
                  "flex items-start gap-3 px-3 py-2.5 [&+&]:border-t [&+&]:border-border",
                  selected && "bg-accent/55",
                )}
              >
                <label
                  className={cn(
                    "flex min-w-0 flex-1 items-start gap-3",
                    block === null && !locked ? "cursor-pointer" : "opacity-50",
                  )}
                >
                  <Radio value={mode} disabled={block !== null} className="mt-0.5" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">{label}</span>
                    <span className="block text-[13px] leading-[1.45] text-muted-foreground">
                      {hint}
                    </span>
                  </span>
                </label>
                {block?.reason ? (
                  <span className="shrink-0 self-center text-xs text-muted-foreground">
                    {block.reason}
                  </span>
                ) : selected && shown.mode !== "browser-only" && keys.length > 0 ? (
                  <Select
                    value={shown.connectionId}
                    disabled={locked}
                    onValueChange={(value) => {
                      const picked = keys.find((connection) => connection.connectionId === value);
                      if (picked)
                        void save({ mode: shown.mode, connectionId: picked.connectionId });
                    }}
                  >
                    <SelectTrigger
                      aria-label="API key"
                      className="w-auto min-w-[150px] shrink-0 self-center"
                    >
                      <SelectValue placeholder="Choose a key">
                        {
                          keys.find((connection) => connection.connectionId === shown.connectionId)
                            ?.name
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {keys.map((connection) => (
                        <SelectItem key={connection.connectionId} value={connection.connectionId}>
                          {connection.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : null}
              </div>
            );
          })}
        </RadioGroup>
        {noKeys ? (
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <Button
              size="sm"
              variant="outline"
              render={<Link {...settingsLocation("integrations", project.environmentId)} />}
            >
              <PlusIcon aria-hidden />
              Add an API key
            </Button>
            <span className="text-xs text-muted-foreground">
              Opens Integrations. Keys are saved per Onshape host.
            </span>
          </div>
        ) : null}
        {sidebarMade ? (
          <p className="mb-2 pt-0.5 text-xs text-muted-foreground">
            Added from the Onshape sidebar, so it starts as Browser only.
          </p>
        ) : null}
      </SettingsRow>
      <SettingsRow
        title="Sync before each message"
        description="In the Onshape sidebar, Cadsense checks Onshape for changes when you send. On: it syncs them without asking. Off: it asks first. The desktop app does not check."
        control={
          <Switch
            aria-label="Sync before each message"
            checked={checksInSidebar && shownSyncBeforeSend === "always"}
            disabled={!checksInSidebar}
            onCheckedChange={(checked) => void saveSyncBeforeSend(checked ? "always" : "ask")}
          />
        }
      >
        {!checksInSidebar ? (
          <p className="mb-2 text-xs text-muted-foreground">
            The sidebar checks through the browser, so a key-only project never asks.
          </p>
        ) : syncError ? (
          <p role="alert" className="mb-2 text-xs text-destructive">
            {syncError}
          </p>
        ) : undefined}
      </SettingsRow>
      <div className="space-y-2 px-4 pb-1 text-sm">
        {unavailable ? (
          <p role="status" className="text-muted-foreground">
            {catalog.listError
              ? "Saved API keys could not be loaded. Refresh to try again."
              : "Loading saved API keys…"}
          </p>
        ) : keyMissing ? (
          <p role="status" className="text-muted-foreground">
            This project's API key is no longer saved for its Onshape host. Existing CAD stays
            available offline. Choose a key or another mode before the next sync.
          </p>
        ) : null}
        {source.managedWorkspaceReady === false ? (
          <p role="status" className="text-muted-foreground">
            The project workspace is still being prepared.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          {catalog.listError ? (
            <Button variant="ghost" size="sm" onClick={() => catalog.refresh()}>
              Refresh
            </Button>
          ) : null}
          <Link
            {...settingsLocation("integrations", project.environmentId)}
            className="text-sm underline underline-offset-4"
          >
            Manage connections
          </Link>
        </div>
      </div>
    </SettingsSection>
  );
}
