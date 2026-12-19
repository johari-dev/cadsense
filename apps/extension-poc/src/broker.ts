/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. What the background decides, apart from Chrome: it holds the one native host
 * connection, makes the Onshape calls the host asks for, and answers the extension's pages.
 * `background.ts` gives it Chrome's port, the calls (`onshape-calls.ts`) and who is signed in
 * (`onshape-session.ts`). Tests give it stand-ins.
 *
 *   const broker = makeBroker({ connectHost, extension, calls });
 *   const tab = broker.tabConnected(tabId);             // an Onshape document tab is open
 *   tab.disconnected();
 *   const page = broker.pageConnected();                // an extension page is open
 *   page.disconnected();
 *   broker.openBackend(respond);                        // a page asks where the server is
 *   broker.reportUser(userId);                          // who is signed in to Onshape now
 *
 * Hidden behind that:
 *
 * - When the host runs. It starts when the first Onshape document tab connects, so the server
 *   can read Onshape through this browser before any extension page was opened: a host in
 *   attach mode gives the desktop's server its relay when it starts. It also starts for a page
 *   that asks for the server. It is let go, by closing its port, once no tab is connected, no
 *   page is open and no page waits for an answer.
 * - A host that goes away while a tab is connected is started again, once. If that one goes too
 *   without having said anything, the broker waits for a tab to connect, or for a page to ask.
 *   A host the browser did not find is started again only for a page that asks.
 * - Each `open_backend` goes to the host. When the browser finds no host, or the host goes away,
 *   every page still waiting gets that as its answer.
 * - Each Onshape call the host asks for is made here (`calls`), whole, with the Onshape user it
 *   must run as (`asUser`) when it names one. No tab takes part. Its answer goes back as `calls`
 *   gives it, a refusal (`wrong-user`) included.
 * - The host is told which Onshape user the browser is signed in as (`onshape_user`), each time
 *   `reportUser` changes it. A host that starts later is told what is known by then. The server
 *   asks the host for it when it ties an operation to one browser and one account.
 * - A call belongs to the host connection that asked for it. Its answer goes to that connection
 *   only. An answer for a call whose host connection has gone is dropped, also when another host
 *   has connected since: that host never made the call.
 * - A call nobody waits for any more is stopped (`calls.cancel`), so its fetch does not run on:
 *   when the host says the server stopped waiting (`onshape_cancel`), and when the host that
 *   asked has gone. The broker forgets the call first, so what it still sends is dropped.
 * - The handshake. The first message to each host is `hello` with what this extension is
 *   (`extension`), and the host's `hello` decides with `negotiate` what is on and what is off.
 *   A host that answers a page before any `hello` is from before the handshake: what it sent is
 *   dropped, and the page gets the card that says to update the desktop. So does a page whose
 *   host is too old, and a page whose extension is too old gets that card. A page that works
 *   with an older desktop is told what is off (`desktop.lacks`). Who is signed in goes only to a
 *   host that ties calls to a user (`onshape-call-binding`).
 */
import type { OnshapeAnswer } from "./onshape-calls.ts";
import {
  type BackendAnswer,
  type ExtensionMessage,
  type Hello,
  type HostMessage,
  negotiate,
  type OnshapeRequest,
  type Verdict,
} from "./protocol.ts";

/** The native messaging port, as far as the broker uses it. `chrome.runtime.Port` is one. */
export interface HostPort {
  readonly postMessage: (message: ExtensionMessage) => void;
  /** Closes the port, which ends the host. The port's own end is not reported after this. */
  readonly disconnect: () => void;
}

/** What a host connection tells the broker. `disconnected` gets Chrome's own text for why. */
export interface HostEvents {
  readonly message: (message: HostMessage) => void;
  readonly disconnected: (why: string) => void;
}

/** The background's Onshape calls, as far as the broker uses them. See `onshape-calls.ts`. */
export interface OnshapeCalls {
  /** Makes the call, and gives its answer to `send`. Settles when the call has ended. */
  readonly make: (request: OnshapeRequest, send: (answer: OnshapeAnswer) => void) => Promise<void>;
  /** Stops the call `id`. Nothing more is sent for it. */
  readonly cancel: (id: string) => void;
}

export function makeBroker(options: {
  /**
   * Starts the native host and gives its port (`chrome.runtime.connectNative`). The port's
   * messages and its end go to `on`.
   */
  readonly connectHost: (on: HostEvents) => HostPort;
  /** What this extension says it is in `hello`. */
  readonly extension: Hello;
  readonly calls: OnshapeCalls;
}) {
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
  /** Onshape document tabs that are open, by tab id. A tab that connects again is a new entry. */
  const tabs = new Map<number, object>();
  /** The Onshape calls running now, by call id, with the host connection that asked for each. */
  const calls = new Map<string, Host>();
  /** Pages waiting for the real Cadsense server, answered when the host reports it. */
  const waiters: Array<(answer: BackendAnswer) => void> = [];
  /** How many extension pages are open. */
  let pages = 0;
  let host: Host | null = null;
  /** The browser found no host to start. Only a page that asks tries again. */
  let notInstalled = false;
  /** The Onshape user the browser is signed in as, or null: signed out, or not known. */
  let user: string | null = null;

  /** Whether `to` ties calls to an Onshape user, so it may be told who is signed in. */
  const takesUser = (to: Host) =>
    to.hello?.verdict.kind === "compatible" && to.hello.verdict.on.includes("onshape-call-binding");

  /** Forgets the call `id` and stops it: nobody waits for its answer. */
  const stop = (id: string) => {
    calls.delete(id);
    options.calls.cancel(id);
  };

  /** Stops the calls `gone` asked for. It has gone, so their answers have nowhere to go. */
  const stopCallsOf = (gone: Host) => {
    for (const [id, owner] of calls) if (owner === gone) stop(id);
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

  /** Starts the host for the open tabs, if it does not run. After a tab connected. */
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

  /** Makes the call `request` for `from`, once, and gives `from` its answer while it waits. */
  const makeCall = (from: Host, request: OnshapeRequest) => {
    const { id } = request;
    if (calls.has(id)) return;
    calls.set(id, from);
    const waits = () => calls.get(id) === from;
    void options.calls
      .make(request, (answer) => {
        if (waits()) from.port.postMessage(answer);
      })
      .finally(() => {
        if (waits()) calls.delete(id);
      });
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
      case "onshape_request":
        return makeCall(from, message);
      case "onshape_cancel":
        // Only the host that made a call stops it. One that has ended is not there to stop.
        if (calls.get(message.id) === from) stop(message.id);
        return;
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
     * The Onshape document tab `tabId` is open (its content script connected). The host runs
     * while one is. Call `disconnected` when it goes.
     */
    tabConnected: (tabId: number) => {
      const tab = {};
      tabs.set(tabId, tab);
      startForTabs();
      return {
        disconnected: () => {
          // A tab that connected again has a new entry, which stays.
          if (tabs.get(tabId) === tab) tabs.delete(tabId);
          letGoIfIdle();
        },
      };
    },

    /** Who is signed in to Onshape now, or null. The host is told when it changes. */
    reportUser: (reported: string | null) => {
      if (reported === user) return;
      user = reported;
      if (host && takesUser(host)) host.port.postMessage({ type: "onshape_user", userId: user });
    },
  };
}
