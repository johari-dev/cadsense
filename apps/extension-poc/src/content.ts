/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. The content script for cad.onshape.com. On an assembly or part studio tab it adds a
 * Cadsense logo button, which opens the extension's sidebar (`panel.html`) docked at the right edge
 * of the Onshape page. The sidebar slides in at once with a loading shell, and its page fades in
 * over the shell when it has drawn. Its left edge drags to resize it, and the width is kept. From the first press of that button it also keeps a port to the background,
 * and does the two things only a script in the Onshape page can:
 *
 * - It reports which Onshape tab is open and whether the user is signed in.
 * - It makes Onshape API calls for the review. A fetch from here is same-origin, so it carries the
 *   user's Onshape session, and no API key is needed.
 *
 * Nothing connects before the button is pressed: most Onshape pages are never reviewed.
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

const TAB_URL =
  /^https:\/\/cad\.onshape\.com\/documents\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}/i;
const API_PREFIX = "https://cad.onshape.com/api/";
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
const panelUrl = () => {
  const at = document.title.indexOf(" | ");
  const title = at < 0 ? document.title : document.title.slice(at + 3);
  return chrome.runtime.getURL(
    `desktop.html?embed=sidebar&onshape=${encodeURIComponent(location.href)}&title=${encodeURIComponent(title)}`,
  );
};
/** The sidebar: its drag handle, the loading shell, and the frame with the sidebar's page. */
let panel: { readonly box: HTMLDivElement; readonly frame: HTMLIFrameElement } | null = null;
let open = false;
let background: chrome.runtime.Port | null = null;
let signedIn: boolean | null = null;
let width = PANEL_WIDTH;
void chrome.storage.local.get(WIDTH_KEY).then((stored) => {
  if (typeof stored[WIDTH_KEY] === "number") setWidth(stored[WIDTH_KEY]);
});

/** Styles for the button and the sidebar, kept on `<html>` with them. The sidebar's colors are
 * the desktop app's canvas and border, so the shell matches the page that fades in over it. */
const pageStyles = document.createElement("style");
pageStyles.textContent = `${loadingMarkCss}

#cadsense-poc-button{position:fixed;top:48px;right:16px;z-index:2147483647;display:flex;align-items:center;justify-content:center;width:36px;height:36px;padding:0;border:1px solid #3a3a3d;border-radius:10px;background:#1c1c1f;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35);transition:transform 150ms ease,background-color 150ms ease}
#cadsense-poc-button:hover{background:#26262a;transform:translateY(-1px)}
#cadsense-poc-button:active{transform:scale(.94)}
#cadsense-poc-button img{width:22px;height:22px;border-radius:6px;display:block}
#cadsense-poc-panel{position:fixed;top:0;right:0;width:var(--cadsense-panel-width,${PANEL_WIDTH}px);height:100vh;z-index:2147483646;background:#18181a;border-left:1px solid #2a2a2e;transform:translateX(100%);transition:transform ${SLIDE_MS}ms cubic-bezier(.2,.8,.2,1);box-shadow:-12px 0 32px rgba(0,0,0,.25)}
#cadsense-poc-panel[data-open]{transform:none}
#cadsense-poc-panel iframe{position:absolute;inset:0;width:100%;height:100%;border:0;opacity:0;transition:opacity 160ms ease}
#cadsense-poc-panel[data-ready] iframe{opacity:1}
#cadsense-poc-panel .cadsense-shell{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:#8c8c90;font:500 12px Inter,system-ui,sans-serif}
#cadsense-poc-panel .loading-mark{width:48px;height:48px}
#cadsense-poc-panel .cadsense-handle{position:absolute;top:0;bottom:0;left:-4px;width:8px;z-index:1;cursor:col-resize}
#cadsense-poc-panel .cadsense-handle::after{content:"";position:absolute;top:0;bottom:0;left:3px;width:2px;background:#7dbbff;opacity:0;transition:opacity 150ms ease}
#cadsense-poc-panel .cadsense-handle:hover::after,html[data-cadsense-resizing] .cadsense-handle::after{opacity:.8}
html[data-cadsense-resizing],html[data-cadsense-resizing] *{cursor:col-resize!important;user-select:none!important}
html[data-cadsense-resizing] #cadsense-poc-panel{transition:none}
@media (prefers-reduced-motion:reduce){#cadsense-poc-panel,#cadsense-poc-panel iframe{transition:none}#cadsense-poc-panel .cadsense-dots i{animation:none}}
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
  // Only Onshape's API, so the extension cannot use this page's session for anything else.
  if (!request.url.startsWith(API_PREFIX)) return failed();
  try {
    // Onshape's own client echoes this cookie in a header on requests that change something.
    const xsrf = /(?:^|; )XSRF-TOKEN=([^;]+)/.exec(document.cookie)?.[1];
    const response = await fetch(request.url, {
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
  void fetch(`${API_PREFIX}v17/users/sessioninfo`).then((response) => {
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
  frame.title = "Cadsense";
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

/** What the sidebar's frame was last loaded for. */
let bound = "";

/** Shows or hides the sidebar, and squeezes the Onshape page beside it while it shows. */
function setPanelOpen(next: boolean) {
  open = next;
  if (next) {
    panel ??= createPanel();
    const { box } = panel;
    // Opened again on another document or tab of it: the sidebar follows.
    if (bound !== boundTo()) {
      delete box.dataset.ready;
      panel.frame.src = panelUrl();
      bound = boundTo();
    }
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
  if (!background) connect();
  setPanelOpen(!panelOpen());
});
document.documentElement.append(button);

window.addEventListener("message", (event: MessageEvent<Partial<PanelMessage>>) => {
  if (
    !panel ||
    event.source !== panel.frame.contentWindow ||
    event.origin !== new URL(chrome.runtime.getURL("")).origin
  )
    return;
  if (event.data.cadsensePanel === "ready") panel.box.dataset.ready = "";
  if (event.data.cadsensePanel === "close") setPanelOpen(false);
});

window.addEventListener("resize", () => {
  if (document.documentElement.style.getPropertyValue("--cadsense-panel-width")) setWidth(width);
});

// Onshape is a single-page app: switching tabs or documents changes the URL with no page load.
let shown = `${location.href}\n${document.title}`;
setInterval(() => {
  const current = `${location.href}\n${document.title}`;
  if (current === shown) return;
  shown = current;
  report();
}, 1000);
report();
