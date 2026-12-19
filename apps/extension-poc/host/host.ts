/**
 * PROTOTYPE. The native messaging host. Chrome starts it when the extension's background calls
 * `chrome.runtime.connectNative`, and it lives as long as that port. The background opens the
 * port when the browser starts and keeps it open, with or without Onshape tabs and extension
 * pages, so it ends when the browser closes. A host that exits is started again after a wait
 * (`src/broker.ts`).
 *
 *   background  <- native messaging (stdin/stdout) ->  this host  -- finds -->  Cadsense server
 *                                                          ^                         |
 *                                                          +---- session relay <-----+
 *
 * It does two things:
 *
 * - On `open_backend` it answers with the address and token of the Cadsense server the
 *   extension's pages load the app from. Which server that is depends on the mode, below.
 * - It is that server's session relay (`relay.ts`). The server's `OnshapeTransport` sends each
 *   Onshape call to a local socket here, with a secret. The host passes it to the background as
 *   `onshape_request`, the background makes it with the browser's Onshape cookies, and its
 *   answer goes back.
 *
 * The host has two modes (`hostMode` in `attach.ts`):
 *
 * - Attach, the default. The server is the Cadsense desktop app's, so the extension and the
 *   desktop app show one database. The host starts nothing: it reads the desktop's runtime file,
 *   proves the server, and gives it the relay through the server's relay route (`attach.ts`).
 *   It does that once the extension's `hello` says the two work together, for each
 *   `open_backend`, and by itself each time the desktop writes the file. So a desktop that runs
 *   has the relay as soon as the browser started this host, and a desktop that starts later, or
 *   starts its server again, has it too, with no tab and no page. An extension from before the
 *   handshake, or one too old, gets no relay at all: its page shows a card. With no desktop
 *   running it answers `backend_failed` with reason `desktop_not_running`. The file is the one
 *   `--runtime-file <path>` names, which the desktop's launcher passes, else
 *   `runtime/server.json` under `CADSENSE_HOME` or `~/.cadsense`.
 * - Standalone, when `CADSENSE_POC_HOME` is set and the launcher names no runtime file (a named
 *   runtime file always wins). The host starts its own server on that
 *   data folder (the server's data is in `app/` under it), or attaches to the one another host
 *   already runs there (`backend.ts`), and gives it the relay in its bootstrap envelope on
 *   standard input. It never looks for the desktop. Only the development install script
 *   (`scripts/install-host.ts`) and the end-to-end run set the variable, because Chrome starts
 *   the host without the user's shell environment. Only a host run from source has this mode:
 *   the bundle the desktop ships ignores the variable and leaves the mode out (`e2eHooks`).
 *
 * stdout carries native messages only, so logs go to a file only this user can read: `host.log`
 * in the data folder in standalone mode, and `extension-host.log` beside the runtime file in
 * attach mode. That log, and the runtime folder if it is not there yet, are all an attached host
 * writes. The log does not grow without end (`LOG_LIMIT_BYTES`).
 *
 * The relay socket is a Unix socket in a temporary folder, or a named pipe on Windows. Its path
 * is easy to find. The secret is what keeps other programs out.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES } from "@cadsense/contracts/browserExtension";
import { isHostWindows } from "@cadsense/shared/hostProcess";
import * as Effect from "effect/Effect";

import { attachToDesktop, DesktopNotRunning, hostMode, launcherDesktopVersion } from "./attach.ts";
import { type Backend, startBackend } from "./backend.ts";
import { pageCredentials } from "./credential.ts";
import { makeRelay } from "./relay.ts";
import { type Server, serverVersionOf } from "./server-lock.ts";

import {
  ExtensionMessage,
  type Hello,
  type HostMessage,
  MIN_EXTENSION_VERSION,
  negotiate,
  OWN_PROTOCOL,
  readHello,
} from "../src/protocol.ts";

/** Whether this runs on Windows, where sockets are named pipes. */
const onWindows = Effect.runSync(isHostWindows);

/**
 * Whether this host obeys the development and end-to-end variables
 * (`BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES` in contracts), standalone mode's
 * `CADSENSE_POC_HOME` among them. Yes when it runs from source, as the runs and the development
 * install start it. The bundle the desktop ships is built with this false (`vite.config.ts`), so
 * such a variable left in a user's environment changes nothing there, and the bundler leaves
 * standalone mode out of it. The desktop's launcher also unsets them.
 */
declare const __CADSENSE_HOST_E2E_HOOKS__: boolean | undefined;
const e2eHooks = typeof __CADSENSE_HOST_E2E_HOOKS__ === "undefined" || __CADSENSE_HOST_E2E_HOOKS__;

