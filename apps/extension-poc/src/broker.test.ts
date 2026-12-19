/**
 * The background's decisions (`broker.ts`), with stand-ins for Chrome's native port and for the
 * background's Onshape calls (`onshape-calls.ts`): a host port that records what it was sent,
 * and calls that record what they were asked and answer when the test says so. Each test moves
 * the parts one step at a time, so the order of a race is the order of its lines.
 *
 * Ways the broker could fail, written before the code.
 *
 * Whose call an answer is:
 *
 *  1. A call answers late, after the host that asked went away and another connected. The
 *     answer goes to the host connected now, which never made that call. If that host has a
 *     call with the same id, it takes another call's answer for its own.
 *  2. More arrives for a call that already ended, and is passed on.
 *  3. A call needs an Onshape tab: with none open it is refused `no-tab`, or never made.
 *  4. A host that went away leaves its calls in the table for good.
 *  5. The same call id from a host is made twice.
 *
 * Pages that ask for the server:
 *
 *  6. A page asks and no host can start: the page waits for good, or is told the wrong reason.
 *  7. The host goes away before it answered, and the page waits for good.
 *
 * When the host runs:
 *
 *  8. An Onshape document tab opens and no page asks for the server. The host never starts.
 *  9. A second tab, or an ask while the host runs, starts a second host.
 * 10. The host is let go while a tab is connected, a page is open, or a page still waits.
 * 11. A host that cannot start is started again without end.
 *
 * Cancelling:
 *
 * 12. The host says the server stopped waiting for a call, and the call is not stopped. Its
 *     fetch runs on, and a large download is read to its end for nobody.
 * 13. The call is stopped, and what it had already sent on its way is still passed to the host.
 * 14. A host stops a call it did not make.
 * 15. A host goes away with calls running (it was killed), and their fetches run on.
 * 16. A cancel for a call that has ended, or that never was, does something.
 *
 * Who is signed in. The server ties an operation to one browser and one Onshape user:
 *
 * 17. The host is never told which Onshape user the browser is signed in as. Or it is told
 *     once, and not when the person signs in as someone else or signs out. Or it is told the
 *     same user again and again.
 * 18. A host that starts later is not told the user known by then.
 * 19. A call that names the user it must run as is made without the name, so it is not checked.
 *
 * The handshake (`negotiate` decides; the broker acts on it):
 *
 * 20. A host is started and not told what the extension is, so it cannot adapt. Or it is told
 *     after something else.
 * 21. A host from before the handshake answers a page, and the page gets what it sent: the
 *     desktop's own token. Or the page waits for a hello that never comes.
 * 22. A host too old, or an extension too old, ends on no card, or on the other side's card, or
 *     the card lacks the versions the handshake knew.
 * 23. A host that cannot tie a call to a user is still told who is signed in, and fails to read
 *     the message. Or a host that can is never told, because its hello came after the report.
 * 24. A page that works with a desktop older than the extension is not told what is off, and
 *     cannot say "Update Cadsense desktop for every feature".
 * 25. A page's credential, sent to check its server, does not reach the host.
 */
import { describe, expect, it } from "vite-plus/test";

import { type HostEvents, makeBroker } from "./broker.ts";
import type { OnshapeAnswer } from "./onshape-calls.ts";
import {
  type BackendAnswer,
  type ExtensionMessage,
  type Hello,
  type OnshapeRequest,
  OWN_PROTOCOL,
} from "./protocol.ts";

/** This extension, as the broker says it in `hello`. */
const EXTENSION: Hello = { ...OWN_PROTOCOL, minPeerVersion: "1.0.0", version: "1.0.0" };
/** A current host's `hello`. */
const HOST: Hello = { ...OWN_PROTOCOL, minPeerVersion: "1.0.0", version: "1.0.0" };

const READ = `https://cad.onshape.com/api/v17/assemblies/d/${"a".repeat(24)}/w/${"c".repeat(24)}/e/${"d".repeat(24)}`;

