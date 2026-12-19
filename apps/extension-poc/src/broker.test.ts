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
 * When the host runs. It follows the browser and the desktop, not tabs:
 *
 *  8. The worker starts and no host starts until a tab or a page asks: a desktop started with
 *     only the browser open never gets a relay.
 *  9. The worker's start is reported more than once (the top level, `onStartup`, `onInstalled`,
 *     an Onshape tab that opens), or a page asks while the host runs, and a second host starts.
 * 10. The host is let go when no tab and no page is open, so a reload of the Onshape tab takes
 *     the relay from the server for seconds.
 * 11. A host that exits is never started again: the relay is gone until the browser restarts.
 * 12. A host that exits at once is started again at once, without end: a process each time.
 * 13. The wait between starts grows without bound, or never shrinks again: a host that ran for
 *     hours and was then killed waits minutes to come back.
 * 14. A host the browser did not find is started again on a timer, without end. Only a page's
 *     ask or the next start of the worker or a tab tries again.
 * 15. A page asks while a start waits its turn: the page waits for the timer. Or the waiting
 *     start fires after a host started for the page, and a second host starts.
 * 16. Something starts the host while a start waits its turn, and the backoff is skipped.
 *
 * Cancelling:
 *
 * 17. The host says the server stopped waiting for a call, and the call is not stopped. Its
 *     fetch runs on, and a large download is read to its end for nobody.
 * 18. The call is stopped, and what it had already sent on its way is still passed to the host.
 * 19. A host stops a call it did not make.
 * 20. A host goes away with calls running (it was killed), and their fetches run on.
 * 21. A cancel for a call that has ended, or that never was, does something.
 *
 * Who is signed in. The server ties an operation to one browser and one Onshape user:
 *
 * 22. The host is never told which Onshape user the browser is signed in as. Or it is told
 *     once, and not when the person signs in as someone else or signs out. Or it is told the
 *     same user again and again.
 * 23. A host that starts later is not told the user known by then.
 * 24. A call that names the user it must run as is made without the name, so it is not checked.
 *
 * The handshake (`negotiate` decides; the broker acts on it):
 *
 * 25. A host is started and not told what the extension is, so it cannot adapt. Or it is told
 *     after something else.
 * 26. A host from before the handshake answers a page, and the page gets what it sent: the
 *     desktop's own token. Or the page waits for a hello that never comes.
 * 27. A host too old, or an extension too old, ends on no card, or on the other side's card, or
 *     the card lacks the versions the handshake knew.
 * 28. A host that cannot tie a call to a user is still told who is signed in, and fails to read
 *     the message. Or a host that can is never told, because its hello came after the report.
 * 29. A page that works with a desktop older than the extension is not told what is off, and
 *     cannot say "Update Cadsense desktop for every feature".
 * 30. A page's credential, sent to check its server, does not reach the host.
 *
 * Later additions:
 *
 * - `open_backend` answers name no ask. With a recheck and a fresh ask in flight, the first
 *   answer goes to both pages. An error or a dropped host fails pages it never answered.
 * - A host the handshake did not find compatible, or one with no `hello`, still gets its Onshape
 *   calls made. It is kept, so after a desktop update the card stays until the browser restarts.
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
 * Each host answers the broker's `hello` with `desktop.hello` as soon as it gets it, as a current
 * host does. With null it says nothing back, as a host from before the handshake. A test that
 * changes `desktop.hello` updates the desktop: hosts started after that say the new one.
 */
