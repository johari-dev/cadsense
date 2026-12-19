// @effect-diagnostics nodeBuiltinImport:off
/**
 * How registering the native messaging host can fail, written before the code:
 *
 *  1. A packaged app registers a host that does not ship with it, so the browser starts nothing.
 *     Or it registers the repo's host, or needs a node on the PATH, which users do not have.
 *  2. The manifest has the wrong name, type, launcher path or allowed extension, so the browser
 *     refuses the host, or lets another extension start it.
 *  3. The launcher is not executable, or does not start the repo's host with a full path to node
 *     (a browser starts the host without the shell's PATH).
 *  4. No node is found and a launcher that cannot run is registered anyway.
 *  5. Folders are created for browsers that are not installed.
 *  6. A second launch rewrites files or registry values that are already right.
 *  7. A manifest another app owns (same host name, a launcher that still exists) is overwritten.
 *  8. A manifest left by a checkout that is gone (its launcher is missing), or one that is not
 *     JSON, blocks registration for good.
 *  9. One browser that cannot be written stops the others, or fails the launch.
 * 10. Windows: a registry value is missing for Chrome, Edge or Chromium, or names the wrong file.
 * 11. Windows: another app's registry value is replaced, or a stale one is kept.
 * 12. Windows: a registry that cannot be read fails the launch.
 * 13. macOS: the manifest goes to the Linux folders.
 * 14. The host name or extension ID here drifts from the extension's own.
 * 15. The settings page says "registered" when no browser has this app's manifest.
 * 16. `reg query` output is misread: a missing key, a localized value name, or a path with spaces.
 * 17. The launcher does not tell the host where this app publishes its server. A development
 *     app keeps its data in a folder of its checkout, so the host looks in `~/.cadsense`, finds
 *     nothing, and the extension says the desktop is not running while it is.
 * 18. That path has a space, `&`, `%`, `$` or a quote in it, and the launcher splits it, expands
 *     it or runs part of it.
 * 19. Windows: a path cmd.exe cannot quote is written into `host.bat` anyway.
 * 20. A packaged launcher runs the app's executable without `ELECTRON_RUN_AS_NODE=1`, which opens
 *     the app instead of the host, or the browser's `NODE_OPTIONS` reaches the host.
 * 21. A packaged launcher points into the app's resources, which an AppImage mounts only while it
 *     runs, so the next browser start finds nothing. Or the copy there goes stale after an update.
 * 22. An AppImage is started through its mounted executable, which is gone when the app closes,
 *     or with `--no-sandbox` before the script, which Node refuses ("bad option").
 * 23. The host is not told which desktop version wrote its launcher.
 * 24. The launcher text quotes a path with a space, `&`, `%` or a quote wrongly for sh or cmd.
 * 25. A development variable the user exported once (`CADSENSE_POC_HOME` for `install-host.ts`,
 *     or an end-to-end one) reaches the user's host, which then starts a server of its own, logs
 *     what it sends the browser, or says it can do what it cannot.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { BROWSER_EXTENSION_ID, BROWSER_EXTENSION_NATIVE_HOST_NAME } from "@cadsense/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import extensionManifest from "../../../extension-poc/public/manifest.json" with { type: "json" };
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as NativeHostRegistration from "./NativeHostRegistration.ts";
import * as WindowsRegistry from "./WindowsRegistry.ts";

const MANIFEST_FILE = `${BROWSER_EXTENSION_NATIVE_HOST_NAME}.json`;
const registryKey = (browser: string) =>
  `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${BROWSER_EXTENSION_NATIVE_HOST_NAME}`;

interface Machine {
  readonly platform: "linux" | "darwin" | "win32";
  readonly isPackaged?: boolean;
  /** Registry values before the launch. The fake registry writes into the same map. */
  readonly registry?: Map<string, string>;
  /** Keys the fake registry refuses to read. */
  readonly unreadableKeys?: ReadonlyArray<string>;
  /** Leave node off the search path. */
  readonly withoutNode?: boolean;
  /** The name of the app's data folder under the home folder. "cadsense-home" unless given. */
  readonly baseDirName?: string;
  /** What the stand-in for node is: a file that is there, or a script that prints its arguments. */
  readonly node?: "file" | "prints-arguments";
  /** The bundle a packaged app ships in its resources, or none. */
  readonly bundle?: string | null;
  /** The AppImage a packaged Linux app runs from. */
  readonly appImage?: string;
}

