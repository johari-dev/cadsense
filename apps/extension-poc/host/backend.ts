/**
 * PROTOTYPE. The host's standalone mode (`host.ts`): starts the real Cadsense server, the same
 * backend the desktop app runs, on a data directory of the host's own, for the
 * extension's pages to use. They load the desktop's web app from it. In its default mode the host
 * starts nothing and uses the desktop app's server (`attach.ts`).
 *
 *   const backend = await startBackend({ baseDir, relay: { socket, secret }, log });
 *   backend.httpUrl  // http://127.0.0.1:<port>/
 *   backend.token    // the bearer token the server requires on every call
 *   backend.alive()  // whether that server still answers; start another when it does not
 *   backend.stop()
 *
 * Hidden behind that:
 *
 * - A free loopback port and a fresh random token, handed over on standard input as the desktop's
 *   bootstrap envelope (never on the command line, where other users could read it).
 * - One server per data directory. A second host on the same directory gets the first one's
 *   server, not a second server on the same database. Its `stop` does nothing: the server belongs
 *   to the first host. See `server-lock.ts`.
 * - Readiness. The server reports on a private pipe that it holds the port, then refuses a random
 *   token and accepts its own. Until the first, the token goes nowhere: another local program
 *   that took the port first never sees it. A server that accepts any token is never ready.
 * - A data directory only this user can open.
 * - The server's lifetime. It stops when this process exits, however that happens. See
 *   `server-lifeline.ts`.
 * - Routing the server's Onshape calls through the browser session relay. Its socket and secret
 *   go in the bootstrap envelope, never in the server's environment, which other processes of
 *   the same user can read in `/proc/<pid>/environ`.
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
import type { DesktopBackendBootstrap, OnshapeSessionRelayBootstrap } from "@cadsense/contracts";

import {
  claimServerLock,
  lockedServerAnswers,
  provesToken,
  recordServer,
  releaseServerLock,
  type Server,
} from "./server-lock.ts";

export interface Backend {
  readonly httpUrl: string;
  readonly token: string;
  /** Whether the server still answers. False once it, or the host that owns it, has gone. */
  alive(): Promise<boolean>;
  stop(): void;
}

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

// --- Starting the server -------------------------------------------------------------------------

/**
 * Resolves once `child` reports on `lifeline` that it listens on the server's port and then
 * proves its token there (`provesToken`). Fails when it exits or takes too long. The order
 * matters: the token is only sent once the port is known to be the child's.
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
    while (!stopped() && !(await provesToken(server))) await NodeTimersPromises.setTimeout(POLL_MS);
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
  /** The browser session relay the server sends its Onshape calls to, and its secret. */
  readonly relay: OnshapeSessionRelayBootstrap;
  /** Where the server's own output goes. */
  readonly log: (chunk: Buffer) => void;
}): Promise<Backend> {
  NodeFS.mkdirSync(options.baseDir, { recursive: true, mode: 0o700 });
  // The mode above covers a new directory, and this one an older host made.
  NodeFS.chmodSync(options.baseDir, 0o700);
  const other = await claimServerLock(options.baseDir);
  if (other)
    return { ...other, alive: () => lockedServerAnswers(options.baseDir, other), stop: () => {} };

  let child: NodeChildProcess.ChildProcess | null = null;
  const stop = () => {
    process.off("exit", stop);
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    releaseServerLock(options.baseDir);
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
        // Found from this file, here and not at the top, so a bundle that never starts a server
        // (the shipped host) leaves them out.
        "--import",
        NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "server-lifeline.ts")).href,
        NodePath.resolve(import.meta.dirname, "../../server/src/bin.ts"),
        "--port",
        String(port),
        "--base-dir",
        options.baseDir,
        "--bootstrap-fd",
        "0",
      ],
      {
        env: { ...process.env, CADSENSE_TELEMETRY_ENABLED: "false" },
        // The fourth pipe is the lifeline. This process never closes it, so it closes exactly when
        // this process is gone, and the server stops itself then. "overlapped" is "pipe" except
        // on Windows, where a plain pipe is synchronous in the child: the read the lifeline
        // always has pending would block its `listening` line, and the start would time out.
        stdio: ["pipe", "pipe", "pipe", "overlapped"],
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
    // plain reads, which fail on an open pipe that has nothing more to give. A pipe, unlike the
    // command line or the environment, is not readable by other processes.
    const envelope = {
      port,
      host: "127.0.0.1",
      desktopBootstrapToken: server.token,
      onshapeSessionRelay: options.relay,
    } satisfies DesktopBackendBootstrap;
    started.stdin.end(`${JSON.stringify(envelope)}\n`);
    // A server that stops on its own frees the directory for the next start.
    started.once("exit", () => releaseServerLock(options.baseDir));
    await ready(server, started, lifeline);
    // From here another host on this directory finds the server and uses it.
    recordServer(options.baseDir, server);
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
