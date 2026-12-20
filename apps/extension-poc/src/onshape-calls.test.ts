/**
 * The Onshape calls the extension's background makes for the server (`onshape-calls.ts`), with
 * a stand-in for the background's `fetch` that answers only when the test says so. Each test
 * moves one step at a time: the call arrives, Onshape answers, the body arrives, a cancel
 * arrives. So the order of a race is the order of the test's lines.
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
 *  5. Onshape refuses the browser's session (401, 403), and nobody asks who is signed in again.
 *  6. The background's fetch goes without the browser's Onshape cookies: an extension's own
 *     request carries them only when it asks for them (`credentials: "include"`).
 *  7. A read waits on the XSRF cookie, which it does not need. Or a POST goes before the cookie
 *     was read, without the header.
 *
 * Cancelling:
 *
 *  8. A cancel does not stop the fetch. It runs on, and a large download is read to its end.
 *  9. A cancel arrives before Onshape answers, and the answer is sent back anyway.
 * 10. A cancel arrives while the body is read, and the status or the pieces are sent anyway.
 * 11. A cancelled call is answered as failed (status 0), though nobody waits for an answer.
 * 12. A cancel for a call that is not running stops another call, or throws.
 * 13. A finished call stays in the table for good.
 * 14. The same call arrives twice, and is made twice.
 *
 * Who a call runs as:
 *
 * 15. A call that names an Onshape user runs though the browser is signed in as another user,
 *     as none, or nobody knows who.
 * 16. That refusal is sent as a plain failure, and the server cannot tell it from a call the
 *     browser could not make.
 * 17. The background knows an old user: the person has since signed in as another one. A read
 *     that names the new user is refused, though one look at Onshape would let it run.
 * 18. A call that changes something (a POST) runs on what the background knew, without a new
 *     look at who is signed in, and so as a user the server did not name.
 * 19. A call that names no user asks who is signed in, which is one more request for each
 *     call, or is refused for who is.
 * 20. The call is stopped while the background asks who is signed in, and is made anyway.
 */
import { describe, expect, it } from "vite-plus/test";

import { makeOnshapeCalls, type OnshapeAnswer } from "./onshape-calls.ts";
import type { OnshapeRequest } from "./protocol.ts";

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
 * The background's calls, with what they sent to the host and each fetch they started. A fetch
 * waits for `answer`, and its body for `body.send` and `body.end`. `obeysAbort` false makes a
 * fetch that ignores its signal, as a stand-in for one that answers just as it is stopped.
 */
function start(
  options: {
    readonly obeysAbort?: boolean;
    readonly pieceBytes?: number;
    /** Who the browser is signed in as: what it knew (`fresh` false), and what Onshape says now. */
    readonly user?: (fresh: boolean) => string | null | Promise<string | null>;
    /** The XSRF cookie, when it is read. */
    readonly xsrf?: () => Promise<string | undefined>;
  } = {},
) {
  const sent: OnshapeAnswer[] = [];
  /** Each time the background was asked who is signed in: whether Onshape had to be asked anew. */
  const looks: boolean[] = [];
  /** How many times the XSRF cookie was read. */
  let xsrfReads = 0;
  const fetches: Array<{
    readonly url: string;
    readonly init: RequestInit;
    readonly answer: (status: number, headers?: Record<string, string>) => void;
    readonly fail: () => void;
    readonly body: { readonly send: (text: string) => void; readonly end: () => void };
  }> = [];
  let refusals = 0;
  const calls = makeOnshapeCalls({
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
    xsrfToken: () => {
      xsrfReads++;
      return options.xsrf?.() ?? Promise.resolve("xsrf-token");
    },
    session: {
      refused: () => void refusals++,
      signedInUser: async (fresh) => {
        looks.push(fresh);
        return (await options.user?.(fresh)) ?? null;
      },
    },
    ...(options.pieceBytes === undefined ? {} : { pieceBytes: options.pieceBytes }),
  });
  const ask = (id: string, request: Partial<OnshapeRequest> = {}) =>
    calls.make(
      {
        type: "onshape_request",
        id,
        method: "GET",
        url: READ,
        accept: "application/json",
        ...request,
      },
      (answer) => sent.push(answer),
    );
  return {
    calls,
    sent,
    fetches,
    looks,
    ask,
    cancel: calls.cancel,
    refusals: () => refusals,
    xsrfReads: () => xsrfReads,
  };
}

const text = (data: string) => atob(data);
const failed = (id: string) => ({
  type: "onshape_response",
  id,
  status: 0,
  contentType: null,
  retryAfter: null,
});