/**
 * A broker, the host connections it opened, and the calls it asked the background to make.
 * Each host answers the broker's `hello` with `hostHello` as soon as it gets it, as a current
 * host does. With null it says nothing back, as a host from before the handshake.
 */
function start(hostHello: Hello | null = HOST) {
  const hosts: Array<{
    readonly sent: ExtensionMessage[];
    readonly on: HostEvents;
    /** Whether the broker closed the port, which ends the host. */
    closed: boolean;
  }> = [];
  /** Each call the broker had made: the request, how to answer it, and how to end it. */
  const made: Array<{
    readonly request: OnshapeRequest;
    readonly send: (answer: OnshapeAnswer) => void;
    readonly end: () => void;
  }> = [];
  const cancelled: string[] = [];
  const broker = makeBroker({
    extension: EXTENSION,
    connectHost: (on) => {
      const started = { sent: new Array<ExtensionMessage>(), on, closed: false };
      hosts.push(started);
      return {
        postMessage: (message) => {
          started.sent.push(message);
          if (message.type === "hello" && hostHello !== null)
            on.message({ type: "hello", ...hostHello });
        },
        disconnect: () => {
          started.closed = true;
        },
      };
    },
    calls: {
      make: (request, send) => {
        const ended = Promise.withResolvers<void>();
        made.push({ request, send, end: ended.resolve });
        return ended.promise;
      },
      cancel: (id) => void cancelled.push(id),
    },
  });
  /** A page's `open_backend`, with the answers it got. */
  const ask = (credential?: string) => {
    const answers: BackendAnswer[] = [];
    broker.openBackend((answer) => answers.push(answer), credential);
    return answers;
  };
  /** The host connection opened last. */
  const host = () => {
    const last = hosts.at(-1);
    if (!last) throw new Error("No host was started.");
    return last;
  };
  return { broker, hosts, host, ask, made, cancelled };
}

/** A host's request for one Onshape read. */
const request = (id: string) =>
  ({ type: "onshape_request", id, method: "GET", url: READ, accept: "application/json" }) as const;
const response = (id: string, status = 200) =>
  ({
    type: "onshape_response",
    id,
    status,
    contentType: "application/json",
    retryAfter: null,
  }) as const;
const chunk = (id: string, last: boolean) =>
  ({ type: "onshape_chunk", id, data: "e30=", last }) as const;
/** What a host was sent about Onshape calls. */
const relayed = (sent: ReadonlyArray<ExtensionMessage>) =>
  sent.filter((message) => message.type === "onshape_response" || message.type === "onshape_chunk");
/** Lets the `finally` of an ended call run. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
};
/** A page's answer when the server is at `httpUrl` with `token`, from a current host. */
const ready = (httpUrl: string, token: string, lacks: ReadonlyArray<string> = []) => ({
  ok: true,
  httpUrl,
  token,
  desktop: { version: "1.0.0", serverVersion: null, lacks },
});

describe("whose call an answer is", () => {
  it("makes a call with no Onshape tab open, and passes its answer to the host that asked (3)", () => {
    const { host, ask, made } = start();
    ask();
    host().on.message(request("call-1"));
    expect(made.map(({ request }) => request)).toEqual([request("call-1")]);
    made[0]!.send(response("call-1"));
    made[0]!.send(chunk("call-1", true));
    expect(relayed(host().sent)).toEqual([response("call-1"), chunk("call-1", true)]);
  });

  it("drops a late answer once the host that asked is gone, though another connected (1, 4)", () => {
    const { hosts, host, ask, made } = start();
    ask();
    const old = host();
    old.on.message(request("old-host:1"));
    // The host goes away with the call running, and a page's ask starts another.
    old.on.disconnected("Native host has exited.");
    ask();
    expect(hosts).toHaveLength(2);
    // The old call's answer arrives now. Neither host gets it.
    made[0]!.send(response("old-host:1"));
    made[0]!.send(chunk("old-host:1", true));
    expect(relayed(old.sent)).toEqual([]);
    expect(relayed(host().sent)).toEqual([]);
  });

  it("passes on nothing for a call that has ended, and makes a call once (2, 5)", async () => {
    const { host, ask, made } = start();
    ask();
    host().on.message(request("call-1"));
    host().on.message(request("call-1"));
    expect(made).toHaveLength(1);
    made[0]!.send(response("call-1"));
    made[0]!.end();
    await settle();
    made[0]!.send(chunk("call-1", true));
    expect(relayed(host().sent)).toEqual([response("call-1")]);
  });
});

