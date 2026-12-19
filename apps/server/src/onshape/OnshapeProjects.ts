import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  CommandId,
  type ModelSelection,
  OnshapeConnectionNotFoundError,
  type OnshapeProjectCreateBaseInput,
  type OnshapeProjectError,
  OnshapeProjectConflictError,
  OnshapeProjectHostMismatchError,
  type OnshapeProjectMutationResult,
  OnshapeProjectNotFoundError,
  type OnshapeProjectOperation,
  OnshapeProjectOperationError,
  type OnshapeProjectSetAccessInput,
  type OnshapeProjectSetConnectionInput,
  type OnshapeProjectSetSyncBeforeSendInput,
  type OnshapeSourceCheckInput,
  type OnshapeSourceCheckResult,
  isBrowserSessionConnectionId,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  onshapeAccessModeUsesBrowser,
  OnshapeTabNotDocumentError,
  type OnshapeTabProjectFindInput,
  type OnshapeTabProjectFindResult,
  type OnshapeTabProjectOpenInput,
  ProjectId,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { OnshapeWorkspaceReactor } from "../orchestration/Services/OnshapeWorkspaceReactor.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ManagedWorkspaceAllocator } from "../workspace/ManagedWorkspaceAllocator.ts";
import { OnshapeConnections, type OnshapeConnectionsShape } from "./OnshapeConnections.ts";
import { checkOnshapeSource } from "./OnshapeSourceCheck.ts";
import * as OnshapeSourceUrl from "./OnshapeSourceUrl.ts";

export interface OnshapeProjectCreateInput extends OnshapeProjectCreateBaseInput {
  readonly defaultModelSelection?: ModelSelection | null;
}

export interface OnshapeTabProjectOpenOptions extends OnshapeTabProjectOpenInput {
  readonly defaultModelSelection?: ModelSelection | null;
}

/**
 * The server's Onshape projects. It is the one owner of "which project is this Onshape tab":
 * `findForTab` and `openForTab` take the address of the page that shows the tab and read its
 * source with the identity that refuses a duplicate (`onshapeProjectSourceIdentity`: host,
 * document, workspace, version or microversion, tab, and configuration). No client compares ids.
 */
export interface OnshapeProjectsShape {
  readonly create: (
    input: OnshapeProjectCreateInput,
  ) => Effect.Effect<OnshapeProjectMutationResult, OnshapeProjectError>;
  readonly setConnection: (
    input: OnshapeProjectSetConnectionInput,
  ) => Effect.Effect<OnshapeProjectMutationResult, OnshapeProjectError>;
  /**
   * Sets how the project's operations reach Onshape (`OnshapeProjectAccess`). It fails with
   * `OnshapeConnectionNotFoundError` when a key mode names a connection that is not a saved
   * API-key connection, and with `OnshapeProjectHostMismatchError` when that connection is for
   * another Onshape host, or the mode uses the browser and the project is on a host other than
   * `https://cad.onshape.com`. Contacts no one.
   */
  readonly setAccess: (
    input: OnshapeProjectSetAccessInput,
  ) => Effect.Effect<OnshapeProjectMutationResult, OnshapeProjectError>;
  /**
   * The project that reviews the tab's source, whichever connection it was made on, or null.
   * It never makes one and writes nothing, so a client may ask for every tab it comes to. An
   * address that names no one Onshape source fails with `OnshapeTabNotDocumentError`.
   */
  readonly findForTab: (
    input: OnshapeTabProjectFindInput,
  ) => Effect.Effect<OnshapeTabProjectFindResult, OnshapeProjectError>;
  /**
   * The tab's project, made when the tab has none: named `title`, on the built-in browser
   * session connection, with its managed folder ready. Asking again answers with the same
   * project and changes nothing about it. So do callers that ask at once: one makes the
   * project and the others get it, with no error. A project another caller is still making may
   * not have its folder yet.
   *
   * Fails like `findForTab`, with `OnshapeConnectionNotFoundError` while no browser has given
   * the server a relay, and with `OnshapeProjectHostMismatchError` for a tab on an Onshape host
   * the browser session does not read.
   */
  readonly openForTab: (
    input: OnshapeTabProjectOpenOptions,
  ) => Effect.Effect<OnshapeProjectMutationResult, OnshapeProjectError>;
  /**
   * Sets what the sidebar does before a message when the document changed
   * (`OnshapeProjectSource.syncBeforeSend`). Fails with `OnshapeProjectNotFoundError` for a
   * project that is gone or is no Onshape project. Contacts no one.
   */
  readonly setSyncBeforeSend: (
    input: OnshapeProjectSetSyncBeforeSendInput,
  ) => Effect.Effect<OnshapeProjectMutationResult, OnshapeProjectError>;
  /**
   * Whether the project's document changed since `root`'s current snapshot, through a browser
   * only (`checkOnshapeSource`). Never fails: what it cannot tell is "unknown".
   */
  readonly checkSource: (input: OnshapeSourceCheckInput) => Effect.Effect<OnshapeSourceCheckResult>;
}

