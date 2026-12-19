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
 */
import { describe, expect, it } from "vite-plus/test";

import { type HostEvents, makeBroker } from "./broker.ts";
import type { BackendAnswer, ExtensionMessage, TabInfo, TabRequest } from "./protocol.ts";

const DOCUMENT_A = "a".repeat(24);
const DOCUMENT_B = "b".repeat(24);
const ids = `w/${"c".repeat(24)}/e/${"d".repeat(24)}`;
const tabUrl = (document: string) => `https://cad.onshape.com/documents/${document}/${ids}`;
const readOf = (document: string) =>
  `https://cad.onshape.com/api/v17/assemblies/d/${document}/${ids}`;

/** A broker, the host connections it opened, and tabs that connect to it. */
function start() {
  const hosts: Array<{ readonly sent: ExtensionMessage[]; readonly on: HostEvents }> = [];
  const broker = makeBroker({
    connectHost: (on) => {
      const sent: ExtensionMessage[] = [];
      hosts.push({ sent, on });
      return { postMessage: (message) => sent.push(message) };
    },
  });
  /** A content script that connected and reported its page. */
  const openTab = (tabId: number, info: Partial<TabInfo> = {}) => {
    const given: TabRequest[] = [];
    const link = broker.tabConnected(tabId, { postMessage: (message) => given.push(message) });
    link.received({
      type: "tab",
      tab: { url: tabUrl(DOCUMENT_A), title: "Document | Tab", signedIn: true, ...info },
    });
    return { given, ...link };
  };
  /** A page's `open_backend`, with the answers it got. */
  const ask = () => {
    const answers: BackendAnswer[] = [];
    broker.openBackend((answer) => answers.push(answer));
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
/** What a host was sent, without the asks for the server. */
const relayed = (sent: ReadonlyArray<ExtensionMessage>) =>
  sent.filter((message) => message.type !== "open_backend");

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
        noTab: true,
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
    expect(host().sent).toEqual([{ type: "open_backend" }, { type: "open_backend" }]);
    host().on.message({ type: "backend", httpUrl: "http://127.0.0.1:1/", token: "t" });
    const ready = { ok: true, httpUrl: "http://127.0.0.1:1/", token: "t" };
    expect([first, second]).toEqual([[ready], [ready]]);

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