describe("making a call", () => {
  it("answers a refused call as failed, and makes no fetch (1)", async () => {
    const { sent, fetches, ask } = start();
    void ask("call-1", { url: "https://cad.onshape.com/api/../signout" });
    void ask("call-2", { method: "POST", body: "{}" });
    await settle();
    expect(fetches).toEqual([]);
    expect(sent).toEqual([failed("call-1"), failed("call-2")]);
  });

  it("makes the call that was judged, with the browser's cookies and the XSRF token (2, 6)", async () => {
    const { fetches, ask } = start();
    void ask("read", { url: `${READ}?withThumbnails=false`, accept: "application/json" });
    void ask("export", { method: "POST", url: EXPORT, body: EXPORT_BODY });
    await settle();
    expect(
      fetches.map(({ url, init }) => ({
        url,
        method: init.method,
        body: init.body,
        credentials: init.credentials,
      })),
    ).toEqual([
      {
        url: `${READ}?withThumbnails=false`,
        method: "GET",
        body: undefined,
        credentials: "include",
      },
      { url: EXPORT, method: "POST", body: EXPORT_BODY, credentials: "include" },
    ]);
    const read = new Headers(fetches[0]!.init.headers);
    expect(read.get("content-type")).toBeNull();
    expect(read.get("x-xsrf-token")).toBeNull();
    const posted = new Headers(fetches[1]!.init.headers);
    expect(posted.get("content-type")).toBe("application/json");
    expect(posted.get("x-xsrf-token")).toBe("xsrf-token");
    expect(posted.get("accept")).toBe("application/json");
  });

  it("reads the XSRF cookie for a POST only, and posts once it has it (7)", async () => {
    const cookie = Promise.withResolvers<string | undefined>();
    const { fetches, ask, xsrfReads } = start({ xsrf: () => cookie.promise });
    void ask("read");
    await settle();
    expect(xsrfReads()).toBe(0);
    expect(fetches).toHaveLength(1);
    void ask("export", { method: "POST", url: EXPORT, body: EXPORT_BODY });
    await settle();
    expect(xsrfReads()).toBe(1);
    expect(fetches).toHaveLength(1);
    cookie.resolve(undefined);
    await settle();
    // Without the cookie (signed out) the POST goes without the header: Onshape refuses it.
    expect(fetches).toHaveLength(2);
    expect(new Headers(fetches[1]!.init.headers).get("x-xsrf-token")).toBeNull();
  });

  it("sends the status, then the body in pieces with the last one marked (3)", async () => {
    const { sent, fetches, ask } = start({ pieceBytes: 4 });
    void ask("call-1");
    await settle();
    fetches[0]!.answer(200, { "content-type": "application/json", "retry-after": "7" });
    fetches[0]!.body.send("0123456789");
    fetches[0]!.body.end();
    await settle();
    expect(sent[0]).toEqual({
      type: "onshape_response",
      id: "call-1",
      status: 200,
      contentType: "application/json",
      retryAfter: "7",
    });
    const pieces = sent
      .slice(1)
      .flatMap((message) => (message.type === "onshape_chunk" ? [message] : []));
    expect(pieces.map(({ data, last }) => [text(data), last])).toEqual([
      ["0123", false],
      ["4567", false],
      ["89", true],
    ]);

    // A body with nothing in it still ends the answer, with one empty last piece.
    void ask("empty");
    await settle();
    fetches[1]!.answer(200);
    fetches[1]!.body.end();
    await settle();
    expect(sent.slice(-2)).toEqual([
      { type: "onshape_response", id: "empty", status: 200, contentType: null, retryAfter: null },
      { type: "onshape_chunk", id: "empty", data: "", last: true },
    ]);
  });

  it("answers a fetch that failed as failed (4)", async () => {
    const { sent, fetches, ask } = start();
    void ask("call-1");
    await settle();
    fetches[0]!.fail();
    await settle();
    expect(sent).toEqual([failed("call-1")]);
  });

  it("says so when Onshape refuses the browser's session (5)", async () => {
    const { fetches, ask, refusals } = start();
    for (const [index, status] of [200, 401, 403, 404].entries()) {
      void ask(`call-${index}`);
      await settle();
      fetches[index]!.answer(status);
      fetches[index]!.body.end();
      await settle();
    }
    expect(refusals()).toBe(2);
  });

  it("makes a call once, though it arrives twice (14)", async () => {
    const { sent, fetches, ask } = start();
    void ask("call-1");
    void ask("call-1");
    await settle();
    expect(fetches).toHaveLength(1);
    fetches[0]!.answer(200);
    fetches[0]!.body.end();
    await settle();
    expect(sent.filter((message) => message.type === "onshape_response")).toHaveLength(1);
  });
});

