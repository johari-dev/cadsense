/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. The content script for cad.onshape.com. On an assembly or part studio tab it adds a
 * Cadsense logo button, which opens the extension's sidebar (`panel.html`) docked at the right edge
 * of the Onshape page. The sidebar slides in at once with a loading shell, and its page fades in
 * over the shell when it has drawn. Its left edge drags to resize it, and the width is kept. While
 * it is open it follows the page to other tabs and documents (`follow`). On a document tab it
 * also keeps a port to the background, and does the two things only a script in the Onshape page
 * can:
 *
 * - It reports which Onshape tab is open and whether the user is signed in.
 * - It makes Onshape API calls for the review. A fetch from here is same-origin, so it carries the
 *   user's Onshape session, and no API key is needed. `allowedCall` decides which calls.
 *
 * It connects as soon as the page shows a document tab, not at the first press of the button: the
 * desktop app in the toolbar's tab reads Onshape through this page too, with no sidebar open.
 *
 * While the sidebar is open, the Onshape page is squeezed into the space beside it rather than
 * covered: see `SQUEEZE_CSS`. The sidebar and the button sit on `<html>`, outside that space.
 *
 * Chrome loads content scripts as classic scripts, which cannot import anything, so
 * `vite.content.config.ts` builds this file and what it imports into one. Keep the imports small:
 * the two patterns and the chunk size below are repeated from `protocol.ts`, which would bring
 * its own imports along.
 *
 * After the extension is reloaded or removed, this script lives on in the page with no extension
 * behind it. It then takes its button and sidebar away and stops (`extensionGone`).
 */
import type { TabMessage, TabRequest } from "./session-state.ts";
import { followStep, type FollowState } from "./tab-follow.ts";
import desktopLoadingMarkCss from "../../web/public/loading-logo.css?raw";

/**
 * The desktop app's loading mark styles, from its own file, scoped to the sidebar: they go into
 * the Onshape page, whose own classes they must not touch.
 */
const loadingMarkCss = desktopLoadingMarkCss.replaceAll(
  /(^|[\n,]\s*)\.loading-/g,
  "$1#cadsense-poc-panel .loading-",
);

const extensionOrigin = new URL(chrome.runtime.getURL("")).origin;
const TAB_URL =
  /^https:\/\/cad\.onshape\.com\/documents\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}/i;
const ONSHAPE_ORIGIN = "https://cad.onshape.com";
/**
 * The only calls that change anything at Onshape: starting an export of an assembly or part
 * studio. The same two endpoints the server allows (`readJson` in
 * `apps/server/src/onshape/OnshapeConnections.ts`).
 */
const EXPORT_PATH =
  /^\/api\/v\d+\/(?:assemblies|partstudios)\/d\/[0-9a-f]{24}\/[wv]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}\/(?:export\/gltf|translations)$/;
/**
 * The desktop app's color tokens, taken from `packages/ui/src/theme.css` when this script is built
 * (see `themeTokens` in `vite.config.ts`). A content script cannot load that stylesheet: it needs
 * Tailwind, and it would style the Onshape page.
 */
declare const __CADSENSE_THEME_TOKENS__: string;
const CHUNK_BYTES = 3 * 1024 * 1024;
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
 * From the sidebar: "ready" once it has drawn, so its frame can show; "close" to hide it, which
 * it cannot do itself because its frame belongs to this page.
 */
export interface PanelMessage {
  readonly cadsensePanel: "close" | "ready";
}

/**
 * To the sidebar: the Onshape tab this page shows now. Sent when the user moves to another tab or
 * document while the sidebar is open, so the sidebar follows without a reload, and again when
 * that tab's name changes. An empty title means Onshape has not named the tab yet: the name
 * follows in a second message.
 */
export interface TabBindingMessage {
  readonly cadsenseTab: { readonly url: string; readonly title: string };
}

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

/** The document, workspace and tab ids in this page's address: what the sidebar is bound to. */
const boundTo = () => TAB_URL.exec(location.href)?.[0] ?? "";
/**
 * The sidebar's page: `desktop.html`, which frames the desktop's web app from the real Cadsense
 * server in its one-column layout, bound to this tab's document. An Onshape title is
 * "Document | Tab"; the tab's name becomes the model's.
 */
const tabTitle = () => {
  const at = document.title.indexOf(" | ");
  return at < 0 ? document.title : document.title.slice(at + 3);
};
const panelUrl = () =>
  chrome.runtime.getURL(
    `desktop.html?embed=sidebar&onshape=${encodeURIComponent(location.href)}&title=${encodeURIComponent(tabTitle())}`,
  );
/** The sidebar: its drag handle, the loading shell, and the frame with the sidebar's page. */
let panel: { readonly box: HTMLDivElement; readonly frame: HTMLIFrameElement } | null = null;
let open = false;
let background: chrome.runtime.Port | null = null;
let signedIn: boolean | null = null;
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
  const onTab = TAB_URL.test(location.href);
  // The open sidebar has its own close button, so the Cadsense button hides while it is open.
  button.style.display = onTab && !panelOpen() ? "flex" : "none";
  toBackground({
    type: "tab",
    tab: { url: onTab ? location.href : null, title: document.title, signedIn },
  });
};

