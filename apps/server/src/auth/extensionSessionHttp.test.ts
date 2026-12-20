// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off
/**
 * The credential the browser extension's host gets for the extension's pages, through a real
 * server process (`realServer.testUtil.ts`) on a temporary data folder. Its idle time and its
 * renewal are tested with a test clock in `EnvironmentAuth.test.ts`, and what it may do in
 * `extensionSessionScope.test.ts`. Here is what only a running server shows.
 *
 * Ways this could fail, written before the code:
 *
 * 1. A request without the desktop's token gets a credential: one with no token, a wrong one,
 *    or an extension credential asking for another.
 * 2. The credential does not run what the web app runs: its session check, the shell snapshot,
 *    a websocket ticket, and a websocket that opens and answers an RPC.
 * 3. The credential gives the server a relay, or takes one away.
 * 4. A revocation answers 204 and the credential still works, or its open websocket stays open.
 *    Or a body that is not a revocation is a 500.
 * 5. A server started again on the same port with the same token, as the desktop restarts a
 *    server process that crashed, still accepts a credential from before.
 * 6. The server writes the credential or the desktop's token to its log.
 * 7. A page's Onshape work runs in the browser that registered last, not the one whose host
 *    asked for the page's credential. Or a credential is bound to a relay id the server does not
 *    hold, or a host that names no relay (an older one) gets no credential.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  BROWSER_EXTENSION_SESSION_PATH,
  ONSHAPE_RELAY_STATUS_PATH,
  ONSHAPE_SESSION_RELAY_PATH,
} from "@cadsense/contracts";
import { afterAll, assert, beforeAll, it } from "@effect/vitest";

import { freePort, type RealServer, sleep, startRealServer } from "./realServer.testUtil.ts";

const DESKTOP_TOKEN = "the-desktop-token-for-this-test";

let baseDir = "";
let port = 0;
let server: RealServer;

const start = async () => {
  server = await startRealServer({ baseDir, port, token: DESKTOP_TOKEN });
};
const call = (method: string, path: string, token: string | null, body?: unknown) =>
  server.request(method, path, token, body);

const session = async (token: string) => {
  const answer: unknown = await (await call("GET", "api/auth/session", token)).json();
  return typeof answer === "object" && answer !== null && "authenticated" in answer
    ? answer.authenticated
    : null;
};

const issue = async (token: string | null, body?: unknown) => {
  const response = await call("POST", BROWSER_EXTENSION_SESSION_PATH, token, body);
  if (response.status !== 200) return response.status;
  const grant: unknown = await response.json();
  if (
    typeof grant !== "object" ||
    grant === null ||
    !("token" in grant) ||
    typeof grant.token !== "string" ||
    !("sessionId" in grant) ||
    typeof grant.sessionId !== "string"
  )
    throw new Error("Not a grant.");
  return {
    token: grant.token,
    sessionId: grant.sessionId,
    relayId: "relayId" in grant && typeof grant.relayId === "string" ? grant.relayId : null,
  };
};

/**
 * A browser's relay on a local socket, as the extension's host runs one: it says its id to a
 * caller with its secret, and records the Onshape URL of every call, which it answers as a
 * signed-in tab would.
 */
const relayAt = async (name: string) => {
  const id = `relay-${name}`;
  const secret = `secret-of-${name}`.padEnd(32, "s");
  const socketPath = NodePath.join(baseDir, `${name}.sock`);
  const calls: string[] = [];
  const server = NodeHttp.createServer((request, response) => {
    if (request.headers["x-cadsense-relay-secret"] !== secret)
      return response.writeHead(502, { "x-cadsense-relay": "unauthorized" }).end();
    const url = new URL(request.url ?? "", "http://relay");
    if (url.pathname === ONSHAPE_RELAY_STATUS_PATH)
      return response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ id, userId: "tab-user" }));
    calls.push(url.searchParams.get("url") ?? "");
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ id: "tab-user", name: "Tab User" }));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    id,
    calls,
    registration: { socketPath, secret },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

/** Whether one RPC the web app makes answers with success. */
const probe = async (socket: Awaited<ReturnType<RealServer["openSocket"]>>) =>
  (await socket.rpc("server.probe", {})).ok;

beforeAll(async () => {
  baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-session-"));
  port = await freePort();
  await start();
}, 120_000);

afterAll(async () => {
  await server?.stop();
  NodeFS.rmSync(baseDir, { recursive: true, force: true });
});

it("1: issues a credential only for the desktop's token", async () => {
  assert.equal(await issue(null), 401);
  assert.equal(await issue("not-the-token"), 401);
  const grant = await issue(DESKTOP_TOKEN);
  if (typeof grant === "number") throw new Error(`Issue answered ${grant}.`);
  assert.notEqual(grant.token, DESKTOP_TOKEN);
  // A page cannot issue itself another.
  assert.equal(await issue(grant.token), 403);
});

