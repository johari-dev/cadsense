/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. The content script for cad.onshape.com. On an assembly or part studio tab it adds a
 * Cadsense logo button, which opens the extension's sidebar (`desktop.html`) docked at the right edge
 * of the Onshape page. The sidebar slides in at once with a loading shell, and its page fades in
 * over the shell when it has drawn. Its left edge drags to resize it, and the width is kept. While
 * it is open it follows the page to other tabs and documents (`follow`). On a document tab it
 * also keeps a port to the background, and does what only a script in the Onshape page can:
 *
 * - It reports which Onshape tab is open and whether the user is signed in, to the background and
 *   to the open sidebar. It asks Onshape (`sessioninfo`) at load, again when a relayed call is
 *   refused with 401 or 403, and again when the user comes back to the page, so a session that
 *   ended or a sign-in made in another tab shows. The background also gets the signed-in user's
 *   id, which the server can tie a call to: such a call runs here only while that user is
 *   signed in.
 * - It reads the names Onshape shows for the configuration the tab was opened in, once per
 *   configuration, and sends them to the sidebar's header (`tab-configuration.ts`).
 * - It makes Onshape API calls for the review. A fetch from here is same-origin, so it carries the
 *   user's Onshape session, and no API key is needed. `tab-calls.ts` makes them:
 *   `allowedOnshapeCall` decides which calls, and a call the server stopped waiting for is
 *   stopped here too.
 *
 * It connects as soon as the page shows a document tab, not at the first press of the button: the
 * desktop app reads Onshape through this page too, with no sidebar and no toolbar page open.
 *
 * While the sidebar is open, the Onshape page is squeezed into the space beside it rather than
 * covered: see `SQUEEZE_CSS`. The sidebar and the button sit on `<html>`, outside that space.
 *
 * Chrome loads content scripts as classic scripts, so `vite.content.config.ts` bundles this file
 * and what it imports into one. Everything it bundles goes into every Onshape page: import only
 * modules with no runtime dependencies, such as `@cadsense/contracts/onshapeUrls`, never
 * `@cadsense/contracts` itself or effect.
 *
 * After the extension is reloaded or removed, this script lives on in the page with no extension
 * behind it. It then takes its button and sidebar away and stops (`extensionGone`).
 */
import {
  ONSHAPE_API_BASE_PATH,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  onshapeSourceKey,
  onshapeTabKey,
} from "@cadsense/contracts/onshapeUrls";
import type { OnshapePageSession, SidebarEmbedMessage } from "@cadsense/contracts";
import {
  decodeSidebarEmbedMessage,
  type SidebarTab,
  sidebarEmbedSearch,
} from "@cadsense/contracts/sidebarEmbed";
import desktopLoadingMarkCss from "../../web/public/loading-logo.css?raw";

import { TAB_PORT_NAME } from "./ports.ts";
import type { TabMessage, TabRequest } from "./protocol.ts";
import { tabAddress } from "./tab-address.ts";
import { makeTabCalls } from "./tab-calls.ts";
import { makeConfigurationNames } from "./tab-configuration.ts";
import { followStep, type FollowState } from "./tab-follow.ts";

/**
 * The desktop app's loading mark styles, from its own file, scoped to the sidebar: they go into
 * the Onshape page, whose own classes they must not touch.
 */
const loadingMarkCss = desktopLoadingMarkCss.replaceAll(
  /(^|[\n,]\s*)\.loading-/g,
  "$1#cadsense-poc-panel .loading-",
);

const extensionOrigin = new URL(chrome.runtime.getURL("")).origin;
/**
 * The desktop app's color tokens, taken from `packages/ui/src/theme.css` when this script is built
 * (see `themeTokens` in `vite.config.ts`). A content script cannot load that stylesheet: it needs
 * Tailwind, and it would style the Onshape page.
 */
declare const __CADSENSE_THEME_TOKENS__: string;
/** The sidebar's docked width in pixels at first, and the range a drag may set. */
const PANEL_WIDTH = 480;
const MIN_PANEL_WIDTH = 360;
const MAX_PANEL_WIDTH = 900;
/** Onshape keeps at least this much of the window beside the sidebar. */
const MIN_PAGE_WIDTH = 480;
/** How long the sidebar takes to slide in or out, in milliseconds. */
const SLIDE_MS = 200;
/** Where the dragged width is kept, in `chrome.storage.local`. */
const WIDTH_KEY = "panelWidth";

