export const ONSHAPE_API_BASE_PATH = "/api/v17";
export const MAX_ONSHAPE_DOWNLOAD_REDIRECTS = 3;
/**
 * Whether Onshape counts each call against a yearly API allowance, as it does for an API key. A
 * caller that reaches Onshape another way, such as through a signed-in browser session, starts the
 * server with CADSENSE_ONSHAPE_CALLS=unmetered. The importer then spends calls to save time:
 * see `SOURCE_GEOMETRY` in `OnshapeBulkAcquisition.ts`.
 */
export const ONSHAPE_CALLS_METERED = process.env.CADSENSE_ONSHAPE_CALLS !== "unmetered";

/**
 * Whether this process reads Onshape through a browser tab's signed-in session, not an API key.
 * The browser extension's host starts the server with CADSENSE_ONSHAPE_SESSION_SOCKET, the relay
 * that makes each call in the tab (`OnshapeTransport.layerFromEnvironment`).
 */
export const ONSHAPE_BROWSER_SESSION = Boolean(process.env.CADSENSE_ONSHAPE_SESSION_SOCKET);