const BUNDLE = "// the bundled host\n";

/**
 * A home folder in a temporary directory, laid out like a real machine: a repo checkout with the
 * extension's host, a node on the search path, and the app's data folder. Nothing outside it is
 * read or written, and the registry is a map.
 */
const withMachine = <A, E>(
  machine: Machine,
  use: (input: {
    readonly home: string;
    /** The folder the browsers keep their data in on this platform. */
    readonly browserData: string;
    readonly hostDir: string;
    /** Where this app publishes its server: `<base dir>/runtime/server.json`. */
    readonly runtimeFile: string;
    readonly nodePath: string;
    readonly hostPath: string;
    /** The packaged app's own executable. */
    readonly executablePath: string;
    readonly registry: Map<string, string>;
    readonly registryWrites: Array<string>;
    readonly registration: NativeHostRegistration.NativeHostRegistration["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "cadsense-native-host-test-",
    });
    const hostPath = `${home}/repo/apps/extension-poc/host/host.ts`;
    yield* fileSystem.makeDirectory(`${home}/repo/apps/extension-poc/host`, { recursive: true });
    yield* fileSystem.writeFileString(hostPath, "// host\n");
    const nodePath = `${home}/bin/${machine.platform === "win32" ? "node.exe" : "node"}`;
    yield* fileSystem.makeDirectory(`${home}/bin`, { recursive: true });
    if (!machine.withoutNode) {
      yield* fileSystem.writeFileString(
        nodePath,
        machine.node === "prints-arguments" ? "#!/bin/sh\nprintf '%s\\n' \"$@\"\n" : "",
      );
      yield* fileSystem.chmod(nodePath, 0o755);
    }
    const baseDir = `${home}/${machine.baseDirName ?? "cadsense-home"}`;
    const bundle = machine.bundle === undefined ? BUNDLE : machine.bundle;
    if (bundle !== null) {
      yield* fileSystem.makeDirectory(`${home}/resources/native-host`, { recursive: true });
      yield* fileSystem.writeFileString(`${home}/resources/native-host/extension-host.mjs`, bundle);
    }
    const executablePath = `${home}/app/Cadsense`;

    const registry = machine.registry ?? new Map<string, string>();
    const registryWrites: Array<string> = [];
    const environmentLayer = DesktopEnvironment.layer({
      dirname: `${home}/repo/apps/desktop/dist-electron`,
      homeDirectory: home,
      platform: machine.platform,
      processArch: "x64",
      appVersion: "1.2.3",
      appPath: `${home}/repo`,
      isPackaged: machine.isPackaged ?? false,
      resourcesPath: `${home}/resources`,
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ CADSENSE_HOME: baseDir })),
      ),
    );
    const registryLayer = Layer.succeed(WindowsRegistry.WindowsRegistry, {
      readDefaultValue: (key) =>
        machine.unreadableKeys?.includes(key)
          ? Effect.fail(new WindowsRegistry.WindowsRegistryError({ key, reason: "denied" }))
          : Effect.succeed(Option.fromNullishOr(registry.get(key))),
      writeDefaultValue: (key, value) =>
        Effect.sync(() => {
          registryWrites.push(key);
          registry.set(key, value);
        }),
    });
    const registration = yield* NativeHostRegistration.NativeHostRegistration.pipe(
      Effect.provide(
        NativeHostRegistration.layer({
          searchPath: Effect.succeed(
            [`${home}/empty`, `${home}/bin`].join(machine.platform === "win32" ? ";" : ":"),
          ),
          executablePath,
          appImagePath: Option.fromUndefinedOr(machine.appImage),
        }).pipe(Layer.provide(Layer.mergeAll(environmentLayer, registryLayer, NodeServices.layer))),
      ),
    );
    return yield* use({
      home,
      browserData:
        machine.platform === "darwin"
          ? `${home}/Library/Application Support`
          : machine.platform === "linux"
            ? `${home}/.config`
            : `${home}/AppData/Roaming`,
      hostDir: `${baseDir}/userdata/native-host`,
      runtimeFile: `${baseDir}/runtime/server.json`,
      nodePath,
      hostPath,
      executablePath,
      registry,
      registryWrites,
      registration,
    });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const JsonText = Schema.fromJsonString(Schema.Unknown);