/**
 * Fits the Onshape page beside the sidebar. Onshape lays itself out in `position: fixed` boxes
 * pinned to the window, so narrowing the page alone moves nothing. A transform on `<body>` makes
 * body the box those fixed elements are placed in, so all of Onshape, its dialogs and flyouts
 * included, lays out in the narrower body. Onshape resizes its 3D view on the resize event.
 * Measured on a public assembly in November 2026: the top bar, toolbar, tab strip and view cube
 * all reflowed, and the 3D canvas went from 1194 to 714 px wide.
 */
const SQUEEZE_CSS = `body{width:calc(100vw - var(--cadsense-panel-width, ${PANEL_WIDTH}px))!important;height:100vh!important;transform:translateZ(0)!important;overflow:hidden!important}`;
const squeeze = document.createElement("style");
squeeze.id = "cadsense-poc-squeeze";
squeeze.textContent = SQUEEZE_CSS;

/**
 * The document, workspace and tab ids in this page's address: what the sidebar is bound to.
 * Empty off a document's tab.
 */
const boundTo = () => onshapeTabKey(location.href) ?? "";
/**
 * The address this page was loaded at, which the browser keeps. A link to one configuration of
 * a tab names it here. `location.href` soon does not: Onshape takes `?configuration=` out of the
 * address once it has opened the tab.
 */
const loadedAt = performance.getEntriesByType("navigation")[0]?.name ?? location.href;
/**
 * The address of the tab this page shows, as the sidebar is told it: with the configuration the
 * tab was opened in (see `tab-address.ts`). The server keeps a project for each configuration.
 */
const shownTabAddress = () => tabAddress(location.href, loadedAt);
/** The name of the tab this page shows. An Onshape title is "Document | Tab". */
const tabTitle = () => {
  const at = document.title.indexOf(" | ");
  return at < 0 ? document.title : document.title.slice(at + 3);
};
/**
 * What this page knows of its tab's name, kept every poll whether the sidebar is open or not
 * (see `tab-follow.ts`). Onshape sets a tab's title a moment after its address, so for a moment
 * after a move `document.title` still names the previous tab.
 */
let page: FollowState = {
  bound: boundTo(),
  boundTitle: document.title,
  named: document.title.includes(" | "),
  waited: 0,
};
/**
 * Whether the page's title names the tab it shows now, not the previous one. A title that changed
 * since the last poll on the same tab is that tab's, as `followStep` would find at the next poll.
 */
const titleKnown = () =>
  page.bound === boundTo() && (page.named || document.title !== page.boundTitle);
/** The tab's name when it is known, else empty: the sidebar then waits for it. */
const knownTabTitle = () => (titleKnown() ? tabTitle() : "");
/**
 * The sidebar's page: `desktop.html`, which frames the desktop's web app from the real Cadsense
 * server in its one-column layout, bound to this tab's document. The tab's name becomes the
 * model's, so a name not known yet goes as none, and follows in a message.
 */
const panelUrl = (tab: SidebarTab) =>
  chrome.runtime.getURL(`desktop.html?${sidebarEmbedSearch(tab)}`);
/** The sidebar: its drag handle, the loading shell, and the frame with the sidebar's page. */
let panel: { readonly box: HTMLDivElement; readonly frame: HTMLIFrameElement } | null = null;
let open = false;
let background: chrome.runtime.Port | null = null;
/**
 * The page's Onshape sign-in, from `sessioninfo`. Null until Onshape has answered. `userId` is
 * the signed-in user's id in that answer, which the server can tie a call to. The sidebar gets
 * the sign-in and the name, not the id.
 */
let session: (OnshapePageSession & { readonly userId: string | null }) | null = null;
/** When Onshape last answered `sessioninfo`, as `Date.now()` gives it. */
let sessionAnsweredAt = 0;
/**
 * How long that answer stands for who is signed in, for a read that names its user. After it,
 * such a read asks Onshape again first. The page runs no timer for this.
 */
const SESSION_FRESH_MS = 30_000;
/** The user pressed the Cadsense button: the next tab sent to the sidebar says so (`opened`). */
let pressed = false;
/** The tab the sidebar was last told about, sent again when the sign-in changes. */
let told: SidebarTab | null = null;
let width = PANEL_WIDTH;
void chrome.storage.local.get(WIDTH_KEY).then((stored) => {
  const kept: unknown = stored[WIDTH_KEY];
  if (typeof kept === "number" && Number.isFinite(kept)) setWidth(kept);
});

