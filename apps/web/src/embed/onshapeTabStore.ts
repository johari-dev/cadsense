/**
 * The Onshape tab the page around the sidebar shows, and the page's Onshape sign-in. Onshape is a
 * single-page app, so the user moves between tabs and documents with no page load. The extension
 * then sends the new tab here (`cadsenseTab`), and `SidebarEmbedShell` decides when the sidebar
 * follows. It sends the same tab again when its name changes, with an empty name when Onshape has
 * not named it yet, when the page's sign-in changes, and when Onshape's names for the tab's
 * configuration have come.
 *
 * `createOnshapeTabStore` builds the store for a window, the way `selectPlatform` builds the
 * platform, so a test passes its own. `shownOnshapeTab` is the app's one store.
 */
import {
  type OnshapeConfigurationName,
  onshapeSourceKey,
  type OnshapePageSession,
  readEmbedSearch,
  SidebarEmbedMessage,
} from "@cadsense/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type EmbedWindow, embedHostOrigin } from "./embedHost";
import { isSidebarEmbed } from "./embedMode";

export interface OnshapeTab {
  /**
   * The tab's address as the Onshape page reports it. It names a configuration
   * (`?configuration=`) when the tab was opened in one.
   */
  readonly url: string;
  /**
   * The tab's name. Null while Onshape has not named it: the page moved to the tab and its title
   * is still the previous tab's. The name follows in a second message for the same tab.
   */
  readonly title: string | null;
  /**
   * Whether the user asked to review this tab: the sidebar first opened on it, the user pressed
   * the Cadsense button on it, or pressed Review in the sidebar. Only such a tab gets a project
   * and a download by itself. A tab the open sidebar merely followed to waits for Review.
   */
  readonly asked: boolean;
  /**
   * Onshape's names and display values for the configuration `url` names, once the Onshape page
   * has read them. The header shows the address's own text until then (`openedInConfiguration`).
   */
  readonly configurationNames?: ReadonlyArray<OnshapeConfigurationName>;
}

/** A tab's name to show, with a stand-in until Onshape has named it. */
export const onshapeTabName = (tab: Pick<OnshapeTab, "title">) => tab.title ?? "Onshape document";

/**
 * Names the CAD source a tab's address shows (`onshapeSourceKey`): the tab and the configuration
 * the address names. The same for two spellings of one address. Another configuration of a tab
 * is another source, with a project of its own on the server, so the sidebar moves to it as it
 * moves to another tab. The key only tells a move from none. It never picks a project: the
 * server does, from the address (`useOnshapeTabProject`).
 */
export const tabKey = (tab: Pick<OnshapeTab, "url">) => onshapeSourceKey(tab.url) ?? tab.url;

/**
 * The tab the sidebar is on after the page shows `shown`, and whether that is a move to another
 * tab. The sidebar follows the page: at once to a new name for its own tab, and to another tab
 * unless the agent is working on the open thread (`running`). Then it stays, and the shell asks
 * the user instead. A tab once asked for stays asked: a later message for it (its name, the
 * page's sign-in) does not take back a Review the user pressed.
 */
export function nextBoundTab(
  bound: OnshapeTab | null,
  shown: OnshapeTab | null,
  running: boolean,
): { readonly tab: OnshapeTab | null; readonly moved: boolean } {
  if (!shown) return { tab: bound, moved: false };
  // The same tab again only brings a new name for it: Onshape named it late, or the user renamed it.
  if (bound !== null && tabKey(shown) === tabKey(bound))
    return { tab: { ...shown, asked: shown.asked || bound.asked }, moved: false };
  return running ? { tab: bound, moved: false } : { tab: shown, moved: true };
}

export interface OnshapeTabStore {
  /** The tab the Onshape page shows now. Null outside an Onshape sidebar. */
  readonly read: () => OnshapeTab | null;
  /** The page's Onshape sign-in. Null until the page has asked Onshape, and outside a sidebar. */
  readonly readSession: () => OnshapePageSession | null;
  /** Calls `listener` after each change. Returns the call that stops it. */
  readonly subscribe: (listener: () => void) => () => void;
}

/** Where the tab is kept, so a reload of the frame comes back to it. */
const STORAGE_KEY = "cadsense:embed-onshape-tab";
const decodeMessage = Schema.decodeUnknownOption(SidebarEmbedMessage);
const decodeKept = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      url: Schema.String,
      title: Schema.NullOr(Schema.String),
      // Missing in a tab kept before reviews were asked for.
      asked: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

/**
 * The store of the tab shown around `win`, or one that is always null when `win` is not the
 * sidebar (`sidebar` false). It starts at the tab of the frame's first address
 * (`?onshape=<url>&title=<title>`), which the user opened the sidebar on, or the one kept for the
 * session, and listens for moves from the extension page that frames it, from that page's origin
 * only. It listens from creation on, so a move made while the app starts is not missed.
 */
export function createOnshapeTabStore(win: EmbedWindow | null, sidebar: boolean): OnshapeTabStore {
  if (!win || !sidebar)
    return { read: () => null, readSession: () => null, subscribe: () => () => undefined };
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
    // An empty name is a tab Onshape had not named when the button was pressed: its name follows
    // in a message, and the binding waits for it before it names a project.
    shown = { url: first.url, title: first.title || null, asked: true };
    keep(shown);
  } else {
    try {
      shown = Option.match(decodeKept(win.sessionStorage.getItem(STORAGE_KEY)), {
        onNone: () => null,
        onSome: (kept) => ({ url: kept.url, title: kept.title, asked: kept.asked ?? false }),
      });
    } catch {
      shown = null;
    }
  }
  let session: OnshapePageSession | null = null;

  const listeners = new Set<() => void>();
  const hostOrigin = embedHostOrigin(win);
  if (hostOrigin)
    win.addEventListener("message", (event) => {
      if (event.source !== win.parent || event.origin !== hostOrigin) return;
      const message = Option.getOrNull(decodeMessage(event.data));
      if (message === null || !("cadsenseTab" in message)) return;
      const { url, title, opened, session: next, configurationNames } = message.cadsenseTab;
      const sameTab = shown !== null && tabKey(shown) === tabKey({ url });
      shown = {
        url,
        title: title || null,
        asked: opened === true || (sameTab && shown !== null && shown.asked),
        ...(configurationNames ? { configurationNames } : {}),
      };
      if (next) session = next;
      keep(shown);
      for (const listener of listeners) listener();
    });

  return {
    read: () => shown,
    readSession: () => session,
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
