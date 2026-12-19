/**
 * PROTOTYPE. The extension's service worker. It holds the one native host connection and passes
 * messages between the host and the extension's other parts:
 *
 *   desktop.html -- open_backend --------+
 *                                         +-- here -- native messaging -- host/host.ts
 *   content.ts in an Onshape tab -- port -+
 *
 * - `desktop.html` asks where the real Cadsense server is. The host finds the desktop app's (or,
 *   in its standalone mode, starts one) and answers. Each ask goes to the host again, because
 *   the desktop may have closed or restarted its server since the last one.
 * - Each Onshape call the host asks for goes to the content script of an Onshape tab, which makes
 *   it with that page's signed-in session.
 *
 * What goes where is decided in `broker.ts`, which knows nothing of Chrome. This file gives it
 * Chrome's ports and decides who may connect: the server's token goes only to the extension's own
 * pages, and Onshape calls only to a content script in a cad.onshape.com page. Both listeners
 * check the sender's origin.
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
import { PAGE_PORT_NAME, TAB_PORT_NAME } from "./ports.ts";
import {
  HOST_NAME,
  HostMessage,
  MIN_DESKTOP_VERSION,
  OWN_PROTOCOL,
  readHello,
  type TabMessage,
} from "./protocol.ts";

const decodeHostMessage = Schema.decodeUnknownSync(HostMessage);

/** This extension's release, as the package wrote it (`version_name`), else Chrome's version. */
const manifest = chrome.runtime.getManifest();
const extensionVersion = manifest.version_name ?? manifest.version;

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
});

// Only the content script in a cad.onshape.com page gets Onshape calls to make. A port's name is
// whatever its opener wrote, so the sender's origin decides. An extension page (`desktop.html`)
// holds a port for as long as it is open, which is all that port is for: the host stays while a
// page is open.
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
  const tab = broker.tabConnected(tabId, port);
  port.onMessage.addListener((message: TabMessage) => tab.received(message));
  port.onDisconnect.addListener(tab.disconnected);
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
