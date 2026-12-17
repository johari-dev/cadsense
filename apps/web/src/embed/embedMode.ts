/**
 * Whether this page is the Cadsense sidebar inside another app's page (the browser extension
 * frames it beside Onshape). The frame's first address carries `?embed=sidebar`. The choice is
 * kept for the frame's session, because routing rewrites the address. `?embed=off` clears it, for
 * a full tab opened from the sidebar, which would otherwise inherit the session.
 *
 * In this mode the app shows `SidebarEmbedShell`: tabs for the chat, the model, the CAD comments
 * and the threads, in place of the desktop's three columns. `embedHost.ts` talks to the extension page
 * around it, and `onshapeTabStore.ts` follows the Onshape tab it sits in.
 */
import { readEmbedSearch } from "@cadsense/contracts";

const STORAGE_KEY = "cadsense:embed";

function readSidebarEmbed(): boolean {
  if (typeof window === "undefined") return false;
  const asked = readEmbedSearch(window.location.search).embed;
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
