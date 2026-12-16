/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. The extension's service worker. It holds the one native host connection and passes
 * messages between the host and the extension's other parts:
 *
 *   desktop.html -- open_backend --------+
 *                                         +-- here -- native messaging -- host/host.ts
 *   content.ts in an Onshape tab -- port -+
 *
 * - `desktop.html` asks where the real Cadsense server is. The host starts it and answers.
 * - Each Onshape call the host asks for goes to the content script of an Onshape tab, which makes
 *   it with that page's signed-in session.
 *
 * An open port keeps a service worker alive, so the host connection lasts as long as an Onshape
 * tab or the host stays connected.
 *
 * Clicking the toolbar button opens `desktop.html` in a tab.
 */
import * as Schema from "effect/Schema";

import {
  type BackendAnswer,
  type ExtensionMessage,
  HOST_NAME,
  HostMessage,
  type TabInfo,
  type TabMessage,
  type TabRequest,
} from "./protocol.ts";

/** Onshape tabs whose content script has connected, by tab id. */
const tabs = new Map<number, { readonly port: chrome.runtime.Port; info: TabInfo }>();
/**
 * The tab whose session answers Onshape calls about a document no tab shows: the first Onshape
 * tab that connected.
 */
let relayTabId: number | null = null;
let host: chrome.runtime.Port | null = null;

const toHost = (message: ExtensionMessage) => host?.postMessage(message);

function onHostMessage(message: HostMessage) {
  switch (message.type) {
    case "onshape_request": {
      // The tab showing the document the call is about makes it.
      const documentId = /\/d\/([0-9a-f]{24})\//i.exec(message.url)?.[1];
      const showing = documentId
        ? [...tabs.values()].find((entry) => entry.info.url?.includes(`/documents/${documentId}/`))
        : undefined;
      const tab = showing ?? (relayTabId === null ? undefined : tabs.get(relayTabId));
      if (!tab)
        return toHost({
          type: "onshape_response",
          id: message.id,
          status: 0,
          contentType: null,
          retryAfter: null,
        });
      const { type: _type, ...request } = message;
      return tab.port.postMessage({ type: "fetch", request } satisfies TabRequest);
    }
    case "backend":
    case "backend_failed": {
      const answer: BackendAnswer =
        message.type === "backend"
          ? { ok: true, httpUrl: message.httpUrl, token: message.token }
          : { ok: false, message: message.message };
      for (const respond of backendWaiters.splice(0)) respond(answer);
      return;
    }
  }
}

const decodeHostMessage = Schema.decodeUnknownSync(HostMessage);

/** Starts the native host if it is not running. Chrome starts it when the port opens. */
function connectHost() {
  if (host) return;
  const port = chrome.runtime.connectNative(HOST_NAME);
  host = port;
  port.onMessage.addListener((raw: unknown) => onHostMessage(decodeHostMessage(raw)));
  port.onDisconnect.addListener(() => {
    host = null;
  });
}

function onTabConnected(port: chrome.runtime.Port) {
  const tabId = port.sender?.tab?.id;
  if (tabId === undefined) return;
  const entry = { port, info: { url: null, title: "", signedIn: null } as TabInfo };
  tabs.set(tabId, entry);
  relayTabId ??= tabId;
  port.onDisconnect.addListener(() => {
    if (tabs.get(tabId) === entry) tabs.delete(tabId);
    if (relayTabId === tabId) relayTabId = null;
  });
  port.onMessage.addListener((message: TabMessage) => {
    if (message.type === "tab") {
      entry.info = message.tab;
    } else if (message.type === "fetched") {
      const { type: _type, ...answer } = message;
      toHost({ type: "onshape_response", ...answer });
    } else {
      const { type: _type, ...chunk } = message;
      toHost({ type: "onshape_chunk", ...chunk });
    }
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "onshape-tab") onTabConnected(port);
});

/** From `desktop.html`: open the desktop app in a tab of its own, at the route `path`. */
export interface OpenTabRequest {
  readonly type: "open_desktop_tab";
  readonly path: string;
}

/**
 * A route of the app: a path on its own server, with no query, fragment or other host.
 * `desktop.ts` repeats this check where it builds the app's address.
 */
const isAppPath = (path: unknown): path is string =>
  typeof path === "string" && /^\/(?![/\\])[^?#\\]*$/.test(path);

/** Pages waiting for the real Cadsense server, answered when the host reports it. */
const backendWaiters: Array<(answer: BackendAnswer) => void> = [];

// From `desktop.html`. One request, one answer: it asks where the real Cadsense server is. Or,
// for the app it frames as a sidebar: open the app in a tab of its own, at the same route.
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (typeof message !== "object" || message === null || !("type" in message)) return false;
  if (message.type === "open_desktop_tab") {
    // Only the extension's own pages may ask, not a content script in a web page.
    const fromPage = sender.url?.startsWith(chrome.runtime.getURL("")) === true;
    if (fromPage && "path" in message && isAppPath(message.path))
      void chrome.tabs.create({
        // `embed=off`: the desktop layout, whatever the app's storage says about a sidebar.
        url: chrome.runtime.getURL(
          `desktop.html?embed=off&path=${encodeURIComponent(message.path)}`,
        ),
      });
    return false;
  }
  if (message.type !== "open_backend") return false;
  backendWaiters.push(respond);
  connectHost();
  toHost({ type: "open_backend" });
  // The answer comes later, from the host.
  return true;
});

// The toolbar button opens the desktop app, served by the real Cadsense server.
chrome.action.onClicked.addListener(() => {
  void chrome.tabs.create({ url: chrome.runtime.getURL("desktop.html") });
});
