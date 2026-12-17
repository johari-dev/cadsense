/**
 * PROTOTYPE. The native messaging host. Chrome starts it when the extension's background calls
 * `chrome.runtime.connectNative`, and it lives as long as that port.
 *
 *   background  <- native messaging (stdin/stdout) ->  this host  -- starts -->  Cadsense server
 *                                                          ^                          |
 *                                                          +---- session relay <------+
 *
 * It does two things:
 *
 * - On `open_backend` it starts the real Cadsense server, or attaches to the one another host
 *   already runs on the same data directory, and answers with its address and token. See
 *   `backend.ts`.
 * - It is the server's session relay. The server's `OnshapeTransport` sends each Onshape call to
 *   a local socket here (CADSENSE_ONSHAPE_SESSION_SOCKET). The host passes it to the background
 *   as `onshape_request`, a tab signed in to Onshape makes it, and the tab's answer goes back.
 *
 * stdout carries native messages only, so logs go to `host.log` in the data directory, a file only
 * this user can read.
 *
 * The launcher from `scripts/install-host.ts` sets this, because Chrome starts the host without
 * the user's shell environment:
 *
 *   CADSENSE_POC_HOME   the data directory. The server's own data is in `app/` under it.
 *                       Without it: %LOCALAPPDATA%\CadsenseExtensionPoc\home on Windows, and
 *                       `~/.cadsense-extension-poc` elsewhere.
 *
 * The relay socket is a Unix socket in a temporary folder, or a named pipe on Windows.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { allowedOnshapeCall } from "@cadsense/contracts/onshapeUrls";
import { isHostWindows } from "@cadsense/shared/hostProcess";
import * as Effect from "effect/Effect";

import { type Backend, startBackend } from "./backend.ts";

import { ExtensionMessage, type HostMessage } from "../src/protocol.ts";

/** Whether this runs on Windows, where sockets are named pipes. */
const onWindows = Effect.runSync(isHostWindows);

/** On Windows beside the installed host files, so the user's data is not in a source checkout. */
const defaultHome = () =>
  onWindows && process.env.LOCALAPPDATA
    ? NodePath.join(process.env.LOCALAPPDATA, "CadsenseExtensionPoc", "home")
    : NodePath.join(NodeOS.homedir(), ".cadsense-extension-poc");
const cadsenseHome = process.env.CADSENSE_POC_HOME ?? defaultHome();
const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-poc-"));
/** The relay's local socket: a named pipe on Windows, which has no Unix sockets for Node. */
const sessionSocketPath = onWindows
  ? `\\\\.\\pipe\\${NodePath.basename(workDir)}-onshape-session`
  : NodePath.join(workDir, "onshape-session.sock");
// The log names Onshape documents, so it lives with the user's data and only they can read it.
// The modes on creation cover a new folder and file, and the chmods ones an older host left.
const createdHome = NodeFS.mkdirSync(cadsenseHome, { recursive: true, mode: 0o700 }) !== undefined;
NodeFS.chmodSync(cadsenseHome, 0o700);
/**
 * Modes mean nothing on Windows, where files take their folder's access list. So a folder this
 * host creates gets a list with this user alone, which the lock (it holds the server's token)
 * and the log inherit. A folder that was already there keeps the list it has.
 */
const closeHomeOnWindows = () => {
  try {
    NodeChildProcess.execFileSync(
      NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"),
      [cadsenseHome, "/inheritance:r", "/grant:r", `${NodeOS.userInfo().username}:(OI)(CI)F`],
      { stdio: "ignore", windowsHide: true },
    );
    return null;
  } catch (cause) {
    return String(cause);
  }
};
const homeAccessError = onWindows && createdHome ? closeHomeOnWindows() : null;
const logPath = NodePath.join(cadsenseHome, "host.log");
const logFile = NodeFS.createWriteStream(logPath, { flags: "a", mode: 0o600 });
logFile.on("open", () => NodeFS.chmod(logPath, 0o600, () => {}));
// A log that cannot be written, such as on a full disk, must not stop the host.
logFile.on("error", () => {});
const log = (line: string) => logFile.write(`${new Date().toISOString()} ${line}\n`);
if (homeAccessError) log(`could not close ${cadsenseHome} to other users: ${homeAccessError}`);

// A browser that has gone cannot be told anything. Standard input ending is what shuts the host down.
process.stdout.on("error", () => {});

/** Writes one native message: a 4-byte little-endian length, then UTF-8 JSON. */
const send = (message: HostMessage) => {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
};

// --- Onshape through the browser session --------------------------------------------------------

/** Onshape calls from the server that no tab has answered yet. */
const onshapeCalls = new Map<number, NodeHttp.ServerResponse>();
/** Body bytes received so far for each of those calls, for the log. */
const onshapeBytes = new Map<number, number>();
let nextOnshapeCallId = 1;

