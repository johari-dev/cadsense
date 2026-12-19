/**
 * PROTOTYPE. The host's attach mode: the server the extension's pages use is the one the Cadsense
 * desktop app runs, so the extension and the desktop app show the same projects, threads and
 * comments. The host starts nothing. It reads where that server is from the file the desktop
 * publishes, `<base dir>/runtime/server.json` (`DesktopServerRuntimeFile` in contracts).
 *
 *   const mode = hostMode(process.env, process.argv.slice(2), homedir);   // attach or standalone
 *   const desktop = attachToDesktop({ runtimeFile, relay: { socketPath, secret }, log });
 *   desktop.start()         // once the relay listens: a desktop that runs gets the relay now
 *   await desktop.open()    // { httpUrl, token }, or it throws DesktopNotRunning
 *   await desktop.close()   // when the host exits
 *
 * The server gets the relay with no page asking. The browser starts the host when it starts,
 * with no tab and no page open, and a sync started in the desktop app must find this browser
 * then. So `start` gives the relay to a desktop that already runs, and between `start` and
 * `close` the host gives it to each server the desktop starts (see "The watch" below), also a
 * desktop that was not running when the host started.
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
 * The watch. A server keeps its relays in memory, so one that starts has none. A page that asks
 * (`open`) gives it this host's, but nothing asks when the desktop's server process stops and
 * starts again on the same port with the same token: the app in an open page reconnects by
 * itself, and with no page open nobody is there to ask. So the host watches the runtime file's
 * folder. The desktop removes its file when its server stops and writes it again each time a
 * server is ready (`DesktopBackendPool.ts`, `onReady`), and at each write the host proves that
 * server as `open` does and gives it the relay. This is an event from the file system: no timer
 * and no request while nothing changes. It tells the browser nothing. If the folder cannot be
 * watched, the host logs that and goes on, and `open` is then the only way a server gets the
 * relay.
 *
 * `close` ends the watch and takes the relay back from the server it was last given to. It first
 * waits for an offer that is still on its way, so a host that exits just after it started
 * leaves no relay behind. That is best effort: the server drops a relay whose socket is gone
 * anyway.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES,
  BROWSER_EXTENSION_HOST_FLAGS,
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
 * Attach, with the runtime file the launcher names in `--runtime-file <path>`, whatever else is
 * set: the desktop app writes it into the launcher it registers, because a development desktop
 * keeps its data in a folder the host cannot guess. Else standalone when `CADSENSE_POC_HOME` is
 * set, which only the development install script and the end-to-end run do, in launchers that
 * name no runtime file. A user who exported that variable once in a shell the browser starts from
 * does not turn the desktop's host into a standalone one. Else attach, to the desktop's default:
 * `runtime/server.json` under `CADSENSE_HOME`, or under `~/.cadsense`.
 *
 * It throws when `--runtime-file` is there with no path after it. Such a launcher was written
 * wrong, and the default would put the extension on another database than the one it was written
 * for, with nothing to say so. What follows the flag is no path either when it is another flag or
 * an address: a browser adds its own arguments after the launcher's (the extension's origin, and
 * on Windows `--parent-window`).
 */
export function hostMode(
  environment: Readonly<Record<string, string | undefined>>,
  args: ReadonlyArray<string>,
  homeDirectory: string,
): HostMode {
  const named = flagValue(args, BROWSER_EXTENSION_HOST_FLAGS.runtimeFile);
  if (named !== undefined) {
    if (named === null)
      throw new Error(
        `${BROWSER_EXTENSION_HOST_FLAGS.runtimeFile} needs the path of a runtime file.`,
      );
    return { kind: "attach", runtimeFile: named };
  }
  const standaloneHome = environment[BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES.standaloneHome];
  if (standaloneHome) return { kind: "standalone", home: standaloneHome };
  const baseDir = environment.CADSENSE_HOME?.trim() || NodePath.join(homeDirectory, ".cadsense");
  return {
    kind: "attach",
    runtimeFile: NodePath.join(baseDir, ...DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS),
  };
}

/**
 * The version of the desktop app that wrote the launcher (`--desktop-version`), which the host
 * tells the extension in its `hello`. Null without one, or with nothing usable after it: a
 * launcher `install-host.ts` wrote for development names none.
 */
