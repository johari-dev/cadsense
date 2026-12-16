/**
 * PROTOTYPE. Starts the real Cadsense server, the same backend the desktop app runs, for the
 * extension's pages to use. They load the desktop's web app from it.
 *
 *   const backend = await startBackend({ baseDir, sessionSocket, log });
 *   backend.httpUrl  // http://127.0.0.1:<port>/
 *   backend.token    // the bearer token the server requires on every call
 *   backend.alive()  // whether that server still answers; start another when it does not
 *   backend.stop()
 *
 * Hidden behind that:
 *
 * - A free loopback port and a fresh random token, handed over on standard input as the desktop's
 *   bootstrap envelope (never on the command line, where other users could read it).
 * - One server per data directory. A lock file in `baseDir` names the host that owns the server.
 *   A second host on the same directory gets the first one's server, not a second server on the
 *   same database. Its `stop` does nothing: the server belongs to the first host.
 * - Readiness. The server reports on a private pipe that it holds the port, and then answers a
 *   call made with the token. Until both, the token goes nowhere: another local program that took
 *   the port first never sees it.
 * - The server's lifetime. It stops when this process exits, however that happens. See
 *   `server-lifeline.ts`.
 * - Routing the server's Onshape calls through the browser session relay at `sessionSocket`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import * as Schema from "effect/Schema";

import { writeFileAtomic } from "./files.ts";

export interface Backend {
  readonly httpUrl: string;
  readonly token: string;
  /** Whether the server still answers. False once it, or the host that owns it, has gone. */
  alive(): Promise<boolean>;
  stop(): void;
}

const serverBin = NodePath.resolve(import.meta.dirname, "../../server/src/bin.ts");
const lifelineModule = NodeURL.pathToFileURL(
  NodePath.join(import.meta.dirname, "server-lifeline.ts"),
).href;
/** How long the server may take to answer before the start counts as failed. */
const START_TIMEOUT_MS = 60_000;
const POLL_MS = 250;

/** A loopback port free right now. The server binds it a moment later. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("No free port.")),
      );
    });
  });

const Server = Schema.Struct({ httpUrl: Schema.String, token: Schema.String });
type Server = typeof Server.Type;

const decodeSession = Schema.decodeUnknownOption(Schema.Struct({ authenticated: Schema.Boolean }));

/**
 * Whether the server at `httpUrl` accepts `token`: its session endpoint says `authenticated`.
 * Each check gets two seconds, because a server still starting can accept the connection and not
 * answer.
 */
const acceptsToken = ({ httpUrl, token }: Server) =>
  fetch(new URL("api/auth/session", httpUrl), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(2_000),
  }).then(
    async (response) => {
      if (!response.ok) return false;
      const session = decodeSession(await response.json().catch(() => null));
      return session._tag === "Some" && session.value.authenticated;
    },
    () => false,
  );

// --- One server per data directory ---------------------------------------------------------------

/** The lock file's content: the host that owns the directory, and its server once that is ready. */
const Lock = Schema.fromJsonString(
  Schema.Struct({ pid: Schema.Number, server: Schema.optionalKey(Server) }),
);
const decodeLock = Schema.decodeUnknownOption(Lock);
const encodeLock = Schema.encodeSync(Lock);

const lockPath = (baseDir: string) => NodePath.join(baseDir, "extension-host.lock");

const errorCode = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;

const processRuns = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    // EPERM: it runs, as another user.
    return errorCode(cause) === "EPERM";
  }
};

/** The lock as it is now, or null when there is none or it is not whole. */
const readLock = (path: string) => {
  try {
    const lock = decodeLock(NodeFS.readFileSync(path, "utf8"));
    return lock._tag === "Some" ? lock.value : null;
  } catch {
    return null;
  }
};

/** A server another host owns: that host runs, and its server accepts the token it recorded. */
const answers = async (lock: ReturnType<typeof readLock>) =>
  lock?.server !== undefined && processRuns(lock.pid) && (await acceptsToken(lock.server));

/**
 * Takes the lock on `baseDir` for this process, creating the file exclusively. Returns null when
 * this process now owns the directory, or the running server of the host that does. A lock whose
 * host is gone, left by a host that was killed, is removed and taken. Fails when a running host
 * holds the lock and its server never answers.
 */
const claim = async (baseDir: string): Promise<Server | null> => {
  const path = lockPath(baseDir);
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    try {
      NodeFS.writeFileSync(path, encodeLock({ pid: process.pid }), { flag: "wx", mode: 0o600 });
      return null;
    } catch (cause) {
      if (errorCode(cause) !== "EEXIST") throw cause;
    }
    const lock = readLock(path);
    if (lock?.server && (await answers(lock))) return lock.server;
    // No whole lock yet: another host created the file and is about to write it.
    const held = lock ? processRuns(lock.pid) : Date.now() - mtime(path) < 2_000;
    if (!held) {
      // Removed only if it is still the lock just read, so a lock taken meanwhile stays.
      if (readLock(path)?.pid === lock?.pid) NodeFS.rmSync(path, { force: true });
      continue;
    }
    if (Date.now() > deadline)
      throw new Error(
        `Another Cadsense host (process ${lock?.pid ?? "unknown"}) holds ${baseDir}, and its server does not answer. Close the other browser, or delete ${path}.`,
      );
    await NodeTimersPromises.setTimeout(POLL_MS);
  }
};

