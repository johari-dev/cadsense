import { type EnvironmentId, WS_METHODS } from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/unstable/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

export function createOnshapeProjectAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { projectId: string } }) =>
      JSON.stringify([environmentId, input.projectId]),
  };
  /**
   * Which project an Onshape tab belongs to, by the tab's address: the server's answer, and the
   * only place a client learns it. Never fresh for long: a project added or removed anywhere
   * can change the answer, so each mount asks again, and a caller that sees the project list
   * change refreshes it.
   */
  const forTab = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:onshape-projects:for-tab",
    tag: WS_METHODS.onshapeProjectsFindForTab,
    staleTimeMs: 0,
  });
  return {
    startCadOperation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:cad-user:start",
      tag: WS_METHODS.cadUserStart,
      scheduler,
      concurrency,
    }),
    cancelCadOperation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:cad-user:cancel",
      tag: WS_METHODS.cadUserCancel,
      scheduler,
      concurrency,
    }),
    setCadEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:cad-user:enabled",
      tag: WS_METHODS.cadUserSetEnabled,
      scheduler,
      concurrency,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:onshape-projects:create",
      tag: WS_METHODS.onshapeProjectsCreate,
      scheduler,
      concurrency,
    }),
    setConnection: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:onshape-projects:set-connection",
      tag: WS_METHODS.onshapeProjectsSetConnection,
      scheduler,
      concurrency,
    }),
    /** How the project's operations reach Onshape: browser then key, browser only, key only. */
    setAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:onshape-projects:set-access",
      tag: WS_METHODS.onshapeProjectsSetAccess,
      scheduler,
      concurrency,
    }),
    /** What the sidebar does before a message when the document changed: ask, or always sync. */
    setSyncBeforeSend: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:onshape-projects:set-sync-before-send",
      tag: WS_METHODS.onshapeProjectsSetSyncBeforeSend,
      scheduler,
      concurrency,
    }),
    /**
     * Whether the document changed since a root's snapshot, read through a browser only. Not
     * queued behind the project's other commands: a message waits on it.
     */
    checkSource: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:onshape-projects:check-source",
      tag: WS_METHODS.onshapeSourceCheck,
      scheduler,
    }),
    forTab,
    /**
     * Opens the tab's project, which the server makes when the tab has none. The server gives
     * every caller of one tab the same project, so calls need no order here. Then `forTab`
     * answers for that address again.
     */
    openForTab: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:onshape-projects:open-for-tab",
      tag: WS_METHODS.onshapeProjectsOpenForTab,
      onSuccess: (
        target: { readonly environmentId: EnvironmentId; readonly input: { readonly url: string } },
        registry: AtomRegistry.AtomRegistry,
      ) =>
        Effect.sync(() => {
          registry.refresh(
            forTab({ environmentId: target.environmentId, input: { url: target.input.url } }),
          );
        }),
    }),
  };
}