export class OnshapeProjects extends Context.Service<OnshapeProjects, OnshapeProjectsShape>()(
  "@cadsense/server/onshape/OnshapeProjects",
) {}

const operationError = (operation: OnshapeProjectOperation) =>
  new OnshapeProjectOperationError({ operation });

const findConnection = Effect.fn("OnshapeProjects.findConnection")(function* (
  connections: OnshapeConnectionsShape,
  connectionId: OnshapeProjectCreateBaseInput["connectionId"],
  operation: OnshapeProjectOperation,
) {
  const result = yield* connections.list().pipe(Effect.mapError(() => operationError(operation)));
  const connection = result.connections.find((entry) => entry.connectionId === connectionId);
  if (connection === undefined) {
    return yield* new OnshapeConnectionNotFoundError({ connectionId });
  }
  return connection;
});

export const make = Effect.gen(function* () {
  const connections = yield* OnshapeConnections;
  const workspaces = yield* ManagedWorkspaceAllocator;
  const orchestration = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const workspaceReactor = yield* OnshapeWorkspaceReactor;
  const crypto = yield* Crypto.Crypto;

  const nextCommandId = (tag: string, operation: OnshapeProjectOperation) =>
    crypto.randomUUIDv4.pipe(
      Effect.map((id) => CommandId.make(`server:${tag}:${id}`)),
      Effect.mapError(() => operationError(operation)),
    );

  const create: OnshapeProjectsShape["create"] = Effect.fn("OnshapeProjects.create")(
    function* (input) {
      const connection = yield* findConnection(connections, input.connectionId, "create");
      const onshapeSource = yield* OnshapeSourceUrl.parse({ url: input.url, connection });
      const workspaceRoot = yield* workspaces.resolve(input.projectId);
      const result = yield* orchestration
        .dispatch({
          type: "project.onshape.create",
          commandId: yield* nextCommandId("onshape-project-create", "create"),
          projectId: input.projectId,
          title: input.title,
          workspaceRoot,
          defaultModelSelection: input.defaultModelSelection ?? null,
          onshapeSource,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "OrchestrationCommandInvariantError" &&
            error.detail.includes("Onshape source")
              ? new OnshapeProjectConflictError()
              : operationError("create"),
          ),
        );
      yield* workspaceReactor
        .drainThrough(result.sequence)
        .pipe(Effect.mapError(() => operationError("create")));
      return { projectId: input.projectId };
    },
  );

  const setConnection: OnshapeProjectsShape["setConnection"] = Effect.fn(
    "OnshapeProjects.setConnection",
  )(function* (input) {
    const project = yield* snapshots
      .getProjectShellById(input.projectId)
      .pipe(Effect.mapError(() => operationError("set-connection")));
    if (Option.isNone(project) || project.value.onshapeSource === undefined) {
      return yield* new OnshapeProjectNotFoundError({ projectId: input.projectId });
    }
    const connection = yield* findConnection(connections, input.connectionId, "set-connection");
    if (connection.host !== project.value.onshapeSource.host) {
      return yield* new OnshapeProjectHostMismatchError();
    }
    yield* Effect.uninterruptible(
      orchestration.dispatch({
        type: "project.onshape.connection.set",
        commandId: yield* nextCommandId("onshape-project-set-connection", "set-connection"),
        projectId: input.projectId,
        connectionId: input.connectionId,
      }),
    ).pipe(Effect.mapError(() => operationError("set-connection")));
    return { projectId: input.projectId };
  });

  const setAccess: OnshapeProjectsShape["setAccess"] = Effect.fn("OnshapeProjects.setAccess")(
    function* (input) {
      const project = yield* snapshots
        .getProjectShellById(input.projectId)
        .pipe(Effect.mapError(() => operationError("set-access")));
      if (Option.isNone(project) || project.value.onshapeSource === undefined) {
        return yield* new OnshapeProjectNotFoundError({ projectId: input.projectId });
      }
      const host = project.value.onshapeSource.host;
      const { access } = input;
      // A browser serves `https://cad.onshape.com` only (`allowedOnshapeCall`): elsewhere a
      // browser mode would pass over a browser that can never serve, on every operation.
      if (onshapeAccessModeUsesBrowser(access.mode) && host !== ONSHAPE_PUBLIC_STACK_ORIGIN)
        return yield* new OnshapeProjectHostMismatchError();
      if ("connectionId" in access) {
        // The built-in browser session connection is no API key.
        if (isBrowserSessionConnectionId(access.connectionId))
          return yield* new OnshapeConnectionNotFoundError({ connectionId: access.connectionId });
        const connection = yield* findConnection(connections, access.connectionId, "set-access");
        if (connection.host !== host) return yield* new OnshapeProjectHostMismatchError();
      }
      yield* Effect.uninterruptible(
        orchestration.dispatch({
          type: "project.onshape.access.set",
          commandId: yield* nextCommandId("onshape-project-set-access", "set-access"),
          projectId: input.projectId,
          access,
        }),
      ).pipe(Effect.mapError(() => operationError("set-access")));
      return { projectId: input.projectId };
    },
  );

  const findForTab: OnshapeProjectsShape["findForTab"] = Effect.fn("OnshapeProjects.findForTab")(
    function* (input) {
      const source = yield* OnshapeSourceUrl.identify(input.url).pipe(
        Effect.mapError(() => new OnshapeTabNotDocumentError()),
      );
      const found = yield* snapshots
        .getActiveProjectIdByOnshapeSource(source)
        .pipe(Effect.mapError(() => operationError("find")));
      return { projectId: Option.getOrNull(found) };
    },
  );

  const openForTab: OnshapeProjectsShape["openForTab"] = Effect.fn("OnshapeProjects.openForTab")(
    function* (input) {
      const found = yield* findForTab(input);
      if (found.projectId !== null) return { projectId: found.projectId };
      const projectId = yield* crypto.randomUUIDv4.pipe(
        Effect.map((id) => ProjectId.make(id)),
        Effect.mapError(() => operationError("create")),
      );
      return yield* create({
        projectId,
        title: input.title,
        url: input.url,
        connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
        defaultModelSelection: input.defaultModelSelection ?? null,
      }).pipe(
        // Another caller added the tab's source after the lookup above. The engine takes one
        // command at a time and refused this one, so that caller's project is the answer.
        Effect.catchTag("OnshapeProjectConflictError", (conflict) =>
          findForTab(input).pipe(
            Effect.flatMap((winner) =>
              winner.projectId === null
                ? Effect.fail(conflict)
                : Effect.succeed({ projectId: winner.projectId }),
            ),
          ),
        ),
      );
    },
  );

  const setSyncBeforeSend: OnshapeProjectsShape["setSyncBeforeSend"] = Effect.fn(
    "OnshapeProjects.setSyncBeforeSend",
  )(function* (input) {
    const project = yield* snapshots
      .getProjectShellById(input.projectId)
      .pipe(Effect.mapError(() => operationError("set-sync-before-send")));
    if (Option.isNone(project) || project.value.onshapeSource === undefined) {
      return yield* new OnshapeProjectNotFoundError({ projectId: input.projectId });
    }
    yield* Effect.uninterruptible(
      orchestration.dispatch({
        type: "project.onshape.sync-before-send.set",
        commandId: yield* nextCommandId(
          "onshape-project-set-sync-before-send",
          "set-sync-before-send",
        ),
        projectId: input.projectId,
        syncBeforeSend: input.syncBeforeSend,
      }),
    ).pipe(Effect.mapError(() => operationError("set-sync-before-send")));
    return { projectId: input.projectId };
  });

  const checkSource: OnshapeProjectsShape["checkSource"] = Effect.fn("OnshapeProjects.checkSource")(
    function* (input) {
      const project = yield* snapshots
        .getProjectShellById(input.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const source = Option.isSome(project) ? project.value.onshapeSource : undefined;
      if (Option.isNone(project) || source === undefined)
        return { status: "unknown", reason: "no-snapshot" } as const;
      // The root the sync of `input.root` would write: one element in one configuration.
      const current =
        project.value.cad?.roots.find(
          (entry) =>
            entry.elementId === input.root.elementId &&
            entry.configuration === input.root.configuration,
        )?.current?.microversionId ?? null;
      return yield* checkOnshapeSource({ source, root: input.root, current }).pipe(
        Effect.provideService(OnshapeConnections, connections),
      );
    },
  );

  return OnshapeProjects.of({
    create,
    setConnection,
    setAccess,
    setSyncBeforeSend,
    checkSource,
    findForTab,
    openForTab,
  });
});

export const layer = Layer.effect(OnshapeProjects, make);
