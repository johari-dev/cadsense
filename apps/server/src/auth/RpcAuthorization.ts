/**
 * What each session may do over the app's websocket and its HTTP dispatch.
 *
 * The desktop's token has every scope. The browser extension's pages lack
 * `environment:admin` (`AuthEnvironmentAdminScope`), so they get the app inside its projects:
 * - an RPC that reaches the computer outside the projects needs it (`RPC_REQUIRED_SCOPES`);
 * - so does a command that registers a folder as a project, or creates, sets or runs a thread in
 *   Full access, by its own mode or the thread's stored one (`makeCommandAuthorization`), and a
 *   settings change that decides what the server runs or where it sends data
 *   (`requiredScopeForSettingsPatch`);
 * - a file RPC without it must name a registered project's root, which must not hold the
 *   server's base dir (`makeWorkspaceRootAccess`).
 */
import {
  AuthEnvironmentAdminScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ClientOrchestrationCommand,
  EnvironmentAuthorizationError,
  ORCHESTRATION_WS_METHODS,
  type AuthEnvironmentScope,
  type ServerSettingsPatch,
  WS_METHODS,
  WsRpcGroup,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as RpcGroup from "effect/unstable/rpc/RpcGroup";

import * as ServerConfig from "../config.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionThreadRepository } from "../persistence/Services/ProjectionThreads.ts";
import type { AuthenticatedSession } from "./EnvironmentAuth.ts";

type WsRpcMethod = RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"];

/**
 * Keep authorization coverage coupled to the RPC group itself. Adding an RPC to
 * `WsRpcGroup` without choosing a scope is a type error instead of a production
 * runtime failure.
 */
export const RPC_REQUIRED_SCOPES = {
  [ORCHESTRATION_WS_METHODS.dispatchCommand]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_WS_METHODS.getWorkflowScript]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.searchThreads]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.subscribeShell]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.subscribeThread]: AuthOrchestrationReadScope,
  [WS_METHODS.serverProbe]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetConfig]: AuthOrchestrationReadScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverProviderSignIn]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverRunProviderSetup]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverUpsertKeybinding]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverRemoveKeybinding]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverGetSettings]: AuthOrchestrationReadScope,
  [WS_METHODS.serverUpdateSettings]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverGetTraceDiagnostics]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetProcessDiagnostics]: AuthEnvironmentAdminScope,
  [WS_METHODS.serverGetProcessResourceHistory]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetResourceTelemetryHistory]: AuthOrchestrationReadScope,
  [WS_METHODS.serverRetryResourceTelemetry]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverSignalProcess]: AuthEnvironmentAdminScope,
  [WS_METHODS.serverReportClientActivity]: AuthOrchestrationReadScope,
  [WS_METHODS.serverReportHostPowerState]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverGetBackgroundPolicy]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsListEntries]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsReadFile]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsSearchContents]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsSearchEntries]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsWriteFile]: AuthOrchestrationOperateScope,
  [WS_METHODS.shellOpenInFileManager]: AuthEnvironmentAdminScope,
  [WS_METHODS.filesystemBrowse]: AuthEnvironmentAdminScope,
  [WS_METHODS.assetsCreateUrl]: AuthOrchestrationReadScope,
  [WS_METHODS.attachmentsCreateUploadUrl]: AuthOrchestrationOperateScope,
  [WS_METHODS.attachmentsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.providerUploadFeedback]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeConnectionsList]: AuthOrchestrationReadScope,
  [WS_METHODS.onshapeConnectionsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeConnectionsRename]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeConnectionsSetApiLimit]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeConnectionsReplaceCredentials]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeConnectionsRemove]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeProjectsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeProjectsSetConnection]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeProjectsSetAccess]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeSourceCheck]: AuthOrchestrationReadScope,
  [WS_METHODS.onshapeProjectsFindForTab]: AuthOrchestrationReadScope,
  [WS_METHODS.onshapeProjectsOpenForTab]: AuthOrchestrationOperateScope,
  [WS_METHODS.localCadFilesList]: AuthOrchestrationReadScope,
  [WS_METHODS.localCadProjectsCreate]: AuthEnvironmentAdminScope,
  [WS_METHODS.localCadProjectsSetFile]: AuthOrchestrationOperateScope,
  [WS_METHODS.localCadSourceCheck]: AuthOrchestrationReadScope,
  [WS_METHODS.cadUserStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadUserCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadUserSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadRenderConnect]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadCommentsWatch]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadCommentReview]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadReviewLearningsWatch]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadReviewLearningRemove]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadPanelWatch]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadStorageWatch]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadProgressWatch]: AuthOrchestrationReadScope,
  [WS_METHODS.cadStorageRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadThumbnailSave]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadPanelScene]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadPanelSave]: AuthOrchestrationOperateScope,
  [WS_METHODS.cadBriefProposalResolve]: AuthOrchestrationOperateScope,
  [WS_METHODS.featureScriptPreview]: AuthOrchestrationOperateScope,
  [WS_METHODS.subscribeResourceTelemetry]: AuthOrchestrationReadScope,
  [WS_METHODS.previewOpen]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewNavigate]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewResize]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewRefresh]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewClose]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewList]: AuthOrchestrationReadScope,
  [WS_METHODS.previewReportStatus]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewAutomationConnect]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewAutomationRespond]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewAutomationFocusHost]: AuthOrchestrationOperateScope,
  [WS_METHODS.subscribePreviewEvents]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeDiscoveredLocalServers]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeServerConfig]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeServerLifecycle]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeBackgroundPolicy]: AuthOrchestrationReadScope,
} as const satisfies Readonly<Record<WsRpcMethod, AuthEnvironmentScope>>;

