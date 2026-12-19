import { ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  CadComment,
  CadCommentsCatalog,
  CadCommentError,
  CadCommentReviewInput,
  CadReviewLearning,
  CadReviewLearningRemoveInput,
} from "./cadComments.ts";
import { CadBriefProposalResolveInput, CadBriefProposalResolveResult } from "./cadBriefProposal.ts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/unstable/rpc/Rpc";
import * as RpcGroup from "effect/unstable/rpc/RpcGroup";
import {
  CadUserStartInput,
  CadUserStartResult,
  CadUserOperationInput,
  CadUserEnabledInput,
  CadUserOperationError,
  OnshapeSourceCheckInput,
  OnshapeSourceCheckResult,
} from "./cadUser.ts";
import { CadRenderError, CadRenderEvent } from "./cadRender.ts";
import { CadStorageEntry, CadStorageInput, CadThumbnailSaveInput } from "./cadStorage.ts";
import { CadOperationProgress } from "./cadLifecycle.ts";
import { CadViewError, CadViewState } from "./cadView.ts";
import {
  CadPanelInput,
  CadPanelState,
  CadPanelSaveInput,
  CadPanelSceneInput,
  CadPanelSceneTicket,
} from "./cadPanel.ts";

import { FeatureScriptPanelPreview, FeatureScriptPanelPreviewInput } from "./featurescript.ts";
import { FileManagerError, OpenInFileManagerInput } from "./fileManager.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  BackgroundPolicySnapshot,
  ClientActivityReportInput,
  HostPowerSnapshot,
} from "./background.ts";
import {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemBrowseError,
} from "./filesystem.ts";
import {
  AssetAccessError,
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
  AttachmentUploadSigningKeyError,
} from "./assets.ts";
import { KeybindingsConfigError } from "./keybindings.ts";
import {
  ClientOrchestrationCommand,
  ModelSelection,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  OrchestrationGetSnapshotError,
  OrchestrationSearchThreadsError,
  OrchestrationSearchThreadsInput,
  OrchestrationRpcSchemas,
  OrchestrationGetWorkflowScriptError,
} from "./orchestration.ts";
import {
  OnshapeConnectionCreateInput,
  OnshapeConnectionError,
  OnshapeConnectionListResult,
  OnshapeConnectionRemoveInput,
  OnshapeConnectionRemoveResult,
  OnshapeConnectionRenameInput,
  OnshapeConnectionSetApiLimitInput,
  OnshapeConnectionReplaceCredentialsInput,
  OnshapeConnectionSummary,
  OnshapeProjectCreateBaseInput,
  OnshapeProjectError,
  OnshapeProjectMutationResult,
  OnshapeProjectSetAccessInput,
  OnshapeProjectSetConnectionInput,
  OnshapeProjectSetSyncBeforeSendInput,
  OnshapeTabProjectFindInput,
  OnshapeTabProjectFindResult,
  OnshapeTabProjectOpenInput,
} from "./onshape.ts";
import {
  LocalCadError,
  LocalCadFilesListInput,
  LocalCadFilesListResult,
  LocalCadProjectCreateInput,
  LocalCadProjectCreateResult,
  LocalCadProjectSetFileInput,
  LocalCadSourceCheckInput,
  LocalCadSourceCheckResult,
} from "./localCad.ts";
import {
  ProviderUploadFeedbackError,
  ProviderUploadFeedbackInput,
  ProviderUploadFeedbackResult,
} from "./provider.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  ProjectListEntriesError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectSearchContentsError,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";
import {
  DiscoveredLocalServerList,
  ConfiguredLocalServerUrls,
  PreviewCloseInput,
  PreviewError,
  PreviewEvent,
  PreviewListInput,
  PreviewListResult,
  PreviewNavigateInput,
  PreviewOpenInput,
  PreviewRefreshInput,
  PreviewReportStatusInput,
  PreviewResizeInput,
  PreviewSessionSnapshot,
} from "./preview.ts";
import {
  PreviewAutomationError,
  PreviewAutomationHost,
  PreviewAutomationHostFocus,
  PreviewAutomationResponse,
  PreviewAutomationStreamEvent,
} from "./previewAutomation.ts";
import {
  ServerConfigStreamEvent,
  ServerConfig,
  ServerProviderSetupError,
  ServerProviderSetupInput,
  ProviderSignInRequest,
  ProviderSignInPrompt,
  ServerLifecycleStreamEvent,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerProviderUpdatedPayload,
  ServerTraceDiagnosticsResult,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
} from "./server.ts";
import {
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
  ResourceTelemetryRetryResult,
  ResourceTelemetrySnapshot,
} from "./resourceTelemetry.ts";
import { ServerSettings, ServerSettingsError, ServerSettingsPatch } from "./settings.ts";

