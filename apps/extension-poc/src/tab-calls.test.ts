/**
 * The Onshape calls a tab makes for the server (`tab-calls.ts`), with a stand-in for the page's
 * `fetch` that answers only when the test says so. Each test moves one step at a time: the call
 * arrives, Onshape answers, the body arrives, a cancel arrives. So the order of a race is the
 * order of the test's lines.
 *
 * Ways it could fail, written before the code.
 *
 * Making a call:
 *
 *  1. A call the rule refuses is made anyway. Or it is dropped with no answer, and the server
 *     waits a minute for it.
 *  2. The call goes to another address, with another method or body, than the one that was
 *     judged. Or a POST goes without its content type or Onshape's XSRF header.
 *  3. A body goes back as one message, which Chrome's port drops above its limit. Or its last
 *     piece is not marked, or an empty body sends no piece at all, and the host never ends the
 *     answer.
 *  4. A fetch that fails (the network is down) is never answered.
 *  5. Onshape refuses the page's session (401, 403), and the page does not ask who it is again.
 *
 * Cancelling:
 *
 *  6. A cancel does not stop the fetch. It runs on, and a large download is read to its end.
 *  7. A cancel arrives before Onshape answers, and the answer is sent back anyway.
 *  8. A cancel arrives while the body is read, and the status or the pieces are sent anyway.
 *  9. A cancelled call is answered as failed (status 0), though nobody waits for an answer.
 * 10. A cancel for a call that is not running stops another call, or throws.
 * 11. The page's port to the background closes, and its fetches run on for nobody.
 * 12. A finished call stays in the table for good.
 * 13. The same call arrives twice, and is made twice.
 *
 * Who a call runs as:
 *
 * 14. A call that names an Onshape user runs though the page is signed in as another user, as
 *     none, or has not learned who.
 * 15. That refusal is sent as a plain failure, and the server cannot tell it from a call the
 *     tab could not make.
 * 16. The page knows an old user: the person signed in as another one in another tab. A read
 *     that names the new user is refused, though one look at Onshape would let it run.
 * 17. A call that changes something (a POST) runs on what the page knew, without a new look at
 *     who is signed in, and so as a user the server did not name.
 * 18. A call that names no user asks who is signed in, which is one more request for each
 *     call, or is refused for who is.
 * 19. The call is stopped while the page asks who is signed in, and is made anyway.
 */
import { describe, expect, it } from "vite-plus/test";

import type { TabMessage, TabRequest } from "./protocol.ts";
import { makeTabCalls } from "./tab-calls.ts";

const READ = `https://cad.onshape.com/api/v17/documents/d/${"a".repeat(24)}/elements`;
const EXPORT = `https://cad.onshape.com/api/v17/assemblies/d/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${"c".repeat(24)}/translations`;
const EXPORT_BODY = JSON.stringify({
  formatName: "3MF",
  storeInDocument: false,
  notifyUser: false,
});

/** Lets every promise that is ready run, so the code under test reaches its next wait. */
const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

/**
 * The tab's calls, with what they sent to the background and each fetch they started. A fetch
 * waits for `answer`, and its body for `body.send` and `body.end`. `obeysAbort` false makes a
 * fetch that ignores its signal, as a stand-in for one that answers just as it is stopped.
 */
