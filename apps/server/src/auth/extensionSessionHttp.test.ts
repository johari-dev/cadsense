// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off
/**
 * The credential the browser extension's host gets for the extension's pages, through a real
 * server process: `src/bin.ts` started as the desktop starts it, with its token in the bootstrap
 * envelope on fd 3, on a temporary data folder. Its idle time and its renewal are tested with a
 * test clock in `EnvironmentAuth.test.ts`. Here is what only a running server shows.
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
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { BROWSER_EXTENSION_SESSION_PATH, ONSHAPE_SESSION_RELAY_PATH } from "@cadsense/contracts";
import { afterAll, assert, beforeAll, it } from "@effect/vitest";

const serverBin = NodePath.resolve(import.meta.dirname, "../bin.ts");
const DESKTOP_TOKEN = "the-desktop-token-for-this-test";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address !== null ? resolve(address.port) : reject(),
      );
    });
  });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let baseDir = "";
let port = 0;
let httpUrl = "";
let server: NodeChildProcess.ChildProcess | null = null;

/** Starts the server as the desktop does, and resolves once it answers its own token. */
const startServer = async () => {
  const child = NodeChildProcess.spawn(process.execPath, [serverBin, "--bootstrap-fd", "3"], {
    cwd: baseDir,
    env: { ...process.env, CADSENSE_HOME: "", CADSENSE_TELEMETRY_ENABLED: "false" },
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const bootstrap = child.stdio[3];
  if (!(bootstrap instanceof NodeStream.Writable)) throw new Error("No bootstrap pipe.");
  bootstrap.end(
    `${JSON.stringify({ port, cadsenseHome: baseDir, host: "127.0.0.1", desktopBootstrapToken: DESKTOP_TOKEN })}\n`,
  );
  server = child;
  for (let waited = 0; waited < 90_000; waited += 250) {
    if (child.exitCode !== null)
      throw new Error(`The server exited with ${child.exitCode}: ${output.slice(-2_000)}`);
    if ((await session(DESKTOP_TOKEN).catch(() => null)) === true) return;
    await sleep(250);
  }
  throw new Error(`The server did not start: ${output.slice(-2_000)}`);
};

const stopServer = async () => {
  const child = server;
  server = null;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
};

const call = (method: string, path: string, token: string | null, body?: unknown) =>
  fetch(new URL(path, httpUrl), {
    method,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    signal: AbortSignal.timeout(5_000),
  });

const session = async (token: string) => {
  const answer: unknown = await (await call("GET", "api/auth/session", token)).json();
  return typeof answer === "object" && answer !== null && "authenticated" in answer
    ? answer.authenticated
    : null;
};

const issue = async (token: string | null) => {
  const response = await call("POST", BROWSER_EXTENSION_SESSION_PATH, token);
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
  return { token: grant.token, sessionId: grant.sessionId };
};

/** Opens the app's websocket with `token`, as the web app does: a ticket, then the socket. */
const openSocket = async (token: string) => {
  const issued = await call("POST", "api/auth/websocket-ticket", token);
  assert.equal(issued.status, 200);
  const { ticket } = (await issued.json()) as { ticket: string };
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${ticket}`);
  const messages: string[] = [];
  socket.addEventListener("message", (event) => messages.push(String(event.data)));
  const closed = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("The websocket did not open.")));
  });
  /** One RPC the web app makes, and whether it answered with success. */
  const probe = async (id: string) => {
    socket.send(
      JSON.stringify({ _tag: "Request", id, tag: "server.probe", payload: {}, headers: [] }),
    );
    for (let waited = 0; waited < 10_000; waited += 50) {
      const answer = messages.find((message) => message.includes(`"requestId":"${id}"`));
      if (answer) return answer.includes('"Success"');
      await sleep(50);
    }
    return false;
  };
  return { socket, closed, probe };
};

beforeAll(async () => {
  baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-session-"));
  port = await freePort();
  httpUrl = `http://127.0.0.1:${port}/`;
  await startServer();
}, 120_000);

afterAll(async () => {
  await stopServer();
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

it("2, 3: runs the web app, and cannot give the server a relay", async () => {
  const grant = await issue(DESKTOP_TOKEN);
  if (typeof grant === "number") throw new Error(`Issue answered ${grant}.`);

  assert.equal(await session(grant.token), true);
  assert.equal((await call("GET", "api/orchestration/shell", grant.token)).status, 200);
  const socket = await openSocket(grant.token);
  assert.isTrue(await socket.probe("1"));
  socket.socket.close();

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
  const socket = await openSocket(grant.token);
  assert.isTrue(await socket.probe("1"));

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

  await stopServer();
  await startServer();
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
