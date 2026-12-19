/**
 * Registers the browser extension's native messaging host with Chrome, Edge, Chromium and Helium, so the
 * extension can start the host that attaches it to this app's server.
 *
 *   const result = yield* nativeHost.register   // once per launch
 *   yield* nativeHost.registered                 // what the settings page shows
 *
 * `register` never fails and is safe to run at every launch: it writes only what is missing or
 * out of date, and it reports what it did for each browser.
 *
 * Hidden behind that:
 *
 * - Where each browser looks. On Windows a registry value per browser points at one manifest
 *   file. On macOS and Linux each browser has a `NativeMessagingHosts` folder that holds its own
 *   copy of the manifest. A browser with no data folder is not installed and gets nothing.
 * - The launcher. A browser starts the manifest's `path` with arguments of its own and an
 *   environment this app does not control, so the manifest points at a small script that sets
 *   what the host needs and runs it with full paths (`nativeHostLauncher`). The script, the
 *   Windows manifest and the packaged host live in `<stateDir>/native-host`.
 * - Which host, and with what. A packaged app ships the host as one script in its resources
 *   (`BROWSER_EXTENSION_HOST_BUNDLE`), copies it beside the launcher, and runs it with its own
 *   executable as Node (`ELECTRON_RUN_AS_NODE=1`), as it runs its server. The copy keeps a path
 *   that lasts: an AppImage's resources are only mounted while it runs. An AppImage is started
 *   through its own file (`APPIMAGE`), whose `AppRun` puts `--no-sandbox` before the arguments
 *   when the system has no user namespaces. Node refuses that flag, so the launcher passes it
 *   after the script, where `AppRun` sees it and adds none. A development app runs
 *   `apps/extension-poc/host/host.ts` from its checkout with the first `node` on the PATH.
 * - Where this app's server is. The launcher passes the host `--runtime-file` with the path of
 *   the file this app publishes its server in (`DesktopServerRuntimeFile`), so the host attaches
 *   to this app, and `--desktop-version` with this app's version. A development app keeps its
 *   data in a folder of its checkout, which the host could not guess. Every value is quoted for
 *   the launcher's shell, whatever it holds. A path cmd.exe cannot quote registers nothing
 *   (`launcher-not-written`).
 * - Ownership. A manifest for this host name that points at another launcher belongs to another
 *   app (another checkout, or the extension's own install script) and is left alone while that
 *   launcher exists. Once it is gone, the manifest is stale and this app takes it over.
 */
import {
  BROWSER_EXTENSION_HOST_BUNDLE,
  BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES,
  BROWSER_EXTENSION_HOST_FLAGS,
  BROWSER_EXTENSION_ID,
  BROWSER_EXTENSION_NATIVE_HOST_NAME as HOST_NAME,
  DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS,
} from "@cadsense/contracts";
import { batArgument, batSet, shellWord } from "@cadsense/shared/launcherQuoting";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as WindowsRegistry from "./WindowsRegistry.ts";

/** Where each browser keeps its native messaging hosts, by platform. */
const BROWSERS = {
  chrome: { linux: "google-chrome", darwin: "Google/Chrome", registry: "Google\\Chrome" },
  edge: { linux: "microsoft-edge", darwin: "Microsoft Edge", registry: "Microsoft\\Edge" },
  chromium: { linux: "chromium", darwin: "Chromium", registry: "Chromium" },
  // Helium keeps its profile in `net.imput.helium` (seen on macOS). On Windows it reads native
  // hosts from Chromium's key, not its own `imput\\Helium` (seen: Helium 0.23 launched the host
  // that `Chromium`'s value named), so it shares Chromium's value there.
  helium: { linux: "net.imput.helium", darwin: "net.imput.helium", registry: "Chromium" },
} as const;

export type NativeHostBrowser = keyof typeof BROWSERS;

/**
 * What a launch did for one browser. `foreign` means another app owns the manifest and it was
 * left alone. `not-installed` only happens on macOS and Linux.
 */
export type NativeHostBrowserOutcome =
  | "written"
  | "unchanged"
  | "foreign"
  | "not-installed"
  | "failed";