const mtime = (path: string) => {
  try {
    return NodeFS.statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

/** Gives the lock up, if this process still holds it. */
const release = (baseDir: string) => {
  const path = lockPath(baseDir);
  if (readLock(path)?.pid === process.pid) NodeFS.rmSync(path, { force: true });
};

// --- Starting the server -------------------------------------------------------------------------

/**
 * Resolves once `child` reports on `lifeline` that it listens on the server's port and then
 * accepts the token there. Fails when it exits or takes too long. The order matters: the token is
 * only sent once the port is known to be the child's.
 */
const ready = async (
  server: Server,
  child: NodeChildProcess.ChildProcess,
  lifeline: NodeStream.Readable,
) => {
  const listening = `listening ${new URL(server.httpUrl).port}`;
  const timeout = AbortSignal.timeout(START_TIMEOUT_MS);
  const stopped = () => timeout.aborted || child.exitCode !== null || child.signalCode !== null;
  const ended = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    timeout.addEventListener("abort", () => resolve());
  });
  const bound = new Promise<void>((resolve) => {
    NodeReadline.createInterface({ input: lifeline }).on("line", (line) => {
      if (line === listening) resolve();
    });
  });
  const answered = async () => {
    await bound;
    while (!stopped() && !(await acceptsToken(server)))
      await NodeTimersPromises.setTimeout(POLL_MS);
  };
  await Promise.race([answered(), ended]);
  if (timeout.aborted) throw new Error("The Cadsense server did not start within a minute.");
  if (stopped())
    throw new Error(
      `The Cadsense server exited with ${child.exitCode ?? child.signalCode} before it was ready.`,
    );
};

export async function startBackend(options: {
  /** The server's data directory. */
  readonly baseDir: string;
  /** The browser session relay the server sends its Onshape calls to. */
  readonly sessionSocket: string;
  /** Where the server's own output goes. */
  readonly log: (chunk: Buffer) => void;
}): Promise<Backend> {
  NodeFS.mkdirSync(options.baseDir, { recursive: true });
  const other = await claim(options.baseDir);
  if (other)
    return {
      ...other,
      alive: () => answers(readLock(lockPath(options.baseDir))),
      stop: () => {},
    };

  let child: NodeChildProcess.ChildProcess | null = null;
  const stop = () => {
    process.off("exit", stop);
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    release(options.baseDir);
  };
  process.once("exit", stop);
  try {
    const port = await freePort();
    const server: Server = {
      httpUrl: `http://127.0.0.1:${port}/`,
      token: NodeCrypto.randomBytes(32).toString("base64url"),
    };
    const started = NodeChildProcess.spawn(
      process.execPath,
      [
        "--import",
        lifelineModule,
        serverBin,
        "--port",
        String(port),
        "--base-dir",
        options.baseDir,
        "--bootstrap-fd",
        "0",
      ],
      {
        env: {
          ...process.env,
          CADSENSE_ONSHAPE_SESSION_SOCKET: options.sessionSocket,
          // The browser session has no yearly call allowance.
          CADSENSE_ONSHAPE_CALLS: "unmetered",
          CADSENSE_TELEMETRY_ENABLED: "false",
        },
        // The fourth pipe is the lifeline. This process never closes it, so it closes exactly when
        // this process is gone, and the server stops itself then.
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      },
    );
    child = started;
    const lifeline = started.stdio[3];
    if (!(lifeline instanceof NodeStream.Readable))
      throw new Error("The Cadsense server started without its lifeline pipe.");
    lifeline.on("error", () => {});
    started.stdout.on("data", options.log);
    started.stderr.on("data", options.log);
    // The desktop's bootstrap envelope: one JSON line, then end of input. The server reads it with
    // plain reads, which fail on an open pipe that has nothing more to give.
    started.stdin.end(
      `${JSON.stringify({ port, host: "127.0.0.1", desktopBootstrapToken: server.token })}\n`,
    );
    // A server that stops on its own frees the directory for the next start.
    started.once("exit", () => release(options.baseDir));
    await ready(server, started, lifeline);
    // From here another host on this directory finds the server and uses it.
    writeFileAtomic(lockPath(options.baseDir), encodeLock({ pid: process.pid, server }));
    return {
      ...server,
      alive: async () => started.exitCode === null && started.signalCode === null,
      stop,
    };
  } catch (cause) {
    stop();
    throw cause;
  }
}
