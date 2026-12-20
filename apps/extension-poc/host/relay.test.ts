/**
 * Ways `relay.ts` could fail, written before the code. Anything that can open the relay's socket
 * and get a call through acts as the user in Onshape, and the socket's path is easy to guess.
 *
 * The secret:
 *
 *  1. A call with no secret header reaches a tab.
 *  2. A call with a wrong secret reaches a tab: one of another length, one of the same length,
 *     or the right one with something added.
 *  3. A wrong secret of another length crashes the check (`timingSafeEqual` throws on unequal
 *     lengths), so the caller gets a dropped socket instead of a refusal, and nothing is logged.
 *  4. The secret is checked after the call went out, for example once the body has arrived.
 *  5. Before the host started a server it has no secret, and an empty header matches it.
 *  6. A refusal is not logged, so a probe goes unseen.
 *  7. A call with the right secret is refused, so the browser session never works.
 *
 * Calls the server gave up on:
 *
 *  8. The server stops waiting (its 60 s deadline) and no tab ever answers. The call stays in
 *     the relay's table forever, and the table grows with every such call.
 *  9. A tab answers late, after the server stopped waiting. The relay writes to a closed
 *     response and throws, which would take the host down.
 * 10. Forgetting a call on close also forgets calls that ended normally, or the next call.
 *
 * No Onshape tab:
 *
 * 11. A call the browser had no tab for comes back as a bare 502, which the server reads as a
 *     network failure and tells the user to check their connection.
 * 12. A tab that failed to make the call, which also answers status 0, is reported as no tab.
 *
 * A host that started again, and two browsers:
 *
 * 13. A host numbers its calls from 1, so a host that starts again gives its first call the id
 *     of the old host's first call. A tab still busy with the old call answers late, and the new
 *     host takes that for the answer to its own call: one request gets another's answer.
 * 14. Two browsers' hosts give two calls the same id, and anything that sees both mixes them up.
 *
 * Cancelling:
 *
 * 15. The server stops waiting for a call (its deadline, an operation that was stopped, the
 *     server going away) and the browser is never told. The tab's fetch runs on, and a large
 *     download is read to its end for nobody.
 * 16. The server stops waiting while the body is on its way: the status and some pieces went
 *     out already. The browser is not told, or a later piece is written to a closed response.
 * 17. The browser is told to stop a call that ended as it should, or is told twice.
 *
 * One browser, one account. The server ties an operation to one relay and one Onshape user:
 *
 * 18. Asked who it is, the relay gives no id, one that changes, or the id of another host. Or
 *     it answers a caller without the secret.
 * 19. It names a user the browser did not report, or keeps the old one after the browser
 *     reported another, or none.
 * 20. A call that names another relay is passed to a tab.
 * 21. A call that names a user reaches the browser without the name, so no tab can check it.
 *     Or a call that names none arrives with one.
 * 22. A tab's refusal for the wrong user comes back as a bare 502 or as no-tab. The server
 *     cannot tell it from a tab that failed, or from a browser with no tab.
 *
 * And an extension that cannot do all the host can (the handshake, `useExtension`):
 *
 * 23. Its tabs cannot check a call's user, and such a call goes to a tab anyway, which makes it
 *     as whoever is signed in. Or the relay names a user it has no way to stand behind.
 * 24. It cannot read a cancel, and is sent one, which its background fails to decode.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { CAPABILITIES, type Capability, type OnshapeRequest } from "../src/protocol.ts";
import { makeRelay } from "./relay.ts";

const SECRET = "the-secret-only-the-server-gets";
const READ = "https://cad.onshape.com/api/v17/documents/" + "a".repeat(24);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/**
 * A relay on a real socket, with what it sent on to the background and what it logged.
 * `extension` is what the extension can do, as the handshake decided: everything unless given.
 */
