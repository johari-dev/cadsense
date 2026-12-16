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

const TAB_KEY = "cadsense:embed-onshape-tab";

/**
 * The Onshape tab the sidebar sits in: its address and title, from `?onshape=<url>&title=<title>`
 * on the frame's first address. Kept for the session like the mode itself.
 */
function readOnshapeTab(): { readonly url: string; readonly title: string } | null {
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

export const embeddedOnshapeTab = readOnshapeTab();
