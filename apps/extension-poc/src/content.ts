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
 * It must stay free of runtime imports: Chrome loads content scripts as classic scripts. The two
 * patterns and the chunk size below are repeated from `protocol.ts` for that reason.
 */
import type { TabMessage, TabRequest } from "./session-state.ts";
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
 * document while the sidebar is open, so the sidebar follows without a reload.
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
  if (typeof stored[WIDTH_KEY] === "number") setWidth(stored[WIDTH_KEY]);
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
  void fetch(`${ONSHAPE_ORIGIN}/api/v17/users/sessioninfo`).then((response) => {
    signedIn = response.status === 200;
    report();
  });
}

/** Sets the sidebar's width, kept inside the range and leaving Onshape room beside it. */
function setWidth(next: number) {
  width = Math.round(
    Math.min(MAX_PANEL_WIDTH, window.innerWidth - MIN_PAGE_WIDTH, Math.max(MIN_PANEL_WIDTH, next)),
  );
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
  bound = boundTo();
  boundTitle = document.title;
  frame.title = "Cadsense";
  // The app's copy buttons. A frame of another origin gets no clipboard unless its parent allows it.
  frame.allow = "clipboard-write";
  const handle = document.createElement("div");
  handle.className = "cadsense-handle";
  handle.title = "Drag to resize";
  // Pointer capture keeps the drag going over the frame, which would otherwise take the events.
  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    document.documentElement.dataset.cadsenseResizing = "";
  });
  handle.addEventListener("pointermove", (event) => {
    if (handle.hasPointerCapture(event.pointerId)) setWidth(window.innerWidth - event.clientX);
  });
  const finish = (event: PointerEvent) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    handle.releasePointerCapture(event.pointerId);
    delete document.documentElement.dataset.cadsenseResizing;
    void chrome.storage.local.set({ [WIDTH_KEY]: width });
    resizeOnshape();
  };
  handle.addEventListener("pointerup", finish);
  handle.addEventListener("pointercancel", finish);
  box.append(shell, frame, handle);
  // On <html>, so the transform on <body> does not pull it into the squeezed page.
  document.documentElement.append(box);
  return { box, frame };
}

/** The Onshape tab the sidebar was last told about, and the page's title at that moment. */
let bound = "";
let boundTitle = "";
/** Seconds the page's address has been ahead of the sidebar, waiting for its new title. */
let waited = 0;

/**
 * Tells the open sidebar which Onshape tab this page shows now, when that changed. The sidebar
 * decides what to do: it switches at once, or asks first while its agent is working.
 * Onshape sets a tab's title a moment after its address, so `settled: false` waits for the title
 * to change, two seconds at most. The frame takes messages only once its app has loaded.
 */
function follow(settled: boolean) {
  const next = boundTo();
  if (!panel || !open || !next || next === bound || !("ready" in panel.box.dataset)) {
    waited = 0;
    return;
  }
  if (!settled && document.title === boundTitle && ++waited < 3) return;
  waited = 0;
  bound = next;
  boundTitle = document.title;
  panel.frame.contentWindow?.postMessage(
    { cadsenseTab: { url: location.href, title: tabTitle() } } satisfies TabBindingMessage,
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

// Onshape is a single-page app: switching tabs or documents changes the URL with no page load.
let shown = `${location.href}\n${document.title}`;
setInterval(() => {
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