describe("cancelling", () => {
  it("stops a fetch Onshape has not answered, and sends nothing (8, 9, 11)", async () => {
    const { sent, fetches, ask, cancel } = start();
    void ask("call-1");
    await settle();
    expect(fetches[0]!.init.signal?.aborted).toBe(false);
    cancel("call-1");
    expect(fetches[0]!.init.signal?.aborted).toBe(true);
    await settle();
    expect(sent).toEqual([]);
  });

  it("sends nothing for a call that Onshape answers just as it is stopped (9, 11)", async () => {
    // This fetch does not hear its signal: the answer was already on its way.
    const { sent, fetches, ask, cancel } = start({ obeysAbort: false });
    void ask("call-1");
    await settle();
    cancel("call-1");
    fetches[0]!.answer(200);
    fetches[0]!.body.send("a body nobody waits for");
    fetches[0]!.body.end();
    await settle();
    expect(sent).toEqual([]);
  });

  it("stops a call whose body is on its way, and sends neither status nor pieces (8, 10, 11)", async () => {
    for (const obeysAbort of [true, false]) {
      const { sent, fetches, ask, cancel } = start({ obeysAbort });
      void ask("call-1");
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

  it("stops only the call a cancel names (12)", async () => {
    const { sent, fetches, ask, cancel } = start();
    void ask("call-1");
    void ask("call-2");
    await settle();
    cancel("call-2");
    cancel("never-made");
    expect(fetches.map(({ init }) => init.signal?.aborted)).toEqual([false, true]);
    fetches[0]!.answer(200);
    fetches[0]!.body.end();
    await settle();
    expect(sent.map((message) => message.id)).toEqual(["call-1", "call-1"]);
  });

  it("forgets a call when it ends, however it ends, and says when (13)", async () => {
    const { fetches, ask, cancel, calls } = start();
    const ended: string[] = [];
    for (const id of ["whole", "failed", "stopped"]) void ask(id).then(() => ended.push(id));
    void ask("refused", { url: "https://example.com/" }).then(() => ended.push("refused"));
    await settle();
    expect(calls.running()).toBe(3);
    fetches[0]!.answer(200);
    fetches[0]!.body.end();
    fetches[1]!.fail();
    cancel("stopped");
    await settle();
    expect(calls.running()).toBe(0);
    expect(ended.toSorted()).toEqual(["failed", "refused", "stopped", "whole"]);
    // A call that ended can be stopped no more: its signal stays as it was.
    cancel("whole");
    expect(fetches[0]!.init.signal?.aborted).toBe(false);
  });
});

describe("who a call runs as", () => {
  const wrongUser = (id: string) => ({ ...failed(id), refused: "wrong-user" });

  it("makes a call that names the signed-in user, and none that names another (15, 16)", async () => {
    for (const signedInAs of ["user-b", null]) {
      const { sent, fetches, ask } = start({ user: () => signedInAs });
      void ask("call-1", { asUser: "user-a" });
      await settle();
      expect(fetches).toEqual([]);
      expect(sent).toEqual([wrongUser("call-1")]);
    }
    const { sent, fetches, ask } = start({ user: () => "user-a" });
    void ask("call-1", { asUser: "user-a" });
    await settle();
    expect(fetches).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("looks at Onshape once more before it refuses a read for the user it knew (17)", async () => {
    // The background knew user-a. The person has since signed in as user-b.
    const { sent, fetches, looks, ask } = start({ user: (fresh) => (fresh ? "user-b" : "user-a") });
    void ask("for-b", { asUser: "user-b" });
    await settle();
    expect(looks).toEqual([false, true]);
    expect(fetches).toHaveLength(1);
    // A read for the user it knew runs on what it knew: one look, and no request to Onshape.
    void ask("for-a", { asUser: "user-a" });
    await settle();
    expect(looks).toEqual([false, true, false]);
    expect(fetches).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  it("asks Onshape who is signed in before each call that changes something (18)", async () => {
    // What the background knew says user-a. Onshape now says user-b.
    const { sent, fetches, looks, ask } = start({ user: (fresh) => (fresh ? "user-b" : "user-a") });
    void ask("write-as-a", { method: "POST", url: EXPORT, body: EXPORT_BODY, asUser: "user-a" });
    await settle();
    expect(looks).toEqual([true]);
    expect(fetches).toEqual([]);
    expect(sent).toEqual([wrongUser("write-as-a")]);

    void ask("write-as-b", { method: "POST", url: EXPORT, body: EXPORT_BODY, asUser: "user-b" });
    await settle();
    expect(looks).toEqual([true, true]);
    expect(fetches).toHaveLength(1);
  });

  it("asks nobody who is signed in for a call that names no user (19)", async () => {
    const { fetches, looks, ask } = start({ user: () => null });
    void ask("read");
    void ask("export", { method: "POST", url: EXPORT, body: EXPORT_BODY });
    await settle();
    expect(looks).toEqual([]);
    expect(fetches).toHaveLength(2);
  });

  it("makes no call that was stopped while the background asked who is signed in (20)", async () => {
    const asked = Promise.withResolvers<string | null>();
    const { sent, fetches, ask, cancel, calls } = start({ user: () => asked.promise });
    void ask("call-1", { asUser: "user-a" });
    await settle();
    cancel("call-1");
    asked.resolve("user-a");
    await settle();
    expect(fetches).toEqual([]);
    expect(sent).toEqual([]);
    expect(calls.running()).toBe(0);
  });
});