export function requiredScopeForRpcMethod(method: string): AuthEnvironmentScope {
  if (!Object.hasOwn(RPC_REQUIRED_SCOPES, method)) {
    throw new Error(`RPC method ${method} has no declared authorization scope.`);
  }
  const requiredScope = RPC_REQUIRED_SCOPES[method as WsRpcMethod];
  if (requiredScope === undefined) {
    throw new Error(`RPC method ${method} has no declared authorization scope.`);
  }
  return requiredScope;
}

/** What the sidebar shows when it asks for a Full access turn. */
export const FULL_ACCESS_REFUSAL =
  "Full access runs only from Cadsense desktop. Pick another mode, or send this from the desktop.";

/**
 * The scope a client command needs, and the words of its refusal when the scope alone does not
 * say. Registering a folder as a project needs admin. So does any command that creates, sets or
 * runs a thread in `full-access`: `thread.create`, `thread.runtime-mode.set`, and
 * `thread.turn.start` with its mode and the thread its bootstrap creates. It reads only the
 * command; `makeCommandAuthorization` adds the thread's stored mode, and is what dispatch calls.
 */
export function requiredScopeForCommand(command: ClientOrchestrationCommand): {
  readonly scope: AuthEnvironmentScope;
  readonly reason?: string;
} {
  const operate = { scope: AuthOrchestrationOperateScope };
  const fullAccess = { scope: AuthEnvironmentAdminScope, reason: FULL_ACCESS_REFUSAL };
  switch (command.type) {
    case "project.create":
      return { scope: AuthEnvironmentAdminScope };
    case "project.meta.update":
      return command.workspaceRoot === undefined ? operate : { scope: AuthEnvironmentAdminScope };
    case "thread.create":
    case "thread.runtime-mode.set":
      return command.runtimeMode === "full-access" ? fullAccess : operate;
    case "thread.turn.start":
      return command.runtimeMode === "full-access" ||
        command.bootstrap?.createThread?.runtimeMode === "full-access"
        ? fullAccess
        : operate;
    default:
      return operate;
  }
}

/**
 * The whole check of a client command, for the websocket and HTTP dispatch alike. It adds to
 * `requiredScopeForCommand` what the command alone does not say: the server runs a turn in the
 * thread's stored mode (the decider writes the thread's `runtimeMode` into the turn), whatever
 * mode the command names. So a command that starts or continues the agent on an existing thread
 * (a turn, or the answer to its approval or question) needs admin when that thread, archived or
 * not, is stored in `full-access`. A failed read refuses.
 *
 * Limitation: the check reads the projection before the engine queues the command, so a mode
 * the desktop sets to Full access in between still lets that one command through.
 */
