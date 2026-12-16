/**
 * PROTOTYPE. Starts the real Cadsense server, the same backend the desktop app runs, for the
 * extension's pages to use. They load the desktop's web app from it.
 *
 *   const backend = await startBackend({ baseDir, sessionSocket, log });
 *   backend.httpUrl  // http://127.0.0.1:<port>/
 *   backend.token    // the bearer token the server requires on every call
 *   backend.stop()
 *
 * Hidden behind that: a free loopback port, a fresh random token handed over on standard input as
 * the desktop's bootstrap envelope (never on the command line, where other users could read it),
 * waiting until the server answers, and routing its Onshape calls through the browser session
 * relay at `sessionSocket`. The server stops when this process exits.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

export interface Backend {
  readonly httpUrl: string;
  readonly token: string;
  stop(): void;
}

const serverBin = NodePath.resolve(import.meta.dirname, "../../server/src/bin.ts");
/** How long the server may take to answer before the start counts as failed. */
const START_TIMEOUT_MS = 60_000;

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

/** Resolves once the server answers at `url`, or fails when it exits or takes too long. */
const ready = (url: string, child: NodeChildProcess.ChildProcess) =>
  new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + START_TIMEOUT_MS;
    const exited = (code: number | null) =>
      reject(new Error(`The Cadsense server exited with ${code} before it was ready.`));
    child.once("exit", exited);
    // Each check gets two seconds: a server still starting can accept the connection and not
    // answer, and a check with no limit would then wait forever.
    const poll = () =>
      void fetch(url, { signal: AbortSignal.timeout(2_000) }).then(
        (response) => {
          if (!response.ok) return retry();
          child.off("exit", exited);
          resolve();
        },
        () => retry(),
      );
    const retry = () => {
      if (Date.now() > deadline) {
        child.off("exit", exited);
        child.kill();
        return reject(new Error("The Cadsense server did not start within a minute."));
      }
      setTimeout(poll, 250);
    };
    poll();
  });

export async function startBackend(options: {
  /** The server's data directory. */
  readonly baseDir: string;
  /** The browser session relay the server sends its Onshape calls to. */
  readonly sessionSocket: string;
  /** Where the server's own output goes. */
  readonly log: (chunk: Buffer) => void;
}): Promise<Backend> {
  const port = await freePort();
  const token = NodeCrypto.randomBytes(32).toString("base64url");
  const child = NodeChildProcess.spawn(
    process.execPath,
    [serverBin, "--port", String(port), "--base-dir", options.baseDir, "--bootstrap-fd", "0"],
    {
      env: {
        ...process.env,
        CADSENSE_ONSHAPE_SESSION_SOCKET: options.sessionSocket,
        // The browser session has no yearly call allowance.
        CADSENSE_ONSHAPE_CALLS: "unmetered",
        CADSENSE_TELEMETRY_ENABLED: "false",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", options.log);
  child.stderr.on("data", options.log);
  // The desktop's bootstrap envelope: one JSON line, then end of input. The server reads it with
  // plain reads, which fail on an open pipe that has nothing more to give.
  child.stdin.end(`${JSON.stringify({ port, host: "127.0.0.1", desktopBootstrapToken: token })}\n`);
  const stop = () => {
    if (child.exitCode === null) child.kill();
  };
  process.once("exit", stop);
  const httpUrl = `http://127.0.0.1:${port}/`;
  await ready(httpUrl, child);
  return { httpUrl, token, stop };
}