/** Base64 of a byte range, built in pieces so the argument list stays small. */
const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
};

/**
 * The address to fetch for a call the host asked for, or null when this page must refuse it. The
 * call runs with the user's Onshape session, so this is the check that counts: only Onshape's
 * versioned API, only reads, and the two export endpoints for POST. The address is parsed first,
 * so `/api/../signout` and `/api/%2e%2e/signout` are judged as `/signout`, which is refused. The
 * parsed address is the one fetched.
 */
function allowedCall(method: string, raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.origin !== ONSHAPE_ORIGIN || url.username || url.password) return null;
  if (!/^\/api\/v\d+\//.test(url.pathname)) return null;
  // An encoded slash hides a `..` from the parser. Onshape's server may still decode it.
  const hidden = url.pathname.split("/").some((segment) => {
    try {
      return decodeURIComponent(segment)
        .split(/[\\/]/)
        .some((part) => part === "." || part === "..");
    } catch {
      return true;
    }
  });
  if (hidden) return null;
  if (method === "GET") return url.href;
  return method === "POST" && EXPORT_PATH.test(url.pathname) ? url.href : null;
}

/** Makes one Onshape API call with this page's session and sends the answer back in pieces. */
async function relay({ request }: TabRequest) {
  const failed = () =>
    toBackground({
      type: "fetched",
      id: request.id,
      status: 0,
      contentType: null,
      retryAfter: null,
    });
  const url = allowedCall(request.method, request.url);
  if (!url) return failed();
  try {
    // Onshape's own client echoes this cookie in a header on requests that change something.
    const xsrf = /(?:^|; )XSRF-TOKEN=([^;]+)/.exec(document.cookie)?.[1];
    const response = await fetch(url, {
      method: request.method,
      headers: {
        Accept: request.accept,
        ...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(xsrf ? { "X-XSRF-TOKEN": decodeURIComponent(xsrf) } : {}),
      },
      ...(request.body === undefined ? {} : { body: request.body }),
    });
    const body = new Uint8Array(await response.arrayBuffer());
    toBackground({
      type: "fetched",
      id: request.id,
      status: response.status,
      contentType: response.headers.get("content-type"),
      retryAfter: response.headers.get("retry-after"),
    });
    for (let start = 0; start === 0 || start < body.length; start += CHUNK_BYTES)
      toBackground({
        type: "chunk",
        id: request.id,
        data: toBase64(body.subarray(start, start + CHUNK_BYTES)),
        last: start + CHUNK_BYTES >= body.length,
      });
  } catch {
    failed();
  }
}

function connect() {
  background = chrome.runtime.connect({ name: "onshape-tab" });
  background.onMessage.addListener((message: TabRequest) => void relay(message));
  background.onDisconnect.addListener(() => {
    background = null;
  });
  report();
  // A signed-in session gets its user here. A visitor on a public link gets 204 and no body.
  // Asked once per page load, not on every reconnect after the background's worker stopped:
  // signing in or out of Onshape loads the page again.
  if (signedIn !== null) return;
  void fetch(`${ONSHAPE_ORIGIN}/api/v17/users/sessioninfo`).then((response) => {
    signedIn = response.status === 200;
    report();
  });
}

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

/** Builds the sidebar: the shell shows at once, and the frame loads `panel.html` behind it. */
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
  frame.src = panelUrl();
  following = { bound: boundTo(), boundTitle: document.title, named: true, waited: 0 };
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
 * out and whether it carries the name yet. `settled` sends at once. The frame takes messages
 * only once its app has loaded.
 */
function follow(settled: boolean) {
  if (!panel || !open || !("ready" in panel.box.dataset)) {
    following = { ...following, waited: 0 };
    return;
  }
  const step = followStep(following, { tab: boundTo(), title: document.title }, settled);
  following = step.state;
  if (step.send === null) return;
  panel.frame.contentWindow?.postMessage(
    {
      cadsenseTab: { url: location.href, title: step.send === "named" ? tabTitle() : "" },
    } satisfies TabBindingMessage,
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

button.addEventListener("click", () => setPanelOpen(!panelOpen()));
document.documentElement.append(button);

window.addEventListener("message", (event: MessageEvent<Partial<PanelMessage>>) => {
  if (!panel || event.source !== panel.frame.contentWindow || event.origin !== extensionOrigin)
    return;
  if (event.data.cadsensePanel === "ready") {
    panel.box.dataset.ready = "";
    // The page may have moved on while the frame loaded.
    follow(true);
  }
  if (event.data.cadsensePanel === "close") setPanelOpen(false);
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
  if (!background && TAB_URL.test(location.href)) connect();
  follow(false);
  const current = `${location.href}\n${document.title}`;
  if (current === shown) return;
  shown = current;
  report();
}, 1000);
if (TAB_URL.test(location.href)) connect();
else report();