export type NativeHostRegistrationResult =
  | {
      readonly _tag: "Completed";
      readonly browsers: Readonly<Record<NativeHostBrowser, NativeHostBrowserOutcome>>;
    }
  | {
      readonly _tag: "Skipped";
      readonly reason:
        | "host-not-found"
        | "node-not-found"
        | "launcher-not-written"
        | "unsupported-platform";
    };

/** True when at least one browser has this app's manifest. */
export const isRegistered = (result: NativeHostRegistrationResult): boolean =>
  result._tag === "Completed" &&
  Object.values(result.browsers).some(
    (outcome) => outcome === "written" || outcome === "unchanged",
  );

export class NativeHostRegistration extends Context.Service<
  NativeHostRegistration,
  {
    readonly register: Effect.Effect<NativeHostRegistrationResult>;
    /** Whether the last `register` left this app's host registered. False before the first. */
    readonly registered: Effect.Effect<boolean>;
  }
>()("@cadsense/desktop/extension/NativeHostRegistration") {}

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-native-host");

/** The host manifest a browser reads. `path` is the program it starts. */
const HostManifest = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  path: Schema.String,
  type: Schema.Literal("stdio"),
  allowed_origins: Schema.Array(Schema.String),
});
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(HostManifest));

/**
 * What the launcher clears from the environment a browser passes on: `NODE_OPTIONS`, which would
 * change how the host starts, and every variable the host obeys only for development and the
 * end-to-end runs (`BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES`), which a developer may have
 * exported once in the shell the browser started from.
 */
const CLEARED_VARIABLES = [
  "NODE_OPTIONS",
  ...Object.values(BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES),
];

/**
 * The launcher's text: a POSIX shell script, or on Windows a batch file. It sets
 * `ELECTRON_RUN_AS_NODE=1`, so this app's executable runs the host as Node, and clears
 * `CLEARED_VARIABLES`. Then it runs `command`, each word quoted for its shell. Throws for a word
 * cmd.exe cannot quote (a double quote or a line break).
 */
export const nativeHostLauncher = (shell: "sh" | "cmd", command: ReadonlyArray<string>): string =>
  shell === "cmd"
    ? [
        "@echo off",
        batSet("ELECTRON_RUN_AS_NODE", "1"),
        ...CLEARED_VARIABLES.map((name) => batSet(name, "")),
        command.map(batArgument).join(" "),
        "",
      ].join("\r\n")
    : [
        "#!/bin/sh",
        "ELECTRON_RUN_AS_NODE=1",
        "export ELECTRON_RUN_AS_NODE",
        `unset ${CLEARED_VARIABLES.join(" ")}`,
        `exec ${command.map(shellWord).join(" ")}`,
        "",
      ].join("\n");
/** The launcher an existing manifest names, whoever wrote it. */
const decodeManifestLauncher = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ path: Schema.String })),
);

/**
 * `searchPath` is the PATH to find node on in a development app, read when `register` runs.
 * `executablePath` is this app's own executable (`process.execPath`), and `appImagePath` the
 * AppImage file it runs from, if it does (`APPIMAGE`). A packaged app runs the host with one of
 * them.
 */