function start(hostHello: Hello | null = HOST) {
  const desktop = { hello: hostHello };
  /**
   * The hosts the broker started. `closed` says the broker let one go. Like Chrome's port, one
   * that was let go throws when it is sent anything.
   */
  const hosts: Array<{
    readonly sent: ExtensionMessage[];
    readonly on: HostEvents;
    closed: boolean;
  }> = [];
  /** Each call the broker had made: the request, how to answer it, and how to end it. */
  const made: Array<{
    readonly request: OnshapeRequest;
    readonly send: (answer: OnshapeAnswer) => void;
    readonly end: () => void;
  }> = [];
  const cancelled: string[] = [];
  /** Each wait the broker started, in order. The test runs one with `fire`. */
  const timers: Array<{ readonly ms: number; readonly run: () => void; cancelled: boolean }> = [];
  /** The broker's clock, which only the test moves. */
  const clock = { now: 1_000_000 };
  const broker = makeBroker({
    extension: EXTENSION,
    wait: (ms, run) => {
      const timer = { ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    now: () => clock.now,
    connectHost: (on) => {
      const started = { sent: new Array<ExtensionMessage>(), on, closed: false };
      const said = desktop.hello;
      hosts.push(started);
      return {
        postMessage: (message) => {
          if (started.closed) throw new Error("Attempting to use a disconnected port object");
          started.sent.push(message);
          if (message.type === "hello" && said !== null) on.message({ type: "hello", ...said });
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
  /** Ends the last wait, as its timer would, unless it was cancelled. */
  const fire = () => {
    const last = timers.at(-1);
    if (!last) throw new Error("No wait was started.");
    if (!last.cancelled) last.run();
  };
  return { broker, hosts, host, ask, made, cancelled, timers, fire, clock, desktop };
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
  const fresh = { type: "backend", httpUrl: "http://127.0.0.1:1/", token: "fresh" } as const;
  const stale = { ...fresh, token: "expired", stale: true } as const;

  it("asks the host one page at a time, and gives each page its own answer, in either order", () => {
    // A recheck of an expired credential and a fresh open, in flight together, asked either way
    // round. The host's answers name no ask: each is for the one on its way.
    for (const recheckFirst of [true, false]) {
      const { host, ask } = start();
      const opens = () => host().sent.filter((message) => message.type === "open_backend");
      const first = ask(recheckFirst ? "expired" : undefined);
      const second = ask(recheckFirst ? undefined : "expired");
      const [recheck, opening] = recheckFirst ? [first, second] : [second, first];
      expect(opens()).toHaveLength(1);
      host().on.message(recheckFirst ? stale : fresh);
      expect(opens()).toHaveLength(2);
      host().on.message(recheckFirst ? fresh : stale);
      expect(recheck).toEqual([{ ...ready("http://127.0.0.1:1/", "expired"), stale: true }]);
      expect(opening).toEqual([ready("http://127.0.0.1:1/", "fresh")]);
      // An answer with no ask on its way is for nobody, not for the next page that asks.
      host().on.message({ ...fresh, token: "unasked" });
      const later = ask();
      host().on.message(fresh);
      expect(later).toEqual([ready("http://127.0.0.1:1/", "fresh")]);
    }
  });

  it("fails only the ask the host failed, and asks for the next", () => {
    const { host, ask } = start();
    const notRunning = ask();
    const crashed = ask();
    const after = ask();
    host().on.message({
      type: "backend_failed",
      message: "no file",
      reason: "desktop_not_running",
    });
    expect(notRunning).toEqual([{ ok: false, reason: "desktop_not_running", message: "no file" }]);
    host().on.message({ type: "backend_failed", message: "it crashed" });
    expect(crashed).toEqual([{ ok: false, reason: "server_failed", message: "it crashed" }]);
    expect(after).toEqual([]);
    host().on.message(fresh);
    expect(after).toEqual([ready("http://127.0.0.1:1/", "fresh")]);
  });

  it("fails only the ask on its way when the host goes mid-open, and asks a new host for the next", () => {
    const { hosts, host, ask } = start();
    const dropped = ask();
    const queued = ask();
    host().on.disconnected("Native host has exited.");
    expect(dropped).toEqual([
      { ok: false, reason: "host_stopped", message: "Native host has exited." },
    ]);
    expect(queued).toEqual([]);
    // The ask that waited its turn starts a host now, as a page that asks does.
    expect(hosts).toHaveLength(2);
    expect(host().sent).toEqual([{ type: "hello", ...EXTENSION }, { type: "open_backend" }]);
    host().on.message(fresh);
    expect(queued).toEqual([ready("http://127.0.0.1:1/", "fresh")]);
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

  it("stops the call, and passes on nothing more of it (17, 18)", () => {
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

  it("stops no call for a cancel that names an ended call, or none, or another host's (19, 21)", async () => {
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

  it("stops the calls of a host that went away (20)", async () => {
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

  it("tells the host the Onshape user, each time it changes (22)", () => {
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

  it("tells a host that starts later the user known by then (23)", () => {
    const { broker, hosts, host, ask } = start();
    broker.reportUser("user-a");
    ask();
    expect(users(host().sent)).toEqual(["user-a"]);
    host().on.disconnected("Native host has exited.");
    ask();
    expect(hosts).toHaveLength(2);
    expect(users(host().sent)).toEqual(["user-a"]);
  });

  it("gives the call the user it must run as (24)", () => {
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
  const notFound = "Specified native messaging host not found.";

  it("starts the host when the worker starts, with no tab and no page, and only one (8, 9)", () => {
    const { broker, hosts, host, ask } = start();
    expect(hosts).toHaveLength(0);
    broker.start();
    expect(hosts).toHaveLength(1);
    // Nobody asked where the server is. The host registers its relay by itself, and was only
    // told what the extension is.
    expect(host().sent).toEqual([{ type: "hello", ...EXTENSION }]);
    // The top level, `onStartup` and `onInstalled` all report the one start. A page asks.
    broker.start();
    broker.start();
    ask();
    expect(hosts).toHaveLength(1);
  });

  it("keeps the host with no tab and no page open, and after a page got its answer (10)", () => {
    const { broker, hosts, host, ask, made } = start();
    broker.start();
    const answers = ask();
    host().on.message({
      type: "backend_failed",
      message: "no file",
      reason: "desktop_not_running",
    });
    expect(answers).toHaveLength(1);
    // The same host still takes the server's calls, and none was started in its place.
    host().on.message(request("call-1"));
    expect(made).toHaveLength(1);
    expect(hosts).toHaveLength(1);
  });

  it("starts a host that exited again after a wait, which doubles while hosts exit at once (11, 12)", () => {
    const { broker, hosts, host, timers, fire, clock } = start();
    broker.start();
    // Each host goes at once, having said nothing more than its hello.
    const waits: number[] = [];
    for (let round = 0; round < 12; round++) {
      clock.now += 100;
      host().on.disconnected(exited);
      // Nothing starts until the wait is over.
      expect(hosts).toHaveLength(round + 1);
      waits.push(timers.at(-1)!.ms);
      fire();
      expect(hosts).toHaveLength(round + 2);
    }
    expect(waits).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000,
      300_000,
    ]);
  });

  it("starts a host that ran for a while again after the first wait (13)", () => {
    const { broker, host, timers, fire, clock } = start();
    broker.start();
    for (let round = 0; round < 4; round++) {
      clock.now += 100;
      host().on.disconnected(exited);
      fire();
    }
    expect(timers.at(-1)!.ms).toBe(8_000);
    // This one runs for a minute, and is then killed.
    clock.now += 60_000;
    host().on.disconnected(exited);
    expect(timers.at(-1)!.ms).toBe(1_000);
    fire();
    clock.now += 100;
    host().on.disconnected(exited);
    expect(timers.at(-1)!.ms).toBe(2_000);
  });

  it("starts no host the browser did not find on a timer, but for a page or a new start (14)", () => {
    const { broker, hosts, host, timers } = start();
    broker.start();
    host().on.disconnected(notFound);
    expect(timers).toHaveLength(0);
    // The same start, reported again in the same worker, finds nothing new.
    broker.start();
    expect(hosts).toHaveLength(1);
    // A page asks: the person may have installed Cadsense since.
    const answers = ask();
    expect(hosts).toHaveLength(2);
    host().on.disconnected(notFound);
    expect(answers).toEqual([{ ok: false, reason: "not_installed", message: notFound }]);
    // An Onshape tab opens, which reports a start: it tries again too.
    broker.onshapeTabOpened();
    expect(hosts).toHaveLength(3);
    expect(timers).toHaveLength(0);

    function ask() {
      const got: unknown[] = [];
      broker.openBackend((answer) => got.push(answer));
      return got;
    }
  });

  it("starts the host for a page that asks while a start waits, and only that one (15)", () => {
    const { hosts, host, ask, timers, broker } = start();
    broker.start();
    host().on.disconnected(exited);
    expect(timers.at(-1)!.cancelled).toBe(false);
    const answers = ask();
    expect(hosts).toHaveLength(2);
    expect(host().sent).toEqual([{ type: "hello", ...EXTENSION }, { type: "open_backend" }]);
    expect(timers.at(-1)!.cancelled).toBe(true);
    host().on.message({ type: "backend", httpUrl: "http://127.0.0.1:1/", token: "t" });
    expect(answers).toHaveLength(1);
  });

  it("waits out the backoff when a start is reported while a start waits (16)", () => {
    const { broker, hosts, host, timers, fire } = start();
    broker.start();
    host().on.disconnected(exited);
    broker.start();
    broker.onshapeTabOpened();
    expect(hosts).toHaveLength(1);
    fire();
    expect(hosts).toHaveLength(2);
    // A timer that fires late, once a host runs, starts no second one.
    host().on.disconnected(exited);
    const late = timers.at(-1)!;
    ask();
    late.run();
    expect(hosts).toHaveLength(3);

    function ask() {
      broker.openBackend(() => {});
    }
  });
});

describe("the handshake", () => {
  it("says hello first to every host it starts, also one started again (25)", () => {
    const { broker, hosts, host, fire } = start();
    broker.reportUser("user-a");
    broker.start();
    host().on.disconnected("Native host has exited.");
    fire();
    expect(hosts).toHaveLength(2);
    for (const started of hosts) expect(started.sent[0]).toEqual({ type: "hello", ...EXTENSION });
  });

  it("never passes on what a host from before the handshake answered, and needs no timer (26, 27)", () => {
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

  it("ends a desktop too old, or an extension too old, on that side's card, with the versions (27)", () => {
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

  it("tells who is signed in only to a host that ties calls to a user (28)", () => {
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

  it("tells a page what a desktop older than the extension lacks (29)", () => {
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

  it("makes no Onshape call for a host the handshake did not find compatible, and lets it go", () => {
    // Too old, needing a newer extension, and from before the handshake (no hello: its first
    // call tells what it is).
    for (const said of [
      { ...HOST, protocol: 0 },
      { ...HOST, protocol: 3, oldestPeerProtocol: 2 },
      null,
    ]) {
      const { broker, host, made } = start(said);
      broker.start();
      host().on.message(request("call-1"));
      expect(made).toEqual([]);
      expect(host().closed).toBe(true);
    }
  });

  it("reaches the updated desktop's host on Try again, with the browser still open", () => {
    const { host, hosts, ask, made, desktop } = start({ ...HOST, protocol: 0, version: "0.9.0" });
    const before = ask();
    expect(before).toEqual([expect.objectContaining({ reason: "desktop_too_old" })]);
    expect(hosts.every((started) => started.closed)).toBe(true);

    // The desktop is updated. Its launcher now starts a host that works with this extension.
    desktop.hello = HOST;
    const after = ask();
    expect(host().closed).toBe(false);
    host().on.message({ type: "backend", httpUrl: "http://127.0.0.1:1/", token: "t" });
    expect(after).toEqual([ready("http://127.0.0.1:1/", "t")]);
    host().on.message(request("new:1"));
    expect(made.map(({ request }) => request.id)).toEqual(["new:1"]);
  });

  it("starts a host again after a host too old was let go, with the backoff, and no page", () => {
    const { broker, hosts, host, made, timers, fire, clock, desktop } = start({
      ...HOST,
      protocol: 0,
    });
    broker.start();
    expect(host().closed).toBe(true);
    // Again after the backoff, not at once, and longer each time while it is too old.
    expect(timers.map(({ ms }) => ms)).toEqual([1_000]);
    clock.now += 100;
    fire();
    expect(hosts).toHaveLength(2);
    expect(timers.map(({ ms }) => ms)).toEqual([1_000, 2_000]);

    // The desktop is updated. The next start after the wait reaches its host, with no page.
    desktop.hello = HOST;
    fire();
    expect(hosts).toHaveLength(3);
    expect(host().closed).toBe(false);
    host().on.message(request("new:1"));
    expect(made.map(({ request }) => request.id)).toEqual(["new:1"]);
  });

  it("passes a page's credential to the host when the page checks its server (30)", () => {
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
