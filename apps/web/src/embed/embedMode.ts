/**
 * Whether this page is the Cadsense sidebar inside another app's page (the browser extension
 * frames it beside Onshape). The frame's first address carries `?embed=sidebar`. The choice is
 * kept for the frame's session, because routing rewrites the address. `?embed=off` clears it, for
 * a full tab opened from the sidebar, which would otherwise inherit the session.
 *
 * In this mode the app shows `SidebarEmbedShell`: tabs for the chat, the CAD comments and the
 * threads, in place of the desktop's three columns.
 */
const STORAGE_KEY = "cadsense:embed";

function readSidebarEmbed(): boolean {
  if (typeof window === "undefined") return false;
  const asked = new URLSearchParams(window.location.search).get("embed");
  try {
    if (asked === "sidebar") window.sessionStorage.setItem(STORAGE_KEY, "sidebar");
    if (asked === "off") window.sessionStorage.removeItem(STORAGE_KEY);
    return window.sessionStorage.getItem(STORAGE_KEY) === "sidebar";
  } catch {
    // Storage can be unavailable. The mode then lasts until the address changes.
    return asked === "sidebar";
  }
}

export const isSidebarEmbed = readSidebarEmbed();

// Styles for the mode hang off this attribute (see "Sidebar embed" in index.css).
if (isSidebarEmbed) document.documentElement.dataset.embed = "sidebar";

/**
 * The extension page that frames this app (`desktop.html`), when one does. This app has no
 * extension APIs, so it talks to that page with messages, to and from this origin only. Chrome
 * lists a frame's ancestors, nearest first.
 */
const hostOrigin = (() => {
  if (typeof window === "undefined" || window.parent === window) return null;
  const origin = window.location.ancestorOrigins?.[0];
  return origin?.startsWith("chrome-extension://") ? origin : null;
})();

/**
 * Opens the app's current route in a tab of its own. Framed by the extension, it asks that page
 * to open the tab, which passes the server's token again: a tab opened from here would not get
 * this frame's session storage, which the browser partitions under the page around it.
 */
/** Whether the extension has put this sidebar inside an Onshape page, which can show and hide it. */
const inOnshapePage =
  hostOrigin !== null && window.location.ancestorOrigins?.[1] === "https://cad.onshape.com";

/**
 * Tells the Onshape page about its sidebar, through the extension page between them: "ready" once
 * the sidebar has drawn, so the page swaps its loading mark for this frame, and "close" to hide
 * the sidebar, which only that page can do.
 */
function tellOnshapePage(message: "ready" | "close") {
  if (inOnshapePage && hostOrigin)
    window.parent.postMessage({ cadsensePanel: message }, hostOrigin);
}
export const reportSidebarReady = () => tellOnshapePage("ready");
/** Hides the sidebar. Null where nothing can: the sidebar layout in a tab of its own. */
export const closeSidebar = inOnshapePage ? () => tellOnshapePage("close") : null;

export function openInFullTab() {
  if (hostOrigin)
    window.parent.postMessage({ cadsenseOpenTab: window.location.pathname }, hostOrigin);
  else window.open(`${window.location.pathname}?embed=off`, "_blank");
}

export interface OnshapeTab {
  readonly url: string;
  readonly title: string;
}

/** The document, workspace and tab ids in an Onshape tab's address. */
const ONSHAPE_TAB =
  /^https:\/\/cad\.onshape\.com\/documents\/([0-9a-f]{24})\/[wvm]\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i;

/** Names a tab of a document: the same for two addresses of it, whatever else they hold. */
export const onshapeTabKey = (tab: OnshapeTab) =>
  ONSHAPE_TAB.exec(tab.url)?.slice(1).join("/").toLowerCase() ?? tab.url;

const TAB_KEY = "cadsense:embed-onshape-tab";

/**
 * The Onshape tab the sidebar sits in: its address and title, from `?onshape=<url>&title=<title>`
 * on the frame's first address. Kept for the session like the mode itself.
 */
function readOnshapeTab(): OnshapeTab | null {
  if (!isSidebarEmbed) return null;
  const search = new URLSearchParams(window.location.search);
  const url = search.get("onshape");
  try {
    if (url) {
      const tab = { url, title: search.get("title") || "Onshape document" };
      window.sessionStorage.setItem(TAB_KEY, JSON.stringify(tab));
      return tab;
    }
    const kept: unknown = JSON.parse(window.sessionStorage.getItem(TAB_KEY) ?? "null");
    return typeof kept === "object" &&
      kept !== null &&
      "url" in kept &&
      typeof kept.url === "string" &&
      "title" in kept &&
      typeof kept.title === "string"
      ? { url: kept.url, title: kept.title }
      : null;
  } catch {
    return url ? { url, title: search.get("title") || "Onshape document" } : null;
  }
}

/**
 * The tab the Onshape page shows now. Onshape is a single-page app, so the user moves between
 * tabs and documents with no page load. The extension then sends the new tab here
 * (`cadsenseTab`), and `SidebarEmbedShell` decides when the sidebar follows.
 */
let shownOnshapeTab = readOnshapeTab();
const tabListeners = new Set<() => void>();

export const readShownOnshapeTab = () => shownOnshapeTab;
export function subscribeShownOnshapeTab(listener: () => void) {
  tabListeners.add(listener);
  return () => void tabListeners.delete(listener);
}

// Listens from the first script on, so a move made while the app starts is not missed.
if (isSidebarEmbed && hostOrigin)
  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.source !== window.parent || event.origin !== hostOrigin) return;
    const tab =
      typeof event.data === "object" && event.data !== null && "cadsenseTab" in event.data
        ? event.data.cadsenseTab
        : null;
    if (
      typeof tab !== "object" ||
      tab === null ||
      !("url" in tab) ||
      typeof tab.url !== "string" ||
      !ONSHAPE_TAB.test(tab.url) ||
      !("title" in tab) ||
      typeof tab.title !== "string"
    )
      return;
    shownOnshapeTab = { url: tab.url, title: tab.title || "Onshape document" };
    try {
      window.sessionStorage.setItem(TAB_KEY, JSON.stringify(shownOnshapeTab));
    } catch {
      // Storage can be unavailable. A reload then returns to the frame's first tab.
    }
    for (const listener of tabListeners) listener();
  });
