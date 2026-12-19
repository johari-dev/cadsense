/**
 * PROTOTYPE. The desktop app in a browser tab: the desktop's own web app, served by the real
 * Cadsense server the desktop app runs, which the extension's native host finds. This page asks
 * the background for the server, then frames the app with the pages' credential (never the
 * server's own token) in the URL fragment, where the app's `desktopAuth.ts` takes it. Until the
 * server answers it shows the desktop's loading mark. With no server it shows a card that says
 * why: Cadsense desktop is not installed, or it is not running, or one side is too old for the
 * other and must be updated (`update-card.ts`, from the handshake). With a desktop older than this
 * extension that still works, the app is told so (`desktopUpdate` in its query), and the sidebar
 * says to update it.
 *
 * A framed app whose server goes away, because the desktop closed or started its server again,
 * would be a dead frame. The app itself says when that happens (`cadsenseServer: "lost"`): it
 * holds a connection to the server and knows when it is gone. This page then asks the host where
 * the server is now, and starts over unless it is the same one (`recheckServer`): it ends on the
 * new server, or on the card. An app that never says it connected, such as a browser error page
 * in the frame, gets the same check once, `APP_START_LIMIT_MS` after the frame loaded. This page
 * sends the server nothing itself, and runs no repeating timer.
 *
 * It is also the Onshape sidebar's page (`?embed=sidebar`), framed by `content.ts`. The app runs
 * in the server's origin and has no extension APIs, so this page carries its messages:
 *
 * - From the Onshape page to the app: the tab the page shows now (`cadsenseTab`).
 * - From the app to the Onshape page: the sidebar has drawn, or asks to be closed
 *   (`cadsensePanel`).
 * - From the app to the background: open the app in a full tab (`cadsenseOpenTab`). The new tab
 *   is this page again, at `?path=<the app's route>`, so it gets a credential of its own.
 * - From the app to this page: how its server connection is doing (`cadsenseServer`).
 *
 * `@cadsense/contracts/sidebarEmbed` holds these messages and the addresses.
 */
import type { SidebarEmbedMessage } from "@cadsense/contracts";
import { ONSHAPE_PUBLIC_STACK_ORIGIN } from "@cadsense/contracts/onshapeUrls";
import {
  CADSENSE_DESKTOP_DOWNLOAD_URL,
  withDesktopUpdate,
} from "@cadsense/contracts/desktopUpdate";
import { decodeSidebarEmbedMessage, embeddedAppUrl } from "@cadsense/contracts/sidebarEmbed";
import desktopLoadingMarkCss from "../../web/public/loading-logo.css?raw";

import type { OpenTabRequest } from "./background.ts";
import { PAGE_PORT_NAME } from "./ports.ts";
import type { BackendAnswer } from "./protocol.ts";
import { updateCard } from "./update-card.ts";

/** The desktop app's color tokens, from `packages/ui/src/theme.css` (see `vite.config.ts`). */
declare const __CADSENSE_THEME_TOKENS__: string;

const style = document.createElement("style");
style.textContent = `${desktopLoadingMarkCss}
:root{${__CADSENSE_THEME_TOKENS__}}
html,body{margin:0;height:100%;background:var(--app-theme-canvas);color:var(--app-theme-text-muted);font:13px Inter,system-ui,sans-serif}
#status{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;text-align:center;padding:24px}
/* The size and place of the app's own loading mark, which shows next. */
#status .loading-mark{width:64px;height:64px}
#status .card{max-width:360px;padding:20px 24px;border:1px solid var(--app-theme-border);border-radius:12px;background:var(--app-theme-surface-raised);display:flex;flex-direction:column;gap:8px}
#status .card h1{margin:0;font-size:15px;font-weight:600;color:var(--app-theme-text)}
#status .card p{margin:0;line-height:1.5;overflow-wrap:anywhere}
#status .card a{color:var(--app-theme-accent-text)}
#status .card .actions{display:flex;gap:8px;justify-content:center;margin-top:4px}
#status .card button{font:inherit;font-size:12.5px;padding:5px 12px;border-radius:8px;border:1px solid var(--app-theme-border);background:transparent;color:var(--app-theme-text);cursor:pointer}
#status .card button:focus-visible{outline:2px solid var(--app-theme-focus);outline-offset:2px}
#app{position:fixed;inset:0;width:100%;height:100%;border:0}
/* Laid out but invisible while it loads, so the app measures its real width on first render. */
#app[data-loading]{visibility:hidden}`;
document.head.append(style);

