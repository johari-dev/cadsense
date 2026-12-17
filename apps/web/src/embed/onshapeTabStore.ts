/**
 * The Onshape tab the page around the sidebar shows. Onshape is a single-page app, so the user
 * moves between tabs and documents with no page load. The extension then sends the new tab here
 * (`cadsenseTab`), and `SidebarEmbedShell` decides when the sidebar follows. It sends the same tab
 * again when its name changes, and with an empty name when Onshape has not named it yet.
 *
 * `createOnshapeTabStore` builds the store for a window, the way `selectPlatform` builds the
 * platform, so a test passes its own. `shownOnshapeTab` is the app's one store.
 */
import { onshapeTabKey, readEmbedSearch, SidebarEmbedMessage } from "@cadsense/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type EmbedWindow, embedHostOrigin } from "./embedHost";
import { isSidebarEmbed } from "./embedMode";

export interface OnshapeTab {
  readonly url: string;
  /**
   * The tab's name. Null while Onshape has not named it: the page moved to the tab and its title
   * is still the previous tab's. The name follows in a second message for the same tab.
   */
  readonly title: string | null;
}

/** A tab's name to show, with a stand-in until Onshape has named it. */
export const onshapeTabName = (tab: OnshapeTab) => tab.title ?? "Onshape document";

/** Names a tab of a document: the same for two addresses of it, whatever else they hold. */
export const tabKey = (tab: OnshapeTab) => onshapeTabKey(tab.url) ?? tab.url;

/**
 * The tab the sidebar is on after the page shows `shown`, and whether that is a move to another
 * tab. The sidebar follows the page: at once to a new name for its own tab, and to another tab
 * unless the agent is working on the open thread (`running`). Then it stays, and the shell asks
 * the user instead.
 */
export function nextBoundTab(
  bound: OnshapeTab | null,
  shown: OnshapeTab | null,
  running: boolean,
): { readonly tab: OnshapeTab | null; readonly moved: boolean } {
  if (!shown) return { tab: bound, moved: false };
  // The same tab again only brings a new name for it: Onshape named it late, or the user renamed it.
  if (bound !== null && tabKey(shown) === tabKey(bound)) return { tab: shown, moved: false };
  return running ? { tab: bound, moved: false } : { tab: shown, moved: true };
}

export interface OnshapeTabStore {
  /** The tab the Onshape page shows now. Null outside an Onshape sidebar. */
  readonly read: () => OnshapeTab | null;
  /** Calls `listener` after each change. Returns the call that stops it. */
  readonly subscribe: (listener: () => void) => () => void;
}

/** Where the tab is kept, so a reload of the frame comes back to it. */
const STORAGE_KEY = "cadsense:embed-onshape-tab";
const decodeMessage = Schema.decodeUnknownOption(SidebarEmbedMessage);
const decodeKept = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String, title: Schema.NullOr(Schema.String) })),
);

/**
 * The store of the tab shown around `win`, or one that is always null when `win` is not the
 * sidebar (`sidebar` false). It starts at the tab of the frame's first address
 * (`?onshape=<url>&title=<title>`), or the one kept for the session, and listens for moves from
 * the extension page that frames it, from that page's origin only. It listens from creation on,
 * so a move made while the app starts is not missed.
 */
export function createOnshapeTabStore(win: EmbedWindow | null, sidebar: boolean): OnshapeTabStore {
  if (!win || !sidebar) return { read: () => null, subscribe: () => () => undefined };
  const keep = (tab: OnshapeTab) => {
    try {
      win.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(tab));
    } catch {
      // Storage can be unavailable. A reload then returns to the frame's first tab.
    }
  };
  const first = readEmbedSearch(win.location.search).onshapeTab;
  let shown: OnshapeTab | null = null;
  if (first) {
    shown = { url: first.url, title: first.title || "Onshape document" };
    keep(shown);
  } else {
    try {
      shown = Option.getOrNull(decodeKept(win.sessionStorage.getItem(STORAGE_KEY)));
    } catch {
      shown = null;
    }
  }

  const listeners = new Set<() => void>();
  const hostOrigin = embedHostOrigin(win);
  if (hostOrigin)
    win.addEventListener("message", (event) => {
      if (event.source !== win.parent || event.origin !== hostOrigin) return;
      const message = Option.getOrNull(decodeMessage(event.data));
      if (message === null || !("cadsenseTab" in message)) return;
      shown = { url: message.cadsenseTab.url, title: message.cadsenseTab.title || null };
      keep(shown);
      for (const listener of listeners) listener();
    });

  return {
    read: () => shown,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** The tab the Onshape page around this app shows. */
export const shownOnshapeTab = createOnshapeTabStore(
  typeof window === "undefined" ? null : window,
  isSidebarEmbed,
);