export const make = Effect.fn("desktop.nativeHost.make")(function* (input: {
  readonly searchPath: Effect.Effect<string>;
  readonly executablePath: string;
  readonly appImagePath: Option.Option<string>;
}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const registry = yield* WindowsRegistry.WindowsRegistry;
  const { path, platform } = environment;
  const lastResult = yield* Ref.make(Option.none<NativeHostRegistrationResult>());

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const read = (target: string) => fileSystem.readFileString(target).pipe(Effect.option);

  /** Writes `content` unless the file already holds it. Resolves whether it wrote. */
  const writeIfChanged = Effect.fn("desktop.nativeHost.writeIfChanged")(function* (
    target: string,
    content: string,
    mode: number,
  ) {
    if (Option.contains(yield* read(target), content)) return false;
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.writeFileString(target, content, { mode });
    // `mode` only applies to a new file.
    yield* fileSystem.chmod(target, mode);
    return true;
  });

  /** The first `node` on the search path. */
  const findNode = Effect.gen(function* () {
    const name = platform === "win32" ? "node.exe" : "node";
    const folders = (yield* input.searchPath).split(platform === "win32" ? ";" : ":");
    for (const folder of folders) {
      if (folder.length === 0) continue;
      const candidate = path.join(folder, name);
      if (yield* exists(candidate)) return Option.some(candidate);
    }
    return Option.none<string>();
  });

  /**
   * How the launcher starts the host: `runtime` runs `script`, and `trailing` goes after the
   * host's own arguments. See "Which host" at the top of this file.
   */
  type HostCommand =
    | {
        readonly _tag: "Found";
        readonly runtime: string;
        readonly script: string;
        readonly trailing: ReadonlyArray<string>;
      }
    | Extract<NativeHostRegistrationResult, { _tag: "Skipped" }>;

  /** A packaged app: the bundle from its resources, copied beside the launcher. */
  const packagedHost = Effect.fn("desktop.nativeHost.packagedHost")(function* (
    hostDirectory: string,
  ): Effect.fn.Return<HostCommand> {
    const bundle = yield* read(
      path.join(
        environment.resourcesPath,
        BROWSER_EXTENSION_HOST_BUNDLE.directory,
        BROWSER_EXTENSION_HOST_BUNDLE.file,
      ),
    );
    if (Option.isNone(bundle)) return { _tag: "Skipped", reason: "host-not-found" };
    const script = path.join(hostDirectory, BROWSER_EXTENSION_HOST_BUNDLE.file);
    const copied = yield* writeIfChanged(script, bundle.value, 0o644).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        logWarning("could not copy the native host", { path: script, error: error.message }).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (!copied) return { _tag: "Skipped", reason: "launcher-not-written" };
    const appImage = platform === "linux" ? input.appImagePath : Option.none<string>();
    return {
      _tag: "Found",
      runtime: Option.getOrElse(appImage, () => input.executablePath),
      script,
      trailing: Option.isSome(appImage) ? ["--no-sandbox"] : [],
    };
  });

  /** A development app: the host's source in its checkout, run by the first node on the PATH. */
  const checkoutHost = Effect.gen(function* (): Effect.fn.Return<HostCommand> {
    const script = path.join(environment.rootDir, "apps", "extension-poc", "host", "host.ts");
    if (!(yield* exists(script))) return { _tag: "Skipped", reason: "host-not-found" };
    const node = yield* findNode;
    if (Option.isNone(node)) return { _tag: "Skipped", reason: "node-not-found" };
    return { _tag: "Found", runtime: node.value, script, trailing: [] };
  });

  /** macOS and Linux: a manifest in each installed browser's own folder. */
  const registerInBrowserFolders = (
    folderKey: "linux" | "darwin",
    manifest: string,
    launcherPath: string,
  ) =>
    Effect.fn("desktop.nativeHost.registerInBrowserFolder")(function* (
      browser: NativeHostBrowser,
    ): Effect.fn.Return<NativeHostBrowserOutcome> {
      const browserDirectory = path.join(
        environment.appDataDirectory,
        BROWSERS[browser][folderKey],
      );
      if (!(yield* exists(browserDirectory))) return "not-installed";
      const manifestPath = path.join(browserDirectory, "NativeMessagingHosts", `${HOST_NAME}.json`);
      const current = yield* read(manifestPath);
      const currentLauncher = Option.flatMap(current, decodeManifestLauncher).pipe(
        Option.map((decoded) => decoded.path),
      );
      if (Option.contains(currentLauncher, launcherPath)) {
        if (Option.contains(current, manifest)) return "unchanged";
      } else if (Option.isSome(currentLauncher) && (yield* exists(currentLauncher.value))) {
        return "foreign";
      }
      return yield* writeIfChanged(manifestPath, manifest, 0o644).pipe(
        Effect.as("written" as const),
        Effect.catch((error) =>
          logWarning("could not write the native host manifest", {
            browser,
            path: manifestPath,
            error: error.message,
          }).pipe(Effect.as("failed" as const)),
        ),
      );
    });

  /** Windows: one manifest beside the launcher, and a registry value per browser that names it. */
  const registerInRegistry = (manifestPath: string, manifestWritten: boolean) =>
    Effect.fn("desktop.nativeHost.registerInRegistry")(function* (
      browser: NativeHostBrowser,
    ): Effect.fn.Return<NativeHostBrowserOutcome> {
      const key = `HKCU\\Software\\${BROWSERS[browser].registry}\\NativeMessagingHosts\\${HOST_NAME}`;
      return yield* Effect.gen(function* () {
        const current = yield* registry.readDefaultValue(key);
        if (Option.contains(current, manifestPath)) {
          return manifestWritten ? ("written" as const) : ("unchanged" as const);
        }
        if (Option.isSome(current) && (yield* exists(current.value))) return "foreign" as const;
        yield* registry.writeDefaultValue(key, manifestPath);
        return "written" as const;
      }).pipe(
        Effect.catch((error) =>
          logWarning("could not register the native host", {
            browser,
            error: error.message,
          }).pipe(Effect.as("failed" as const)),
        ),
      );
    });

  const run = Effect.gen(function* (): Effect.fn.Return<NativeHostRegistrationResult> {
    if (platform !== "win32" && platform !== "darwin" && platform !== "linux") {
      return { _tag: "Skipped", reason: "unsupported-platform" };
    }
    const hostDirectory = path.join(environment.stateDir, "native-host");
    const onWindows = platform === "win32";
    const launcherPath = path.join(hostDirectory, onWindows ? "host.bat" : "run-host.sh");

    const host = yield* environment.isPackaged ? packagedHost(hostDirectory) : checkoutHost;
    if (host._tag === "Skipped") return host;

    // Where this app publishes its server. `DesktopServerRuntimeFile` writes the same path.
    const runtimeFile = path.join(environment.baseDir, ...DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS);
    const launcher = yield* Effect.try(() =>
      nativeHostLauncher(onWindows ? "cmd" : "sh", [
        host.runtime,
        host.script,
        BROWSER_EXTENSION_HOST_FLAGS.runtimeFile,
        runtimeFile,
        BROWSER_EXTENSION_HOST_FLAGS.desktopVersion,
        environment.appVersion,
        ...host.trailing,
      ]),
    ).pipe(
      // `batArgument` refuses a path with a quote or a line break in it.
      Effect.catch((error) =>
        logWarning("a path cannot be quoted for the native host launcher", {
          error: String(error.cause),
        }).pipe(Effect.as(null)),
      ),
    );
    if (launcher === null) return { _tag: "Skipped", reason: "launcher-not-written" };
    const manifest = encodeManifest({
      name: HOST_NAME,
      description: "Cadsense browser extension host",
      path: launcherPath,
      type: "stdio",
      allowed_origins: [`chrome-extension://${BROWSER_EXTENSION_ID}/`],
    });

    const prepared = yield* Effect.gen(function* () {
      yield* writeIfChanged(launcherPath, launcher, 0o755);
      if (!onWindows) return registerInBrowserFolders(platform, manifest, launcherPath);
      const manifestPath = path.join(hostDirectory, `${HOST_NAME}.json`);
      return registerInRegistry(manifestPath, yield* writeIfChanged(manifestPath, manifest, 0o644));
    }).pipe(
      Effect.catch((error) =>
        logWarning("could not write the native host launcher", {
          path: launcherPath,
          error: error.message,
        }).pipe(Effect.as(null)),
      ),
    );
    if (prepared === null) return { _tag: "Skipped", reason: "launcher-not-written" };

    return {
      _tag: "Completed",
      browsers: {
        chrome: yield* prepared("chrome"),
        edge: yield* prepared("edge"),
        chromium: yield* prepared("chromium"),
        helium: yield* prepared("helium"),
      },
    };
  });

  const register = run.pipe(
    Effect.tap((result) => Ref.set(lastResult, Option.some(result))),
    Effect.tap((result) =>
      logInfo("native host registration finished", {
        ...(result._tag === "Completed" ? result.browsers : { skipped: result.reason }),
      }),
    ),
    Effect.withSpan("desktop.nativeHost.register"),
  );

  return NativeHostRegistration.of({
    register,
    registered: Ref.get(lastResult).pipe(Effect.map(Option.exists(isRegistered))),
  });
});

export const layer = (input: Parameters<typeof make>[0]) =>
  Layer.effect(NativeHostRegistration, make(input));