async function startRelay(
  secret: string | null = SECRET,
  extension: ReadonlyArray<Capability> = CAPABILITIES,
) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-relay-test-"));
  // Windows, which has no Unix sockets for Node, is the platform with no `getuid`.
  const socketPath =
    typeof process.getuid !== "function"
      ? `\\\\.\\pipe\\${NodePath.basename(directory)}`
      : NodePath.join(directory, "relay.sock");
  const sent: OnshapeRequest[] = [];
  /** The ids of the calls the relay told the browser to stop. */
  const cancelled: string[] = [];
  const logged: string[] = [];
  const relay = makeRelay({
    send: (message) => {
      if (message.type === "onshape_request") sent.push(message);
      else cancelled.push(message.id);
    },
    log: (line) => logged.push(line),
  });
  if (secret !== null) relay.useSecret(secret);
  relay.useExtension(extension);
  await new Promise<void>((resolve) => relay.server.listen(socketPath, resolve));
  cleanups.push(() => {
    relay.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });
  return { relay, socketPath, sent, cancelled, logged };
}

/**
 * Sends one call as the server does. `answer` resolves with the status, the relay's verdict
 * header, and the body. `request` is the request, to abort it.
 */
function call(
  socketPath: string,
  headers: Record<string, string>,
  url = READ,
  path = `/?url=${encodeURIComponent(url)}`,
) {
  let request!: NodeHttp.ClientRequest;
  const answer = new Promise<{ status: number; verdict: unknown; body: string }>(
    (resolve, reject) => {
      request = NodeHttp.request({ socketPath, method: "GET", path, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            verdict: response.headers["x-cadsense-relay"],
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
      request.on("error", reject);
      request.end();
    },
  );
  return { request, answer };
}

const waitFor = async (condition: () => boolean) => {
  for (let tries = 0; !condition(); tries++) {
    if (tries > 200) throw new Error("Timed out waiting.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("relay secret", () => {
  it("refuses a call without the right secret before it goes anywhere, and logs it (1-6)", async () => {
    const { socketPath, sent, logged } = await startRelay();
    const wrong = [
      {},
      { "x-cadsense-relay-secret": "" },
      { "x-cadsense-relay-secret": "short" },
      { "x-cadsense-relay-secret": "X".repeat(SECRET.length) },
      { "x-cadsense-relay-secret": `${SECRET}x` },
    ];
    for (const headers of wrong) {
      const { status, verdict } = await call(socketPath, headers).answer;
      expect({ status, verdict }).toEqual({ status: 502, verdict: "unauthorized" });
    }
    expect(sent).toEqual([]);
    expect(logged.filter((line) => line.startsWith("refused relay request"))).toHaveLength(
      wrong.length,
    );
  });

  it("refuses every call before the host has a secret (5)", async () => {
    const { socketPath, sent } = await startRelay(null);
    for (const headers of [{}, { "x-cadsense-relay-secret": "" }]) {
      const { verdict } = await call(socketPath, headers).answer;
      expect(verdict).toBe("unauthorized");
    }
    expect(sent).toEqual([]);
  });

  it("passes on a call with the right secret and writes the tab's answer back (7)", async () => {
    const { relay, socketPath, sent } = await startRelay();
    const { answer } = call(socketPath, { "x-cadsense-relay-secret": SECRET });
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toMatchObject({ type: "onshape_request", method: "GET", url: READ });
    const id = sent[0]!.id;
    relay.answer({
      type: "onshape_response",
      id,
      status: 200,
      contentType: "application/json",
      retryAfter: null,
    });
    relay.answer({ type: "onshape_chunk", id, data: btoa('{"ok":true}'), last: true });
    expect(await answer).toEqual({ status: 200, verdict: undefined, body: '{"ok":true}' });
  });

  it("still refuses a call the rule does not allow, with the right secret", async () => {
    const { socketPath, sent } = await startRelay();
    const { verdict } = await call(
      socketPath,
      { "x-cadsense-relay-secret": SECRET },
      "https://cad.onshape.com/api/../signout",
    ).answer;
    expect(verdict).toBe("refused");
    expect(sent).toEqual([]);
  });
});

describe("calls the server gave up on", () => {
  it("forgets a call the server stopped waiting for, and drops the tab's late answer (8-10)", async () => {
    const { relay, socketPath, sent, logged } = await startRelay();
    const abandoned = call(socketPath, { "x-cadsense-relay-secret": SECRET });
    abandoned.answer.catch(() => {});
    await waitFor(() => sent.length === 1);
    const id = sent[0]!.id;
    // The server's deadline: it destroys its request.
    abandoned.request.destroy();
    await waitFor(() => logged.includes(`onshape call ${id} dropped: the server stopped waiting`));

    // The tab answers anyway. Nothing is written, and nothing throws.
    relay.answer({
      type: "onshape_response",
      id,
      status: 200,
      contentType: null,
      retryAfter: null,
    });
    relay.answer({ type: "onshape_chunk", id, data: btoa("late"), last: true });
    expect(logged.filter((line) => line.startsWith(`onshape call ${id} answered`))).toEqual([]);

    // A call that ends normally is not reported as dropped, and the next call still works.
    const next = call(socketPath, { "x-cadsense-relay-secret": SECRET });
    await waitFor(() => sent.length === 2);
    const nextId = sent[1]!.id;
    expect(nextId).not.toBe(id);
    relay.answer({
      type: "onshape_response",
      id: nextId,
      status: 204,
      contentType: null,
      retryAfter: null,
    });
    relay.answer({ type: "onshape_chunk", id: nextId, data: "", last: true });
    expect((await next.answer).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(logged.filter((line) => line.endsWith("dropped: the server stopped waiting"))).toEqual([
      `onshape call ${id} dropped: the server stopped waiting`,
    ]);
  });
});

describe("cancelling", () => {
  const headers = { "x-cadsense-relay-secret": SECRET };
  const status = { type: "onshape_response", status: 200, contentType: null, retryAfter: null };

  it("tells the browser to stop a call the server stopped waiting for, once (15, 17)", async () => {
    const { relay, socketPath, sent, cancelled, logged } = await startRelay();
    const abandoned = call(socketPath, headers);
    abandoned.answer.catch(() => {});
    await waitFor(() => sent.length === 1);
    const id = sent[0]!.id;
    expect(cancelled).toEqual([]);

    // The server's deadline, or its operation was stopped: it destroys its request.
    abandoned.request.destroy();
    await waitFor(() => cancelled.length > 0);
    expect(cancelled).toEqual([id]);

    // A call that ends as it should is not cancelled, also once its connection closes.
    const whole = call(socketPath, headers);
    await waitFor(() => sent.length === 2);
    const wholeId = sent[1]!.id;
    relay.answer({ ...status, type: "onshape_response", id: wholeId });
    relay.answer({ type: "onshape_chunk", id: wholeId, data: btoa("all of it"), last: true });
    expect((await whole.answer).body).toBe("all of it");
    whole.request.destroy();
    // And neither is one the tab could not make.
    const failed = call(socketPath, headers);
    await waitFor(() => sent.length === 3);
    relay.answer({ ...status, type: "onshape_response", id: sent[2]!.id, status: 0 });
    expect((await failed.answer).status).toBe(502);
    // The relay has seen both connections close by the time a further call has gone through.
    const after = call(socketPath, headers);
    await waitFor(() => sent.length === 4);
    relay.answer({ ...status, type: "onshape_response", id: sent[3]!.id, status: 0 });
    await after.answer;
    expect(cancelled).toEqual([id]);
    expect(logged.filter((line) => line.endsWith("the server stopped waiting"))).toHaveLength(1);
  });

  it("tells the browser to stop a call whose body is on its way, and drops the rest (16)", async () => {
    const { relay, socketPath, sent, cancelled } = await startRelay();
    // The server's side, by hand: it must see the first piece arrive before it gives up.
    const firstPiece = Promise.withResolvers<string>();
    const request = NodeHttp.request(
      { socketPath, path: `/?url=${encodeURIComponent(READ)}`, headers },
      (response) => response.once("data", (piece: Buffer) => firstPiece.resolve(String(piece))),
    );
    request.on("error", () => {});
    request.end();
    await waitFor(() => sent.length === 1);
    const id = sent[0]!.id;
    relay.answer({ ...status, type: "onshape_response", id });
    relay.answer({ type: "onshape_chunk", id, data: btoa("piece one"), last: false });
    expect(await firstPiece.promise).toBe("piece one");

    // With one piece read, the server stops: its download failed, or its operation was stopped.
    request.destroy();
    await waitFor(() => cancelled.length > 0);
    expect(cancelled).toEqual([id]);

    // The tab had more on its way. Nothing is written, nothing throws, and nothing more is said.
    relay.answer({ type: "onshape_chunk", id, data: btoa("piece two"), last: false });
    relay.answer({ type: "onshape_chunk", id, data: btoa("piece three"), last: true });
    expect(cancelled).toEqual([id]);
  });
});

describe("one browser, one account", () => {
  const headers = { "x-cadsense-relay-secret": SECRET };
  /** Asks a relay who it is, as the server does. */
  const whoIs = (socketPath: string, sent: Record<string, string> = headers) =>
    call(socketPath, sent, READ, "/relay").answer;

  it("says who it is to a caller with the secret: one id for its life, and the browser's user (18, 19)", async () => {
    const { relay, socketPath, sent } = await startRelay();
    const other = await startRelay();
    const first = await whoIs(socketPath);
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toEqual({ id: relay.id, userId: null });
    expect(relay.id.length).toBeGreaterThan(8);
    expect(other.relay.id).not.toBe(relay.id);

    // The browser reports who is signed in, then someone else, then nobody.
    for (const userId of ["user-a", "user-b", null]) {
      relay.setUser(userId);
      expect(JSON.parse((await whoIs(socketPath)).body)).toEqual({ id: relay.id, userId });
    }
    // Nothing of this went to a tab, and a caller without the secret learns nothing.
    expect(sent).toEqual([]);
    const refused = await whoIs(socketPath, {});
    expect({ status: refused.status, verdict: refused.verdict, body: refused.body }).toEqual({
      status: 502,
      verdict: "unauthorized",
      body: "",
    });
    // Its calls carry its id.
    const asked = call(socketPath, headers);
    asked.answer.catch(() => {});
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.id.startsWith(`${relay.id}:`)).toBe(true);
    asked.request.destroy();
  });

  it("passes on a call that names it, and none that names another relay (20)", async () => {
    const { relay, socketPath, sent, logged } = await startRelay();
    const wrong = await call(socketPath, { ...headers, "x-cadsense-relay-id": "another-relay" })
      .answer;
    expect({ status: wrong.status, verdict: wrong.verdict }).toEqual({
      status: 421,
      verdict: "wrong-relay",
    });
    expect(sent).toEqual([]);
    expect(logged.some((line) => line.includes("another relay"))).toBe(true);

    const right = call(socketPath, { ...headers, "x-cadsense-relay-id": relay.id });
    right.answer.catch(() => {});
    await waitFor(() => sent.length === 1);
    right.request.destroy();
  });

  it("gives the tab the user a call must run as, and says so when the tab refuses (21, 22)", async () => {
    const { relay, socketPath, sent } = await startRelay();
    const bound = call(socketPath, { ...headers, "x-cadsense-onshape-user": "user-a" });
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.asUser).toBe("user-a");
    relay.answer({
      type: "onshape_response",
      id: sent[0]!.id,
      status: 0,
      contentType: null,
      retryAfter: null,
      refused: "wrong-user",
    });
    expect(await bound.answer).toMatchObject({ status: 409, verdict: "wrong-user" });

    // A call that names no user goes to the tab with none.
    const unbound = call(socketPath, headers);
    unbound.answer.catch(() => {});
    await waitFor(() => sent.length === 2);
    expect("asUser" in sent[1]!).toBe(false);
    unbound.request.destroy();
  });
});

describe("a host that started again", () => {
  it("gives its calls ids the old host never used, and drops the old call's late answer (13, 14)", async () => {
    const headers = { "x-cadsense-relay-secret": SECRET };
    // The old host's first call goes to a tab, and the host goes away before the tab answers.
    const old = await startRelay();
    const abandoned = call(old.socketPath, headers);
    abandoned.answer.catch(() => {});
    await waitFor(() => old.sent.length === 1);
    const oldId = old.sent[0]!.id;
    old.relay.close();

    // The host the browser starts in its place, and that host's first call.
    const fresh = await startRelay();
    const asked = call(fresh.socketPath, headers);
    await waitFor(() => fresh.sent.length === 1);
    const freshId = fresh.sent[0]!.id;
    expect(freshId).not.toBe(oldId);

    // The tab answers the old call now. The new host must not take it for its own call's answer.
    const answered = {
      type: "onshape_response",
      status: 200,
      contentType: "text/plain",
      retryAfter: null,
    } as const;
    fresh.relay.answer({ ...answered, id: oldId });
    fresh.relay.answer({ type: "onshape_chunk", id: oldId, data: btoa("the old"), last: true });
    fresh.relay.answer({ ...answered, id: freshId });
    fresh.relay.answer({ type: "onshape_chunk", id: freshId, data: btoa("its own"), last: true });
    expect(await asked.answer).toMatchObject({ status: 200, body: "its own" });
  });
});

describe("no Onshape tab", () => {
  it("answers 503 no-tab when the browser had no tab, and a bare 502 when a tab failed (11, 12)", async () => {
    const { relay, socketPath, sent } = await startRelay();
    const headers = { "x-cadsense-relay-secret": SECRET };
    // One after the other, so `sent` is in this order.
    const noTab = call(socketPath, headers);
    await waitFor(() => sent.length === 1);
    const failed = call(socketPath, headers);
    await waitFor(() => sent.length === 2);
    const answer = {
      type: "onshape_response",
      status: 0,
      contentType: null,
      retryAfter: null,
    } as const;
    relay.answer({ ...answer, id: sent[0]!.id, refused: "no-tab" });
    relay.answer({ ...answer, id: sent[1]!.id });
    expect(await noTab.answer).toMatchObject({ status: 503, verdict: "no-tab" });
    expect(await failed.answer).toMatchObject({ status: 502, verdict: undefined });
  });
});

describe("an extension that cannot do all the host can", () => {
  const headers = { "x-cadsense-relay-secret": SECRET };

  it("sends no tab a call bound to a user it cannot check, and names no user (23)", async () => {
    const { relay, socketPath, sent } = await startRelay(SECRET, [
      "onshape-cancel",
      "page-credential",
    ]);
    relay.setUser("user-a");
    const bound = await call(socketPath, { ...headers, "x-cadsense-onshape-user": "user-a" })
      .answer;
    expect({ status: bound.status, verdict: bound.verdict }).toEqual({
      status: 409,
      verdict: "wrong-user",
    });
    expect(sent).toEqual([]);
    const who = await call(socketPath, headers, READ, "/relay").answer;
    expect(JSON.parse(who.body)).toMatchObject({ userId: null });
  });

  it("sends no cancel to an extension that cannot read one (24)", async () => {
    const { socketPath, sent, cancelled, logged } = await startRelay(SECRET, [
      "onshape-call-binding",
      "page-credential",
    ]);
    const abandoned = call(socketPath, headers);
    abandoned.answer.catch(() => {});
    await waitFor(() => sent.length === 1);
    abandoned.request.destroy();
    await waitFor(() => logged.some((line) => line.endsWith("the server stopped waiting")));
    expect(cancelled).toEqual([]);
  });
});