// A launcher written wrong (`--runtime-file` with no path) ends the host here, before it makes a
// folder or a log. The error is on standard error, and the browser tells the page the host went.
const mode = hostMode(
  e2eHooks
    ? process.env
    : { ...process.env, [BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES.standaloneHome]: undefined },
  process.argv.slice(2),
  NodeOS.homedir(),
);
const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-poc-"));
/** The relay's local socket: a named pipe on Windows, which has no Unix sockets for Node. */
const sessionSocketPath = onWindows
  ? `\\\\.\\pipe\\${NodePath.basename(workDir)}-onshape-session`
  : NodePath.join(workDir, "onshape-session.sock");

// The log names Onshape documents, so it lives with the user's data and only they can read it:
// in the host's own data folder, or in attach mode in the desktop's, beside its runtime file.
const logDirectory = mode.kind === "standalone" ? mode.home : NodePath.dirname(mode.runtimeFile);
// The mode on creation covers a new folder. The desktop makes its own folder the same way.
const createdLogDirectory =
  NodeFS.mkdirSync(logDirectory, { recursive: true, mode: 0o700 }) !== undefined;
// And this covers a data folder an older host left open.
if (e2eHooks && mode.kind === "standalone") NodeFS.chmodSync(mode.home, 0o700);
/**
 * Modes mean nothing on Windows, where files take their folder's access list. So a data folder
 * this host creates gets a list with this user alone, which the lock (it holds the server's
 * token) and the log inherit. A folder that was already there keeps the list it has.
 */
const closeHomeOnWindows = (home: string) => {
  try {
    NodeChildProcess.execFileSync(
      NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"),
      [home, "/inheritance:r", "/grant:r", `${NodeOS.userInfo().username}:(OI)(CI)F`],
      { stdio: "ignore", windowsHide: true },
    );
    return null;
  } catch (cause) {
    return String(cause);
  }
};
const homeAccessError =
  e2eHooks && mode.kind === "standalone" && onWindows && createdLogDirectory
    ? closeHomeOnWindows(mode.home)
    : null;
const logPath = NodePath.join(
  logDirectory,
  mode.kind === "standalone" ? "host.log" : "extension-host.log",
);
/**
 * How large the log gets before a new one starts. The old one is kept as `<log>.1`, in place of
 * the one kept before, so a host leaves about 2 MiB of logs at most in the user's data folder. A
 * relayed Onshape call is three lines, about 250 bytes, so 1 MiB is the last 4,000 calls or so.
 */
const LOG_LIMIT_BYTES = 1024 ** 2;
/**
 * Appends to the log. Each write opens the file, so several hosts (one for each browser) can
 * share it and any of them can start a new one. A log that cannot be written, such as on a full
 * disk, must not stop the host.
 */