export const WS_METHODS = {
  // Project registry methods
  projectsList: "projects.list",
  projectsAdd: "projects.add",
  projectsRemove: "projects.remove",
  projectsListEntries: "projects.listEntries",
  projectsReadFile: "projects.readFile",
  projectsSearchContents: "projects.searchContents",
  projectsSearchEntries: "projects.searchEntries",
  projectsWriteFile: "projects.writeFile",

  // Shell methods
  shellOpenInFileManager: "shell.openInFileManager",

  // Filesystem methods
  filesystemBrowse: "filesystem.browse",
  assetsCreateUrl: "assets.createUrl",
  attachmentsCreateUploadUrl: "attachments.createUploadUrl",
  attachmentsDelete: "attachments.delete",

  // Provider methods
  providerUploadFeedback: "provider.uploadFeedback",

  // Onshape connection methods
  onshapeConnectionsList: "onshape.connections.list",
  onshapeConnectionsCreate: "onshape.connections.create",
  onshapeConnectionsRename: "onshape.connections.rename",
  onshapeConnectionsSetApiLimit: "onshape.connections.setApiLimit",
  onshapeConnectionsReplaceCredentials: "onshape.connections.replaceCredentials",
  onshapeConnectionsRemove: "onshape.connections.remove",
  onshapeProjectsCreate: "onshape.projects.create",
  onshapeProjectsSetConnection: "onshape.projects.setConnection",
  onshapeProjectsSetAccess: "onshape.projects.setAccess",
  onshapeProjectsSetSyncBeforeSend: "onshape.projects.setSyncBeforeSend",
  onshapeSourceCheck: "onshape.source.check",
  onshapeProjectsFindForTab: "onshape.projects.findForTab",
  onshapeProjectsOpenForTab: "onshape.projects.openForTab",
  localCadFilesList: "localCad.files.list",
  localCadProjectsCreate: "localCad.projects.create",
  localCadProjectsSetFile: "localCad.projects.setFile",
  localCadSourceCheck: "localCad.source.check",
  cadUserStart: "cad.user.start",
  cadUserCancel: "cad.user.cancel",
  cadUserSetEnabled: "cad.user.setEnabled",
  cadRenderConnect: "cad.render.connect",
  cadPanelWatch: "cad.panel.watch",
  cadCommentsWatch: "cad.comments.watch",
  cadCommentReview: "cad.comment.review",
  cadReviewLearningsWatch: "cad.reviewLearnings.watch",
  cadReviewLearningRemove: "cad.reviewLearning.remove",
  cadPanelSave: "cad.panel.save",
  cadBriefProposalResolve: "cad.briefProposal.resolve",
  cadPanelScene: "cad.panel.scene",
  cadStorageWatch: "cad.storage.watch",
  cadProgressWatch: "cad.progress.watch",
  cadStorageRun: "cad.storage.run",
  cadThumbnailSave: "cad.thumbnail.save",
  featureScriptPreview: "featurescript.preview",

  // Preview methods
  previewOpen: "preview.open",
  previewNavigate: "preview.navigate",
  previewResize: "preview.resize",
  previewRefresh: "preview.refresh",
  previewClose: "preview.close",
  previewList: "preview.list",
  previewReportStatus: "preview.reportStatus",
  previewAutomationConnect: "previewAutomation.connect",
  previewAutomationRespond: "previewAutomation.respond",
  previewAutomationFocusHost: "previewAutomation.focusHost",

  // Server meta
  serverProbe: "server.probe",
  serverGetConfig: "server.getConfig",
  serverRefreshProviders: "server.refreshProviders",
  serverProviderSignIn: "server.providerSignIn",
  serverRunProviderSetup: "server.runProviderSetup",
  serverUpsertKeybinding: "server.upsertKeybinding",
  serverRemoveKeybinding: "server.removeKeybinding",
  serverGetSettings: "server.getSettings",
  serverUpdateSettings: "server.updateSettings",
  serverGetTraceDiagnostics: "server.getTraceDiagnostics",
  serverGetProcessDiagnostics: "server.getProcessDiagnostics",
  serverGetProcessResourceHistory: "server.getProcessResourceHistory",
  serverGetResourceTelemetryHistory: "server.getResourceTelemetryHistory",
  serverRetryResourceTelemetry: "server.retryResourceTelemetry",
  serverSignalProcess: "server.signalProcess",
  serverReportClientActivity: "server.reportClientActivity",
  serverReportHostPowerState: "server.reportHostPowerState",
  serverGetBackgroundPolicy: "server.getBackgroundPolicy",

  // Streaming subscriptions
  subscribePreviewEvents: "subscribePreviewEvents",
  subscribeDiscoveredLocalServers: "subscribeDiscoveredLocalServers",
  subscribeServerConfig: "subscribeServerConfig",
  subscribeServerLifecycle: "subscribeServerLifecycle",
  subscribeBackgroundPolicy: "subscribeBackgroundPolicy",
  subscribeResourceTelemetry: "subscribeResourceTelemetry",
} as const;