const status = document.getElementById("status")!;
const app = document.getElementById("app") as HTMLIFrameElement;

/** The desktop's loading mark: the logo spinning on a spring, with two blurred trails. */
function loadingMark() {
  const mark = document.createElement("span");
  mark.className = "loading-mark";
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", "Starting Cadsense");
  for (const trail of [
    "loading-logo loading-motion-trail loading-motion-trail--far",
    "loading-logo loading-motion-trail",
    "loading-logo",
  ]) {
    const logo = document.createElement("img");
    logo.className = trail;
    logo.src = "/icons/app-icon.png";
    logo.alt = "";
    mark.append(logo);
  }
  return mark;
}

/**
 * A plain card in place of the loading mark: a title, one line, a link if there is one, and the
 * actions: Try again reloads this page; Close, in the Onshape sidebar only, closes the sidebar so
 * the card never traps the page.
 */
function card(
  title: string,
  line: string,
  link?: { readonly text: string; readonly href: string },
) {
  const box = document.createElement("div");
  box.className = "card";
  const heading = document.createElement("h1");
  heading.textContent = title;
  const text = document.createElement("p");
  text.textContent = line;
  box.append(heading, text);
  if (link) {
    const anchor = document.createElement("a");
    anchor.textContent = link.text;
    anchor.href = link.href;
    anchor.target = "_blank";
    anchor.rel = "noreferrer";
    box.append(anchor);
  }
  const actions = document.createElement("div");
  actions.className = "actions";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Try again";
  retry.addEventListener("click", () => location.reload());
  actions.append(retry);
  if (window.parent !== window) {
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "Close";
    close.addEventListener("click", () => toPage({ cadsensePanel: "close" }));
    actions.append(close);
  }
  box.append(actions);
  return box;
}

/** The card for each reason the background gives for having no server. */
function failureCard(failure: Extract<BackendAnswer, { ok: false }>) {
  if (failure.reason === "desktop_too_old" || failure.reason === "extension_too_old") {
    const { title, line, getDesktop } = updateCard(failure);
    return card(
      title,
      line,
      getDesktop
        ? { text: "Get Cadsense desktop", href: CADSENSE_DESKTOP_DOWNLOAD_URL }
        : undefined,
    );
  }
  if (failure.reason === "not_installed")
    return card(
      "Cadsense desktop isn't installed",
      "This extension shows the Cadsense desktop app. Install it, then reload this page.",
      { text: "Get Cadsense desktop", href: CADSENSE_DESKTOP_DOWNLOAD_URL },
    );
  if (failure.reason === "desktop_not_running")
    return card(
      "Cadsense desktop isn't running",
      "Open Cadsense on this computer, then try again.",
    );
  if (failure.reason === "server_failed")
    return card(
      "Cadsense desktop is installed, but its server did not start",
      `The reason is in host.log, in the extension's data folder. ${failure.message}`,
    );
  return card(
    "Cadsense desktop stopped before it answered",
    `The reason is in host.log, in the extension's data folder. ${failure.message}`,
  );
}

/** To the Onshape page this sidebar sits in, if it sits in one. */
const toPage = (message: Extract<SidebarEmbedMessage, { cadsensePanel: unknown }>) => {
  if (window.parent !== window) window.parent.postMessage(message, ONSHAPE_PUBLIC_STACK_ORIGIN);
};

/**
 * Held for as long as this page is open, and opened before the first ask. It tells the
 * background that an extension page is open, so the host stays: in standalone mode the server
 * this page frames stops with the host. It carries no messages. If the background's worker
 * starts again the port is gone, and the next ask starts the host if it must.
 */
const pagePort = chrome.runtime.connect({ name: PAGE_PORT_NAME });
// A page the browser keeps for the back button is not open. After the extension is reloaded or
// removed this page goes too, and then every `chrome` call throws: the port went with the
// extension, and there is nothing to close.
window.addEventListener("pagehide", () => {
  if (chrome.runtime?.id) pagePort.disconnect();
});