/**
 * The session relay. Receives each Onshape call from the server's `OnshapeTransport` as
 * `<method> /?url=<Onshape URL>` (see `apps/server/src/onshape/OnshapeSessionRelay.ts`)
 * and sends it to the background. `onOnshapeAnswer` writes the tab's answer back as the response.
 *
 * A call `allowedOnshapeCall` refuses goes nowhere and is answered 502, with the header
 * `x-cadsense-relay: refused` to tell it from a call a tab could not make. The tab checks each
 * call again. This check is here too so that a compromised or mistaken caller on this socket
 * cannot reach the user's Onshape session through a background or content script that is wrong.
 */
const sessionServer = NodeHttp.createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://host").searchParams.get("url") ?? "";
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const call = allowedOnshapeCall(request.method ?? "", url, body || undefined);
    if (!call) {
      // The address is the caller's text, so the log gets it as a JSON string, on one line.
      log(`refused onshape call: ${request.method} ${JSON.stringify(url.slice(0, 300))}`);
      return response.writeHead(502, { "x-cadsense-relay": "refused" }).end();
    }
    const id = nextOnshapeCallId++;
    onshapeCalls.set(id, response);
    log(`onshape call ${id}: ${call.method} ${new URL(call.url).pathname}`);
    send({
      type: "onshape_request",
      id,
      ...call,
      accept: request.headers.accept ?? "application/json",
    });
  });
});

const onOnshapeAnswer = (
  message: Extract<ExtensionMessage, { type: "onshape_response" | "onshape_chunk" }>,
) => {
  const response = onshapeCalls.get(message.id);
  if (!response) return;
  if (message.type === "onshape_response") {
    log(`onshape call ${message.id} answered ${message.status}`);
    if (message.status === 0) {
      onshapeCalls.delete(message.id);
      // A tab that closed mid-body: the status already went out, so cut the body short.
      if (response.headersSent) return response.destroy();
      return response.writeHead(502).end();
    }
    return response.writeHead(message.status, {
      ...(message.contentType ? { "content-type": message.contentType } : {}),
      ...(message.retryAfter ? { "retry-after": message.retryAfter } : {}),
    });
  }
  const bytes = Buffer.from(message.data, "base64");
  onshapeBytes.set(message.id, (onshapeBytes.get(message.id) ?? 0) + bytes.length);
  response.write(bytes);
  if (!message.last) return;
  log(`onshape call ${message.id} body: ${onshapeBytes.get(message.id)} bytes`);
  onshapeBytes.delete(message.id);
  onshapeCalls.delete(message.id);
  response.end();
};

// --- The Cadsense server ------------------------------------------------------------------------

/**
 * The real Cadsense server, started on the first `open_backend`, and again by a later one if it
 * has stopped. Its data lives in `app/` under the home directory.
 */
let backend: Promise<Backend> | null = null;

/**
 * The server for an `open_backend`: the one from `earlier` while it still answers, or a new one.
 * A server can be gone because it crashed, or because the host that owned it closed.
 */
const openBackend = async (earlier: Promise<Backend> | null) => {
  const current = await earlier?.catch(() => null);
  if (current && (await current.alive())) return current;
  return startBackend({
    baseDir: NodePath.join(cadsenseHome, "app"),
    sessionSocket: sessionSocketPath,
    log: (chunk) => logFile.write(chunk),
  });
};

// --- The native messaging port ----------------------------------------------------------------

const decodeExtensionMessage = Schema.decodeUnknownSync(Schema.fromJsonString(ExtensionMessage));

/** Logs a failure the host can carry on after. */
const report = (what: string, cause: unknown) =>
  log(`${what}: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);

const onExtensionMessage = (message: ExtensionMessage) => {
  if (message.type !== "open_backend") return onOnshapeAnswer(message);
  backend = openBackend(backend);
  backend.then(
    ({ httpUrl, token }) => {
      log(`server ready at ${httpUrl}`);
      send({ type: "backend", httpUrl, token });
    },
    (cause: unknown) => {
      log(`server failed to start: ${String(cause)}`);
      send({
        type: "backend_failed",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    },
  );
};

const shutdown = () => {
  void backend?.then(
    (started) => started.stop(),
    () => {},
  );
  sessionServer.close();
  for (const response of onshapeCalls.values()) response.destroy();
  NodeFS.rmSync(workDir, { recursive: true, force: true });
  logFile.end(() => process.exit(0));
};

let buffered: Buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 4) {
    const length = buffered.readUInt32LE(0);
    if (buffered.length < 4 + length) break;
    const body = buffered.subarray(4, 4 + length).toString("utf8");
    buffered = buffered.subarray(4 + length);
    // One bad message must not end the host and the server with it.
    try {
      onExtensionMessage(decodeExtensionMessage(body));
    } catch (cause) {
      report("The host could not handle a message", cause);
    }
  }
});
// The same for failures outside a message.
process.on("uncaughtException", (cause) => report("The host hit an error", cause));
process.on("unhandledRejection", (cause) => report("The host hit an error", cause));
// Chrome closes stdin when the background closes the port or goes away, and the host then shuts
// down in order. A host that is killed outright runs none of this. The server `startBackend`
// started still stops, because it watches a pipe that closes with this process.
process.stdin.on("end", shutdown);
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

sessionServer.listen(sessionSocketPath, () => log(`host started, relay at ${sessionSocketPath}`));