export const launcherDesktopVersion = (args: ReadonlyArray<string>): string | null =>
  flagValue(args, BROWSER_EXTENSION_HOST_FLAGS.desktopVersion) ?? null;

/**
 * What follows `flag` in `args`, as `--flag value` or `--flag=value`. Undefined without the flag.
 * Null when what follows is no value: nothing, empty, another flag, or an address, which is an
 * argument a browser adds after the launcher's own.
 */
function flagValue(args: ReadonlyArray<string>, flag: string): string | null | undefined {
  const at = args.indexOf(flag);
  const joined = args.find((arg) => arg.startsWith(`${flag}=`));
  if (at < 0 && joined === undefined) return undefined;
  const value = at >= 0 ? args[at + 1] : joined?.slice(flag.length + 1);
  return !value || value.startsWith("--") || value.includes("://") ? null : value;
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

  /** Set by `close`. From then on no server is given the relay. */
  let closed = false;
  /** The offers on their way to a server now. `close` waits for them, to take the relay back. */
  const offers = new Set<Promise<boolean>>();

  /** Gives `server` this host's relay. True when it took it. */
  const give = (server: Server) => {
    if (closed) return Promise.resolve(false);
    const offer = relayCall(server, "PUT", relay).then((registered) => {
      if (registered === true) holder = server;
      else log(`${server.httpUrl} did not take this browser's relay: ${registered}`);
      return registered === true;
    });
    offers.add(offer);
    void offer.finally(() => offers.delete(offer));
    return offer;
  };

  let giving = false;
  let lookAgain = false;
  /**
   * Gives the relay to the server the runtime file names, if that server can be proven, with no
   * page asking: when the host starts, and each time the file is written. One at a time. A
   * write that comes in the meantime is looked at once this one is done, so the last write
   * always is. `found` ends the log line for the first look.
   */
  const giveUnasked = async (found: string) => {
    lookAgain = true;
    if (giving) return;
    giving = true;
    try {
      for (let said = found; lookAgain; said = "started, and took this browser's relay") {
        lookAgain = false;
        // No server to prove is the usual case here: the desktop took its file away, or is not
        // running.
        const server = await provenServer().catch(() => null);
        if (server !== null && (await give(server))) log(`${server.httpUrl} ${said}`);
      }
    } finally {
      giving = false;
    }
  };
  const onFileWritten = () => giveUnasked("started, and took this browser's relay");

  const fileName = NodePath.basename(runtimeFile);
  let watch: NodeFS.FSWatcher | null = null;
  try {
    // The folder, not the file: the desktop replaces the file, and a watch on a file follows the
    // one that was replaced. Only events that name the runtime file count. The host's own log is
    // in this folder, and so is the desktop's temporary file.
    watch = NodeFS.watch(
      NodePath.dirname(runtimeFile),
      { persistent: false },
      (_event, changed) => {
        if (changed === fileName && NodeFS.existsSync(runtimeFile)) void onFileWritten();
      },
    );
    watch.on("error", (cause) => log(`the watch on ${runtimeFile} stopped: ${String(cause)}`));
  } catch (cause) {
    log(`${runtimeFile} cannot be watched: ${String(cause)}`);
  }

  return {
    /**
     * Call once the relay listens. A desktop that already runs gets the relay now, so its server
     * reaches this browser though no page has asked. A server that heard of a relay before it
     * listened would drop it at its first call.
     */
    start: () => void giveUnasked("runs, and took this browser's relay as the host started"),
    open: async (): Promise<Server> => {
      const server = await provenServer();
      await give(server);
      return server;
    },
    close: async () => {
      closed = true;
      watch?.close();
      // An offer on its way may still be taken. It is on this machine, with a short limit.
      await Promise.allSettled(offers);
      if (holder === null) return;
      const removed = await relayCall(holder, "DELETE", { socketPath: relay.socketPath });
      log(
        removed === true
          ? `took this browser's relay back from ${holder.httpUrl}`
          : `${holder.httpUrl} did not give the relay back: ${removed}`,
      );
      holder = null;
    },
  };
}