export const makeCommandAuthorization = Effect.fn("RpcAuthorization.makeCommandAuthorization")(
  function* () {
    const threads = yield* ProjectionThreadRepository;
    const fullAccess = authorizationError(AuthEnvironmentAdminScope, FULL_ACCESS_REFUSAL);

    return (
      command: ClientOrchestrationCommand,
      hasScope: (scope: AuthEnvironmentScope) => boolean,
    ): Effect.Effect<void, EnvironmentAuthorizationError> => {
      const { scope, reason } = requiredScopeForCommand(command);
      if (!hasScope(scope)) return Effect.fail(authorizationError(scope, reason));
      if (hasScope(AuthEnvironmentAdminScope)) return Effect.void;
      switch (command.type) {
        case "thread.turn.start":
        case "thread.approval.respond":
        case "thread.user-input.respond":
          return threads.getById({ threadId: command.threadId }).pipe(
            Effect.mapError(() => fullAccess),
            Effect.flatMap((thread) =>
              Option.isSome(thread) && thread.value.runtimeMode === "full-access"
                ? Effect.fail(fullAccess)
                : Effect.void,
            ),
          );
        default:
          return Effect.void;
      }
    };
  },
);

/**
 * The scope a settings change needs. What picks the programs the server starts and how
 * (provider binaries, homes, launch arguments, whole provider instances with their environment),
 * where traces go, and turning on the agents' browser needs admin.
 */
export function requiredScopeForSettingsPatch(patch: ServerSettingsPatch): AuthEnvironmentScope {
  const { codex, claudeAgent } = patch.providers ?? {};
  const launches = [codex, claudeAgent].some(
    (provider) =>
      provider !== undefined &&
      (provider.binaryPath !== undefined ||
        provider.homePath !== undefined ||
        provider.launchArgs !== undefined),
  );
  return launches ||
    codex?.shadowHomePath !== undefined ||
    patch.providerInstances !== undefined ||
    patch.observability !== undefined ||
    patch.enableAgentBrowserAccess === true
    ? AuthEnvironmentAdminScope
    : AuthOrchestrationOperateScope;
}

/**
 * The refusal of a call that needs `requiredScope`. `reason`, when given, is the whole message,
 * which the app shows as it is.
 */
export const authorizationError = (requiredScope: AuthEnvironmentScope, reason?: string) =>
  new EnvironmentAuthorizationError({
    message: reason ?? `The authenticated token is missing required scope: ${requiredScope}.`,
    requiredScope,
  });

/**
 * The check a file RPC makes of the `cwd` it is given, for `session`. With admin any folder
 * passes, as it always has for the desktop. Without it the folder must be an active project's
 * root, as the project records it, and its real path must neither hold the server's base dir
 * nor sit inside it, unless it is a managed workspace there. Paths inside the root are the file
 * RPCs' own check (`WorkspacePaths`, `WorkspaceFileSystem`).
 */
export const makeWorkspaceRootAccess = Effect.fn("RpcAuthorization.makeWorkspaceRootAccess")(
  function* (session: AuthenticatedSession) {
    const projections = yield* ProjectionSnapshotQuery;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
    /** Whether `child` is `parent` or inside it. */
    const within = (parent: string, child: string) => {
      const relative = path.relative(parent, child);
      return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      );
    };
    const refuse = (cwd: string, why: string) =>
      Effect.fail(
        authorizationError(
          AuthEnvironmentAdminScope,
          `'${cwd}' ${why}. Only Cadsense desktop may reach it.`,
        ),
      );

    return (cwd: string): Effect.Effect<void, EnvironmentAuthorizationError> => {
      if (session.scopes.includes(AuthEnvironmentAdminScope)) return Effect.void;
      return Effect.gen(function* () {
        const project = yield* projections
          .getActiveProjectByWorkspaceRoot(cwd)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(project)) return yield* refuse(cwd, "is no project's folder");
        const root = yield* fileSystem.realPath(cwd).pipe(Effect.option);
        if (Option.isNone(root)) return yield* refuse(cwd, "cannot be read");
        const baseDir = yield* realPath(config.baseDir);
        if (within(root.value, baseDir)) return yield* refuse(cwd, "holds the app's own data");
        if (
          within(baseDir, root.value) &&
          !within(yield* realPath(config.managedWorkspacesDir), root.value)
        )
          return yield* refuse(cwd, "is inside the app's own data");
      });
    };
  },
);
