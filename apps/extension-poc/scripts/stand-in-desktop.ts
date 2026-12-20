/**
 * PROTOTYPE. The Cadsense desktop app as the extension's end-to-end runs stand it in: its
 * server, and nothing else. The real desktop is Electron and needs a display, so this does what
 * the desktop does for its server: it starts `apps/server/src/bin.ts` with the desktop's
 * bootstrap envelope on file descriptor 3 (`DesktopBackendConfiguration.ts`: port, base dir,
 * host, token, and no relay), and once the server answers it publishes
 * `<base dir>/runtime/server.json` as `DesktopServerRuntimeFile.ts` does.
 *
 *   const base = baseAt(dir);
 *   const desktop = await startDesktop(base);          // a new port and token
 *   await desktop.close();                             // the desktop closes
 *   await startDesktop(base, desktop);                 // starts again in the same place
 *
 * Used by `e2e-attach.ts` and `e2e-turn-sync.ts`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import {
  DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS,
  type DesktopServerRuntimeFile,
} from "@cadsense/contracts/browserExtension";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A stand-in desktop's base dir, with the runtime file it publishes and its host's log. */
export const baseAt = (dir: string) => {
  const runtimeFile = NodePath.join(dir, ...DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS);
  return {
    dir,
    runtimeFile,
    hostLog: NodePath.join(NodePath.dirname(runtimeFile), "extension-host.log"),
  };
};
export type Base = ReturnType<typeof baseAt>;

/** A loopback port free right now. */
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

/** What the server at `httpUrl` says of `token`: whether it authenticates it, or null. */
export const authenticates = (httpUrl: string, token: string) =>
  fetch(new URL("api/auth/session", httpUrl), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(2_000),
  }).then(
    async (response) => {
      if (!response.ok) return null;
      const body: unknown = await response.json();
      return typeof body === "object" && body !== null && "authenticated" in body
        ? body.authenticated === true
        : null;
    },
    () => null,
  );

/**
 * Starts the server as the desktop app starts its own, on `base`, and publishes its runtime
 * file once it answers. `close` is the desktop closing, or its server process stopping: the file
 * goes, then the server. With `place`, the server starts where an earlier one was, as the desktop
 * starts a server process again: it keeps its port and its token for as long as the app runs
 * (`DesktopBackendConfiguration.ts`). `env` is added to the server's environment.
 */
export async function startDesktop(
  { dir: baseDir, runtimeFile }: Base,
  place?: { readonly port: number; readonly token: string },
  env: NodeJS.ProcessEnv = {},
) {
  const port = place?.port ?? (await freePort());
  const token = place?.token ?? NodeCrypto.randomBytes(32).toString("base64url");
  const httpUrl = `http://127.0.0.1:${port}/`;
  NodeFS.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const log = NodeFS.openSync(NodePath.join(baseDir, "desktop-server.log"), "a", 0o600);
  // The desktop's own data folder, wherever this script was started from.
  const {
    CADSENSE_HOME: _home,
    CADSENSE_POC_HOME: _pocHome,
    CADSENSE_PORT: _port,
    ...environment
  } = { ...process.env, ...env };
  const server = NodeChildProcess.spawn(
    process.execPath,
    [NodePath.resolve(packageDir, "../server/src/bin.ts"), "--bootstrap-fd", "3"],
    {
      cwd: NodePath.resolve(packageDir, "../server"),
      env: { ...environment, CADSENSE_TELEMETRY_ENABLED: "false" },
      stdio: ["ignore", log, log, "pipe"],
    },
  );
  NodeFS.closeSync(log);
  const bootstrap = server.stdio[3];
  if (!bootstrap || !("end" in bootstrap)) throw new Error("The server has no bootstrap pipe.");
  // The desktop's envelope for its primary server, without the telemetry pipes. No relay: the
  // host gives this server one when it attaches.
  bootstrap.end(
    `${JSON.stringify({ port, cadsenseHome: baseDir, host: "127.0.0.1", desktopBootstrapToken: token })}\n`,
  );
  const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
  for (let waited = 0; (await authenticates(httpUrl, token)) !== true; waited += 250) {
    if (server.exitCode !== null || waited > 120_000)
      throw new Error(`The stand-in desktop's server did not start. See ${baseDir}.`);
    await sleep(250);
  }
  // As `DesktopServerRuntimeFile.publish` does: only this user can read it, replaced in one step.
  // This script is the "desktop app" that owns the server, so the file names its process.
  const file: DesktopServerRuntimeFile = { httpUrl, token, pid: process.pid };
  NodeFS.mkdirSync(NodePath.dirname(runtimeFile), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(`${runtimeFile}.tmp`, `${JSON.stringify(file)}\n`, { mode: 0o600 });
  NodeFS.renameSync(`${runtimeFile}.tmp`, runtimeFile);
  return {
    httpUrl,
    port,
    token,
    close: async () => {
      NodeFS.rmSync(runtimeFile, { force: true });
      // Only the process this script started.
      server.kill("SIGTERM");
      const forced = setTimeout(() => server.kill("SIGKILL"), 15_000);
      await exited;
      clearTimeout(forced);
    },
  };
}
export type Desktop = Awaited<ReturnType<typeof startDesktop>>;
