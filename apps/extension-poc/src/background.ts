/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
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
 *   it with that page's signed-in session. `relayTab` picks the tab.
 *
 * The server's token goes only to the extension's own pages, and Onshape calls only to a content
 * script in a cad.onshape.com page: both listeners check the sender's origin.
 *
 * An open port keeps a service worker alive, so the host connection lasts as long as an Onshape
 * tab or the host stays connected.
 *
 * Clicking the toolbar button opens `desktop.html` in a tab.
 */
import { ONSHAPE_PUBLIC_STACK_ORIGIN } from "@cadsense/contracts/onshapeUrls";
import { fullTabSearch, isAppPath } from "@cadsense/contracts/sidebarEmbed";
import * as Schema from "effect/Schema";

import { relayTab } from "./onshape-relay.ts";
import {
  type BackendAnswer,
  type ExtensionMessage,
  HOST_NAME,
  HostMessage,
  type TabInfo,
  type TabMessage,
  type TabRequest,
} from "./protocol.ts";

/**
 * Onshape tabs whose content script has connected, by tab id, with the ids of the Onshape calls
 * each is making.
 */
const tabs = new Map<
  number,
  { readonly port: chrome.runtime.Port; info: TabInfo; readonly calls: Set<string> }
>();
let host: chrome.runtime.Port | null = null;

const toHost = (message: ExtensionMessage) => host?.postMessage(message);

function onHostMessage(message: HostMessage) {
  switch (message.type) {
    case "onshape_request": {
      const chosen = relayTab(tabs.values(), message.url);
      if (!chosen)
        return toHost({
          type: "onshape_response",
          id: message.id,
          status: 0,
          contentType: null,
          retryAfter: null,
          noTab: true,
        });
      if (chosen.fallback)
        console.warn(
          `No Onshape tab shows the document of ${new URL(message.url).pathname}. The call goes through the signed-in tab "${chosen.tab.info.title}".`,
        );
      const { type: _type, ...request } = message;
      chosen.tab.calls.add(message.id);
      return chosen.tab.port.postMessage({ type: "fetch", request } satisfies TabRequest);
    }
    case "backend":
    case "backend_failed": {
      const answer: BackendAnswer =
        message.type === "backend"
          ? { ok: true, httpUrl: message.httpUrl, token: message.token }
          : { ok: false, reason: message.reason ?? "server_failed", message: message.message };
      for (const respond of backendWaiters.splice(0)) respond(answer);
      return;
    }
  }
}

const decodeHostMessage = Schema.decodeUnknownSync(HostMessage);

/**
 * Starts the native host if it is not running. Chrome starts it when the port opens. When the
 * browser finds no host, or the host goes away, the port disconnects, and every page still
 * waiting for the server gets that as its answer.
 */
function connectHost() {
  if (host) return;
  const port = chrome.runtime.connectNative(HOST_NAME);
  host = port;
  port.onMessage.addListener((raw: unknown) => onHostMessage(decodeHostMessage(raw)));
  port.onDisconnect.addListener(() => {
    // Chrome's own text, such as "Specified native messaging host not found."
    const message = chrome.runtime.lastError?.message ?? "The native host disconnected.";
    if (host === port) host = null;
    const answer: BackendAnswer = {
      ok: false,
      reason: /not found/i.test(message) ? "not_installed" : "host_stopped",
      message,
    };
    for (const respond of backendWaiters.splice(0)) respond(answer);
  });
}

function onTabConnected(port: chrome.runtime.Port) {
  const tabId = port.sender?.tab?.id;
  if (tabId === undefined) return;
  const info: TabInfo = { url: null, title: "", signedIn: null };
  const entry = { port, info, calls: new Set<string>() };
  tabs.set(tabId, entry);
  port.onDisconnect.addListener(() => {
    if (tabs.get(tabId) === entry) tabs.delete(tabId);
    // A tab closed mid-call: its calls fail now, not at the server's deadline.
    for (const id of entry.calls)
      toHost({ type: "onshape_response", id, status: 0, contentType: null, retryAfter: null });
    entry.calls.clear();
  });
  port.onMessage.addListener((message: TabMessage) => {
    if (message.type === "tab") {
      entry.info = message.tab;
    } else if (message.type === "fetched") {
      if (message.status === 0) entry.calls.delete(message.id);
      const { type: _type, ...answer } = message;
      toHost({ type: "onshape_response", ...answer });
    } else {
      if (message.last) entry.calls.delete(message.id);
      const { type: _type, ...chunk } = message;
      toHost({ type: "onshape_chunk", ...chunk });
    }
  });
}

// Only the content script in a cad.onshape.com page gets Onshape calls to make. A port's name is
// whatever its opener wrote, so the sender's origin decides.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "onshape-tab" && port.sender?.origin === ONSHAPE_PUBLIC_STACK_ORIGIN)
    onTabConnected(port);
  else port.disconnect();
});

/** From `desktop.html`: open the desktop app in a tab of its own, at the route `path`. */
export interface OpenTabRequest {
  readonly type: "open_desktop_tab";
  readonly path: string;
}

/** Pages waiting for the real Cadsense server, answered when the host reports it. */
const backendWaiters: Array<(answer: BackendAnswer) => void> = [];

// From `desktop.html`. One request, one answer: it asks where the real Cadsense server is. Or,
// for the app it frames as a sidebar: open the app in a tab of its own, at the same route.
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  // Only the extension's own pages may ask, not a content script in a web page: the answer to
  // `open_backend` holds the server's token.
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
