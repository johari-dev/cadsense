/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. What the background decides, apart from Chrome: it holds the one native host
 * connection and passes messages between the host, the Onshape tabs and the extension's pages.
 * `background.ts` gives it Chrome's ports and checks who may connect. Tests give it stand-ins.
 *
 *   const broker = makeBroker({ connectHost });         // connectHost starts the native host
 *   const tab = broker.tabConnected(tabId, port);       // a content script's port
 *   tab.received(message); tab.disconnected();
 *   const page = broker.pageConnected();                // an extension page is open
 *   page.disconnected();
 *   broker.openBackend(respond);                        // a page asks where the server is
 *
 * Hidden behind that:
 *
 * - When the host runs. It starts when the first Onshape document tab connects, so the server
 *   can read Onshape through this browser before any extension page was opened: a host in
 *   attach mode gives the desktop's server its relay when it starts. It also starts for a page
 *   that asks for the server. It is let go, by closing its port, once no tab is connected, no
 *   page is open and no page waits for an answer. The host then takes its relay back and exits,
 *   so an idle browser costs no process and no registration. The next tab or ask starts it
 *   again.
 * - A host that goes away while a tab is connected is started again, once. If that one goes too
 *   without having said anything, the broker waits for something to happen in a tab, or for a
 *   page to ask. A host the browser did not find is started again only for a page that asks.
 *   The broker runs no timer.
 * - Each `open_backend` goes to the host. When the browser finds no host, or the host goes away,
 *   every page still waiting gets that as its answer.
 * - Each Onshape call the host asks for goes to one tab, chosen by `relayTab`. With none, the
 *   host is told so (status 0, refused as `no-tab`). The call goes to the tab whole, with the
 *   Onshape user it must run as (`asUser`) when it names one: the tab checks that, and its
 *   refusal (`wrong-user`) goes back to the host as it is.
 * - The host is told which Onshape user the tabs report (`onshape_user`): the last report of a
 *   tab that knows its sign-in, each time it changes, and null once no tab is left. A host that
 *   starts later is told what is known by then. The server asks the host for it when it ties
 *   an operation to one browser and one account.
 * - A call belongs to the host connection that asked for it and the tab that took it. The
 *   answer goes to that connection only, and only from that tab. An answer for a call whose host
 *   connection has gone is dropped, also when another host has connected since: that host never
 *   made the call. So is an answer from a tab the call was not given to.
 * - A tab that closes fails its calls at once, to the hosts that asked, and not at the server's
 *   deadline.
 * - A call nobody waits for any more is stopped in its tab (`cancel`), so its fetch does not run
 *   on: when the host says the server stopped waiting (`onshape_cancel`), and when the host
 *   that asked has gone. The broker forgets the call first, so what the tab still sends for it
 *   is dropped.
 * - The handshake. The first message to each host is `hello` with what this extension is
 *   (`extension`), and the host's `hello` decides with `negotiate` what is on and what is off.
 *   A host that answers a page before any `hello` is from before the handshake: what it sent is
 *   dropped, and the page gets the card that says to update the desktop. So does a page whose
 *   host is too old, and a page whose extension is too old gets that card. A page that works
 *   with an older desktop is told what is off (`desktop.lacks`). Who is signed in goes only to a
 *   host that ties calls to a user (`onshape-call-binding`).
 */
import { relayTab } from "./onshape-relay.ts";
import {
  type BackendAnswer,
  type ExtensionMessage,
  type Hello,
  type HostMessage,
  negotiate,
  type TabInfo,
  type TabMessage,
  type TabRequest,
  type Verdict,
} from "./protocol.ts";

