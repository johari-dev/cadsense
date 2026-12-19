/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. What the background decides, apart from Chrome: it holds the one native host
 * connection, makes the Onshape calls the host asks for, and answers the extension's pages.
 * `background.ts` gives it Chrome's port, the calls (`onshape-calls.ts`) and who is signed in
 * (`onshape-session.ts`). Tests give it stand-ins.
 *
 *   const broker = makeBroker({ connectHost, extension, calls, wait, now });
 *   broker.start();                    // the worker started: connect the host
 *   broker.onshapeTabOpened();         // an Onshape document tab opened: connect it if it is not
 *   broker.openBackend(respond);       // a page asks where the server is
 *   broker.reportUser(userId);         // who is signed in to Onshape now
 *
 * Hidden behind that:
 *
 * - When the host runs. It follows the browser and the desktop, not tabs or pages. The host
 *   starts with the worker (`start`), so a host in attach mode gives the desktop's server its
 *   relay with no tab and no page open, and a desktop that starts later gets it from the host,
 *   which watches the desktop's runtime file. The broker lets a host go only when the handshake
 *   did not find it compatible (below). Otherwise it runs until the browser closes, which closes
 *   its port.
 * - A host that goes away is started again after a wait (`wait`). The wait is `FIRST_RETRY_MS`
 *   after a host that ran `STEADY_MS` or more, and doubles after each one that went sooner, up
 *   to `MAX_RETRY_MS`, so a host that cannot run is not started again and again. A wait longer
 *   than the worker lives ends with the worker, and the next start of the worker tries again.
 * - A host the browser did not find is not started again on a timer. A page that asks, an
 *   Onshape tab that opens, and the next start of the worker try again: the person may have
 *   installed Cadsense since.
 * - Only one host runs. A start while one runs, or while a wait for one is on, does nothing. A
 *   page that asks while a wait is on starts the host now, and the wait is called off.
 * - Each `open_backend` goes to the host, one at a time: the host's answers name no ask, and it
 *   may answer two out of order (a recheck takes another path than a fresh ask). So a page's ask
 *   goes out once the one before it is answered, and each answer is for the ask on its way. An
 *   answer with no ask on its way is dropped. When the browser finds no host, or the host goes
 *   away, the ask on its way gets that as its answer, and the next ask starts a host at once.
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
 *   A host that answers a page, or asks for a call, before any `hello` is from before the
 *   handshake. Such a host, and one whose `hello` is not compatible, is let go at once: no call
 *   it asks for is made, and every page waiting gets the card (to update the desktop, or the
 *   extension). A host is started again for it as after a host that went away soon, so a desktop
 *   updated while the browser stays open is reached on the next start: a page's Try again, an
 *   Onshape tab, or the wait. A page that works with an older desktop is told what is off
 *   (`desktop.lacks`). Who is signed in goes only to a host that ties calls to a user
 *   (`onshape-call-binding`).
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

/** The wait before a host that went away is started again, after one that ran for a while. */
const FIRST_RETRY_MS = 1_000;
/** The longest wait. A host that exits at once is started again at most this often. */
const MAX_RETRY_MS = 5 * 60_000;
/** A host that ran this long worked: the next wait is the first again. */
const STEADY_MS = 30_000;

/**
 * The native messaging port, as far as the broker uses it. `chrome.runtime.Port` is one. The
 * broker closes it only for a host the handshake did not find compatible. Otherwise the host
 * runs until the browser closes, or until it exits.
 */
