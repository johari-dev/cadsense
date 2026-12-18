/**
 * PROTOTYPE. The host's attach mode: the server the extension's pages use is the one the Cadsense
 * desktop app runs, so the extension and the desktop app show the same projects, threads and
 * comments. The host starts nothing. It reads where that server is from the file the desktop
 * publishes, `<base dir>/runtime/server.json` (`DesktopServerRuntimeFile` in contracts).
 *
 *   const mode = hostMode(process.env, process.argv.slice(2), homedir);   // attach or standalone
 *   const desktop = attachToDesktop({ runtimeFile, relay: { socketPath, secret }, log });
 *   await desktop.open()    // { httpUrl, token }, or it throws DesktopNotRunning
 *   await desktop.close()   // when the host exits
 *
 * Hidden behind `open`, which runs for every `open_backend`:
 *
 * - The file is read again each time. The desktop may have closed, or started its server again on
 *   another port with another token, since the last one.
 * - The file alone is not trusted. Its process must run, and the server must prove its token
 *   (`provesToken`: it refuses a random token, then accepts its own). A file a crashed desktop
 *   left, a port another program took, and a token from before a restart all count as "the
 *   desktop is not running".
 * - The host gives the proven server its relay (`ONSHAPE_SESSION_RELAY_PATH` in contracts), so
 *   the server can read Onshape through this browser. It does so every time, which also makes
 *   this browser the first one the server tries. A server that will not take the relay still
 *   serves the app, so that failure is logged and `open` answers.
 *
 * `close` takes the relay back from the server it was last given to. It is best effort: the
 * server drops a relay whose socket is gone anyway.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS,
  DesktopServerRuntimeFile,
  ONSHAPE_SESSION_RELAY_PATH,
  type OnshapeSessionRelayRegistration,
  type OnshapeSessionRelayRemoval,
} from "@cadsense/contracts/browserExtension";
import * as Schema from "effect/Schema";

import { processRuns, provesToken, type Server } from "./server-lock.ts";

/**
 * Which server the host serves the extension from:
 *
 * - `attach`, the default: the desktop app's, found through `runtimeFile`.
 * - `standalone`: a server the host starts itself on its own data folder `home`, apart from the
 *   desktop's. Only for development and the end-to-end run.
 */
export type HostMode =
  | { readonly kind: "attach"; readonly runtimeFile: string }
  | { readonly kind: "standalone"; readonly home: string };

/**
 * The host's mode, from its environment and arguments. `homeDirectory` is the user's home.
 *
 * Standalone exactly when `CADSENSE_POC_HOME` is set, which only the development install script
 * and the end-to-end run do. Otherwise attach, with the runtime file the launcher names in
 * `--runtime-file <path>` (the desktop app writes it into the launcher it registers, because a
 * development desktop keeps its data in a folder the host cannot guess), else the desktop's
 * default: `runtime/server.json` under `CADSENSE_HOME`, or under `~/.cadsense`.
 */
export function hostMode(
  environment: Readonly<Record<string, string | undefined>>,
  args: ReadonlyArray<string>,
  homeDirectory: string,
): HostMode {
  if (environment.CADSENSE_POC_HOME)
    return { kind: "standalone", home: environment.CADSENSE_POC_HOME };
  const flag = "--runtime-file";
  const at = args.indexOf(flag);
  const named =
    at >= 0 ? args[at + 1] : args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  if (named) return { kind: "attach", runtimeFile: named };
  const baseDir = environment.CADSENSE_HOME?.trim() || NodePath.join(homeDirectory, ".cadsense");
  return {
    kind: "attach",
    runtimeFile: NodePath.join(baseDir, ...DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS),
  };
}

/** No desktop server could be proven. `message` says which check failed, for the log. */
export class DesktopNotRunning extends Error {}

const decodeRuntimeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(DesktopServerRuntimeFile),
);

/** How long the server gets to take or give back a relay. It is on this machine. */
const RELAY_CALL_TIMEOUT_MS = 2_000;

export function attachToDesktop(options: {
  /** The desktop's runtime file. See `hostMode`. */
  readonly runtimeFile: string;
  /** This host's relay, which a proven server is given. */
  readonly relay: OnshapeSessionRelayRegistration;
  /** One line for the host's log. Never given a token or a secret. */
  readonly log: (line: string) => void;
}) {
  const { runtimeFile, relay, log } = options;
  /** The server that last took this host's relay. */
  let holder: Server | null = null;

  /** One call to `server`'s relay route. True when the server did what was asked. */
  const relayCall = (
    server: Server,
    method: "PUT" | "DELETE",
    body: OnshapeSessionRelayRegistration | OnshapeSessionRelayRemoval,
  ) =>
    fetch(new URL(ONSHAPE_SESSION_RELAY_PATH, server.httpUrl), {
      method,
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RELAY_CALL_TIMEOUT_MS),
    }).then(
      (response) => response.status === 204 || `it answered ${response.status}`,
      (cause: unknown) => String(cause),
    );

  /** The file's server, once it is proven to be the desktop's. */
  const provenServer = async (): Promise<Server> => {
    let text: string;
    try {
      text = NodeFS.readFileSync(runtimeFile, "utf8");
    } catch {
      throw new DesktopNotRunning(`there is no ${runtimeFile}`);
    }
    const file = decodeRuntimeFile(text);
    if (file._tag === "None") throw new DesktopNotRunning(`${runtimeFile} is not a runtime file`);
    const { pid, httpUrl, token } = file.value;
    if (!processRuns(pid))
      throw new DesktopNotRunning(`the desktop that wrote ${runtimeFile} (process ${pid}) is gone`);
    const server = { httpUrl, token };
    if (!(await provesToken(server)))
      throw new DesktopNotRunning(`${httpUrl} does not answer as the server of ${runtimeFile}`);
    return server;
  };

  return {
    open: async (): Promise<Server> => {
      const server = await provenServer();
      const registered = await relayCall(server, "PUT", relay);
      if (registered === true) holder = server;
      else log(`${server.httpUrl} did not take this browser's relay: ${registered}`);
      return server;
    },
    close: async () => {
      if (holder === null) return;
      const removed = await relayCall(holder, "DELETE", { socketPath: relay.socketPath });
      if (removed !== true) log(`${holder.httpUrl} did not give the relay back: ${removed}`);
      holder = null;
    },
  };
}
