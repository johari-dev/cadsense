/**
 * The extension page that frames this app (`desktop.html`), and the messages the app sends it.
 * This app has no extension APIs, so it talks to that page with messages, to and from its origin
 * only. The kinds of message are `SidebarEmbedMessage` in contracts.
 */
import {
  fullTabSearch,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  type SidebarEmbedMessage,
} from "@cadsense/contracts";

/** The parts of `window` the sidebar embed reads. A test passes a plain object. */
export interface EmbedWindow {
  readonly location: {
    readonly search: string;
    /** The origins of the frames around this one, nearest first. Chrome only. */
    readonly ancestorOrigins?: ArrayLike<string>;
  };
  readonly parent: unknown;
  readonly sessionStorage: Pick<Storage, "getItem" | "setItem">;
  addEventListener(
    type: "message",
    listener: (event: {
      readonly source: unknown;
      readonly origin: string;
      readonly data: unknown;
    }) => void,
  ): void;
}

/** The origin of the extension page that frames `win`, or null when none does. */
export function embedHostOrigin(win: EmbedWindow): string | null {
  if (win.parent === win) return null;
  const origin = win.location.ancestorOrigins?.[0];
  return origin?.startsWith("chrome-extension://") ? origin : null;
}

const hostOrigin = typeof window === "undefined" ? null : embedHostOrigin(window);

/** Whether an extension page frames this app, in the sidebar layout or in a full tab. */
export const framedByExtension = hostOrigin !== null;

/** Whether the extension has put this sidebar inside an Onshape page, which can show and hide it. */
const inOnshapePage =
  hostOrigin !== null && window.location.ancestorOrigins?.[1] === ONSHAPE_PUBLIC_STACK_ORIGIN;

const toHost = (message: SidebarEmbedMessage) => {
  if (hostOrigin) window.parent.postMessage(message, hostOrigin);
};

/**
 * Tells the extension page how this app's connection to its server is doing: "connected" once
 * the app has it, "lost" when it has been gone for a while. The extension page then asks its host
 * whether the desktop closed or moved its server. `EmbedServerReport` decides when.
 */
export const reportServer = (server: "connected" | "lost") => toHost({ cadsenseServer: server });

/**
 * Tells the Onshape page, through the extension page between them, that the sidebar has drawn,
 * so the page swaps its loading mark for this frame.
 */
export const reportSidebarReady = () => {
  if (inOnshapePage) toHost({ cadsensePanel: "ready" });
};

/**
 * Hides the sidebar, which only the Onshape page around it can do. Null where nothing can: the
 * sidebar layout in a tab of its own.
 */
export const closeSidebar = inOnshapePage ? () => toHost({ cadsensePanel: "close" }) : null;

/**
 * Opens the app's route `path` in a tab of its own. Framed by the extension, it asks that page to
 * open the tab, which passes the server's token again: a tab opened from here would not get this
 * frame's session storage, which the browser partitions under the page around it. For the same
 * reason `path` must be a route the server knows, a thread and not a draft, since drafts live in
 * this frame's storage. Callers pick it with `fullTabTarget` in `sidebarEmbed.logic.ts`.
 */
export function openInFullTab(path: string) {
  if (hostOrigin) toHost({ cadsenseOpenTab: path });
  else window.open(`${path}?${fullTabSearch()}`, "_blank");
}