const toJson = Schema.encodeSync(JsonText);
const decodeJson = Schema.decodeEffect(JsonText);
const readJson = (path: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.readFileString(path)),
    Effect.flatMap(decodeJson),
  );

describe("NativeHostRegistration", () => {
  it.effect("uses the extension's own host name and ID", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // Read as text: the extension is another app, outside this project's sources.
      const protocol = yield* fileSystem.readFileString(
        `${import.meta.dirname}/../../../extension-poc/src/protocol.ts`,
      );
      assert.include(protocol, `export const HOST_NAME = "${BROWSER_EXTENSION_NATIVE_HOST_NAME}";`);
      // Chrome derives the ID from the manifest key: SHA-256 of the DER, hex mapped to a-p.
      const derived = Array.from(
        NodeCrypto.createHash("sha256")
          .update(Buffer.from(extensionManifest.key, "base64"))
          .digest("hex")
          .slice(0, 32),
        (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)),
      ).join("");
      assert.equal(BROWSER_EXTENSION_ID, derived);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("in a packaged app, runs the shipped host with the app's own executable (1, 20)", () =>
    withMachine(
      { platform: "darwin", isPackaged: true, withoutNode: true },
      ({ browserData, hostDir, runtimeFile, executablePath, registration }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.makeDirectory(`${browserData}/Google/Chrome`, { recursive: true });

          assert.deepEqual(yield* registration.register, {
            _tag: "Completed",
            browsers: {
              chrome: "written",
              edge: "not-installed",
              chromium: "not-installed",
              helium: "not-installed",
            },
          });
          // A copy beside the launcher, not the repo's host, and no node needed (1, 21).
          const script = `${hostDir}/extension-host.mjs`;
          assert.equal(yield* fileSystem.readFileString(script), BUNDLE);
          assert.equal(
            yield* fileSystem.readFileString(`${hostDir}/run-host.sh`),
            [
              "#!/bin/sh",
              "ELECTRON_RUN_AS_NODE=1",
              "export ELECTRON_RUN_AS_NODE",
              "unset NODE_OPTIONS CADSENSE_POC_HOME CADSENSE_POC_E2E_RELAY_SECRET CADSENSE_POC_E2E_WIRE_LOG CADSENSE_POC_E2E_HOST_HELLO",
              `exec '${executablePath}' '${script}' '--runtime-file' '${runtimeFile}' '--desktop-version' '1.2.3'`,
              "",
            ].join("\n"),
          );
        }),
    ),
  );

  it.effect("in a packaged app, refreshes the copy of the host after an update (21)", () =>
    withMachine({ platform: "linux", isPackaged: true }, ({ home, hostDir, registration }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* registration.register;
        yield* fileSystem.writeFileString(
          `${home}/resources/native-host/extension-host.mjs`,
          "// the next version\n",
        );

        yield* registration.register;

        assert.equal(
          yield* fileSystem.readFileString(`${hostDir}/extension-host.mjs`),
          "// the next version\n",
        );
      }),
    ),
  );

  it.effect("in a packaged app without the host in its resources, registers nothing (1)", () =>
    withMachine(
      { platform: "linux", isPackaged: true, bundle: null },
      ({ browserData, hostDir, registration }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.makeDirectory(`${browserData}/google-chrome`, { recursive: true });

          assert.deepEqual(yield* registration.register, {
            _tag: "Skipped",
            reason: "host-not-found",
          });
          assert.isFalse(yield* registration.registered);
          assert.isFalse(
            yield* fileSystem.exists(`${browserData}/google-chrome/NativeMessagingHosts`),
          );
          assert.isFalse(yield* fileSystem.exists(hostDir));
        }),
    ),
  );

  it.effect(
    "in an AppImage, starts the AppImage file, with --no-sandbox after the script (22)",
    () =>
      withMachine(
        { platform: "linux", isPackaged: true, appImage: "/opt/apps/Cadsense 1.2.3.AppImage" },
        ({ browserData, hostDir, runtimeFile, registration }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.makeDirectory(`${browserData}/chromium`, { recursive: true });
            yield* registration.register;

            assert.equal(
              (yield* fileSystem.readFileString(`${hostDir}/run-host.sh`)).split("\n")[4],
              `exec '/opt/apps/Cadsense 1.2.3.AppImage' '${hostDir}/extension-host.mjs' '--runtime-file' '${runtimeFile}' '--desktop-version' '1.2.3' '--no-sandbox'`,
            );
          }),
      ),
  );

  it.effect("on Windows, a packaged app's host.bat runs the app's executable as Node (20)", () =>
    withMachine(
      { platform: "win32", isPackaged: true, withoutNode: true },
      ({ hostDir, runtimeFile, executablePath, registration }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* registration.register;

          assert.equal(
            yield* fileSystem.readFileString(`${hostDir}/host.bat`),
            [
              "@echo off",
              'set "ELECTRON_RUN_AS_NODE=1"',
              'set "NODE_OPTIONS="',
              'set "CADSENSE_POC_HOME="',
              'set "CADSENSE_POC_E2E_RELAY_SECRET="',
              'set "CADSENSE_POC_E2E_WIRE_LOG="',
              'set "CADSENSE_POC_E2E_HOST_HELLO="',
              `"${executablePath}" "${hostDir}/extension-host.mjs" "--runtime-file" "${runtimeFile}" "--desktop-version" "1.2.3"`,
              "",
            ].join("\r\n"),
          );
        }),
    ),
  );

  it.effect("registers nothing when no node is on the search path", () =>
    withMachine(
      { platform: "linux", withoutNode: true },
      ({ browserData, hostDir, registration }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.makeDirectory(`${browserData}/google-chrome`, { recursive: true });

          assert.deepEqual(yield* registration.register, {
            _tag: "Skipped",
            reason: "node-not-found",
          });
          assert.isFalse(yield* registration.registered);
          assert.isFalse(
            yield* fileSystem.exists(`${browserData}/google-chrome/NativeMessagingHosts`),
          );
          assert.isFalse(yield* fileSystem.exists(hostDir));
        }),
    ),
  );

  it.effect("says not registered before the first launch has run", () =>
    withMachine({ platform: "linux" }, ({ registration }) =>
      Effect.gen(function* () {
        assert.isFalse(yield* registration.registered);
      }),
    ),
  );

  it.effect("on Linux, writes the manifest for each installed browser and a launcher", () =>
    withMachine(
      { platform: "linux" },
      ({ browserData, hostDir, runtimeFile, nodePath, hostPath, registration }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.makeDirectory(`${browserData}/google-chrome`, { recursive: true });
          yield* fileSystem.makeDirectory(`${browserData}/microsoft-edge`, { recursive: true });

          const result = yield* registration.register;

          assert.deepEqual(result, {
            _tag: "Completed",
            browsers: {
              chrome: "written",
              edge: "written",
              chromium: "not-installed",
              helium: "not-installed",
            },
          });
          assert.isTrue(yield* registration.registered);
          const launcher = `${hostDir}/run-host.sh`;
          for (const browser of ["google-chrome", "microsoft-edge"]) {
            assert.deepEqual(
              yield* readJson(`${browserData}/${browser}/NativeMessagingHosts/${MANIFEST_FILE}`),
              {
                name: BROWSER_EXTENSION_NATIVE_HOST_NAME,
                description: "Cadsense browser extension host",
                path: launcher,
                type: "stdio",
                allowed_origins: [`chrome-extension://${BROWSER_EXTENSION_ID}/`],
              },
            );
          }
          // No folder appears for a browser that is not installed.
          assert.isFalse(yield* fileSystem.exists(`${browserData}/chromium`));
          // The host is told where this app publishes its server (17).
          assert.equal(
            (yield* fileSystem.readFileString(launcher)).split("\n").at(-2),
            `exec '${nodePath}' '${hostPath}' '--runtime-file' '${runtimeFile}' '--desktop-version' '1.2.3'`,
          );
          assert.equal((yield* fileSystem.stat(launcher)).mode & 0o777, 0o755);
        }),
    ),
  );

  it.effect("on Linux, passes a runtime file path with shell characters as one argument", () =>
    withMachine(
      {
        platform: "linux",
        baseDirName: 'data & $HOME %x% `id` it\'s "here"',
        node: "prints-arguments",
      },
      ({ browserData, hostDir, runtimeFile, hostPath, registration }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.makeDirectory(`${browserData}/google-chrome`, { recursive: true });
          yield* registration.register;

          // Run as a browser runs it. The stand-in for node prints each argument it got (18).
          const started = NodeChildProcess.spawnSync(`${hostDir}/run-host.sh`, [], {
            encoding: "utf8",
          });
          assert.equal(started.status, 0, started.stderr);
          assert.deepEqual(started.stdout.split("\n").slice(0, -1), [
            hostPath,
            "--runtime-file",
            runtimeFile,
            "--desktop-version",
            "1.2.3",
          ]);
        }),
    ),
  );

  it.effect("on macOS, uses the browsers' Application Support folders, Helium's included", () =>
    withMachine({ platform: "darwin" }, ({ browserData, registration }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        for (const browser of ["Google/Chrome", "Microsoft Edge", "Chromium", "net.imput.helium"]) {
          yield* fileSystem.makeDirectory(`${browserData}/${browser}`, { recursive: true });
        }

        assert.deepEqual(yield* registration.register, {
          _tag: "Completed",
          browsers: { chrome: "written", edge: "written", chromium: "written", helium: "written" },
        });
        for (const browser of ["Google/Chrome", "Microsoft Edge", "Chromium", "net.imput.helium"]) {
          assert.isTrue(
            yield* fileSystem.exists(
              `${browserData}/${browser}/NativeMessagingHosts/${MANIFEST_FILE}`,
            ),
          );
        }
      }),
    ),
  );

  it.effect("changes nothing on a second launch", () =>
    withMachine({ platform: "linux" }, ({ browserData, hostDir, registration }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(`${browserData}/google-chrome`, { recursive: true });
        const manifest = `${browserData}/google-chrome/NativeMessagingHosts/${MANIFEST_FILE}`;
        const launcher = `${hostDir}/run-host.sh`;
        yield* registration.register;
        // A rewrite would move these times forward.
        const past = 1_577_836_800;
        yield* fileSystem.utimes(manifest, past, past);
        yield* fileSystem.utimes(launcher, past, past);

        const result = yield* registration.register;

        assert.deepEqual(result, {
          _tag: "Completed",
          browsers: {
            chrome: "unchanged",
            edge: "not-installed",
            chromium: "not-installed",
            helium: "not-installed",
          },
        });
        assert.isTrue(yield* registration.registered);
        for (const path of [manifest, launcher]) {
          const modified = Option.getOrThrow((yield* fileSystem.stat(path)).mtime);
          assert.equal(modified.getTime(), past * 1000);
        }
      }),
    ),
  );

  it.effect("leaves a manifest another app owns, and takes over one whose launcher is gone", () =>
    withMachine({ platform: "linux" }, ({ home, browserData, hostDir, registration }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const manifestIn = (browser: string) =>
          `${browserData}/${browser}/NativeMessagingHosts/${MANIFEST_FILE}`;
        for (const browser of ["google-chrome", "microsoft-edge", "chromium"]) {
          yield* fileSystem.makeDirectory(`${browserData}/${browser}/NativeMessagingHosts`, {
            recursive: true,
          });
        }
        // Chrome: another app's manifest, and its launcher is still there.
        yield* fileSystem.writeFileString(`${home}/other-launcher.sh`, "#!/bin/sh\n");
        const foreign = toJson({
          name: BROWSER_EXTENSION_NATIVE_HOST_NAME,
          path: `${home}/other-launcher.sh`,
        });
        yield* fileSystem.writeFileString(manifestIn("google-chrome"), foreign);
        // Edge: a manifest from a checkout that was deleted.
        yield* fileSystem.writeFileString(
          manifestIn("microsoft-edge"),
          toJson({ name: BROWSER_EXTENSION_NATIVE_HOST_NAME, path: `${home}/gone.sh` }),
        );
        // Chromium: a file that is not a manifest at all.
        yield* fileSystem.writeFileString(manifestIn("chromium"), "not json");

        const result = yield* registration.register;

        assert.deepEqual(result, {
          _tag: "Completed",
          browsers: {
            chrome: "foreign",
            edge: "written",
            chromium: "written",
            helium: "not-installed",
          },
        });
        assert.equal(yield* fileSystem.readFileString(manifestIn("google-chrome")), foreign);
        for (const browser of ["microsoft-edge", "chromium"]) {
          assert.propertyVal(
            yield* readJson(manifestIn(browser)),
            "path",
            `${hostDir}/run-host.sh`,
          );
        }
      }),
    ),
  );

  it.effect("says not registered when every installed browser has another app's manifest", () =>
    withMachine({ platform: "linux" }, ({ home, browserData, registration }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(`${browserData}/google-chrome/NativeMessagingHosts`, {
          recursive: true,
        });
        yield* fileSystem.writeFileString(`${home}/other-launcher.sh`, "#!/bin/sh\n");
        yield* fileSystem.writeFileString(
          `${browserData}/google-chrome/NativeMessagingHosts/${MANIFEST_FILE}`,
          toJson({ path: `${home}/other-launcher.sh` }),
        );

        yield* registration.register;

        assert.isFalse(yield* registration.registered);
      }),
    ),
  );

  it.effect("registers the other browsers when one cannot be written", () =>
    withMachine({ platform: "linux" }, ({ browserData, registration }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(`${browserData}/google-chrome`, { recursive: true });
        yield* fileSystem.makeDirectory(`${browserData}/chromium`, { recursive: true });
        // A file where Chrome's manifest folder should be.
        yield* fileSystem.writeFileString(
          `${browserData}/google-chrome/NativeMessagingHosts`,
          "in the way",
        );

        assert.deepEqual(yield* registration.register, {
          _tag: "Completed",
          browsers: {
            chrome: "failed",
            edge: "not-installed",
            chromium: "written",
            helium: "not-installed",
          },
        });
        assert.isTrue(yield* registration.registered);
      }),
    ),
  );

  it.effect(
    "on Windows, points the three registry values at one manifest, Helium's shared with Chromium",
    () =>
      withMachine(
        { platform: "win32" },
        ({ hostDir, runtimeFile, nodePath, hostPath, registry, registryWrites, registration }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;

            const result = yield* registration.register;

            assert.deepEqual(result, {
              _tag: "Completed",
              browsers: {
                chrome: "written",
                edge: "written",
                chromium: "written",
                helium: "written",
              },
            });
            const manifest = `${hostDir}/${MANIFEST_FILE}`;
            assert.deepEqual(
              Object.fromEntries(registry),
              Object.fromEntries(
                ["Google\\Chrome", "Microsoft\\Edge", "Chromium"].map((browser) => [
                  registryKey(browser),
                  manifest,
                ]),
              ),
            );
            assert.propertyVal(yield* readJson(manifest), "path", `${hostDir}/host.bat`);
            assert.equal(
              (yield* fileSystem.readFileString(`${hostDir}/host.bat`)).split("\r\n").at(-2),
              `"${nodePath}" "${hostPath}" "--runtime-file" "${runtimeFile}" "--desktop-version" "1.2.3"`,
            );

            // A second launch reads the registry and writes nothing.
            registryWrites.length = 0;
            assert.deepEqual(yield* registration.register, {
              _tag: "Completed",
              browsers: {
                chrome: "unchanged",
                edge: "unchanged",
                chromium: "unchanged",
                helium: "unchanged",
              },
            });
            assert.deepEqual(registryWrites, []);
          }),
      ),
  );

  it.effect("on Windows, quotes a runtime file path with cmd.exe characters for host.bat", () =>
    withMachine(
      { platform: "win32", baseDirName: "data & more %USERNAME% (x)" },
      ({ home, hostDir, nodePath, hostPath, registration }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* registration.register;

          // Inside double quotes cmd.exe reads the space, `&` and the brackets as text, and `%%`
          // as one percent sign (18).
          assert.equal(
            (yield* fileSystem.readFileString(`${hostDir}/host.bat`)).split("\r\n").at(-2),
            `"${nodePath}" "${hostPath}" "--runtime-file" "${home}/data & more %%USERNAME%% (x)/runtime/server.json" "--desktop-version" "1.2.3"`,
          );
        }),
    ),
  );

  it.effect("on Windows, registers nothing when a path cannot be quoted for host.bat", () =>
    withMachine(
      { platform: "win32", baseDirName: 'data" & calc & "' },
      ({ hostDir, registry, registration }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;

          assert.deepEqual(yield* registration.register, {
            _tag: "Skipped",
            reason: "launcher-not-written",
          });
          assert.isFalse(yield* registration.registered);
          assert.isFalse(yield* fileSystem.exists(`${hostDir}/host.bat`));
          assert.equal(registry.size, 0);
        }),
    ),
  );

  it.effect(
    "on Windows, leaves another app's value, replaces a stale one, survives a read error",
    () =>
      Effect.gen(function* () {
        const registry = new Map<string, string>();
        yield* withMachine(
          {
            platform: "win32",
            registry,
            unreadableKeys: [registryKey("Chromium")],
          },
          ({ home, hostDir, registration }) =>
            Effect.gen(function* () {
              const fileSystem = yield* FileSystem.FileSystem;
              // Chrome: another app's manifest that still exists. Edge: one that is gone.
              yield* fileSystem.writeFileString(`${home}/other.json`, "{}");
              registry.set(registryKey("Google\\Chrome"), `${home}/other.json`);
              registry.set(registryKey("Microsoft\\Edge"), `${home}/gone.json`);

              assert.deepEqual(yield* registration.register, {
                _tag: "Completed",
                browsers: {
                  chrome: "foreign",
                  edge: "written",
                  chromium: "failed",
                  helium: "failed",
                },
              });
              assert.equal(registry.get(registryKey("Google\\Chrome")), `${home}/other.json`);
              assert.equal(
                registry.get(registryKey("Microsoft\\Edge")),
                `${hostDir}/${MANIFEST_FILE}`,
              );
              assert.isFalse(registry.has(registryKey("Chromium")));
            }),
        );
      }),
  );
});

