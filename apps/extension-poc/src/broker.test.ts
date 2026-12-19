/**
 * The background's decisions (`broker.ts`), with stand-ins for Chrome's ports: a host port that
 * records what it was sent, and tab ports that record the calls they were given. Each test moves
 * the parts one step at a time, so the order of a race is the order of its lines.
 *
 * Ways the broker could fail, written before the code.
 *
 * Whose call an answer is:
 *
 *  1. A tab answers late, after the host that asked went away and another connected. The answer
 *     goes to the host connected now, which never made that call. If that host has a call with
 *     the same id, it takes another call's answer for its own.
 *  2. A tab answers a call that was given to another tab, and the answer is passed on.
 *  3. More arrives for a call that already ended (its last piece, or status 0), and is passed on.
 *  4. A tab closes mid-call and the host waits out the server's deadline. Or the failure goes to
 *     a host that connected later, not to the one that asked.
 *  5. A tab connects again (its page reloaded) before its old port ended. The old port's end
 *     takes the new entry away, and the tab gets no more calls.
 *  6. With no tab for a call, the host is not told, and the server waits a minute.
 *  7. A host that went away leaves its calls in the table for good.
 *
 * Pages that ask for the server:
 *
 *  8. A page asks and no host can start: the page waits for good, or is told the wrong reason.
 *  9. The host goes away before it answered, and the page waits for good.
 *
 * When the host runs:
 *
 * 10. An Onshape document tab opens and no page asks for the server. The host never starts, so
 *     the server has no relay, and a sync started in the desktop app runs on the API key though
 *     the document is open in the browser.
 * 11. A second tab, or an ask while the host runs, starts a second host.
 * 12. The last tab closes with no extension page open, and the host stays: an idle process, and
 *     an idle relay at the server, for as long as the browser runs.
 * 13. The host is let go while a tab is connected, a page is open, or a page still waits for its
 *     answer.
 * 14. A host that went away while a tab is open is not started again, and the relay is gone
 *     until a page asks.
 * 15. A host that cannot start is started again without end: none is installed, or it dies at
 *     once.
 *
 * Cancelling:
 *
 * 16. The host says the server stopped waiting for a call, and the tab is not told. Its fetch
 *     runs on, and a large download is read to its end for nobody.
 * 17. The tab is told, and what it had already sent on its way is still passed to the host.
 * 18. Another tab than the one that holds the call is told to stop, or a host stops a call it
 *     did not make.
 * 19. A host goes away with calls in tabs (it was killed), and their fetches run on.
 * 20. A cancel for a call that has ended, or that never was, does something.
 *
 * Who is signed in. The server ties an operation to one browser and one Onshape user:
 *
 * 21. The host is never told which Onshape user the tabs report. Or it is told once, and not
 *     when the person signs in as someone else, signs out, or closes the last tab.
 * 22. A tab that has not heard from Onshape yet reports, and the user the host knew is wiped.
 * 23. A host that starts later is not told the user known by then.
 * 24. A call that names the user it must run as reaches the tab without the name.
 * 25. The tab refuses a call for the wrong user, and the host hears a plain failure or "no tab".
 *
 * The handshake (`negotiate` decides; the broker acts on it):
 *
 * 26. A host is started and not told what the extension is, so it cannot adapt. Or it is told
 *     after something else.
 * 27. A host from before the handshake answers a page, and the page gets what it sent: the
 *     desktop's own token. Or the page waits for a hello that never comes.
 * 28. A host too old, or an extension too old, ends on no card, or on the other side's card, or
 *     the card lacks the versions the handshake knew.
 * 29. A host that cannot tie a call to a user is still told who is signed in, and fails to read
 *     the message. Or a host that can is never told, because its hello came after the report.
 * 30. A page that works with a desktop older than the extension is not told what is off, and
 *     cannot say "Update Cadsense desktop for every feature".
 * 31. A page's credential, sent to check its server, does not reach the host.
 */
import { describe, expect, it } from "vite-plus/test";

import { type HostEvents, makeBroker } from "./broker.ts";
import {
  type BackendAnswer,
  type ExtensionMessage,
  type Hello,
  OWN_PROTOCOL,
  type TabInfo,
  type TabRequest,
} from "./protocol.ts";

