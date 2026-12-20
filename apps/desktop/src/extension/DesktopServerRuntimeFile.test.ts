/**
 * How the runtime file can fail, written before the code:
 *
 * 1. The file is missing, or holds the wrong url or token, after the server is ready. The host
 *    then cannot attach, or attaches to nothing.
 * 2. The file does not decode with the shared contract, so the host rejects it.
 * 3. Another local user can read the token (the mode is wider than 0600).
 * 4. A reader sees half a file because the write is not atomic, or a temporary file stays behind.
 * 5. The file survives a clean exit and sends the next host to a dead server.
 * 6. A second desktop app (dev beside the installed one) deletes the file of the app that is
 *    still running.
 * 7. Removing a file that is already gone fails the shutdown.
 * 8. A second ready after a backend restart leaves the old url in place.
 * 9. A base directory that cannot be written stops the app from starting.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DesktopServerRuntimeFile as RuntimeFileSchema } from "@cadsense/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopServerRuntimeFile from "./DesktopServerRuntimeFile.ts";

const decodeRuntimeFile = Schema.decodeEffect(Schema.fromJsonString(RuntimeFileSchema));

const PID = 4242;

function makeLayer(baseDir: string, pid = PID) {
  const environmentLayer = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/dist-electron",
    homeDirectory: baseDir,
    platform: "linux",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ CADSENSE_HOME: baseDir })),
    ),
  );
  return DesktopServerRuntimeFile.layer({ pid }).pipe(
    Layer.provideMerge(environmentLayer),
    Layer.provideMerge(NodeServices.layer),
  );
}

/** Runs `use` with a fresh base directory and the path of its runtime file. */
const withBaseDir = <A, E>(
  use: (input: {
    readonly baseDir: string;
    readonly filePath: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "cadsense-desktop-runtime-file-test-",
    });
    return yield* use({ baseDir, filePath: path.join(baseDir, "runtime", "server.json") });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const server = { httpUrl: "http://127.0.0.1:3773/", token: "secret-token" };

describe("DesktopServerRuntimeFile", () => {
  it.effect("publishes the server's url, token and this app's pid for this user only", () =>
    withBaseDir(({ baseDir, filePath }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const runtimeFile = yield* DesktopServerRuntimeFile.DesktopServerRuntimeFile.pipe(
          Effect.provide(makeLayer(baseDir)),
        );

        yield* runtimeFile.publish(server);

        const decoded = yield* decodeRuntimeFile(yield* fileSystem.readFileString(filePath));
        assert.deepEqual(decoded, { ...server, pid: PID });
        const stat = yield* fileSystem.stat(filePath);
        assert.equal(stat.mode & 0o777, 0o600);
        // Nothing but the file stays in the folder: no temporary file.
        assert.deepEqual(yield* fileSystem.readDirectory(`${baseDir}/runtime`), ["server.json"]);
      }),
    ),
  );

  it.effect("replaces the file when the server becomes ready again", () =>
    withBaseDir(({ baseDir, filePath }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const runtimeFile = yield* DesktopServerRuntimeFile.DesktopServerRuntimeFile.pipe(
          Effect.provide(makeLayer(baseDir)),
        );

        yield* runtimeFile.publish(server);
        yield* runtimeFile.publish({ ...server, httpUrl: "http://172.20.0.2:3774/" });

        const decoded = yield* decodeRuntimeFile(yield* fileSystem.readFileString(filePath));
        assert.equal(decoded.httpUrl, "http://172.20.0.2:3774/");
      }),
    ),
  );

  it.effect("removes the file, and removing it twice is fine", () =>
    withBaseDir(({ baseDir, filePath }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const runtimeFile = yield* DesktopServerRuntimeFile.DesktopServerRuntimeFile.pipe(
          Effect.provide(makeLayer(baseDir)),
        );

        yield* runtimeFile.publish(server);
        yield* runtimeFile.remove;
        assert.isFalse(yield* fileSystem.exists(filePath));
        yield* runtimeFile.remove;
      }),
    ),
  );

  it.effect("removes the file when the app's scope closes", () =>
    withBaseDir(({ baseDir, filePath }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtimeFile = yield* DesktopServerRuntimeFile.DesktopServerRuntimeFile;
            yield* runtimeFile.publish(server);
            assert.isTrue(yield* fileSystem.exists(filePath));
          }).pipe(Effect.provide(makeLayer(baseDir))),
        );

        assert.isFalse(yield* fileSystem.exists(filePath));
      }),
    ),
  );

  it.effect("leaves another running app's file in place", () =>
    withBaseDir(({ baseDir, filePath }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const first = yield* DesktopServerRuntimeFile.DesktopServerRuntimeFile.pipe(
          Effect.provide(makeLayer(baseDir, 100)),
        );
        const second = yield* DesktopServerRuntimeFile.DesktopServerRuntimeFile.pipe(
          Effect.provide(makeLayer(baseDir, 200)),
        );

        yield* first.publish(server);
        yield* second.publish({ ...server, token: "second-token" });
        yield* first.remove;

        const decoded = yield* decodeRuntimeFile(yield* fileSystem.readFileString(filePath));
        assert.deepEqual(decoded, { ...server, token: "second-token", pid: 200 });
      }),
    ),
  );

  it.effect("does not fail when the base directory cannot be written", () =>
    withBaseDir(({ baseDir }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        // A file where the runtime folder should be.
        yield* fileSystem.writeFileString(`${baseDir}/runtime`, "in the way");
        const runtimeFile = yield* DesktopServerRuntimeFile.DesktopServerRuntimeFile.pipe(
          Effect.provide(makeLayer(baseDir)),
        );

        yield* runtimeFile.publish(server);
        yield* runtimeFile.remove;

        assert.equal(yield* fileSystem.readFileString(`${baseDir}/runtime`), "in the way");
      }),
    ),
  );
});