function start(
  options: {
    readonly obeysAbort?: boolean;
    readonly pieceBytes?: number;
    /** Who the page is signed in as: what it knew (`fresh` false), and what Onshape says now. */
    readonly user?: (fresh: boolean) => string | null | Promise<string | null>;
  } = {},
) {
  const sent: TabMessage[] = [];
  /** Each time the page was asked who is signed in: whether Onshape had to be asked anew. */
  const looks: boolean[] = [];
  const fetches: Array<{
    readonly url: string;
    readonly init: RequestInit;
    readonly answer: (status: number, headers?: Record<string, string>) => void;
    readonly fail: () => void;
    readonly body: { readonly send: (text: string) => void; readonly end: () => void };
  }> = [];
  let refusals = 0;
  const calls = makeTabCalls({
    fetch: (url, init) => {
      const answered = Promise.withResolvers<Response>();
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => void (body = controller),
      });
      if (options.obeysAbort !== false)
        init.signal?.addEventListener("abort", () => {
          const stopped = new DOMException("The call was stopped.", "AbortError");
          answered.reject(stopped);
          try {
            body.error(stopped);
          } catch {
            // The body had ended.
          }
        });
      fetches.push({
        url,
        init,
        answer: (status, headers = {}) =>
          answered.resolve(new Response(stream, { status, headers })),
        fail: () => answered.reject(new TypeError("Failed to fetch")),
        body: {
          send: (text) => body.enqueue(new TextEncoder().encode(text)),
          end: () => body.close(),
        },
      });
      return answered.promise;
    },
    send: (message) => sent.push(message),
    xsrfToken: () => "xsrf-token",
    sessionRefused: () => void refusals++,
    signedInUser: async (fresh) => {
      looks.push(fresh);
      return (await options.user?.(fresh)) ?? null;
    },
    ...(options.pieceBytes === undefined ? {} : { pieceBytes: options.pieceBytes }),
  });
  const ask = (
    id: string,
    request: Partial<Extract<TabRequest, { type: "fetch" }>["request"]> = {},
  ) =>
    calls.handle({
      type: "fetch",
      request: { id, method: "GET", url: READ, accept: "application/json", ...request },
    });
  const cancel = (id: string) => calls.handle({ type: "cancel", id });
  return { calls, sent, fetches, looks, ask, cancel, refusals: () => refusals };
}

const text = (data: string) => atob(data);

describe("making a call", () => {
  it("answers a refused call as failed, and makes no fetch (1)", async () => {
    const { sent, fetches, ask } = start();
    ask("call-1", { url: "https://cad.onshape.com/api/../signout" });
    ask("call-2", { method: "POST", body: "{}" });
    await settle();
    expect(fetches).toEqual([]);
    expect(sent).toEqual([
      { type: "fetched", id: "call-1", status: 0, contentType: null, retryAfter: null },
      { type: "fetched", id: "call-2", status: 0, contentType: null, retryAfter: null },
    ]);
  });

  it("makes the call that was judged, with the page's XSRF token (2)", async () => {
    const { fetches, ask } = start();
    ask("read", { url: `${READ}?withThumbnails=false`, accept: "application/json" });
    ask("export", { method: "POST", url: EXPORT, body: EXPORT_BODY });
    await settle();
    expect(fetches.map(({ url, init }) => ({ url, method: init.method, body: init.body }))).toEqual(
      [
        { url: `${READ}?withThumbnails=false`, method: "GET", body: undefined },
        { url: EXPORT, method: "POST", body: EXPORT_BODY },
      ],
    );
    expect(new Headers(fetches[0]!.init.headers).get("content-type")).toBeNull();
    const posted = new Headers(fetches[1]!.init.headers);
    expect(posted.get("content-type")).toBe("application/json");
    expect(posted.get("x-xsrf-token")).toBe("xsrf-token");
    expect(posted.get("accept")).toBe("application/json");
  });

  it("sends the status, then the body in pieces with the last one marked (3)", async () => {
    const { sent, fetches, ask } = start({ pieceBytes: 4 });
    ask("call-1");
    await settle();
    fetches[0]!.answer(200, { "content-type": "application/json", "retry-after": "7" });
    fetches[0]!.body.send("0123456789");
    fetches[0]!.body.end();
    await settle();
    expect(sent[0]).toEqual({
      type: "fetched",
      id: "call-1",
      status: 200,
      contentType: "application/json",
      retryAfter: "7",
    });
    const pieces = sent.slice(1).flatMap((message) => (message.type === "chunk" ? [message] : []));
    expect(pieces.map(({ data, last }) => [text(data), last])).toEqual([
      ["0123", false],
      ["4567", false],
      ["89", true],
    ]);

    // A body with nothing in it still ends the answer, with one empty last piece.
    ask("empty");
    await settle();
    fetches[1]!.answer(200);
    fetches[1]!.body.end();
    await settle();
    expect(sent.slice(-2)).toEqual([
      { type: "fetched", id: "empty", status: 200, contentType: null, retryAfter: null },
      { type: "chunk", id: "empty", data: "", last: true },
    ]);
  });

  it("answers a fetch that failed as failed (4)", async () => {
    const { sent, fetches, ask } = start();
    ask("call-1");
    await settle();
    fetches[0]!.fail();
    await settle();
    expect(sent).toEqual([
      { type: "fetched", id: "call-1", status: 0, contentType: null, retryAfter: null },
    ]);
  });

  it("says so when Onshape refuses the page's session (5)", async () => {
    const { fetches, ask, refusals } = start();
    for (const [index, status] of [200, 401, 403, 404].entries()) {
      ask(`call-${index}`);
      await settle();
      fetches[index]!.answer(status);
      fetches[index]!.body.end();
      await settle();
    }
    expect(refusals()).toBe(2);
  });

  it("makes a call once, though it arrives twice (13)", async () => {
    const { sent, fetches, ask } = start();
    ask("call-1");
    ask("call-1");
    await settle();
    expect(fetches).toHaveLength(1);
    fetches[0]!.answer(200);
    fetches[0]!.body.end();
    await settle();
    expect(sent.filter((message) => message.type === "fetched")).toHaveLength(1);
  });
});

