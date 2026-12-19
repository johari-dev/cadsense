/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. What the background decides, apart from Chrome: it holds the one native host
 * connection and passes messages between the host, the Onshape tabs and the extension's pages.
 * `background.ts` gives it Chrome's ports and checks who may connect. Tests give it stand-ins.
 *
 *   const broker = makeBroker({ connectHost });         // connectHost starts the native host
 *   const tab = broker.tabConnected(tabId, port);       // a content script's port
 *   tab.received(message); tab.disconnected();
 *   broker.openBackend(respond);                        // a page asks where the server is
 *
 * Hidden behind that:
 *
 * - Each `open_backend` goes to the host, which the broker starts if it is not running. When the
 *   browser finds no host, or the host goes away, every page still waiting gets that as its
 *   answer.
 * - Each Onshape call the host asks for goes to one tab, chosen by `relayTab`. With none, the
 *   host is told so (status 0, `noTab`).
 * - A call belongs to the host connection that asked for it and the tab that took it. The
 *   answer goes to that connection only, and only from that tab. An answer for a call whose host
 *   connection has gone is dropped, also when another host has connected since: that host never
 *   made the call. So is an answer from a tab the call was not given to.
 * - A tab that closes fails its calls at once, to the hosts that asked, and not at the server's
 *   deadline.
 */
import { relayTab } from "./onshape-relay.ts";
import type {
  BackendAnswer,
  ExtensionMessage,
  HostMessage,
  TabInfo,
  TabMessage,
  TabRequest,
} from "./protocol.ts";

/** The native messaging port, as far as the broker uses it. `chrome.runtime.Port` is one. */
export interface HostPort {
  readonly postMessage: (message: ExtensionMessage) => void;
}

/** A content script's port, as far as the broker uses it. */
export interface TabPort {
  readonly postMessage: (message: TabRequest) => void;
}

/** What a host connection tells the broker. `disconnected` gets Chrome's own text for why. */
export interface HostEvents {
  readonly message: (message: HostMessage) => void;
  readonly disconnected: (why: string) => void;
}

export function makeBroker(options: {
  /**
   * Starts the native host and gives its port (`chrome.runtime.connectNative`). The port's
   * messages and its end go to `on`.
   */
  readonly connectHost: (on: HostEvents) => HostPort;
}) {
  interface Tab {
    readonly port: TabPort;
    info: TabInfo;
  }
  /** One connection to a host process. A host that starts again is another one. */
  interface Host {
    readonly port: HostPort;
  }
  /** Onshape tabs whose content script has connected, by tab id. */
  const tabs = new Map<number, Tab>();
  /** The Onshape calls in a tab now, by call id: who asked, and which tab took it. */
  const calls = new Map<string, { readonly host: Host; readonly tab: Tab }>();
  /** Pages waiting for the real Cadsense server, answered when the host reports it. */
  const waiters: Array<(answer: BackendAnswer) => void> = [];
  let host: Host | null = null;

  const answerWaiters = (answer: BackendAnswer) => {
    for (const respond of waiters.splice(0)) respond(answer);
  };

  const onHostMessage = (from: Host, message: HostMessage) => {
    // A connection that has ended asks for nothing.
    if (from !== host) return;
    switch (message.type) {
      case "onshape_request": {
        const chosen = relayTab(tabs.values(), message.url);
        if (!chosen)
          return from.port.postMessage({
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
        calls.set(message.id, { host: from, tab: chosen.tab });
        return chosen.tab.port.postMessage({ type: "fetch", request });
      }
      case "backend":
        return answerWaiters({ ok: true, httpUrl: message.httpUrl, token: message.token });
      case "backend_failed":
        return answerWaiters({
          ok: false,
          reason: message.reason ?? "server_failed",
          message: message.message,
        });
    }
  };

  const onHostDisconnected = (gone: Host, why: string) => {
    if (host === gone) host = null;
    // Its calls have nobody to answer to. A tab's late answer to one finds no call, and is
    // dropped.
    for (const [id, call] of calls) if (call.host === gone) calls.delete(id);
    answerWaiters({
      ok: false,
      reason: /not found/i.test(why) ? "not_installed" : "host_stopped",
      message: why,
    });
  };

  /** Starts the native host if it is not running. Chrome starts it when the port opens. */
  const connectHost = () => {
    if (host) return host;
    // A port's events come later, never while it is being opened.
    const port = options.connectHost({
      message: (message) => onHostMessage(started, message),
      disconnected: (why) => onHostDisconnected(started, why),
    });
    const started: Host = { port };
    host = started;
    return started;
  };

  return {
    /**
     * A page asks where the real Cadsense server is. `respond` gets the host's answer, or why
     * there is none. Each ask goes to the host again, because the desktop may have closed or
     * restarted its server since the last one.
     */
    openBackend: (respond: (answer: BackendAnswer) => void) => {
      waiters.push(respond);
      connectHost().port.postMessage({ type: "open_backend" });
    },

    /**
     * The content script of the Onshape tab `tabId` connected with `port`. Give what the port
     * receives to `received`, and call `disconnected` when it ends.
     */
    tabConnected: (tabId: number, port: TabPort) => {
      const tab: Tab = { port, info: { url: null, title: "", signedIn: null } };
      tabs.set(tabId, tab);
      /** The call `id`, if this tab holds it. A tab answers only calls it was given. */
      const held = (id: string) => {
        const call = calls.get(id);
        return call?.tab === tab ? call : undefined;
      };
      return {
        received: (message: TabMessage) => {
          if (message.type === "tab") {
            tab.info = message.tab;
            return;
          }
          const call = held(message.id);
          if (!call) return;
          if (message.type === "fetched") {
            // No chunks follow a status of 0.
            if (message.status === 0) calls.delete(message.id);
            const { type: _type, ...answer } = message;
            return call.host.port.postMessage({ type: "onshape_response", ...answer });
          }
          if (message.last) calls.delete(message.id);
          const { type: _type, ...chunk } = message;
          call.host.port.postMessage({ type: "onshape_chunk", ...chunk });
        },
        disconnected: () => {
          // A tab that connected again has a new entry, which stays.
          if (tabs.get(tabId) === tab) tabs.delete(tabId);
          // A tab closed mid-call: its calls fail now, not at the server's deadline.
          for (const [id, call] of calls) {
            if (call.tab !== tab) continue;
            calls.delete(id);
            call.host.port.postMessage({
              type: "onshape_response",
              id,
              status: 0,
              contentType: null,
              retryAfter: null,
            });
          }
        },
      };
    },
  };
}
