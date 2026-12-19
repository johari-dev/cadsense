/**
 * PROTOTYPE. The extension's service worker. It holds the one native host connection, makes the
 * Onshape calls the host asks for, and answers the extension's pages:
 *
 *   desktop.html -- open_backend --+
 *                                   +-- here -- native messaging -- host/host.ts
 *   cad.onshape.com <-- fetch -----+
 *
 * - `desktop.html` asks where the real Cadsense server is. The host finds the desktop app's (or,
 *   in its standalone mode, starts one) and answers. Each ask goes to the host again, because
 *   the desktop may have closed or restarted its server since the last one.
 * - Each Onshape call the host asks for is made here, with this browser's Onshape cookies
 *   (`onshape-calls.ts`). No Onshape tab takes part, so a tab that is frozen, reloading or
 *   closed changes nothing. The extension may reach cad.onshape.com because its content script
 *   runs there, and it reads the XSRF cookie through `chrome.cookies`.
 * - Who is signed in to Onshape comes from Onshape's `sessioninfo`, asked from here
 *   (`onshape-session.ts`): when the worker starts, when a call names its user, and when Onshape
 *   refuses a call's session. The host is told each change.
 *
 * What goes where is decided in `broker.ts`, which knows nothing of Chrome. This file gives it
 * Chrome's ports and decides who may connect: the server's token goes only to the extension's own
 * pages, and only a content script in a cad.onshape.com page counts as an Onshape tab. Both
 * listeners check the sender's origin.
 *
 * The host runs from the first Onshape document tab on, with no page open: the server can then
 * read Onshape through this browser for a sync started in the desktop app. It is let go when the
 * last tab and the last extension page have closed (`broker.ts`).
 *
 * An open port keeps a service worker alive, so the host connection lasts as long as an Onshape
 * tab or the host stays connected.
 *
 * Clicking the toolbar button opens `desktop.html` in a tab.
 */
import { ONSHAPE_PUBLIC_STACK_ORIGIN } from "@cadsense/contracts/onshapeUrls";
import { fullTabSearch, isAppPath } from "@cadsense/contracts/sidebarEmbed";
import * as Schema from "effect/Schema";

import { makeBroker } from "./broker.ts";
import { makeOnshapeCalls } from "./onshape-calls.ts";
import { makeOnshapeSession } from "./onshape-session.ts";
import { PAGE_PORT_NAME, TAB_PORT_NAME } from "./ports.ts";
import {
  HOST_NAME,
  HostMessage,
  MIN_DESKTOP_VERSION,
  OWN_PROTOCOL,
  readHello,
} from "./protocol.ts";

const decodeHostMessage = Schema.decodeUnknownSync(HostMessage);

/** This extension's release, as the package wrote it (`version_name`), else Chrome's version. */
const manifest = chrome.runtime.getManifest();
const extensionVersion = manifest.version_name ?? manifest.version;

/** Who is signed in to Onshape in this browser. The broker tells the host each change. */
const session = makeOnshapeSession({
  fetch: (url, init) => fetch(url, init),
  changed: (next) => broker.reportUser(next.signedIn ? next.userId : null),
});

const broker = makeBroker({
  // What this extension says it is in its `hello`. See "The handshake" in `protocol.ts`.
  extension: {
    ...OWN_PROTOCOL,
    version: extensionVersion,
    minPeerVersion: MIN_DESKTOP_VERSION ?? extensionVersion,
  },
  // Chrome starts the host when the port opens. When the browser finds no host, or the host goes
  // away, the port disconnects.
  connectHost: (on) => {
    const port = chrome.runtime.connectNative(HOST_NAME);
    port.onMessage.addListener((raw: unknown) => {
      // A `hello` is read leniently first, so a newer host that changed a field of it is judged
      // by its protocol number, not taken for a host from before the handshake.
      const hello = readHello(raw);
      on.message(hello === null ? decodeHostMessage(raw) : { type: "hello", ...hello });
    });
    port.onDisconnect.addListener(() =>
      // Chrome's own text, such as "Specified native messaging host not found."
      on.disconnected(chrome.runtime.lastError?.message ?? "The native host disconnected."),
    );
    return port;
  },
  calls: makeOnshapeCalls({
    fetch: (url, init) => fetch(url, init),
    // Onshape's own client sends this cookie back in a header on each POST. The background has
    // no `document.cookie`: the cookie is read through Chrome.
    xsrfToken: async () => {
      const cookie = await chrome.cookies
        .get({ url: ONSHAPE_PUBLIC_STACK_ORIGIN, name: "XSRF-TOKEN" })
        .catch(() => null);
      return cookie === null ? undefined : decodeURIComponent(cookie.value);
    },
    session: {
      signedInUser: session.signedInUser,
      refused: () => void session.check(),
    },
  }),
});

// The host is told who is signed in from the start, not only once a call asks.
void session.check();

// A content script in a cad.onshape.com document tab holds a port for as long as its tab shows a
// document, and an extension page (`desktop.html`) for as long as it is open. Neither carries
// messages: the host runs while one is open. A port's name is whatever its opener wrote, so the
// sender's origin decides.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === PAGE_PORT_NAME && port.sender?.origin === location.origin)
    return port.onDisconnect.addListener(broker.pageConnected().disconnected);
  const tabId = port.sender?.tab?.id;
  if (
    port.name !== TAB_PORT_NAME ||
    port.sender?.origin !== ONSHAPE_PUBLIC_STACK_ORIGIN ||
    tabId === undefined
  )
    return port.disconnect();
  port.onDisconnect.addListener(broker.tabConnected(tabId).disconnected);
});

/** From `desktop.html`: open the desktop app in a tab of its own, at the route `path`. */
export interface OpenTabRequest {
  readonly type: "open_desktop_tab";
  readonly path: string;
}

// From `desktop.html`. One request, one answer: it asks where the real Cadsense server is. Or,
// for the app it frames as a sidebar: open the app in a tab of its own, at the same route.
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  // Only the extension's own pages may ask, not a content script in a web page: the answer to
  // `open_backend` holds the pages' credential for the server.
  if (sender.origin !== location.origin) return false;
  if (typeof message !== "object" || message === null || !("type" in message)) return false;
  if (message.type === "open_desktop_tab") {
    if ("path" in message && isAppPath(message.path))
      void chrome.tabs.create({
        // `embed=off`: the desktop layout, whatever the app's storage says about a sidebar.
        url: chrome.runtime.getURL(`desktop.html?${fullTabSearch(message.path)}`),
      });
    return false;
  }
  if (message.type !== "open_backend") return false;
  broker.openBackend(
    respond,
    "credential" in message && typeof message.credential === "string"
      ? message.credential
      : undefined,
  );
  // The answer comes later, from the host.
  return true;
});

// The toolbar button opens the desktop app, served by the real Cadsense server.
chrome.action.onClicked.addListener(() => {
  void chrome.tabs.create({ url: chrome.runtime.getURL("desktop.html") });
});