export interface HostPort {
  readonly postMessage: (message: ExtensionMessage) => void;
  /** Lets the host go. Chrome closes its standard input, and tells no `disconnected`. */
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
  /** Runs `run` after `ms`, and gives what calls it off. `setTimeout` in the worker. */
  readonly wait: (ms: number, run: () => void) => () => void;
  /** The time in milliseconds. `Date.now` in the worker. */
  readonly now: () => number;
}) {
  /** One connection to a host process. A host that starts again is another one. */
  interface Host {
    readonly port: HostPort;
    /** When it started, as `now` gives it. */
    readonly startedAt: number;
    /** What it said in its `hello`, and what the handshake decided. Null until it says it. */
    hello: { readonly said: Hello; readonly verdict: Verdict } | null;
    /** The page's ask sent to it and not answered yet. Its next answer is for this one. */
    asking: Ask | null;
  }
  /** A page's ask for the server: who gets the answer, and the credential it checks, if any. */
  interface Ask {
    readonly respond: (answer: BackendAnswer) => void;
    readonly credential: string | undefined;
  }
  /** The Onshape calls running now, by call id, with the host connection that asked for each. */
  const calls = new Map<string, Host>();
  /** Pages' asks not sent to a host yet, in order. One goes out when the host has none. */
  const waiting: Ask[] = [];
  let host: Host | null = null;
  /** The wait for the next start, while one is on: what calls it off. */
  let retry: (() => void) | null = null;
  /** The wait after the next host that goes away soon after it started. */
  let nextRetryMs = FIRST_RETRY_MS;
  /** The browser found no host to start. Only a page, a tab or a new worker tries again. */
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

  /** Starts a host now, and calls off a wait for one. Chrome starts the process. */
  const startHost = () => {
    retry?.();
    retry = null;
    // A port's events come later, never while it is being opened.
    const port = options.connectHost({
      message: (message) => onHostMessage(started, message),
      disconnected: (why) => onHostDisconnected(started, why),
    });
    const started: Host = { port, startedAt: options.now(), hello: null, asking: null };
    host = started;
    // The first message, so the host knows what this extension can do before anything else.
    port.postMessage({ type: "hello", ...options.extension });
    return started;
  };

  /** Sends the next page's ask to the host, starting one if none runs, unless one is on its way. */
  const sendNextAsk = () => {
    if (waiting.length === 0) return;
    // A host whose hello is not compatible may be let go as it starts, which answers every ask.
    const to = host ?? startHost();
    if (host !== to || to.asking !== null) return;
    const next = waiting.shift();
    if (next === undefined) return;
    to.asking = next;
    to.port.postMessage({
      type: "open_backend",
      ...(next.credential === undefined ? {} : { credential: next.credential }),
    });
  };

  /** The card for a handshake that is not compatible, or null for one that is. */
  const cardFor = (verdict: Verdict): BackendAnswer | null => {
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
    return null;
  };

  /** A page's answer for `message` from `from`, whose `hello` was compatible. */
  const answerFor = (
    from: Host,
    verdict: Extract<Verdict, { kind: "compatible" }>,
    message: Extract<HostMessage, { type: "backend" | "backend_failed" }>,
  ): BackendAnswer => {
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

  /**
   * Forgets `gone`, the host now, and stops its calls, which have nobody to answer to. Gives its
   * ask on its way, if any.
   */
  const forget = (gone: Host) => {
    host = null;
    stopCallsOf(gone);
    const asked = gone.asking;
    gone.asking = null;
    return asked;
  };

  /**
   * Lets `from` go: the handshake did not find it compatible, or it is from before the
   * handshake. Every page waiting gets `card`, which is about the desktop, not one ask. The next
   * start may reach a desktop updated since, so it comes as after a host that went away.
   */
  const letGo = (from: Host, card: BackendAnswer) => {
    from.port.disconnect();
    const asked = forget(from);
    for (const ask of [...(asked ? [asked] : []), ...waiting.splice(0)]) ask.respond(card);
    startAgainLater(from);
  };

  const onHostMessage = (from: Host, message: HostMessage) => {
    // A connection that has ended asks for nothing.
    if (from !== host) return;
    if (message.type === "hello") {
      const { type: _type, ...said } = message;
      const verdict = negotiate(options.extension, said);
      from.hello = { said, verdict };
      const card = cardFor(verdict);
      if (card !== null) return letGo(from, card);
      // A host knows of no user until it is told.
      if (user !== null && takesUser(from))
        from.port.postMessage({ type: "onshape_user", userId: user });
      return;
    }
    // Anything before a hello is from a host from before the handshake. Nothing it sent is used.
    const verdict = from.hello?.verdict ?? negotiate(options.extension, null);
    if (verdict.kind !== "compatible") {
      const card = cardFor(verdict);
      return card === null ? undefined : letGo(from, card);
    }
    switch (message.type) {
      case "onshape_request":
        return makeCall(from, message);
      case "onshape_cancel":
        // Only the host that made a call stops it. One that has ended is not there to stop.
        if (calls.get(message.id) === from) stop(message.id);
        return;
      case "backend":
      case "backend_failed": {
        // An answer with no ask on its way is for nobody.
        const asked = from.asking;
        if (asked === null) return;
        from.asking = null;
        asked.respond(answerFor(from, verdict, message));
        return sendNextAsk();
      }
    }
  };

  const onHostDisconnected = (gone: Host, why: string) => {
    if (host !== gone) return;
    notInstalled = /not found/i.test(why);
    // Only the ask on its way failed. The next starts a host now, as a page that asks does.
    forget(gone)?.respond({
      ok: false,
      reason: notInstalled ? "not_installed" : "host_stopped",
      message: why,
    });
    if (!notInstalled) startAgainLater(gone);
    sendNextAsk();
  };

  /**
   * The server should still reach this browser: starts a host again after `gone`, after a wait
   * that grows while hosts go soon after they start.
   */
  const startAgainLater = (gone: Host) => {
    if (options.now() - gone.startedAt >= STEADY_MS) nextRetryMs = FIRST_RETRY_MS;
    const ms = nextRetryMs;
    nextRetryMs = Math.min(MAX_RETRY_MS, nextRetryMs * 2);
    retry = options.wait(ms, () => {
      retry = null;
      // A host that started for a page in the meantime is the one.
      if (host === null) startHost();
    });
  };

  /** Starts the host unless one runs, or a wait for one is on. */
  const startUnlessRunning = () => {
    if (host === null && retry === null) startHost();
  };

  return {
    /**
     * The worker started: connect the host. Call it at the worker's top level and from
     * `chrome.runtime.onStartup` and `onInstalled`: they report the one start, and only one
     * host starts. After the browser found no host in this worker, it does nothing.
     */
    start: () => {
      if (!notInstalled) startUnlessRunning();
    },

    /**
     * An Onshape document tab opened. A host that runs, or waits to start again, stays as it
     * is. One the browser did not find is looked for again.
     */
    onshapeTabOpened: startUnlessRunning,

    /**
     * A page asks where the real Cadsense server is. `respond` gets the host's answer, or why
     * there is none. Each ask goes to the host again, because the desktop may have closed or
     * restarted its server since the last one. `credential` is the one the page has, which the
     * host answers with again, marked `stale` when the server no longer accepts it.
     */
    openBackend: (respond: (answer: BackendAnswer) => void, credential?: string) => {
      waiting.push({ respond, credential });
      // Also after the browser found no host: the person may have installed Cadsense since.
      sendNextAsk();
    },

    /** Who is signed in to Onshape now, or null. The host is told when it changes. */
    reportUser: (reported: string | null) => {
      if (reported === user) return;
      user = reported;
      if (host && takesUser(host)) host.port.postMessage({ type: "onshape_user", userId: user });
    },
  };
}