describe("cancelling", () => {
  it("stops a fetch Onshape has not answered, and sends nothing (6, 7, 9)", async () => {
    const { sent, fetches, ask, cancel } = start();
    ask("call-1");
    await settle();
    expect(fetches[0]!.init.signal?.aborted).toBe(false);
    cancel("call-1");
    expect(fetches[0]!.init.signal?.aborted).toBe(true);
    await settle();
    expect(sent).toEqual([]);
  });

  it("sends nothing for a call that Onshape answers just as it is stopped (7, 9)", async () => {
    // This fetch does not hear its signal: the answer was already on its way.
    const { sent, fetches, ask, cancel } = start({ obeysAbort: false });
    ask("call-1");
    await settle();
    cancel("call-1");
    fetches[0]!.answer(200);
    fetches[0]!.body.send("a body nobody waits for");
    fetches[0]!.body.end();
    await settle();
    expect(sent).toEqual([]);
  });

  it("stops a call whose body is on its way, and sends neither status nor pieces (6, 8, 9)", async () => {
    for (const obeysAbort of [true, false]) {
      const { sent, fetches, ask, cancel } = start({ obeysAbort });
      ask("call-1");
      await settle();
      fetches[0]!.answer(200);
      fetches[0]!.body.send("the first megabytes");
      await settle();
      // Onshape answered and the body is arriving. Now the server stops waiting.
      cancel("call-1");
      expect(fetches[0]!.init.signal?.aborted).toBe(true);
      if (!obeysAbort) {
        fetches[0]!.body.send("and the rest");
        fetches[0]!.body.end();
      }
      await settle();
      expect(sent).toEqual([]);
    }
  });

  it("stops only the call a cancel names (10)", async () => {
    const { sent, fetches, ask, cancel } = start();
    ask("call-1");
    ask("call-2");
    await settle();
    cancel("call-2");
    cancel("never-made");
    expect(fetches.map(({ init }) => init.signal?.aborted)).toEqual([false, true]);
    fetches[0]!.answer(200);
    fetches[0]!.body.end();
    await settle();
    expect(sent.map((message) => (message.type === "tab" ? null : message.id))).toEqual([
      "call-1",
      "call-1",
    ]);
  });

  it("stops every call when the port to the background closes (11)", async () => {
    const { sent, fetches, ask, calls } = start();
    ask("call-1");
    ask("call-2");
    await settle();
    calls.stopAll();
    expect(fetches.map(({ init }) => init.signal?.aborted)).toEqual([true, true]);
    await settle();
    expect(sent).toEqual([]);
  });

  it("forgets a call when it ends, however it ends (12)", async () => {
    const { fetches, ask, cancel, calls } = start();
    ask("whole");
    ask("failed");
    ask("stopped");
    ask("refused", { url: "https://example.com/" });
    await settle();
    expect(calls.running()).toBe(3);
    fetches[0]!.answer(200);
    fetches[0]!.body.end();
    fetches[1]!.fail();
    cancel("stopped");
    await settle();
    expect(calls.running()).toBe(0);
    // A call that ended can be stopped no more: its signal stays as it was.
    cancel("whole");
    expect(fetches[0]!.init.signal?.aborted).toBe(false);
  });
});

