/**
 * How the browser extension and the web app it frames talk: the addresses each page is opened
 * at, and the messages they post. Three pages take part, each framing the next:
 *
 *   the Onshape page (content.ts) > desktop.html (desktop.ts) > the web app (apps/web/src/embed)
 *
 * Addresses. The content script opens `desktop.html?<sidebarEmbedSearch>`. desktop.html passes its
 * query on to the app and adds the pages' credential for the server in the fragment
 * (`embeddedAppUrl`). The app reads them with `readEmbedSearch` and `takeEmbedToken`. When the
 * desktop is older than the extension, desktop.html also says so in the query (`desktopUpdate.ts`).
 * A full tab opened from the sidebar is `desktop.html?<fullTabSearch(path)>`.
 *
 * Messages (`SidebarEmbedMessage` in `browserExtension.ts`), each decoded once where it arrives:
 *
 * - `cadsensePanel`: the app to the Onshape page, through desktop.html. "ready" once the sidebar
 *   has drawn, so the page shows its frame; "close" to hide the sidebar.
 * - `cadsenseOpenTab`: the app to desktop.html, which asks the background to open the app's route
 *   in a full tab.
 * - `cadsenseTab`: the Onshape page to the app, through desktop.html: the tab the page shows now.
 *   Its address names the configuration the tab was opened in (`?configuration=`), which the
 *   page puts back because Onshape takes it out of its own address (`tab-address.ts` in the
 *   extension). The app sends the address to the server whole, to learn the tab's project.
 *   An empty title means Onshape has not named the tab yet; the name follows in another message.
 *   `opened` says the user pressed the Cadsense button on that tab, so the sidebar reviews it.
 *   `session` is the page's Onshape sign-in once the page has asked Onshape (`sessioninfo`), and
 *   the page sends its tab again when that changes. It rides on this kind because desktop.html
 *   passes only this kind from the page to the app.
 *   `configurationNames` is Onshape's names and display values for the configuration the address
 *   names, once the page has read them (`tab-configuration.ts` in the extension). The app shows
 *   the address's own ids until then, and when they never come.
 * - `cadsenseServer`: the app to desktop.html, about the server desktop.html framed it from.
 *   "connected" once, when the app first has its connection. "lost" when that connection has been
 *   gone for a while (see `embedServerReport.logic.ts` in the app), once for each time it goes.
 *   desktop.html then asks the host where the server is now, and starts over if it has moved or
 *   gone. This is how the extension learns that the desktop closed or restarted its server: the
 *   app already holds a connection to it, so nothing asks the server on a timer.
 *
 * This file has no runtime imports beyond `onshapeUrls.ts`, so the content script can bundle it.
 * The web app decodes with the Schema; the extension's pages with `decodeSidebarEmbedMessage`,
 * which the tests hold to the same answers.
 */
import type {
  OnshapeConfigurationName,
  OnshapePageSession,
  SidebarEmbedMessage,
} from "./browserExtension.ts";
import { ONSHAPE_PUBLIC_STACK_ORIGIN, onshapeTabKey } from "./onshapeUrls.ts";

/**
 * An Onshape tab as the sidebar knows it: its address and its name. The address names a
 * configuration when the tab was opened in one.
 */
export interface SidebarTab {
  readonly url: string;
  readonly title: string;
}

/**
 * A route of the app: a path on its own server, with no query, fragment or other host. The only
 * route a full tab may be opened at.
 */
