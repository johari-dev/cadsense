import { isBrowserSessionConnectionId, type OnshapeConnectionId } from "@cadsense/contracts";

export const ONSHAPE_API_BASE_PATH = "/api/v17";
export const MAX_ONSHAPE_DOWNLOAD_REDIRECTS = 3;
/**
 * Whether Onshape counts each call through a connection against a yearly API allowance. It does
 * for an API key and does not for a browser session. The importer spends unmetered calls to save
 * time: see `sourceGeometry` in `OnshapeBulkAcquisition.ts`.
 */
export const onshapeCallsMetered = (connectionId: OnshapeConnectionId) =>
  !isBrowserSessionConnectionId(connectionId);