/** This extension, as the broker says it in `hello`. */
const EXTENSION: Hello = { ...OWN_PROTOCOL, minPeerVersion: "1.0.0", version: "1.0.0" };
/** A current host's `hello`. */
const HOST: Hello = { ...OWN_PROTOCOL, minPeerVersion: "1.0.0", version: "1.0.0" };

const DOCUMENT_A = "a".repeat(24);
const DOCUMENT_B = "b".repeat(24);
const ids = `w/${"c".repeat(24)}/e/${"d".repeat(24)}`;
const tabUrl = (document: string) => `https://cad.onshape.com/documents/${document}/${ids}`;
const readOf = (document: string) =>
  `https://cad.onshape.com/api/v17/assemblies/d/${document}/${ids}`;

/**
 * A broker, the host connections it opened, and tabs that connect to it. Each host answers the
 * broker's `hello` with `hostHello` as soon as it gets it, as a current host does. With null it
 * says nothing back, as a host from before the handshake.
 */
function start(hostHello: Hello | null = HOST) {
  const hosts: Array<{
    readonly sent: ExtensionMessage[];
    readonly on: HostEvents;
    /** Whether the broker closed the port, which ends the host. */
    closed: boolean;
  }> = [];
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
  });
  /** A content script that connected and reported its page. */
  const openTab = (tabId: number, info: Partial<TabInfo> = {}) => {
    const given: TabRequest[] = [];
    const link = broker.tabConnected(tabId, { postMessage: (message) => given.push(message) });
    /** The page reports itself: signed in, with no user id, unless `next` says otherwise. */
    const report = (next: Partial<TabInfo> = {}) =>
      link.received({
        type: "tab",
        tab: {
          url: tabUrl(DOCUMENT_A),
          title: "Document | Tab",
          signedIn: true,
          userId: null,
          ...next,
        },
      });
    report(info);
    return { given, report, ...link };
  };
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
  return { broker, hosts, host, openTab, ask };
}

/** A host's request for one Onshape read. */
const request = (id: string, document = DOCUMENT_A) =>
  ({
    type: "onshape_request",
    id,
    method: "GET",
    url: readOf(document),
    accept: "application/json",
  }) as const;
const fetched = (id: string, status = 200) =>
  ({ type: "fetched", id, status, contentType: "application/json", retryAfter: null }) as const;
const chunk = (id: string, last: boolean) => ({ type: "chunk", id, data: "e30=", last }) as const;
/** What a host was sent, without the handshake and the asks for the server. */
const relayed = (sent: ReadonlyArray<ExtensionMessage>) =>
  sent.filter((message) => message.type !== "open_backend" && message.type !== "hello");
/** A page's answer when the server is at `httpUrl` with `token`, from a current host. */
const ready = (httpUrl: string, token: string, lacks: ReadonlyArray<string> = []) => ({
  ok: true,
  httpUrl,
  token,
  desktop: { version: "1.0.0", serverVersion: null, lacks },
});