export const isAppPath = (path: unknown): path is string =>
  typeof path === "string" && /^\/(?![/\\])[^?#\\]*$/.test(path);

/** Whether `url` is the address of a document's tab on cad.onshape.com, where the sidebar runs. */
export const isSidebarTabUrl = (url: unknown): url is string =>
  typeof url === "string" &&
  URL.canParse(url) &&
  new URL(url).origin === ONSHAPE_PUBLIC_STACK_ORIGIN &&
  onshapeTabKey(url) !== null;

/** A posted message as one of `SidebarEmbedMessage`'s kinds, or null when it is none of them. */
export function decodeSidebarEmbedMessage(data: unknown): SidebarEmbedMessage | null {
  if (typeof data !== "object" || data === null) return null;
  if ("cadsensePanel" in data) {
    const panel = data.cadsensePanel;
    if (panel === "ready" || panel === "close") return { cadsensePanel: panel };
  }
  if ("cadsenseOpenTab" in data && isAppPath(data.cadsenseOpenTab))
    return { cadsenseOpenTab: data.cadsenseOpenTab };
  if ("cadsenseTab" in data) {
    const tab = data.cadsenseTab;
    if (
      typeof tab === "object" &&
      tab !== null &&
      "url" in tab &&
      isSidebarTabUrl(tab.url) &&
      "title" in tab &&
      typeof tab.title === "string"
    ) {
      // These are optional keys: absent is fine, present must be well formed.
      if ("opened" in tab && typeof tab.opened !== "boolean") return null;
      const session = "session" in tab ? decodeSession(tab.session) : undefined;
      if (session === null) return null;
      const configurationNames =
        "configurationNames" in tab ? decodeConfigurationNames(tab.configurationNames) : undefined;
      if (configurationNames === null) return null;
      return {
        cadsenseTab: {
          url: tab.url,
          title: tab.title,
          ...("opened" in tab && typeof tab.opened === "boolean" ? { opened: tab.opened } : {}),
          ...(session === undefined ? {} : { session }),
          ...(configurationNames === undefined ? {} : { configurationNames }),
        },
      };
    }
  }
  if ("cadsenseServer" in data) {
    const server = data.cadsenseServer;
    if (server === "connected" || server === "lost") return { cadsenseServer: server };
  }
  return null;
}

/** A tab message's `session`, or null when it is not one. */
function decodeSession(data: unknown): OnshapePageSession | null {
  if (typeof data !== "object" || data === null) return null;
  if (!("signedIn" in data) || typeof data.signedIn !== "boolean") return null;
  if (!("name" in data) || (data.name !== null && typeof data.name !== "string")) return null;
  return { signedIn: data.signedIn, name: data.name };
}

/** A tab message's `configurationNames`, or null when it is not a list of them. */
function decodeConfigurationNames(data: unknown): Array<OnshapeConfigurationName> | null {
  if (!Array.isArray(data)) return null;
  const names: Array<OnshapeConfigurationName> = [];
  for (const entry of data) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("id" in entry && typeof entry.id === "string") ||
      !("name" in entry && typeof entry.name === "string") ||
      !("value" in entry && typeof entry.value === "string")
    )
      return null;
    names.push({ id: entry.id, name: entry.name, value: entry.value });
  }
  return names;
}

/** The query (no `?`) that opens the app as the sidebar of the Onshape tab `tab`. */
export const sidebarEmbedSearch = (tab: SidebarTab) =>
  new URLSearchParams({ embed: "sidebar", onshape: tab.url, title: tab.title }).toString();

/**
 * The query (no `?`) of a full tab opened from the sidebar: the desktop layout (`embed=off`), and
 * for desktop.html the app's route to open (`path`).
 */
export const fullTabSearch = (path?: string) =>
  new URLSearchParams({ embed: "off", ...(path === undefined ? {} : { path }) }).toString();

const TOKEN_KEY = "cadsense-token";

/**
 * Where desktop.html points its frame: the app on `server` at the route desktop.html's `path`
 * names ("/" without a valid one), with the rest of desktop.html's query `search`, and `token` in
 * the fragment, where it never reaches the server or its logs.
 */
export function embeddedAppUrl(input: {
  readonly server: string;
  readonly search: string;
  readonly token: string;
}): string {
  const search = new URLSearchParams(input.search);
  const path = search.get("path");
  search.delete("path");
  const start = new URL(isAppPath(path) ? path : "/", input.server);
  start.search = search.toString();
  start.hash = new URLSearchParams({ [TOKEN_KEY]: input.token }).toString();
  return start.href;
}

/** What the app reads from its address's query (`location.search`). */
export interface EmbedSearch {
  /** "sidebar" for the sidebar layout, "off" for a full tab opened from one, else null. */
  readonly embed: "sidebar" | "off" | null;
  /** The Onshape tab the sidebar sits in. Its title is empty when the query has none. */
  readonly onshapeTab: SidebarTab | null;
}

export function readEmbedSearch(search: string): EmbedSearch {
  const query = new URLSearchParams(search);
  const embed = query.get("embed");
  const url = query.get("onshape");
  return {
    embed: embed === "sidebar" || embed === "off" ? embed : null,
    onshapeTab: url ? { url, title: query.get("title") ?? "" } : null,
  };
}

/**
 * The server's token desktop.html put in the app's fragment (`location.hash`), or null, and the
 * fragment without it (with its `#`, or empty), for the app to put back in its address.
 */
export function takeEmbedToken(hash: string): {
  readonly token: string | null;
  readonly hash: string;
} {
  const fragment = new URLSearchParams(hash.slice(1));
  const token = fragment.get(TOKEN_KEY) || null;
  fragment.delete(TOKEN_KEY);
  const rest = fragment.toString();
  return { token, hash: rest ? `#${rest}` : "" };
}