describe("pages that ask for the server", () => {
  it("answers every waiting page with the host's answer, and asks the host each time", () => {
    const { hosts, host, ask } = start();
    const first = ask();
    const second = ask();
    expect(hosts).toHaveLength(1);
    expect(host().sent).toEqual([
      { type: "hello", ...EXTENSION },
      { type: "open_backend" },
      { type: "open_backend" },
    ]);
    host().on.message({ type: "backend", httpUrl: "http://127.0.0.1:1/", token: "t" });
    const answer = ready("http://127.0.0.1:1/", "t");
    expect([first, second]).toEqual([[answer], [answer]]);

    const third = ask();
    host().on.message({
      type: "backend_failed",
      message: "no file",
      reason: "desktop_not_running",
    });
    expect(third).toEqual([{ ok: false, reason: "desktop_not_running", message: "no file" }]);
    const fourth = ask();
    host().on.message({ type: "backend_failed", message: "it crashed" });
    expect(fourth).toEqual([{ ok: false, reason: "server_failed", message: "it crashed" }]);
  });

  it("says why when no host starts, or it goes before it answered (6, 7)", () => {
    const { host, ask } = start();
    const missing = ask();
    host().on.disconnected("Specified native messaging host not found.");
    expect(missing).toEqual([
      { ok: false, reason: "not_installed", message: "Specified native messaging host not found." },
    ]);

    const stopped = ask();
    host().on.disconnected("Native host has exited.");
    expect(stopped).toEqual([
      { ok: false, reason: "host_stopped", message: "Native host has exited." },
    ]);
  });
});

describe("cancelling", () => {
  const cancel = (id: string) => ({ type: "onshape_cancel", id }) as const;

  it("stops the call, and passes on nothing more of it (12, 13)", () => {
    const { host, ask, made, cancelled } = start();
    ask();
    host().on.message(request("call-1"));
    made[0]!.send(response("call-1"));
    made[0]!.send(chunk("call-1", false));
    host().on.message(cancel("call-1"));
    expect(cancelled).toEqual(["call-1"]);
    // The pieces sent before the call heard are dropped.
    made[0]!.send(chunk("call-1", false));
    made[0]!.send(chunk("call-1", true));
    expect(relayed(host().sent)).toEqual([response("call-1"), chunk("call-1", false)]);
  });

  it("stops no call for a cancel that names an ended call, or none, or another host's (14, 16)", async () => {
    const { hosts, host, ask, made, cancelled } = start();
    ask();
    const old = host();
    old.on.message(request("call-1"));
    made[0]!.end();
    await settle();
    old.on.message(cancel("call-1"));
    old.on.message(cancel("never-made"));
    expect(cancelled).toEqual([]);

    // A host that has gone stops nothing any more.
    old.on.message(request("call-2"));
    old.on.disconnected("Native host has exited.");
    ask();
    expect(hosts).toHaveLength(2);
    cancelled.length = 0;
    old.on.message(cancel("call-2"));
    host().on.message(cancel("call-2"));
    expect(cancelled).toEqual([]);
  });

  it("stops the calls of a host that went away (15)", async () => {
    const { host, ask, made, cancelled } = start();
    ask();
    host().on.message(request("call-1"));
    host().on.message(request("call-2"));
    made[0]!.end();
    await settle();
    host().on.disconnected("Native host has exited.");
    // The call that had ended is not stopped. The one still running is.
    expect(cancelled).toEqual(["call-2"]);
  });
});