it("2, 3: runs the web app, and the relay routes refuse it", async () => {
  const grant = await issue(DESKTOP_TOKEN);
  if (typeof grant === "number") throw new Error(`Issue answered ${grant}.`);

  assert.equal(await session(grant.token), true);
  assert.equal((await call("GET", "api/orchestration/shell", grant.token)).status, 200);
  const socket = await server.openSocket(grant.token);
  assert.isTrue(await probe(socket));
  socket.close();

  const relay = { socketPath: NodePath.join(baseDir, "relay.sock"), secret: "s".repeat(32) };
  assert.equal((await call("PUT", ONSHAPE_SESSION_RELAY_PATH, grant.token, relay)).status, 403);
  assert.equal(
    (
      await call("DELETE", ONSHAPE_SESSION_RELAY_PATH, grant.token, {
        socketPath: relay.socketPath,
      })
    ).status,
    403,
  );
  // The desktop's token still may.
  assert.equal((await call("PUT", ONSHAPE_SESSION_RELAY_PATH, DESKTOP_TOKEN, relay)).status, 204);
  assert.equal(
    (
      await call("DELETE", ONSHAPE_SESSION_RELAY_PATH, DESKTOP_TOKEN, {
        socketPath: relay.socketPath,
      })
    ).status,
    204,
  );
}, 30_000);

it("4: a revoked credential works for nothing, and its open websocket closes", async () => {
  const grant = await issue(DESKTOP_TOKEN);
  if (typeof grant === "number") throw new Error(`Issue answered ${grant}.`);
  const socket = await server.openSocket(grant.token);
  assert.isTrue(await probe(socket));

  // A page cannot revoke, and a body that is no revocation is a 400.
  assert.equal(
    (
      await call("DELETE", BROWSER_EXTENSION_SESSION_PATH, grant.token, {
        sessionId: grant.sessionId,
      })
    ).status,
    403,
  );
  assert.equal(
    (await call("DELETE", BROWSER_EXTENSION_SESSION_PATH, DESKTOP_TOKEN, "[1]")).status,
    400,
  );
  assert.equal(
    (
      await call("DELETE", BROWSER_EXTENSION_SESSION_PATH, DESKTOP_TOKEN, {
        sessionId: grant.sessionId,
      })
    ).status,
    204,
  );

  const closedInTime = await Promise.race([
    socket.closed.then(() => true),
    sleep(10_000).then(() => false),
  ]);
  assert.isTrue(closedInTime, "the websocket closed");
  assert.equal(await session(grant.token), false);
  assert.equal((await call("GET", "api/orchestration/shell", grant.token)).status, 401);
  assert.equal((await call("POST", "api/auth/websocket-ticket", grant.token)).status, 401);
}, 30_000);

it("5, 6: a server started again knows no credential from before, and logged none", async () => {
  const grant = await issue(DESKTOP_TOKEN);
  if (typeof grant === "number") throw new Error(`Issue answered ${grant}.`);
  assert.equal(await session(grant.token), true);

  await server.stop();
  await start();
  assert.equal(await session(grant.token), false);
  assert.equal(await session(DESKTOP_TOKEN), true);

  const logs = NodePath.join(baseDir, "userdata", "logs");
  const written = NodeFS.readdirSync(logs, { recursive: true, encoding: "utf8" })
    .map((name) => NodePath.join(logs, name))
    .filter((path) => NodeFS.statSync(path).isFile())
    .map((path) => NodeFS.readFileSync(path, "utf8"))
    .join("\n");
  assert.isAbove(written.length, 0);
  assert.notInclude(written, grant.token);
  assert.notInclude(written, DESKTOP_TOKEN);
}, 120_000);

it("7: binds a page's credential to its host's relay, and runs the page's Onshape work there", async () => {
  const started = await relayAt("started");
  const latest = await relayAt("latest");
  // The other browser registers last: work that picks a browser by itself goes there.
  for (const relay of [started, latest])
    assert.equal(
      (await call("PUT", ONSHAPE_SESSION_RELAY_PATH, DESKTOP_TOKEN, relay.registration)).status,
      204,
    );
  try {
    const grant = await issue(DESKTOP_TOKEN, { relayId: started.id });
    if (typeof grant === "number") throw new Error(`Issue answered ${grant}.`);
    assert.equal(grant.relayId, started.id);
    // A relay the server does not hold binds nothing, and an older host names none.
    for (const body of [{ relayId: "a-relay-not-held-here" }, undefined]) {
      const unbound = await issue(DESKTOP_TOKEN, body);
      assert.equal(typeof unbound === "number" ? unbound : unbound.relayId, null);
    }

    const socket = await server.openSocket(grant.token);
    const id = "f".repeat(24);
    const opened = await socket.rpc("onshape.projects.openForTab", {
      url: `https://cad.onshape.com/documents/${id}/w/${id}/e/${id}`,
      title: "Bound",
    });
    const projectId = /"projectId":"([^"]+)"/.exec(opened.text)?.[1];
    if (projectId === undefined) throw new Error(`openForTab answered ${opened.text}.`);
    assert.isTrue((await socket.rpc("cad.user.start", { projectId, kind: "discover" })).ok);
    for (let waited = 0; started.calls.length === 0 && waited < 10_000; waited += 50)
      await sleep(50);
    socket.close();

    // The catalog refresh, which runs after its request answered, asked the page's browser.
    assert.include(started.calls, "https://cad.onshape.com/api/v17/users/sessioninfo");
    assert.deepEqual(latest.calls, []);
  } finally {
    for (const relay of [started, latest]) {
      await call("DELETE", ONSHAPE_SESSION_RELAY_PATH, DESKTOP_TOKEN, {
        socketPath: relay.registration.socketPath,
      });
      await relay.close();
    }
  }
}, 30_000);