/** Styles for the button and the sidebar, kept on `<html>` with them. The colors are the desktop
 * app's theme tokens, set on these two elements only, so the shell matches the page that fades in
 * over it and Onshape's own styles see none of them. The loading mark has the size and place of
 * the app's own, so the two read as one mark if both show. */
const pageStyles = document.createElement("style");
pageStyles.textContent = `${loadingMarkCss}

#cadsense-poc-button,#cadsense-poc-panel{${__CADSENSE_THEME_TOKENS__}}
#cadsense-poc-button{position:fixed;top:48px;right:16px;z-index:2147483647;display:flex;align-items:center;justify-content:center;width:36px;height:36px;padding:0;border:1px solid var(--app-theme-border);border-radius:10px;background:var(--app-theme-canvas);cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35);transition:transform 150ms ease,background-color 150ms ease}
#cadsense-poc-button:hover{background:var(--app-theme-toolbar-control-hover);transform:translateY(-1px)}
#cadsense-poc-button:active{transform:scale(.94)}
#cadsense-poc-button:focus-visible{outline:2px solid var(--app-theme-focus);outline-offset:2px}
#cadsense-poc-button img{width:22px;height:22px;border-radius:6px;display:block}
#cadsense-poc-panel{position:fixed;top:0;right:0;width:var(--cadsense-panel-width,${PANEL_WIDTH}px);height:100vh;z-index:2147483646;background:var(--app-theme-canvas);border-left:1px solid var(--app-theme-border);transform:translateX(100%);transition:transform ${SLIDE_MS}ms cubic-bezier(.2,.8,.2,1);box-shadow:-12px 0 32px rgba(0,0,0,.25)}
#cadsense-poc-panel[data-open]{transform:none}
#cadsense-poc-panel iframe{position:absolute;inset:0;width:100%;height:100%;border:0;opacity:0;transition:opacity 160ms ease}
#cadsense-poc-panel[data-ready] iframe{opacity:1}
#cadsense-poc-panel .cadsense-shell{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:var(--app-theme-text-muted);font:500 12px Inter,system-ui,sans-serif}
#cadsense-poc-panel .loading-mark{width:64px;height:64px}
#cadsense-poc-panel .cadsense-handle{position:absolute;top:0;bottom:0;left:-4px;width:8px;z-index:1;cursor:col-resize}
#cadsense-poc-panel .cadsense-handle::after{content:"";position:absolute;top:0;bottom:0;left:3px;width:2px;background:var(--app-theme-focus);opacity:0;transition:opacity 150ms ease}
#cadsense-poc-panel .cadsense-handle:hover::after,html[data-cadsense-resizing] .cadsense-handle::after{opacity:.8}
html[data-cadsense-resizing],html[data-cadsense-resizing] *{cursor:col-resize!important;user-select:none!important}
html[data-cadsense-resizing] #cadsense-poc-panel{transition:none}
html[data-cadsense-resizing] #cadsense-poc-panel iframe{pointer-events:none}
@media (prefers-reduced-motion:reduce){#cadsense-poc-panel,#cadsense-poc-panel iframe{transition:none}}
`;
document.documentElement.append(pageStyles);

// The Cadsense logo, in the desktop app's dark surface colors. Top right, under Onshape's top bar
// and above the view cube: at the bottom right it would cover Onshape's toolbar.
const button = document.createElement("button");
button.id = "cadsense-poc-button";
button.title = "Open Cadsense";
button.setAttribute("aria-label", "Open Cadsense");
const logo = document.createElement("img");
logo.src = chrome.runtime.getURL("icons/icon-48.png");
logo.alt = "";
button.append(logo);

const toBackground = (message: TabMessage) => background?.postMessage(message);

const panelOpen = () => open;

const report = () => {
  const onTab = boundTo() !== "";
  // The open sidebar has its own close button, so the Cadsense button hides while it is open.
  button.style.display = onTab && !panelOpen() ? "flex" : "none";
  toBackground({
    type: "tab",
    tab: {
      url: onTab ? location.href : null,
      title: document.title,
      signedIn: session?.signedIn ?? null,
      userId: session?.userId ?? null,
    },
  });
};

/**
 * The Onshape API calls this page makes for the server, each with the page's session, and
 * stopped when the server no longer waits for it (`tab-calls.ts`).
 */