describe("nativeHostLauncher", () => {
  const hostile = String.raw`C:\Users\Jo Smith & Co\100% "real"\it's`;
  /** What the launcher clears, in order: NODE_OPTIONS, then the host's development variables. */
  const cleared = [
    "NODE_OPTIONS",
    "CADSENSE_POC_HOME",
    "CADSENSE_POC_E2E_RELAY_SECRET",
    "CADSENSE_POC_E2E_WIRE_LOG",
    "CADSENSE_POC_E2E_HOST_HELLO",
  ];

  it.effect("for sh, runs each word as itself, with the host's environment set (20, 24, 25)", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-launcher-" });
      // A stand-in runtime that prints what it got: its environment, then each argument.
      const runtime = `${dir}/run time & 100% "it's"`;
      yield* fileSystem.writeFileString(
        runtime,
        `#!/bin/sh\nprintf '%s\\n' "$ELECTRON_RUN_AS_NODE" ${cleared.map((name) => `"\${${name}-unset}"`).join(" ")} "$@"\n`,
      );
      yield* fileSystem.chmod(runtime, 0o755);
      const launcher = `${dir}/run-host.sh`;
      const words = [hostile, "--runtime-file", `${dir}/$HOME \`id\` $(id)`, "--x", "%PATH%"];
      yield* fileSystem.writeFileString(
        launcher,
        NativeHostRegistration.nativeHostLauncher("sh", [runtime, ...words]),
      );
      yield* fileSystem.chmod(launcher, 0o755);

      // As a browser starts it: its own argument after, and what the user's shell exported,
      // such as NODE_OPTIONS, or a development variable set once for `install-host.ts`.
      const started = NodeChildProcess.spawnSync(launcher, ["chrome-extension://x/"], {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          ...Object.fromEntries(cleared.map((name) => [name, `set by the user: ${name}`])),
        },
      });
      assert.equal(started.status, 0, started.stderr);
      assert.deepEqual(started.stdout.split("\n").slice(0, -1), [
        "1",
        ...cleared.map(() => "unset"),
        ...words,
      ]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it("for cmd, quotes each word, doubles each percent sign, and clears the variables (24, 25)", () => {
    assert.equal(
      NativeHostRegistration.nativeHostLauncher("cmd", [
        String.raw`C:\Program Files\Cadsense & Co\Cadsense.exe`,
        String.raw`C:\Users\Jo\AppData\100% here\extension-host.mjs`,
        "--runtime-file",
        String.raw`C:\Users\Jo (x)\.cadsense\runtime\server.json`,
        "--desktop-version",
        "1.2.3-nightly.20261218.4",
      ]),
      [
        "@echo off",
        'set "ELECTRON_RUN_AS_NODE=1"',
        ...cleared.map((name) => `set "${name}="`),
        String.raw`"C:\Program Files\Cadsense & Co\Cadsense.exe" "C:\Users\Jo\AppData\100%% here\extension-host.mjs" "--runtime-file" "C:\Users\Jo (x)\.cadsense\runtime\server.json" "--desktop-version" "1.2.3-nightly.20261218.4"`,
        "",
      ].join("\r\n"),
    );
  });

  it("for cmd, refuses a word with a double quote, which cmd.exe cannot hold (19, 24)", () => {
    assert.throws(() => NativeHostRegistration.nativeHostLauncher("cmd", ["node", hostile]));
  });
});

describe("WindowsRegistry.parseRegQueryDefaultValue", () => {
  it("reads the default value, whatever Windows calls it and whatever the path holds", () => {
    const output = (name: string, value: string) =>
      `\r\nHKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\x\r\n    ${name}    REG_SZ    ${value}\r\n\r\n`;

    assert.deepEqual(
      WindowsRegistry.parseRegQueryDefaultValue(output("(Default)", "C:\\Users\\me\\host.json")),
      Option.some("C:\\Users\\me\\host.json"),
    );
    // German Windows names the value "(Standard)". A profile name can hold spaces.
    assert.deepEqual(
      WindowsRegistry.parseRegQueryDefaultValue(
        output("(Standard)", "C:\\Users\\Jo Smith\\App Data\\host.json"),
      ),
      Option.some("C:\\Users\\Jo Smith\\App Data\\host.json"),
    );
  });

  it("reads nothing from output with no string value", () => {
    assert.deepEqual(WindowsRegistry.parseRegQueryDefaultValue(""), Option.none());
    assert.deepEqual(
      WindowsRegistry.parseRegQueryDefaultValue(
        "ERROR: The system was unable to find the specified registry key or value.\r\n",
      ),
      Option.none(),
    );
  });
});