describe("whose call an answer is", () => {
  it("drops a tab's late answer once the host that asked is gone, though another connected (1, 7)", () => {
    const { hosts, host, openTab, ask } = start();
    ask();
    const tab = openTab(1);
    const old = host();
    old.on.message(request("old-host:1"));
    expect(tab.given).toEqual([
      { type: "fetch", request: expect.objectContaining({ id: "old-host:1" }) },
    ]);

    // The host goes away with the call in the tab, and a page's ask starts another.
    old.on.disconnected("Native host has exited.");
    ask();
    expect(hosts).toHaveLength(2);

    // Now the tab answers the old call. The new host never made it.
    tab.received(fetched("old-host:1"));
    tab.received(chunk("old-host:1", true));
    expect(relayed(host().sent)).toEqual([]);
    expect(relayed(old.sent)).toEqual([]);
  });

  it("passes on an answer only from the tab the call was given to (2)", () => {
    const { host, openTab, ask } = start();
    ask();
    const shows = openTab(1, { url: tabUrl(DOCUMENT_A) });
    const other = openTab(2, { url: tabUrl(DOCUMENT_B) });
    host().on.message(request("call-1", DOCUMENT_A));
    expect(shows.given).toHaveLength(1);
    expect(other.given).toEqual([]);

    other.received(fetched("call-1", 403));
    expect(relayed(host().sent)).toEqual([]);
    shows.received(fetched("call-1"));
    shows.received(chunk("call-1", true));
    expect(relayed(host().sent)).toEqual([
      {
        type: "onshape_response",
        id: "call-1",
        status: 200,
        contentType: "application/json",
        retryAfter: null,
      },
      { type: "onshape_chunk", id: "call-1", data: "e30=", last: true },
    ]);
  });

  it("passes on nothing for a call that has ended (3)", () => {
    const { host, openTab, ask } = start();
    ask();
    const tab = openTab(1);
    host().on.message(request("whole"));
    host().on.message(request("failed"));
    tab.received(fetched("whole"));
    tab.received(chunk("whole", false));
    tab.received(chunk("whole", true));
    tab.received(fetched("failed", 0));
    const before = relayed(host().sent).length;
    expect(before).toBe(4);

    tab.received(chunk("whole", true));
    tab.received(fetched("whole"));
    tab.received(chunk("failed", true));
    expect(relayed(host().sent)).toHaveLength(before);
  });

  it("fails a closed tab's calls at once, to the host that asked (4)", () => {
    const { host, openTab, ask } = start();
    ask();
    const tab = openTab(1);
    host().on.message(request("call-1"));
    tab.disconnected();
    expect(relayed(host().sent)).toEqual([
      { type: "onshape_response", id: "call-1", status: 0, contentType: null, retryAfter: null },
    ]);
    // Once.
    tab.disconnected();
    expect(relayed(host().sent)).toHaveLength(1);

    // And with the host gone first, nobody is told.
    const again = openTab(1);
    host().on.message(request("call-2"));
    const old = host();
    old.on.disconnected("Native host has exited.");
    ask();
    again.disconnected();
    expect(relayed(host().sent)).toEqual([]);
    expect(relayed(old.sent)).toHaveLength(1);
  });

  it("keeps a tab that connected again when its old port ends (5)", () => {
    const { host, openTab, ask } = start();
    ask();
    const old = openTab(1);
    const reloaded = openTab(1);
    old.disconnected();
    host().on.message(request("call-1"));
    expect(reloaded.given).toHaveLength(1);
    expect(old.given).toEqual([]);
  });

  it("tells the host when no tab can take a call (6)", () => {
    const { host, ask } = start();
    ask();
    host().on.message(request("call-1"));
    expect(relayed(host().sent)).toEqual([
      {
        type: "onshape_response",
        id: "call-1",
        status: 0,
        contentType: null,
        retryAfter: null,
        refused: "no-tab",
      },
    ]);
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

  it("says why when no host starts, or it goes before it answered (8, 9)", () => {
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

  it("tells the tab that holds the call to stop it, and passes on nothing more (16, 17, 18)", () => {
    const { host, openTab, ask } = start();
    ask();
    const shows = openTab(1, { url: tabUrl(DOCUMENT_A) });
    const other = openTab(2, { url: tabUrl(DOCUMENT_B) });
    host().on.message(request("call-1", DOCUMENT_A));
    // The tab sent the status and one piece. Then the server stopped waiting.
    shows.received(fetched("call-1"));
    shows.received(chunk("call-1", false));
    host().on.message(cancel("call-1"));
    expect(shows.given.at(-1)).toEqual({ type: "cancel", id: "call-1" });
    expect(other.given).toEqual([]);

    // The pieces the tab sent before it heard are dropped.
    const before = relayed(host().sent).length;
    shows.received(chunk("call-1", false));
    shows.received(chunk("call-1", true));
    expect(relayed(host().sent)).toHaveLength(before);
    // And a tab that closes now has no call to fail.
    shows.disconnected();
    expect(relayed(host().sent)).toHaveLength(before);
  });

  it("stops no call for a cancel that names an ended call, or none (20)", () => {
    const { host, openTab, ask } = start();
    ask();
    const tab = openTab(1);
    host().on.message(request("call-1"));
    tab.received(fetched("call-1"));
    tab.received(chunk("call-1", true));
    const given = tab.given.length;
    host().on.message(cancel("call-1"));
    host().on.message(cancel("never-made"));
    expect(tab.given).toHaveLength(given);
  });

  it("stops the calls of a host that went away, in the tabs that hold them (19)", () => {
    const { host, openTab, ask } = start();
    ask();
    const tab = openTab(1);
    host().on.message(request("call-1"));
    host().on.message(request("call-2"));
    tab.received(fetched("call-1"));
    tab.received(chunk("call-1", true));
    host().on.disconnected("Native host has exited.");
    // The call that had ended is not stopped. The one still in the tab is.
    expect(tab.given.filter((message) => message.type === "cancel")).toEqual([
      { type: "cancel", id: "call-2" },
    ]);
  });
});

describe("who is signed in", () => {
  const users = (sent: ReadonlyArray<ExtensionMessage>) =>
    sent.flatMap((message) => (message.type === "onshape_user" ? [message.userId] : []));

  it("tells the host the Onshape user the tabs report, each time it changes (21, 22)", () => {
    const { host, openTab, ask } = start();
    // A page waits for the server, so the host stays when the tabs go.
    ask();
    const tab = openTab(1, { userId: "user-a" });
    expect(users(host().sent)).toEqual(["user-a"]);
    // The same again says nothing new.
    tab.report({ userId: "user-a", title: "Document | Another tab" });
    expect(users(host().sent)).toEqual(["user-a"]);
    // A second tab that has not heard from Onshape yet wipes nothing.
    const unknown = openTab(2, { signedIn: null });
    expect(users(host().sent)).toEqual(["user-a"]);

    // The person signs in as someone else, then out, then in again.
    tab.report({ userId: "user-b" });
    tab.report({ signedIn: false });
    tab.report({ userId: "user-a" });
    expect(users(host().sent)).toEqual(["user-a", "user-b", null, "user-a"]);

    // The tab that reported closes: the browser's session is the same. The last one closes:
    // there is no tab to make a call as anyone.
    tab.disconnected();
    expect(users(host().sent)).toHaveLength(4);
    unknown.disconnected();
    expect(users(host().sent)).toEqual(["user-a", "user-b", null, "user-a", null]);
  });

  it("tells a host that starts later the user known by then (23)", () => {
    const { hosts, host, openTab } = start();
    // The tab starts the host, and reports its user to it.
    openTab(1, { userId: "user-a" });
    expect(users(host().sent)).toEqual(["user-a"]);
    host().on.disconnected("Native host has exited.");
    expect(hosts).toHaveLength(2);
    expect(users(host().sent)).toEqual(["user-a"]);
  });

  it("gives the tab the user a call must run as, and passes its refusal on (24, 25)", () => {
    const { host, openTab, ask } = start();
    ask();
    const tab = openTab(1);
    host().on.message({ ...request("bound"), asUser: "user-a" });
    host().on.message(request("unbound"));
    expect(tab.given).toEqual([
      { type: "fetch", request: expect.objectContaining({ id: "bound", asUser: "user-a" }) },
      { type: "fetch", request: expect.not.objectContaining({ asUser: expect.anything() }) },
    ]);

    tab.received({ ...fetched("bound", 0), contentType: null, refused: "wrong-user" });
    expect(relayed(host().sent)).toEqual([
      {
        type: "onshape_response",
        id: "bound",
        status: 0,
        contentType: null,
        retryAfter: null,
        refused: "wrong-user",
      },
    ]);
  });
});

describe("when the host runs", () => {
  const exited = "Native host has exited.";

  it("starts the host when the first document tab connects, with no page asking, and only one (10, 11)", () => {
    const { hosts, host, openTab, ask } = start();
    openTab(1);
    expect(hosts).toHaveLength(1);
    // Nobody asked where the server is. The host registers its relay by itself, and was only
    // told what the extension is.
    expect(host().sent).toEqual([{ type: "hello", ...EXTENSION }]);
    openTab(2);
    ask();
    expect(hosts).toHaveLength(1);
  });

  it("lets the host go when the last tab closed and no page is open, and starts it for the next tab (12)", () => {
    const { hosts, host, openTab } = start();
    const first = openTab(1);
    const second = openTab(2);
    first.disconnected();
    expect(host().closed).toBe(false);
    second.disconnected();
    expect(host().closed).toBe(true);

    openTab(3);
    expect(hosts).toHaveLength(2);
    expect(host().closed).toBe(false);
  });

  it("keeps the host while a page is open or waits for its answer (13)", () => {
    const { broker, hosts, host, openTab, ask } = start();
    // A page that is open, and has its answer.
    const page = broker.pageConnected();
    const answers = ask();
    host().on.message({ type: "backend", httpUrl: "http://127.0.0.1:1/", token: "t" });
    expect(answers).toHaveLength(1);
    const tab = openTab(1);
    tab.disconnected();
    expect(host().closed).toBe(false);
    page.disconnected();
    expect(host().closed).toBe(true);

    // A page that asked and closed: the host stays until it has answered.
    const waiting = ask();
    expect(hosts).toHaveLength(2);
    expect(host().closed).toBe(false);
    host().on.message({
      type: "backend_failed",
      message: "no file",
      reason: "desktop_not_running",
    });
    expect(waiting).toHaveLength(1);
    expect(host().closed).toBe(true);
  });

  it("starts a host again once when it went away with a tab open (14, 15)", () => {
    const { hosts, host, openTab } = start();
    const tab = openTab(1);
    host().on.disconnected(exited);
    expect(hosts).toHaveLength(2);

    // The one started in its place goes too, having said nothing: no third is started for it.
    host().on.disconnected(exited);
    expect(hosts).toHaveLength(2);
    // Until something happens in a tab.
    tab.report({ url: tabUrl(DOCUMENT_B), title: "Document | Other tab" });
    expect(hosts).toHaveLength(3);

    // A host that worked and then went away is replaced, each time.
    host().on.disconnected(exited);
    expect(hosts).toHaveLength(4);
    host().on.message(request("call-1"));
    host().on.disconnected(exited);
    expect(hosts).toHaveLength(5);
  });

  it("does not start a host again that the browser did not find, or with no tab open (15)", () => {
    const { hosts, host, openTab, ask } = start();
    const tab = openTab(1);
    host().on.disconnected("Specified native messaging host not found.");
    expect(hosts).toHaveLength(1);
    // Nor for each thing that happens in a tab, or each new tab.
    tab.report({ url: tabUrl(DOCUMENT_B), title: "Document | Other tab" });
    openTab(2).disconnected();
    expect(hosts).toHaveLength(1);

    tab.disconnected();
    ask();
    expect(hosts).toHaveLength(2);
    host().on.disconnected(exited);
    expect(hosts).toHaveLength(2);
  });
});

describe("the handshake", () => {
  it("says hello first to every host it starts, also one started again (26)", () => {
    const { hosts, host, openTab } = start();
    openTab(1, { userId: "user-a" });
    host().on.disconnected("Native host has exited.");
    expect(hosts).toHaveLength(2);
    for (const started of hosts) expect(started.sent[0]).toEqual({ type: "hello", ...EXTENSION });
  });

  it("never passes on what a host from before the handshake answered, and needs no timer (27, 28)", () => {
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

  it("ends a desktop too old, or an extension too old, on that side's card, with the versions (28)", () => {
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

  it("tells who is signed in only to a host that ties calls to a user (29)", () => {
    const users = (sent: ReadonlyArray<ExtensionMessage>) =>
      sent.filter((message) => message.type === "onshape_user");
    const without = start({ ...HOST, capabilities: ["onshape-cancel", "page-credential"] });
    without.ask();
    without.openTab(1, { userId: "user-a" });
    expect(users(without.host().sent)).toEqual([]);
    // From before the handshake, too.
    const legacy = start(null);
    legacy.openTab(1, { userId: "user-a" });
    expect(users(legacy.host().sent)).toEqual([]);
  });

  it("tells a page what a desktop older than the extension lacks (30)", () => {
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

  it("passes a page's credential to the host when the page checks its server (31)", () => {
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