const calls = makeTabCalls({
  fetch: (url, init) => fetch(url, init),
  send: toBackground,
  xsrfToken: () => {
    const cookie = /(?:^|; )XSRF-TOKEN=([^;]+)/.exec(document.cookie)?.[1];
    return cookie === undefined ? undefined : decodeURIComponent(cookie);
  },
  sessionRefused: () => void checkSession(),
  signedInUser: async (fresh) => {
    const ask = fresh || session === null || Date.now() - sessionAnsweredAt > SESSION_FRESH_MS;
    // An answer Onshape did not give leaves the user not known, whatever the page knew before.
    if (ask && !(await checkSession())) return null;
    return session?.userId ?? null;
  },
});

function connect() {
  background = chrome.runtime.connect({ name: TAB_PORT_NAME });
  background.onMessage.addListener((message: TabRequest) => calls.handle(message));
  background.onDisconnect.addListener(() => {
    background = null;
    // The background's worker stopped: the answers to the calls it gave have nowhere to go.
    calls.stopAll();
  });
  report();
  // Asked once at load, not on every reconnect after the background's worker stopped. A refused
  // call and the user's return to the page ask again (`checkSession`).
  if (session === null) void checkSession();
}

/** The account's name in a `sessioninfo` answer, if it has one. */
function sessionName(info: unknown): string | null {
  if (typeof info !== "object" || info === null) return null;
  const text = (key: string) => {
    const value: unknown = Reflect.get(info, key);
    return typeof value === "string" ? value.trim() : "";
  };
  return text("name") || [text("firstName"), text("lastName")].join(" ").trim() || null;
}

/**
 * The user's id in a `sessioninfo` answer, if it has one. Onshape's API description gives the
 * answer (`BTUserOAuth2SummaryInfo`) an `id`, "Id of the resource", beside the `name` above.
 */
function sessionUserId(info: unknown): string | null {
  if (typeof info !== "object" || info === null) return null;
  const id: unknown = Reflect.get(info, "id");
  return typeof id === "string" && id.trim() !== "" ? id.trim() : null;
}

let checking: Promise<boolean> | null = null;
/**
 * Asks Onshape whether this page is signed in, and gives whether Onshape answered. A signed-in
 * session gets its user, with a name and an id. A visitor on a public link gets 204 and no body.
 * Any other answer leaves what is known as it was. One question at a time: a burst of refused
 * calls asks once. Tells the background and the sidebar when the answer changed.
 */
function checkSession(): Promise<boolean> {
  checking ??= fetch(`${ONSHAPE_PUBLIC_STACK_ORIGIN}${ONSHAPE_API_BASE_PATH}/users/sessioninfo`)
    .then(async (response) => {
      if (response.status !== 200 && response.status !== 204) return false;
      const info: unknown =
        response.status === 200 ? await response.json().catch(() => null) : null;
      const next: NonNullable<typeof session> =
        response.status === 200
          ? { signedIn: true, name: sessionName(info), userId: sessionUserId(info) }
          : { signedIn: false, name: null, userId: null };
      sessionAnsweredAt = Date.now();
      if (
        session?.signedIn === next.signedIn &&
        session.name === next.name &&
        session.userId === next.userId
      )
        return true;
      session = next;
      report();
      if (told) tellSidebar(told, false);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      checking = null;
    });
  return checking;
}

// Back from another tab, perhaps the one where the user signed in to Onshape.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && background && !extensionGone()) void checkSession();
});

/**
 * Sets the sidebar's width: at most `MAX_PANEL_WIDTH` and what leaves Onshape `MIN_PAGE_WIDTH`
 * beside it, and never under `MIN_PANEL_WIDTH`, which wins in a window too small for both.
 */
function setWidth(next: number) {
  const widest = Math.max(
    MIN_PANEL_WIDTH,
    Math.min(MAX_PANEL_WIDTH, window.innerWidth - MIN_PAGE_WIDTH),
  );
  width = Math.round(Math.min(widest, Math.max(MIN_PANEL_WIDTH, next)));
  document.documentElement.style.setProperty("--cadsense-panel-width", `${width}px`);
}

/** Onshape resizes its 3D view on the resize event, once the sidebar has finished moving. */
const resizeOnshape = () => window.dispatchEvent(new Event("resize"));

