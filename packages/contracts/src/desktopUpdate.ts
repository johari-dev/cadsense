/**
 * How the extension's page tells the app it frames that the desktop is older than the extension
 * and some features are off: `desktopUpdate=<the desktop's version>` in the app's query, "" when
 * the version is not known (`negotiate` in the extension decides). The sidebar then says "Update
 * Cadsense desktop for every feature." (`EmbedDesktopUpdate` in the web app).
 *
 *   app.src = embeddedAppUrl({ server, search: withDesktopUpdate(location.search, version), token })
 *   readDesktopUpdate(location.search)   // the version, or null when nothing is off
 *
 * A module of its own, which the package's index does not export, so the web app loads it with the
 * sidebar and not at startup. It has no runtime imports, so the extension's pages bundle it
 * without Effect.
 */

/** Where to get Cadsense desktop: the site's download page. */
export const CADSENSE_DESKTOP_DOWNLOAD_URL = "https://cadsense.johari-dev.com/download";

const DESKTOP_UPDATE_KEY = "desktopUpdate";

/** `search` (a query, with or without its `?`), which also says the desktop is at `version`. */
export const withDesktopUpdate = (search: string, version: string) => {
  const query = new URLSearchParams(search);
  query.set(DESKTOP_UPDATE_KEY, version);
  return query.toString();
};

/** The desktop's version from a query that says some features are off, else null. */
export const readDesktopUpdate = (search: string): string | null =>
  new URLSearchParams(search).get(DESKTOP_UPDATE_KEY);
