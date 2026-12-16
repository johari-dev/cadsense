import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  type OnshapeConnectionId,
} from "@cadsense/contracts";

export const ONSHAPE_API_BASE_PATH = "/api/v17";
export const MAX_ONSHAPE_DOWNLOAD_REDIRECTS = 3;
/**
 * Whether a connection reads Onshape through a browser tab's signed-in session, not an API key.
 * Only the server's built-in connection does. The connection decides this, never the process: an
 * API-key connection in the browser extension's server still signs its calls and goes straight to
 * Onshape.
 */
export const isBrowserSessionConnection = (connectionId: OnshapeConnectionId) =>
  connectionId === BROWSER_SESSION_ONSHAPE_CONNECTION_ID;

/**
 * Whether Onshape counts each call through a connection against a yearly API allowance. It does
 * for an API key and does not for a browser session. The importer spends unmetered calls to save
 * time: see `sourceGeometry` in `OnshapeBulkAcquisition.ts`.
 */
export const onshapeCallsMetered = (connectionId: OnshapeConnectionId) =>
  !isBrowserSessionConnection(connectionId);