/** The native messaging port, as far as the broker uses it. `chrome.runtime.Port` is one. */
export interface HostPort {
  readonly postMessage: (message: ExtensionMessage) => void;
  /** Closes the port, which ends the host. The port's own end is not reported after this. */
  readonly disconnect: () => void;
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
  /** What this extension says it is in `hello`. */
  readonly extension: Hello;
}) {
  interface Tab {
    readonly port: TabPort;
    info: TabInfo;
  }
  /** One connection to a host process. A host that starts again is another one. */
  interface Host {
    readonly port: HostPort;
    /** Started in place of a host that went away, not for a tab or a page. */
    readonly replacement: boolean;
    /**
     * Whether it has sent anything but its `hello`. One that has not may be a host that cannot
     * run.
     */
    spoke: boolean;
    /** What it said in its `hello`, and what the handshake decided. Null until it says it. */
    hello: { readonly said: Hello; readonly verdict: Verdict } | null;
  }
  /** Onshape tabs whose content script has connected, by tab id. */
  const tabs = new Map<number, Tab>();
  /** The Onshape calls in a tab now, by call id: who asked, and which tab took it. */
  const calls = new Map<string, { readonly host: Host; readonly tab: Tab }>();
  /** Pages waiting for the real Cadsense server, answered when the host reports it. */
  const waiters: Array<(answer: BackendAnswer) => void> = [];
  /** How many extension pages are open. */
  let pages = 0;
  let host: Host | null = null;
  /** The browser found no host to start. Only a page that asks tries again. */
  let notInstalled = false;
  /**
   * The Onshape user the tabs last reported, or null: signed out, not known, or no tab is
   * open. A browser's tabs share one Onshape session, so the last report stands for them all.
   */
  let user: string | null = null;

  /** Whether `to` ties calls to an Onshape user, so it may be told who is signed in. */
  const takesUser = (to: Host) =>
    to.hello?.verdict.kind === "compatible" && to.hello.verdict.on.includes("onshape-call-binding");

  /** Takes a new report of who is signed in, and tells the host when it differs. */
  const reportUser = (reported: string | null) => {
    if (reported === user) return;
    user = reported;
    if (host && takesUser(host)) host.port.postMessage({ type: "onshape_user", userId: user });
  };

  /**
   * Forgets the call `id` and tells the tab that holds it to stop: nobody waits for its answer.
   * What the tab still sends for it finds no call, and is dropped.
   */
  const stop = (id: string, call: { readonly tab: Tab }) => {
    calls.delete(id);
    call.tab.port.postMessage({ type: "cancel", id });
  };

  /** Stops the calls `gone` asked for. It has gone, so their answers have nowhere to go. */
  const stopCallsOf = (gone: Host) => {
    for (const [id, call] of calls) if (call.host === gone) stop(id, call);
  };

  /** Starts a host. Chrome starts the process when the port opens. */
  const startHost = (replacement: boolean) => {
    // A port's events come later, never while it is being opened.
    const port = options.connectHost({
      message: (message) => onHostMessage(started, message),
      disconnected: (why) => onHostDisconnected(started, why),
    });
    const started: Host = { port, replacement, spoke: false, hello: null };
    host = started;
    // The first message, so the host knows what this extension can do before anything else.
    port.postMessage({ type: "hello", ...options.extension });
    return started;
  };

  /** Starts the host for the connected tabs, if it does not run. After something in a tab. */
  const startForTabs = () => {
    if (host === null && tabs.size > 0 && !notInstalled) startHost(false);
  };

  /** Lets the host go when nothing needs it. After a tab, a page or a waiting page has gone. */
  const letGoIfIdle = () => {
    if (host === null || tabs.size > 0 || pages > 0 || waiters.length > 0) return;
    const idle = host;
    host = null;
    stopCallsOf(idle);
    idle.port.disconnect();
  };

  const answerWaiters = (answer: BackendAnswer) => {
    for (const respond of waiters.splice(0)) respond(answer);
    // A page that asked and then closed held the host only for its answer.
    letGoIfIdle();
  };

  /**
   * A page's answer for `message` from `from`, as the handshake allows. A host that said no
   * `hello` is from before it: nothing it sent reaches a page.
   */
  const answerFor = (
    from: Host,
    message: Extract<HostMessage, { type: "backend" | "backend_failed" }>,
  ): BackendAnswer => {
    const verdict = from.hello?.verdict ?? negotiate(options.extension, null);
    if (verdict.kind === "update-desktop")
      return {
        ok: false,
        reason: "desktop_too_old",
        needs: verdict.needs,
        found: verdict.found,
        message: "Cadsense desktop is too old for this extension.",
      };
    if (verdict.kind === "update-extension")
      return {
        ok: false,
        reason: "extension_too_old",
        needs: verdict.needs,
        desktop: verdict.desktop,
        found: verdict.found,
        message: "This extension is too old for Cadsense desktop.",
      };
    if (message.type === "backend_failed")
      return { ok: false, reason: message.reason ?? "server_failed", message: message.message };
    return {
      ok: true,
      httpUrl: message.httpUrl,
      token: message.token,
      ...(message.stale ? { stale: true } : {}),
      desktop: {
        version: from.hello?.said.version ?? null,
        serverVersion: message.serverVersion ?? null,
        lacks: verdict.desktopLacks,
      },
    };
  };

  const onHostMessage = (from: Host, message: HostMessage) => {
    // A connection that has ended asks for nothing.
    if (from !== host) return;
    // Not for its `hello`, which it sends at once: one that then dies is still one that cannot
    // run, and is not started again without end.
    if (message.type !== "hello") from.spoke = true;
    switch (message.type) {
      case "hello": {
        const { type: _type, ...said } = message;
        from.hello = { said, verdict: negotiate(options.extension, said) };
        // A host knows of no user until it is told.
        if (user !== null && takesUser(from))
          from.port.postMessage({ type: "onshape_user", userId: user });
        return;
      }
      case "onshape_request": {
        const chosen = relayTab(tabs.values(), message.url);
        if (!chosen)
          return from.port.postMessage({
            type: "onshape_response",
            id: message.id,
            status: 0,
            contentType: null,
            retryAfter: null,
            refused: "no-tab",
          });
        if (chosen.fallback)
          console.warn(
            `No Onshape tab shows the document of ${new URL(message.url).pathname}. The call goes through the signed-in tab "${chosen.tab.info.title}".`,
          );
        const { type: _type, ...request } = message;
        calls.set(message.id, { host: from, tab: chosen.tab });
        return chosen.tab.port.postMessage({ type: "fetch", request });
      }
      case "onshape_cancel": {
        // Only the host that made a call stops it. One that has ended is not there to stop.
        const call = calls.get(message.id);
        if (call?.host === from) stop(message.id, call);
        return;
      }
      case "backend":
      case "backend_failed":
        return answerWaiters(answerFor(from, message));
    }
  };

  const onHostDisconnected = (gone: Host, why: string) => {
    // A host this broker let go has no say any more.
    if (host !== gone) return;
    host = null;
    notInstalled = /not found/i.test(why);
    // Its calls have nobody to answer to.
    stopCallsOf(gone);
    answerWaiters({
      ok: false,
      reason: notInstalled ? "not_installed" : "host_stopped",
      message: why,
    });
    // A tab is open, so the server should still reach this browser: start the host again. Not a
    // second time for one that went without a word, which may be a host that cannot run.
    if (host === null && tabs.size > 0 && !notInstalled && !(gone.replacement && !gone.spoke))
      startHost(true);
  };

  return {
    /**
     * A page asks where the real Cadsense server is. `respond` gets the host's answer, or why
     * there is none. Each ask goes to the host again, because the desktop may have closed or
     * restarted its server since the last one. `credential` is the one the page has, which the
     * host answers with again, marked `stale` when the server no longer accepts it.
     */
    openBackend: (respond: (answer: BackendAnswer) => void, credential?: string) => {
      waiters.push(respond);
      // Also after the browser found no host: the person may have installed Cadsense since.
      (host ?? startHost(false)).port.postMessage({
        type: "open_backend",
        ...(credential === undefined ? {} : { credential }),
      });
    },

    /**
     * An extension page (`desktop.html`) is open. The host stays while one is: in its standalone
     * mode the page's server lives and dies with the host. Call `disconnected` when the page
     * goes.
     */
    pageConnected: () => {
      pages++;
      let open = true;
      return {
        disconnected: () => {
          if (!open) return;
          open = false;
          pages--;
          letGoIfIdle();
        },
      };
    },

    /**
     * The content script of the Onshape tab `tabId` connected with `port`. Give what the port
     * receives to `received`, and call `disconnected` when it ends.
     */
    tabConnected: (tabId: number, port: TabPort) => {
      const tab: Tab = { port, info: { url: null, title: "", signedIn: null, userId: null } };
      tabs.set(tabId, tab);
      startForTabs();
      /** The call `id`, if this tab holds it. A tab answers only calls it was given. */
      const held = (id: string) => {
        const call = calls.get(id);
        return call?.tab === tab ? call : undefined;
      };
      return {
        received: (message: TabMessage) => {
          if (message.type === "tab") {
            tab.info = message.tab;
            // Something happened in a tab: a host that went away twice gets another start.
            startForTabs();
            // A tab that has not heard from Onshape yet says nothing about who is signed in.
            if (tab.info.signedIn !== null) reportUser(tab.info.signedIn ? tab.info.userId : null);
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
          // With no tab left, no call can run as anyone.
          if (tabs.size === 0) reportUser(null);
          letGoIfIdle();
        },
      };
    },
  };
}