const writeLog = (text: string | Uint8Array) => {
  try {
    if ((NodeFS.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT_BYTES)
      NodeFS.renameSync(logPath, `${logPath}.1`);
    NodeFS.appendFileSync(logPath, text, { mode: 0o600 });
  } catch {
    // The host goes on without this line.
  }
};
// The mode above covers a new log. This covers one an older host left open to others.
if (NodeFS.existsSync(logPath)) NodeFS.chmod(logPath, 0o600, () => {});
const log = (line: string) => writeLog(`${new Date().toISOString()} ${line}\n`);
if (homeAccessError) log(`could not close ${logDirectory} to other users: ${homeAccessError}`);

// A browser that has gone cannot be told anything. Standard input ending is what shuts the host down.
process.stdout.on("error", () => {});

/** An end-to-end variable's value, or undefined in the bundle the desktop ships. */
const e2eVariable = (
  name: Exclude<keyof typeof BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES, "standaloneHome">,
) => (e2eHooks ? process.env[BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES[name]] : undefined);

/**
 * For the end-to-end runs only: a file that gets a copy of every message this host sends the
 * browser, so the run can check that the server's own token is in none of them. A real launcher
 * never sets it.
 */
const e2eWireLog = e2eVariable("wireLog");

/** Writes one native message: a 4-byte little-endian length, then UTF-8 JSON. */
const send = (message: HostMessage) => {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
  if (e2eWireLog) NodeFS.appendFileSync(e2eWireLog, `${body.toString("utf8")}\n`, { mode: 0o600 });
};

// --- Onshape through the browser session --------------------------------------------------------

/** The session relay. Only a server this host gave its secret to can use it. See `relay.ts`. */
const relay = makeRelay({ send, log });

/**
 * For the end-to-end run only (`scripts/e2e-desktop.ts`), which sends calls to the relay the way
 * the server does and so must know the secret the server gets. It puts the secret in this
 * process's environment, which other processes of the user can read, so a real launcher never
 * sets it.
 */
const e2eRelaySecret = e2eVariable("relaySecret");
if (e2eRelaySecret) log("the relay secret comes from CADSENSE_POC_E2E_RELAY_SECRET (e2e only)");
const newRelaySecret = () => e2eRelaySecret || NodeCrypto.randomBytes(32).toString("base64url");

// --- The Cadsense server ------------------------------------------------------------------------

/**
 * Where the extension's pages find the server: `open` for each `open_backend`, `close` at exit.
 * `start` runs once the relay listens, before any page has asked. None is made until the
 * extension's hello says it works with this host (`servers` below).
 */
interface Servers {
  readonly start: () => void;
  readonly open: () => Promise<Server>;
  readonly close: () => Promise<void>;
}

/**
 * Attach mode: the desktop app's server. The relay has one secret for this host's life, which
 * each server it attaches to is given once that server is proven. It lives in this process and
 * travels in a request body to a loopback server, never in an environment or a file.
 */
const attached = (runtimeFile: string): Servers => {
  const secret = newRelaySecret();
  relay.useSecret(secret);
  return attachToDesktop({ runtimeFile, relay: { socketPath: sessionSocketPath, secret }, log });
};

/**
 * Standalone mode: the real Cadsense server on the data folder `home`, started on the first
 * `open_backend`, and again by a later one if it has stopped. Its data lives in `app/` under
 * `home`.
 */
const standalone = (home: string): Servers => {
  let backend: Promise<Backend> | null = null;
  /**
   * The server for an `open_backend`: the one from `earlier` while it still answers, or a new one.
   * A server can be gone because it crashed, or because the host that owned it closed.
   */
  const openBackend = async (earlier: Promise<Backend> | null) => {
    const current = await earlier?.catch(() => null);
    if (current && (await current.alive())) return current;
    // A new secret for each server, accepted before the server starts, so it is in place for its
    // first call. It lives in this process and goes to the server on its standard input, never in
    // an environment or a file. The earlier server's secret stops working, and that server has
    // stopped. When `startBackend` attaches to another host's server instead, that server uses
    // the other host's relay, and no one holds this secret.
    const secret = newRelaySecret();
    relay.useSecret(secret);
    return startBackend({
      baseDir: NodePath.join(home, "app"),
      relay: { socket: sessionSocketPath, secret },
      log: writeLog,
    });
  };
  return {
    // A server starts only for a page that asks.
    start: () => {},
    open: () => (backend = openBackend(backend)),
    // Not waited for: a server still starting is stopped when this process exits (`backend.ts`).
    close: async () => {
      void backend?.then(
        (started) => started.stop(),
        () => {},
      );
    },
  };
};

/**
 * The servers, made when the extension's hello says it works with this host, and not before.
 * Until then the relay has no secret, so it takes no call, and no server is given it: not at
 * the start, and not when the desktop writes its runtime file. An extension from before the
 * handshake, or one too old, shows a card, and the server must not read Onshape through it.
 */
let servers: Servers | null = null;
/** The servers of this host's mode. */
const forMode = (): Servers => {
  if (mode.kind === "attach") return attached(mode.runtimeFile);
  // The shipped bundle is never in standalone mode (`e2eHooks`), and the bundler leaves it out.
  if (!e2eHooks) throw new Error("Standalone mode is for development and the end-to-end runs.");
  return standalone(mode.home);
};
/** Whether the relay listens, so a server may be given it (`Servers.start`). */
let relayListens = false;
/** Makes the servers, once, for an extension the handshake found compatible. */
const serve = () => {
  if (servers !== null) return servers;
  servers = forMode();
  if (relayListens) servers.start();
  return servers;
};

/** The credentials the extension's pages get, in place of the server's token. */
const pages = pageCredentials({ log });

// --- The handshake (see `src/protocol.ts`) -----------------------------------------------------

/** The desktop app that wrote this host's launcher, or null for a development install. */
const desktopVersion = launcherDesktopVersion(process.argv.slice(2));

/**
 * For the end-to-end run only: a JSON object that changes what this host says in its `hello`, so
 * the run can stand in for a desktop of another release. A real launcher never sets it.
 */
const decodeHelloChange = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      protocol: Schema.optionalKey(Schema.Number),
      oldestPeerProtocol: Schema.optionalKey(Schema.Number),
      minPeerVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
      capabilities: Schema.optionalKey(Schema.Array(Schema.String)),
      version: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
);
const e2eHelloChange = e2eVariable("hostHello");
if (e2eHelloChange) log("the host's hello is changed by CADSENSE_POC_E2E_HOST_HELLO (e2e only)");

/** What this host says in its `hello`. */
const ownHello: Hello = {
  ...OWN_PROTOCOL,
  version: desktopVersion,
  minPeerVersion: MIN_EXTENSION_VERSION ?? desktopVersion,
  ...(e2eHelloChange ? Option.getOrElse(decodeHelloChange(e2eHelloChange), () => ({})) : {}),
};

