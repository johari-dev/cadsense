import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ORCHESTRATION_WS_METHODS,
  type AuthEnvironmentScope,
  WS_METHODS,
  WsRpcGroup,
} from "@cadsense/contracts";
import type * as RpcGroup from "effect/unstable/rpc/RpcGroup";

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
  [WS_METHODS.serverGetProcessDiagnostics]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetProcessResourceHistory]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetResourceTelemetryHistory]: AuthOrchestrationReadScope,
  [WS_METHODS.serverRetryResourceTelemetry]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverSignalProcess]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverReportClientActivity]: AuthOrchestrationReadScope,
  [WS_METHODS.serverReportHostPowerState]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverGetBackgroundPolicy]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsListEntries]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsReadFile]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsSearchContents]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsSearchEntries]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsWriteFile]: AuthOrchestrationOperateScope,
  [WS_METHODS.shellOpenInFileManager]: AuthOrchestrationOperateScope,
  [WS_METHODS.filesystemBrowse]: AuthOrchestrationReadScope,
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
  [WS_METHODS.onshapeProjectsSetSyncBeforeSend]: AuthOrchestrationOperateScope,
  [WS_METHODS.onshapeSourceCheck]: AuthOrchestrationReadScope,
  [WS_METHODS.onshapeProjectsFindForTab]: AuthOrchestrationReadScope,
  [WS_METHODS.onshapeProjectsOpenForTab]: AuthOrchestrationOperateScope,
  [WS_METHODS.localCadFilesList]: AuthOrchestrationReadScope,
  [WS_METHODS.localCadProjectsCreate]: AuthOrchestrationOperateScope,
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