describe("who is signed in", () => {
  const users = (sent: ReadonlyArray<ExtensionMessage>) =>
    sent.flatMap((message) => (message.type === "onshape_user" ? [message.userId] : []));

  it("tells the host the Onshape user, each time it changes (17)", () => {
    const { broker, host, ask } = start();
    ask();
    broker.reportUser("user-a");
    broker.reportUser("user-a");
    expect(users(host().sent)).toEqual(["user-a"]);
    // The person signs in as someone else, then out, then in again.
    broker.reportUser("user-b");
    broker.reportUser(null);
    broker.reportUser("user-a");
    expect(users(host().sent)).toEqual(["user-a", "user-b", null, "user-a"]);
  });

  it("tells a host that starts later the user known by then (18)", () => {
    const { broker, hosts, host, ask } = start();
    broker.reportUser("user-a");
    ask();
    expect(users(host().sent)).toEqual(["user-a"]);
    host().on.disconnected("Native host has exited.");
    ask();
    expect(hosts).toHaveLength(2);
    expect(users(host().sent)).toEqual(["user-a"]);
  });

  it("gives the call the user it must run as (19)", () => {
    const { host, ask, made } = start();
    ask();
    host().on.message({ ...request("bound"), asUser: "user-a" });
    expect(made[0]!.request).toEqual({ ...request("bound"), asUser: "user-a" });
    // Its refusal goes back as it is.
    made[0]!.send({ ...response("bound", 0), contentType: null, refused: "wrong-user" });
    expect(relayed(host().sent)).toEqual([
      { ...response("bound", 0), contentType: null, refused: "wrong-user" },
    ]);
  });
});

describe("when the host runs", () => {
  const exited = "Native host has exited.";

  it("starts the host when the first document tab connects, with no page asking, and only one (8, 9)", () => {
    const { broker, hosts, host, ask } = start();
    broker.tabConnected(1);
    expect(hosts).toHaveLength(1);
    // Nobody asked where the server is. The host registers its relay by itself, and was only
    // told what the extension is.
    expect(host().sent).toEqual([{ type: "hello", ...EXTENSION }]);
    broker.tabConnected(2);
    ask();
    expect(hosts).toHaveLength(1);
  });

  it("keeps the host while a tab is connected, a page is open or waits for its answer (10)", () => {
    const { broker, hosts, host, ask } = start();
    const first = broker.tabConnected(1);
    const second = broker.tabConnected(2);
    // The first tab connected again (its page reloaded) before its old port ended.
    const again = broker.tabConnected(1);
    first.disconnected();
    second.disconnected();
    expect(host().closed).toBe(false);
    again.disconnected();
    expect(host().closed).toBe(true);

    const page = broker.pageConnected();
    const waiting = ask();
    expect(hosts).toHaveLength(2);
    page.disconnected();
    expect(host().closed).toBe(false);
    host().on.message({
      type: "backend_failed",
      message: "no file",
      reason: "desktop_not_running",
    });
    expect(waiting).toHaveLength(1);
    expect(host().closed).toBe(true);
  });

  it("starts a host again once when it went away with a tab open, and never one not found (11)", () => {
    const { broker, hosts, host } = start();
    broker.tabConnected(1);
    host().on.disconnected(exited);
    expect(hosts).toHaveLength(2);
    // The one started in its place goes too, having said nothing: no third is started for it.
    host().on.disconnected(exited);
    expect(hosts).toHaveLength(2);
    // Until a tab connects.
    broker.tabConnected(2);
    expect(hosts).toHaveLength(3);
    host().on.disconnected("Specified native messaging host not found.");
    broker.tabConnected(3);
    expect(hosts).toHaveLength(3);
  });
});