/** What the extension said in its `hello`. Null until it says it, and for one from before. */
let extensionHello: Hello | null = null;

// --- The native messaging port ----------------------------------------------------------------

const decodeExtensionMessageStrictly = Schema.decodeUnknownSync(ExtensionMessage);
/**
 * One message from the background. A `hello` is read leniently first (`readHello`), so a newer
 * extension that changed a field of it is judged by its protocol number.
 */
const decodeExtensionMessage = (body: string): ExtensionMessage => {
  const parsed: unknown = JSON.parse(body);
  const hello = readHello(parsed);
  return hello === null ? decodeExtensionMessageStrictly(parsed) : { type: "hello", ...hello };
};

/** Logs a failure the host can carry on after. */
const report = (what: string, cause: unknown) =>
  log(`${what}: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);

const onExtensionMessage = (message: ExtensionMessage) => {
  // The extension says what it is, first. The relay does only what it can, and the host says
  // what it is in return, before anything else it sends. Only then, and only for an extension
  // that works with this host, does a server get the relay.
  if (message.type === "hello") {
    const { type: _type, ...said } = message;
    extensionHello = said;
    const verdict = negotiate(said, ownHello);
    relay.useExtension(verdict.kind === "compatible" ? verdict.on : []);
    log(`the extension ${said.version ?? "(no version)"} said hello: ${verdict.kind}`);
    send({ type: "hello", ...ownHello });
    if (verdict.kind === "compatible") serve();
    return;
  }
  // Who the browser is signed in to Onshape as. The relay tells a server that asks.
  if (message.type === "onshape_user") return relay.setUser(message.userId);
  if (message.type !== "open_backend") return relay.answer(message);
  // An extension too old for this host, or from before the handshake, gets no server and no
  // credential. The text is for an extension that cannot show a card of its own: it shows this.
  const verdict = negotiate(extensionHello, ownHello);
  if (verdict.kind !== "compatible") {
    const message =
      verdict.kind === "update-extension"
        ? `This Cadsense extension is too old for Cadsense desktop${verdict.desktop ? ` ${verdict.desktop}` : ""}. Update it on your browser's extensions page.`
        : "Cadsense desktop is too old for this extension. Update Cadsense desktop.";
    log(`no server for this extension: ${message}`);
    return send({ type: "backend_failed", message });
  }
  serve()
    .open()
    .then(async (server) => {
      // The pages get a credential of their own, never the server's token this host holds. A
      // page that checks its server with the one it has is told whether that is stale, and
      // nothing is issued for the check.
      const kept = message.credential;
      const [token, stale, serverVersion] = await Promise.all([
        kept === undefined ? pages.forPage(server) : kept,
        kept === undefined ? false : pages.isStale(server, kept),
        serverVersionOf(server.httpUrl),
      ]);
      return { httpUrl: server.httpUrl, token, stale, serverVersion };
    })
    .then(
      ({ httpUrl, token, stale, serverVersion }) => {
        log(`server ready at ${httpUrl}${stale ? ", and the page's credential is stale" : ""}`);
        send({ type: "backend", httpUrl, token, ...(stale ? { stale } : {}), serverVersion });
      },
      (cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (cause instanceof DesktopNotRunning) {
          log(`the desktop is not running: ${message}`);
          return send({ type: "backend_failed", reason: "desktop_not_running", message });
        }
        log(`server failed to start: ${String(cause)}`);
        send({ type: "backend_failed", message });
      },
    );
};

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  // Every way here means the background is gone, so nothing can make a call. The relay stops
  // listening first: a call the server sends while the host lets go below then fails to
  // connect, which the server reads as "never ran" and may try on another browser.
  relay.close();
  // Then, at the same time: the pages' credentials are revoked, and in attach mode the relay is
  // taken back from the desktop's server. Each is a request on this machine with a 2 second
  // limit, so a server that answers nothing holds the exit for one limit, not two. In standalone
  // mode closing stops the server, whose credentials end with it anyway.
  void Promise.allSettled([pages.revokeAll(), servers?.close()])
    .then((results) => {
      for (const result of results)
        if (result.status === "rejected")
          report("The host could not let go of its server", result.reason);
    })
    .finally(() => {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
      process.exit(0);
    });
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
// Chrome closes stdin when the browser closes or the background goes away, and the host then shuts
// down in order. A host that is killed outright runs none of this. In standalone mode the server
// `startBackend` started still stops, because it watches a pipe that closes with this process. In
// attach mode the desktop's server drops the relay when it next finds its socket gone.
process.stdin.on("end", shutdown);
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

relay.server.listen(sessionSocketPath, () => {
  log(`host started in ${mode.kind} mode, relay at ${sessionSocketPath}`);
  relayListens = true;
  servers?.start();
});