/**
 * Asks the background, and through it the host, where the server is now. `credential` is the one
 * this page has, which the host answers with again, marked `stale` when the server no longer
 * accepts it.
 */
const openBackend = (credential?: string): Promise<BackendAnswer> =>
  chrome.runtime.sendMessage({ type: "open_backend", ...(credential ? { credential } : {}) });

/**
 * How long the app in a loaded frame gets to say it has connected to its server. A working app
 * says so within a second or two of loading. A frame that holds a browser error page, because the
 * server went away between the host's answer and the load, never does.
 */
const APP_START_LIMIT_MS = 20_000;

let rechecking = false;
/**
 * Asks the host where the server is now, and starts this page over unless the host still proves
 * the server `framed` and that it still accepts this page's credential. Starting over shows the
 * desktop's new server, or the card that says why there is none. The host proves a server before
 * it names it, so an app that only lost its connection for a while, to a server that is still
 * there, is left alone. A server that started again in the same place has forgotten the
 * credential, so the host says it is stale, issuing nothing, and the page starts over and asks
 * for a new one. One check at a time.
 */
async function recheckServer(framed: Extract<BackendAnswer, { ok: true }>) {
  if (rechecking) return;
  rechecking = true;
  try {
    const now = await openBackend(framed.token);
    if (
      !now.ok ||
      now.stale === true ||
      now.httpUrl !== framed.httpUrl ||
      now.token !== framed.token
    )
      location.reload();
  } finally {
    rechecking = false;
  }
}

status.replaceChildren(loadingMark());
const answer = await openBackend();
if (answer.ok) {
  const server = new URL(answer.httpUrl);
  // This page's own query goes on to the app: `?embed=sidebar` asks for its one-column sidebar
  // layout, and `&onshape=<url>&title=<name>` binds that to an Onshape tab's document. `path` is
  // this page's own: the route to open the app at. With features off because the desktop is
  // older than this extension, the app is told so, and the sidebar says to update it.
  const search =
    answer.desktop.lacks.length > 0
      ? withDesktopUpdate(location.search, answer.desktop.version ?? "")
      : location.search;
  app.src = embeddedAppUrl({ server: server.href, search, token: answer.token });
  let loaded = false;
  /** The one wait for the app in a frame that just loaded to say it has connected. */
  let startLimit: ReturnType<typeof setTimeout> | undefined;
  app.addEventListener("load", () => {
    loaded = true;
    status.hidden = true;
    delete app.dataset.loading;
    document.body.dataset.backend = "ready";
    // The Onshape page shows its own loading mark until the sidebar has drawn, which the app
    // reports. This is for an app that never does: the frame shows anyway, with what it has.
    setTimeout(() => toPage({ cadsensePanel: "ready" }), 10_000);
    clearTimeout(startLimit);
    startLimit = setTimeout(() => void recheckServer(answer), APP_START_LIMIT_MS);
  });

  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    const message = decodeSidebarEmbedMessage(event.data);
    if (message === null) return;
    // From the app in the frame, and only from the server this page loaded it from.
    if (event.source === app.contentWindow && event.origin === server.origin) {
      if ("cadsenseServer" in message) {
        // The app has started, so the wait for that is over.
        clearTimeout(startLimit);
        if (message.cadsenseServer === "lost") void recheckServer(answer);
      }
      if ("cadsensePanel" in message) toPage(message);
      if ("cadsenseOpenTab" in message)
        void chrome.runtime.sendMessage({
          type: "open_desktop_tab",
          path: message.cadsenseOpenTab,
        } satisfies OpenTabRequest);
      return;
    }
    // From the Onshape page this sidebar sits in. Any script in that page can send this, so it
    // carries nothing but an Onshape tab's address and name, which the page decides anyway.
    if (
      "cadsenseTab" in message &&
      loaded &&
      window.parent !== window &&
      event.source === window.parent &&
      event.origin === ONSHAPE_PUBLIC_STACK_ORIGIN
    )
      app.contentWindow?.postMessage(message, server.origin);
  });
} else {
  status.replaceChildren(failureCard(answer));
  document.body.dataset.backend = "error";
  // The Onshape page keeps the frame hidden until the sidebar says it has drawn: the card has.
  toPage({ cadsensePanel: "ready" });
  document.body.dataset.backendReason = answer.reason;
}