describe("the handshake", () => {
  it("says hello first to every host it starts, also one started again (20)", () => {
    const { broker, hosts, host } = start();
    broker.reportUser("user-a");
    broker.tabConnected(1);
    host().on.disconnected("Native host has exited.");
    expect(hosts).toHaveLength(2);
    for (const started of hosts) expect(started.sent[0]).toEqual({ type: "hello", ...EXTENSION });
  });

  it("never passes on what a host from before the handshake answered, and needs no timer (21, 22)", () => {
    const { host, ask } = start(null);
    const answers = ask();
    // Such a host cannot read the hello. It answers the ask as it always did.
    host().on.message({ type: "backend", httpUrl: "http://127.0.0.1:1/", token: "desktop-token" });
    expect(answers).toEqual([
      expect.objectContaining({
        ok: false,
        reason: "desktop_too_old",
        needs: "1.0.0",
        found: null,
      }),
    ]);
    expect(JSON.stringify(answers)).not.toContain("desktop-token");
    // Its failures say the same, whatever they were.
    const again = ask();
    host().on.message({
      type: "backend_failed",
      message: "no file",
      reason: "desktop_not_running",
    });
    expect(again).toEqual([expect.objectContaining({ reason: "desktop_too_old" })]);
  });

  it("ends a desktop too old, or an extension too old, on that side's card, with the versions (22)", () => {
    const old = start({ ...HOST, protocol: 0, version: "0.9.0" });
    const desktopTooOld = old.ask();
    old.host().on.message({ type: "backend", httpUrl: "http://127.0.0.1:1/", token: "t" });
    expect(desktopTooOld).toEqual([
      expect.objectContaining({ reason: "desktop_too_old", needs: "1.0.0", found: "0.9.0" }),
    ]);

    const newer = start({
      ...HOST,
      protocol: 3,
      oldestPeerProtocol: 2,
      minPeerVersion: "2.0.0",
      version: "2.1.0",
    });
    const extensionTooOld = newer.ask();
    newer.host().on.message({
      type: "backend_failed",
      message: "This Cadsense extension is too old for Cadsense desktop.",
    });
    expect(extensionTooOld).toEqual([
      expect.objectContaining({
        reason: "extension_too_old",
        needs: "2.0.0",
        desktop: "2.1.0",
        found: "1.0.0",
      }),
    ]);
  });

  it("tells who is signed in only to a host that ties calls to a user (23)", () => {
    const users = (sent: ReadonlyArray<ExtensionMessage>) =>
      sent.filter((message) => message.type === "onshape_user");
    const without = start({ ...HOST, capabilities: ["onshape-cancel", "page-credential"] });
    without.ask();
    without.broker.reportUser("user-a");
    expect(users(without.host().sent)).toEqual([]);
    // From before the handshake, too.
    const legacy = start(null);
    legacy.ask();
    legacy.broker.reportUser("user-a");
    expect(users(legacy.host().sent)).toEqual([]);
  });

  it("tells a page what a desktop older than the extension lacks (24)", () => {
    const { host, ask } = start({ ...HOST, capabilities: ["onshape-cancel", "page-credential"] });
    const answers = ask();
    host().on.message({
      type: "backend",
      httpUrl: "http://127.0.0.1:1/",
      token: "t",
      serverVersion: "1.0.0",
    });
    expect(answers).toEqual([
      {
        ...ready("http://127.0.0.1:1/", "t", ["onshape-call-binding"]),
        desktop: { version: "1.0.0", serverVersion: "1.0.0", lacks: ["onshape-call-binding"] },
      },
    ]);
  });

  it("passes a page's credential to the host when the page checks its server (25)", () => {
    const { host, ask } = start();
    const answers = ask("page-credential");
    expect(host().sent.at(-1)).toEqual({ type: "open_backend", credential: "page-credential" });
    // The server no longer accepts it: the page is told so, and starts over.
    host().on.message({
      type: "backend",
      httpUrl: "http://127.0.0.1:1/",
      token: "page-credential",
      stale: true,
    });
    expect(answers).toEqual([{ ...ready("http://127.0.0.1:1/", "page-credential"), stale: true }]);
  });
});