/** Builds the sidebar: the shell shows at once, and the frame loads `desktop.html` behind it. */
function createPanel() {
  const box = document.createElement("div");
  box.id = "cadsense-poc-panel";
  const shell = document.createElement("div");
  shell.className = "cadsense-shell";
  // The desktop app's loading mark: the logo spinning on a spring, with two blurred trails.
  const mark = document.createElement("span");
  mark.className = "loading-mark";
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", "Loading Cadsense");
  for (const trail of [
    "loading-logo loading-motion-trail loading-motion-trail--far",
    "loading-logo loading-motion-trail",
    "loading-logo",
  ]) {
    const logo = document.createElement("img");
    logo.className = trail;
    logo.src = chrome.runtime.getURL("icons/app-icon.png");
    logo.alt = "";
    mark.append(logo);
  }
  shell.append(mark);
  const frame = document.createElement("iframe");
  told = { url: shownTabAddress(), title: knownTabTitle() };
  frame.src = panelUrl(told);
  // With no name yet, the name goes out once the title changes (see `follow`).
  following = { bound: boundTo(), boundTitle: document.title, named: titleKnown(), waited: 0 };
  frame.title = "Cadsense";
  // The app's copy buttons. A frame of another origin gets no clipboard unless its parent allows it.
  frame.allow = "clipboard-write";
  const handle = document.createElement("div");
  handle.className = "cadsense-handle";
  handle.title = "Drag to resize";
  // The drag. The frame is another page: a pointer that crosses onto it, as it does at once when
  // the sidebar is dragged narrower, would send its events there and this page would never see
  // the release. So while `html[data-cadsense-resizing]` is set the frame takes no pointer events
  // (see `pageStyles`) and the handle captures the pointer. The drag is kept in `dragging`, not
  // read from the capture, so it also ends when the browser drops the capture.
  let dragging: number | null = null;
  const endDrag = () => {
    if (dragging === null) return;
    const pointer = dragging;
    dragging = null;
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    delete document.documentElement.dataset.cadsenseResizing;
    void chrome.storage.local.set({ [WIDTH_KEY]: width });
    resizeOnshape();
  };
  const endDragOf = (event: PointerEvent) => {
    if (event.pointerId === dragging) endDrag();
  };
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragging = event.pointerId;
    handle.setPointerCapture(event.pointerId);
    document.documentElement.dataset.cadsenseResizing = "";
  });
  // On the window: with the capture gone the events go to whatever is under the pointer.
  window.addEventListener("pointermove", (event) => {
    if (event.pointerId === dragging) setWidth(window.innerWidth - event.clientX);
  });
  window.addEventListener("pointerup", endDragOf);
  window.addEventListener("pointercancel", endDragOf);
  handle.addEventListener("lostpointercapture", endDragOf);
  // The release can happen in another window, which this page never hears of.
  window.addEventListener("blur", endDrag);
  box.append(shell, frame, handle);
  // On <html>, so the transform on <body> does not pull it into the squeezed page.
  document.documentElement.append(box);
  return { box, frame };
}

/** What the sidebar was last told about the tab this page shows (see `tab-follow.ts`). */
let following: FollowState = { bound: "", boundTitle: "", named: true, waited: 0 };

/**
 * Tells the open sidebar which Onshape tab this page shows now, when the tab or its name changed.
 * The sidebar decides what to do: it switches at once, or asks first while its agent is working.
 * Onshape sets a tab's title a moment after its address. `followStep` decides when a move goes
 * out and whether it carries the name yet. `settled` sends at once, with the name only when the
 * page knows it (`titleKnown`). After a press of the Cadsense button it sends the tab even with
 * no move, marked `opened`, so the sidebar reviews it. The frame takes messages only once its app
 * has loaded. Returns whether it sent.
 */
function follow(settled: boolean): boolean {
  if (!panel || !open || !("ready" in panel.box.dataset)) {
    following = { ...following, waited: 0 };
    return false;
  }
  const step = followStep(following, { tab: boundTo(), title: document.title }, settled);
  following = step.state;
  const opened = pressed;
  pressed = false;
  if (step.send === null) {
    // A settled call with no move: `told` is this tab.
    if (opened && told) tellSidebar(told, true);
    return opened && told !== null;
  }
  // A settled move can come before Onshape has named the tab: it goes with no name, which
  // follows once the title changes.
  const named = step.send === "named" && titleKnown();
  if (step.send === "named" && !named) following = { ...following, named: false };
  tellSidebar({ url: shownTabAddress(), title: named ? tabTitle() : "" }, opened);
  return true;
}