export const WsServerUpsertKeybindingRpc = Rpc.make(WS_METHODS.serverUpsertKeybinding, {
  payload: ServerUpsertKeybindingInput,
  success: ServerUpsertKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

export const WsServerRemoveKeybindingRpc = Rpc.make(WS_METHODS.serverRemoveKeybinding, {
  payload: ServerRemoveKeybindingInput,
  success: ServerRemoveKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

export const WsServerProbeRpc = Rpc.make(WS_METHODS.serverProbe, {
  payload: Schema.Struct({}),
  success: Schema.Struct({}),
  error: EnvironmentAuthorizationError,
});

export const WsServerGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {
  payload: Schema.Struct({}),
  success: ServerConfig,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsServerRefreshProvidersRpc = Rpc.make(WS_METHODS.serverRefreshProviders, {
  payload: Schema.Struct({
    /**
     * When supplied, only refresh this specific provider instance. When
     * omitted, refresh all configured instances — the legacy `refresh()`
     * behaviour retained for transports that still dispatch untargeted
     * refreshes.
     */
    instanceId: Schema.optional(ProviderInstanceId),
  }),
  success: ServerProviderUpdatedPayload,
  error: EnvironmentAuthorizationError,
});

export const WsServerProviderSignInRpc = Rpc.make(WS_METHODS.serverProviderSignIn, {
  payload: ProviderSignInRequest,
  success: Schema.NullOr(ProviderSignInPrompt),
  error: Schema.Union([ServerProviderSetupError, EnvironmentAuthorizationError]),
});

export const WsServerRunProviderSetupRpc = Rpc.make(WS_METHODS.serverRunProviderSetup, {
  payload: ServerProviderSetupInput,
  success: ServerProviderUpdatedPayload,
  error: Schema.Union([ServerProviderSetupError, EnvironmentAuthorizationError]),
});

export const WsServerGetSettingsRpc = Rpc.make(WS_METHODS.serverGetSettings, {
  payload: Schema.Struct({}),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsServerUpdateSettingsRpc = Rpc.make(WS_METHODS.serverUpdateSettings, {
  payload: Schema.Struct({ patch: ServerSettingsPatch }),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsServerGetTraceDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetTraceDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerTraceDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

export const WsServerGetProcessDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetProcessDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerProcessDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

export const WsServerGetProcessResourceHistoryRpc = Rpc.make(
  WS_METHODS.serverGetProcessResourceHistory,
  {
    payload: ServerProcessResourceHistoryInput,
    success: ServerProcessResourceHistoryResult,
    error: EnvironmentAuthorizationError,
  },
);

export const WsServerGetResourceTelemetryHistoryRpc = Rpc.make(
  WS_METHODS.serverGetResourceTelemetryHistory,
  {
    payload: ResourceTelemetryHistoryInput,
    success: ResourceTelemetryHistory,
    error: EnvironmentAuthorizationError,
  },
);

export const WsServerRetryResourceTelemetryRpc = Rpc.make(WS_METHODS.serverRetryResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetryRetryResult,
  error: EnvironmentAuthorizationError,
});

export const WsServerSignalProcessRpc = Rpc.make(WS_METHODS.serverSignalProcess, {
  payload: ServerSignalProcessInput,
  success: ServerSignalProcessResult,
  error: EnvironmentAuthorizationError,
});

export const WsServerReportClientActivityRpc = Rpc.make(WS_METHODS.serverReportClientActivity, {
  payload: ClientActivityReportInput,
  error: EnvironmentAuthorizationError,
});

export const WsServerReportHostPowerStateRpc = Rpc.make(WS_METHODS.serverReportHostPowerState, {
  payload: HostPowerSnapshot,
  error: EnvironmentAuthorizationError,
});

export const WsServerGetBackgroundPolicyRpc = Rpc.make(WS_METHODS.serverGetBackgroundPolicy, {
  payload: Schema.Struct({}),
  success: BackgroundPolicySnapshot,
  error: EnvironmentAuthorizationError,
});

export const WsProjectsSearchEntriesRpc = Rpc.make(WS_METHODS.projectsSearchEntries, {
  payload: ProjectSearchEntriesInput,
  success: ProjectSearchEntriesResult,
  error: Schema.Union([ProjectSearchEntriesError, EnvironmentAuthorizationError]),
});

export const WsProjectsSearchContentsRpc = Rpc.make(WS_METHODS.projectsSearchContents, {
  payload: ProjectSearchContentsInput,
  success: ProjectSearchContentsResult,
  error: Schema.Union([ProjectSearchContentsError, EnvironmentAuthorizationError]),
});

export const WsProjectsListEntriesRpc = Rpc.make(WS_METHODS.projectsListEntries, {
  payload: ProjectListEntriesInput,
  success: ProjectListEntriesResult,
  error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
});

export const WsProjectsReadFileRpc = Rpc.make(WS_METHODS.projectsReadFile, {
  payload: ProjectReadFileInput,
  success: ProjectReadFileResult,
  error: Schema.Union([ProjectReadFileError, EnvironmentAuthorizationError]),
});

export const WsProjectsWriteFileRpc = Rpc.make(WS_METHODS.projectsWriteFile, {
  payload: ProjectWriteFileInput,
  success: ProjectWriteFileResult,
  error: Schema.Union([ProjectWriteFileError, EnvironmentAuthorizationError]),
});

export const WsShellOpenInFileManagerRpc = Rpc.make(WS_METHODS.shellOpenInFileManager, {
  payload: OpenInFileManagerInput,
  error: Schema.Union([FileManagerError, EnvironmentAuthorizationError]),
});

export const WsFilesystemBrowseRpc = Rpc.make(WS_METHODS.filesystemBrowse, {
  payload: FilesystemBrowseInput,
  success: FilesystemBrowseResult,
  error: Schema.Union([FilesystemBrowseError, EnvironmentAuthorizationError]),
});

export const WsAssetsCreateUrlRpc = Rpc.make(WS_METHODS.assetsCreateUrl, {
  payload: AssetCreateUrlInput,
  success: AssetCreateUrlResult,
  error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
});

export const WsAttachmentsCreateUploadUrlRpc = Rpc.make(WS_METHODS.attachmentsCreateUploadUrl, {
  payload: AttachmentCreateUploadUrlInput,
  success: AttachmentCreateUploadUrlResult,
  error: Schema.Union([AttachmentUploadSigningKeyError, EnvironmentAuthorizationError]),
});

export const WsAttachmentsDeleteRpc = Rpc.make(WS_METHODS.attachmentsDelete, {
  payload: AttachmentDeleteInput,
  error: EnvironmentAuthorizationError,
});

export const WsProviderUploadFeedbackRpc = Rpc.make(WS_METHODS.providerUploadFeedback, {
  payload: ProviderUploadFeedbackInput,
  success: ProviderUploadFeedbackResult,
  error: Schema.Union([ProviderUploadFeedbackError, EnvironmentAuthorizationError]),
});

export const WsOnshapeConnectionsListRpc = Rpc.make(WS_METHODS.onshapeConnectionsList, {
  payload: Schema.Struct({}),
  success: OnshapeConnectionListResult,
  error: Schema.Union([OnshapeConnectionError, EnvironmentAuthorizationError]),
});

export const WsOnshapeConnectionsCreateRpc = Rpc.make(WS_METHODS.onshapeConnectionsCreate, {
  payload: OnshapeConnectionCreateInput,
  success: OnshapeConnectionSummary,
  error: Schema.Union([OnshapeConnectionError, EnvironmentAuthorizationError]),
});

export const WsOnshapeConnectionsRenameRpc = Rpc.make(WS_METHODS.onshapeConnectionsRename, {
  payload: OnshapeConnectionRenameInput,
  success: OnshapeConnectionSummary,
  error: Schema.Union([OnshapeConnectionError, EnvironmentAuthorizationError]),
});

export const WsOnshapeConnectionsSetApiLimitRpc = Rpc.make(
  WS_METHODS.onshapeConnectionsSetApiLimit,
  {
    payload: OnshapeConnectionSetApiLimitInput,
    success: OnshapeConnectionSummary,
    error: Schema.Union([OnshapeConnectionError, EnvironmentAuthorizationError]),
  },
);

export const WsOnshapeConnectionsReplaceCredentialsRpc = Rpc.make(
  WS_METHODS.onshapeConnectionsReplaceCredentials,
  {
    payload: OnshapeConnectionReplaceCredentialsInput,
    success: OnshapeConnectionSummary,
    error: Schema.Union([OnshapeConnectionError, EnvironmentAuthorizationError]),
  },
);

export const WsOnshapeConnectionsRemoveRpc = Rpc.make(WS_METHODS.onshapeConnectionsRemove, {
  payload: OnshapeConnectionRemoveInput,
  success: OnshapeConnectionRemoveResult,
  error: Schema.Union([OnshapeConnectionError, EnvironmentAuthorizationError]),
});

export const WsOnshapeProjectsCreateRpc = Rpc.make(WS_METHODS.onshapeProjectsCreate, {
  payload: Schema.Struct({
    ...OnshapeProjectCreateBaseInput.fields,
    defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  }),
  success: OnshapeProjectMutationResult,
  error: Schema.Union([OnshapeProjectError, EnvironmentAuthorizationError]),
});

export const WsOnshapeProjectsSetConnectionRpc = Rpc.make(WS_METHODS.onshapeProjectsSetConnection, {
  payload: OnshapeProjectSetConnectionInput,
  success: OnshapeProjectMutationResult,
  error: Schema.Union([OnshapeProjectError, EnvironmentAuthorizationError]),
});

/**
 * Sets how a project's operations reach Onshape: through the browser and then a named API key,
 * the browser only, or a named key only. The project's current choice is
 * `onshapeProjectAccess(project.onshapeSource)`, and the keys it may name are the saved
 * connections for its host (`onshape.connections.list`).
 */
export const WsOnshapeProjectsSetAccessRpc = Rpc.make(WS_METHODS.onshapeProjectsSetAccess, {
  payload: OnshapeProjectSetAccessInput,
  success: OnshapeProjectMutationResult,
  error: Schema.Union([OnshapeProjectError, EnvironmentAuthorizationError]),
});

/**
 * Sets what the browser extension's sidebar does before a message when the project's document
 * changed since its last sync: ask, or sync without asking (`onshapeSyncBeforeSend`).
 */
export const WsOnshapeProjectsSetSyncBeforeSendRpc = Rpc.make(
  WS_METHODS.onshapeProjectsSetSyncBeforeSend,
  {
    payload: OnshapeProjectSetSyncBeforeSendInput,
    success: OnshapeProjectMutationResult,
    error: Schema.Union([OnshapeProjectError, EnvironmentAuthorizationError]),
  },
);

/**
 * Whether an Onshape project's document changed since a root's current snapshot, read through a
 * browser and never with a key. It never fails: what it cannot tell is "unknown".
 */
export const WsOnshapeSourceCheckRpc = Rpc.make(WS_METHODS.onshapeSourceCheck, {
  payload: OnshapeSourceCheckInput,
  success: OnshapeSourceCheckResult,
  error: EnvironmentAuthorizationError,
});

/**
 * Which project an Onshape tab belongs to, by the tab's address. It never makes one: the sidebar
 * asks it for every tab it follows to. An address that is no Onshape document fails with
 * `OnshapeTabNotDocumentError`.
 */
export const WsOnshapeProjectsFindForTabRpc = Rpc.make(WS_METHODS.onshapeProjectsFindForTab, {
  payload: OnshapeTabProjectFindInput,
  success: OnshapeTabProjectFindResult,
  error: Schema.Union([OnshapeProjectError, EnvironmentAuthorizationError]),
});

/**
 * The project of an Onshape tab, made on the built-in browser session connection when the tab
 * has none. Asking again, or from two clients at once, answers with the same project.
 */
export const WsOnshapeProjectsOpenForTabRpc = Rpc.make(WS_METHODS.onshapeProjectsOpenForTab, {
  payload: Schema.Struct({
    ...OnshapeTabProjectOpenInput.fields,
    defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  }),
  success: OnshapeProjectMutationResult,
  error: Schema.Union([OnshapeProjectError, EnvironmentAuthorizationError]),
});

export const WsLocalCadFilesListRpc = Rpc.make(WS_METHODS.localCadFilesList, {
  payload: LocalCadFilesListInput,
  success: LocalCadFilesListResult,
  error: Schema.Union([LocalCadError, EnvironmentAuthorizationError]),
});

export const WsLocalCadProjectsCreateRpc = Rpc.make(WS_METHODS.localCadProjectsCreate, {
  payload: Schema.Struct({
    ...LocalCadProjectCreateInput.fields,
    defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  }),
  success: LocalCadProjectCreateResult,
  error: Schema.Union([LocalCadError, EnvironmentAuthorizationError]),
});

export const WsLocalCadProjectsSetFileRpc = Rpc.make(WS_METHODS.localCadProjectsSetFile, {
  payload: LocalCadProjectSetFileInput,
  success: LocalCadProjectCreateResult,
  error: Schema.Union([LocalCadError, EnvironmentAuthorizationError]),
});

export const WsLocalCadSourceCheckRpc = Rpc.make(WS_METHODS.localCadSourceCheck, {
  payload: LocalCadSourceCheckInput,
  success: LocalCadSourceCheckResult,
  error: EnvironmentAuthorizationError,
});

export const WsCadUserStartRpc = Rpc.make(WS_METHODS.cadUserStart, {
  payload: CadUserStartInput,
  success: CadUserStartResult,
  error: Schema.Union([CadUserOperationError, EnvironmentAuthorizationError]),
});
export const WsCadRenderConnectRpc = Rpc.make(WS_METHODS.cadRenderConnect, {
  payload: Schema.Struct({}),
  success: CadRenderEvent,
  error: Schema.Union([CadRenderError, EnvironmentAuthorizationError]),
  stream: true,
});
export const WsCadCommentsWatchRpc = Rpc.make(WS_METHODS.cadCommentsWatch, {
  payload: Schema.Struct({ threadId: ThreadId }),
  success: CadCommentsCatalog,
  error: Schema.Union([CadCommentError, EnvironmentAuthorizationError]),
  stream: true,
});
export const WsCadCommentReviewRpc = Rpc.make(WS_METHODS.cadCommentReview, {
  payload: CadCommentReviewInput,
  success: CadComment,
  error: Schema.Union([CadCommentError, EnvironmentAuthorizationError]),
});
export const WsCadReviewLearningsWatchRpc = Rpc.make(WS_METHODS.cadReviewLearningsWatch, {
  payload: Schema.Struct({ projectId: ProjectId }),
  success: Schema.Array(CadReviewLearning),
  error: Schema.Union([CadCommentError, EnvironmentAuthorizationError]),
  stream: true,
});
export const WsCadReviewLearningRemoveRpc = Rpc.make(WS_METHODS.cadReviewLearningRemove, {
  payload: CadReviewLearningRemoveInput,
  success: Schema.Void,
  error: Schema.Union([CadCommentError, EnvironmentAuthorizationError]),
});
export const WsCadPanelWatchRpc = Rpc.make(WS_METHODS.cadPanelWatch, {
  payload: CadPanelInput,
  success: CadPanelState,
  error: Schema.Union([CadViewError, EnvironmentAuthorizationError]),
  stream: true,
});
/** Every running Onshape CAD operation's live progress, again on each change. */
export const WsCadProgressWatchRpc = Rpc.make(WS_METHODS.cadProgressWatch, {
  payload: Schema.Struct({}),
  success: Schema.Array(CadOperationProgress),
  error: EnvironmentAuthorizationError,
  stream: true,
});
export const WsCadStorageWatchRpc = Rpc.make(WS_METHODS.cadStorageWatch, {
  payload: Schema.Struct({}),
  success: Schema.Array(CadStorageEntry),
  error: Schema.Union([CadUserOperationError, EnvironmentAuthorizationError]),
  stream: true,
});
export const WsCadStorageRunRpc = Rpc.make(WS_METHODS.cadStorageRun, {
  payload: CadStorageInput,
  success: Schema.Void,
  error: Schema.Union([CadUserOperationError, EnvironmentAuthorizationError]),
});
export const WsCadThumbnailSaveRpc = Rpc.make(WS_METHODS.cadThumbnailSave, {
  payload: CadThumbnailSaveInput,
  success: Schema.Void,
  error: Schema.Union([CadUserOperationError, EnvironmentAuthorizationError]),
});
export const WsCadPanelSceneRpc = Rpc.make(WS_METHODS.cadPanelScene, {
  payload: CadPanelSceneInput,
  success: CadPanelSceneTicket,
  error: Schema.Union([CadViewError, EnvironmentAuthorizationError]),
  stream: true,
});
export const WsCadPanelSaveRpc = Rpc.make(WS_METHODS.cadPanelSave, {
  payload: CadPanelSaveInput,
  success: CadViewState,
  error: Schema.Union([CadViewError, EnvironmentAuthorizationError]),
});
/** Saves or dismisses an agent's design brief proposal. */
export const WsCadBriefProposalResolveRpc = Rpc.make(WS_METHODS.cadBriefProposalResolve, {
  payload: CadBriefProposalResolveInput,
  success: CadBriefProposalResolveResult,
  error: Schema.Union([CadViewError, EnvironmentAuthorizationError]),
});
/** Runs a `.fs` file locally for the file panel's preview. */
export const WsFeatureScriptPreviewRpc = Rpc.make(WS_METHODS.featureScriptPreview, {
  payload: FeatureScriptPanelPreviewInput,
  success: FeatureScriptPanelPreview,
  error: Schema.Union([CadViewError, EnvironmentAuthorizationError]),
});
export const WsCadUserCancelRpc = Rpc.make(WS_METHODS.cadUserCancel, {
  payload: CadUserOperationInput,
  success: Schema.Void,
  error: Schema.Union([CadUserOperationError, EnvironmentAuthorizationError]),
});
export const WsCadUserSetEnabledRpc = Rpc.make(WS_METHODS.cadUserSetEnabled, {
  payload: CadUserEnabledInput,
  success: Schema.Void,
  error: Schema.Union([CadUserOperationError, EnvironmentAuthorizationError]),
});

export const WsPreviewOpenRpc = Rpc.make(WS_METHODS.previewOpen, {
  payload: PreviewOpenInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewNavigateRpc = Rpc.make(WS_METHODS.previewNavigate, {
  payload: PreviewNavigateInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewResizeRpc = Rpc.make(WS_METHODS.previewResize, {
  payload: PreviewResizeInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewRefreshRpc = Rpc.make(WS_METHODS.previewRefresh, {
  payload: PreviewRefreshInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewCloseRpc = Rpc.make(WS_METHODS.previewClose, {
  payload: PreviewCloseInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewListRpc = Rpc.make(WS_METHODS.previewList, {
  payload: PreviewListInput,
  success: PreviewListResult,
  error: EnvironmentAuthorizationError,
});

export const WsPreviewReportStatusRpc = Rpc.make(WS_METHODS.previewReportStatus, {
  payload: PreviewReportStatusInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewAutomationConnectRpc = Rpc.make(WS_METHODS.previewAutomationConnect, {
  payload: PreviewAutomationHost,
  success: PreviewAutomationStreamEvent,
  error: Schema.Union([PreviewAutomationError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsPreviewAutomationRespondRpc = Rpc.make(WS_METHODS.previewAutomationRespond, {
  payload: PreviewAutomationResponse,
  error: Schema.Union([PreviewAutomationError, EnvironmentAuthorizationError]),
});

export const WsPreviewAutomationFocusHostRpc = Rpc.make(WS_METHODS.previewAutomationFocusHost, {
  payload: PreviewAutomationHostFocus,
  error: EnvironmentAuthorizationError,
});

export const WsSubscribePreviewEventsRpc = Rpc.make(WS_METHODS.subscribePreviewEvents, {
  payload: Schema.Struct({}),
  success: PreviewEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeDiscoveredLocalServersRpc = Rpc.make(
  WS_METHODS.subscribeDiscoveredLocalServers,
  {
    payload: Schema.Struct({
      configuredUrls: Schema.optional(ConfiguredLocalServerUrls),
    }),
    success: DiscoveredLocalServerList,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

export const WsOrchestrationDispatchCommandRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.dispatchCommand,
  {
    payload: ClientOrchestrationCommand,
    success: OrchestrationRpcSchemas.dispatchCommand.output,
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationGetWorkflowScriptRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getWorkflowScript,
  {
    payload: OrchestrationRpcSchemas.getWorkflowScript.input,
    success: OrchestrationRpcSchemas.getWorkflowScript.output,
    error: Schema.Union([OrchestrationGetWorkflowScriptError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationSearchThreadsRpc = Rpc.make(ORCHESTRATION_WS_METHODS.searchThreads, {
  payload: OrchestrationSearchThreadsInput,
  success: OrchestrationRpcSchemas.searchThreads.output,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
});

export const WsOrchestrationGetArchivedShellSnapshotRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
  {
    payload: OrchestrationRpcSchemas.getArchivedShellSnapshot.input,
    success: OrchestrationRpcSchemas.getArchivedShellSnapshot.output,
    error: Schema.Union([OrchestrationGetSnapshotError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationSubscribeShellRpc = Rpc.make(ORCHESTRATION_WS_METHODS.subscribeShell, {
  payload: OrchestrationRpcSchemas.subscribeShell.input,
  success: OrchestrationRpcSchemas.subscribeShell.output,
  error: Schema.Union([OrchestrationGetSnapshotError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsOrchestrationSubscribeThreadRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.subscribeThread,
  {
    payload: OrchestrationRpcSchemas.subscribeThread.input,
    success: OrchestrationRpcSchemas.subscribeThread.output,
    error: Schema.Union([OrchestrationGetSnapshotError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

export const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  payload: Schema.Struct({}),
  success: ServerConfigStreamEvent,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsSubscribeServerLifecycleRpc = Rpc.make(WS_METHODS.subscribeServerLifecycle, {
  payload: Schema.Struct({}),
  success: ServerLifecycleStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeBackgroundPolicyRpc = Rpc.make(WS_METHODS.subscribeBackgroundPolicy, {
  payload: Schema.Struct({}),
  success: BackgroundPolicySnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeResourceTelemetryRpc = Rpc.make(WS_METHODS.subscribeResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetrySnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsRpcGroup = RpcGroup.make(
  WsServerProbeRpc,
  WsServerGetConfigRpc,
  WsServerRefreshProvidersRpc,
  WsServerRunProviderSetupRpc,
  WsServerProviderSignInRpc,
  WsServerUpsertKeybindingRpc,
  WsServerRemoveKeybindingRpc,
  WsServerGetSettingsRpc,
  WsServerUpdateSettingsRpc,
  WsServerGetTraceDiagnosticsRpc,
  WsServerGetProcessDiagnosticsRpc,
  WsServerGetProcessResourceHistoryRpc,
  WsServerGetResourceTelemetryHistoryRpc,
  WsServerRetryResourceTelemetryRpc,
  WsServerSignalProcessRpc,
  WsServerReportClientActivityRpc,
  WsServerReportHostPowerStateRpc,
  WsServerGetBackgroundPolicyRpc,
  WsProjectsListEntriesRpc,
  WsProjectsReadFileRpc,
  WsProjectsSearchContentsRpc,
  WsProjectsSearchEntriesRpc,
  WsProjectsWriteFileRpc,
  WsShellOpenInFileManagerRpc,
  WsFilesystemBrowseRpc,
  WsAssetsCreateUrlRpc,
  WsAttachmentsCreateUploadUrlRpc,
  WsAttachmentsDeleteRpc,
  WsProviderUploadFeedbackRpc,
  WsOnshapeConnectionsListRpc,
  WsOnshapeConnectionsCreateRpc,
  WsOnshapeConnectionsRenameRpc,
  WsOnshapeConnectionsSetApiLimitRpc,
  WsOnshapeConnectionsReplaceCredentialsRpc,
  WsOnshapeConnectionsRemoveRpc,
  WsOnshapeProjectsCreateRpc,
  WsOnshapeProjectsSetConnectionRpc,
  WsOnshapeProjectsSetAccessRpc,
  WsOnshapeProjectsSetSyncBeforeSendRpc,
  WsOnshapeSourceCheckRpc,
  WsOnshapeProjectsFindForTabRpc,
  WsOnshapeProjectsOpenForTabRpc,
  WsLocalCadFilesListRpc,
  WsLocalCadProjectsCreateRpc,
  WsLocalCadProjectsSetFileRpc,
  WsLocalCadSourceCheckRpc,
  WsCadUserStartRpc,
  WsCadRenderConnectRpc,
  WsCadPanelWatchRpc,
  WsCadCommentsWatchRpc,
  WsCadCommentReviewRpc,
  WsCadReviewLearningsWatchRpc,
  WsCadReviewLearningRemoveRpc,
  WsCadBriefProposalResolveRpc,
  WsCadStorageWatchRpc,
  WsCadProgressWatchRpc,
  WsCadStorageRunRpc,
  WsCadThumbnailSaveRpc,
  WsCadPanelSceneRpc,
  WsCadPanelSaveRpc,
  WsFeatureScriptPreviewRpc,
  WsCadUserCancelRpc,
  WsCadUserSetEnabledRpc,
  WsPreviewOpenRpc,
  WsPreviewNavigateRpc,
  WsPreviewResizeRpc,
  WsPreviewRefreshRpc,
  WsPreviewCloseRpc,
  WsPreviewListRpc,
  WsPreviewReportStatusRpc,
  WsPreviewAutomationConnectRpc,
  WsPreviewAutomationRespondRpc,
  WsPreviewAutomationFocusHostRpc,
  WsSubscribePreviewEventsRpc,
  WsSubscribeDiscoveredLocalServersRpc,
  WsSubscribeServerConfigRpc,
  WsSubscribeServerLifecycleRpc,
  WsSubscribeBackgroundPolicyRpc,
  WsSubscribeResourceTelemetryRpc,
  WsOrchestrationDispatchCommandRpc,
  WsOrchestrationGetWorkflowScriptRpc,
  WsOrchestrationSearchThreadsRpc,
  WsOrchestrationGetArchivedShellSnapshotRpc,
  WsOrchestrationSubscribeShellRpc,
  WsOrchestrationSubscribeThreadRpc,
);