describe("who a call runs as", () => {
  const wrongUser = (id: string) => ({
    type: "fetched",
    id,
    status: 0,
    contentType: null,
    retryAfter: null,
    refused: "wrong-user",
  });

  it("makes a call that names the page's user, and none that names another (14, 15)", async () => {
    for (const signedInAs of ["user-b", null]) {
      const { sent, fetches, ask } = start({ user: () => signedInAs });
      ask("call-1", { asUser: "user-a" });
      await settle();
      expect(fetches).toEqual([]);
      expect(sent).toEqual([wrongUser("call-1")]);
    }
    const { sent, fetches, ask } = start({ user: () => "user-a" });
    ask("call-1", { asUser: "user-a" });
    await settle();
    expect(fetches).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("looks at Onshape once more before it refuses a read for the user it knew (16)", async () => {
    // The page knew user-a. The person has since signed in as user-b in another tab.
    const { sent, fetches, looks, ask } = start({ user: (fresh) => (fresh ? "user-b" : "user-a") });
    ask("for-b", { asUser: "user-b" });
    await settle();
    expect(looks).toEqual([false, true]);
    expect(fetches).toHaveLength(1);
    // A read for the user it knew runs on what it knew: one look, and no request to Onshape.
    ask("for-a", { asUser: "user-a" });
    await settle();
    expect(looks).toEqual([false, true, false]);
    expect(fetches).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  it("asks Onshape who is signed in before each call that changes something (17)", async () => {
    // What the page knew says user-a. Onshape now says user-b.
    const { sent, fetches, looks, ask } = start({ user: (fresh) => (fresh ? "user-b" : "user-a") });
    ask("write-as-a", { method: "POST", url: EXPORT, body: EXPORT_BODY, asUser: "user-a" });
    await settle();
    expect(looks).toEqual([true]);
    expect(fetches).toEqual([]);
    expect(sent).toEqual([wrongUser("write-as-a")]);

    ask("write-as-b", { method: "POST", url: EXPORT, body: EXPORT_BODY, asUser: "user-b" });
    await settle();
    expect(looks).toEqual([true, true]);
    expect(fetches).toHaveLength(1);
  });

  it("asks nobody who is signed in for a call that names no user (18)", async () => {
    const { fetches, looks, ask } = start({ user: () => null });
    ask("read");
    ask("export", { method: "POST", url: EXPORT, body: EXPORT_BODY });
    await settle();
    expect(looks).toEqual([]);
    expect(fetches).toHaveLength(2);
  });

  it("makes no call that was stopped while the page asked who is signed in (19)", async () => {
    const asked = Promise.withResolvers<string | null>();
    const { sent, fetches, ask, cancel, calls } = start({ user: () => asked.promise });
    ask("call-1", { asUser: "user-a" });
    await settle();
    cancel("call-1");
    asked.resolve("user-a");
    await settle();
    expect(fetches).toEqual([]);
    expect(sent).toEqual([]);
    expect(calls.running()).toBe(0);
  });
});