/**
 * The names Onshape shows for the configuration each tab was opened in, read once per
 * configuration (`tab-configuration.ts`). When they come, the sidebar gets its tab again with
 * them, if it is still on that configuration.
 */
const configurationNames = makeConfigurationNames({
  fetch: (url, init) => fetch(url, init),
  named: (key) => {
    if (told && onshapeSourceKey(told.url) === key) tellSidebar(told, false);
  },
});

/**
 * Sends the sidebar's frame the tab it is on, with the page's sign-in once it is known, and the
 * names of the tab's configuration once Onshape has given them.
 */
function tellSidebar(tab: SidebarTab, opened: boolean) {
  told = tab;
  if (!panel || !("ready" in panel.box.dataset)) return;
  const names = configurationNames.of(tab.url);
  panel.frame.contentWindow?.postMessage(
    {
      cadsenseTab: {
        ...tab,
        ...(opened ? { opened: true } : {}),
        // The sidebar shows who is signed in by name. The id is for the server's calls only.
        ...(session === null
          ? {}
          : { session: { signedIn: session.signedIn, name: session.name } }),
        ...(names === undefined ? {} : { configurationNames: names }),
      },
    } satisfies SidebarEmbedMessage,
    extensionOrigin,
  );
}

/** Shows or hides the sidebar, and squeezes the Onshape page beside it while it shows. */
function setPanelOpen(next: boolean) {
  open = next;
  if (next) {
    panel ??= createPanel();
    const { box } = panel;
    // Opened again on another document or tab of it: the sidebar follows.
    follow(true);
    // One frame with the box in place off screen, so the slide in plays.
    requestAnimationFrame(() => (box.dataset.open = ""));
    document.documentElement.append(squeeze);
    setTimeout(resizeOnshape, SLIDE_MS);
  } else if (panel) {
    delete panel.box.dataset.open;
    squeeze.remove();
    resizeOnshape();
  }
  report();
}

button.addEventListener("click", () => {
  // The user asked for this tab: the sidebar reviews it, also when it only followed here before.
  if (!panelOpen()) pressed = true;
  setPanelOpen(!panelOpen());
});
document.documentElement.append(button);

// From the sidebar: "ready" once it has drawn, so its frame can show; "close" to hide it, which it
// cannot do itself because its frame belongs to this page.
window.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (!panel || event.source !== panel.frame.contentWindow || event.origin !== extensionOrigin)
    return;
  const message = decodeSidebarEmbedMessage(event.data);
  if (message === null || !("cadsensePanel" in message)) return;
  if (message.cadsensePanel === "ready") {
    panel.box.dataset.ready = "";
    // The page may have moved on while the frame loaded. The frame's address has no sign-in and
    // no configuration names, so it gets the tab again with what the page knows of them.
    if (!follow(true) && told) tellSidebar(told, false);
  }
  if (message.cadsensePanel === "close") setPanelOpen(false);
});

window.addEventListener("resize", () => {
  if (document.documentElement.style.getPropertyValue("--cadsense-panel-width")) setWidth(width);
});

/**
 * Whether the extension this script came from is gone: reloaded, updated or removed. Every
 * `chrome` call throws from then on, and a new copy of this script arrives with the next page
 * load.
 */
const extensionGone = () => !chrome.runtime?.id;

// Onshape is a single-page app: switching tabs or documents changes the URL with no page load.
let shown = `${location.href}\n${document.title}`;
const poll = setInterval(() => {
  if (extensionGone()) {
    // Stop for good, and take away what can no longer work, so nothing throws once a second.
    clearInterval(poll);
    if (panelOpen()) {
      squeeze.remove();
      resizeOnshape();
    }
    panel?.box.remove();
    button.remove();
    pageStyles.remove();
    return;
  }
  // Also after the page moved from Onshape's document list to a document, and after the
  // background's worker stopped and dropped the port.
  if (!background && boundTo() !== "") connect();
  // First what the page knows of its tab's name, which `follow` reads.
  page = followStep(page, { tab: boundTo(), title: document.title }, false).state;
  follow(false);
  const current = `${location.href}\n${document.title}`;
  if (current === shown) return;
  shown = current;
  report();
}, 1000);
if (boundTo() !== "") connect();
else report();
