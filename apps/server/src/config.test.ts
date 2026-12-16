// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { createPendingAttachmentId } from "./attachmentStore.ts";
import * as ServerConfig from "./config.ts";

const makeBaseDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-config-test-" });
});

// The pending-upload sweep compares file times with the clock, so use the real one.
it.layer(NodeServices.layer, { excludeTestServices: true })("ServerConfig", (it) => {
  it.effect("keeps development state apart from user data unless the base dir is explicit", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseDir = path.join("base", "cadsense");
      const devUrl = new URL("http://localhost:5173");

      const packaged = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      const development = yield* ServerConfig.deriveServerPaths(baseDir, devUrl);
      const explicit = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
        baseDirIsExplicit: true,
      });

      assert.strictEqual(packaged.stateDir, path.join(baseDir, "userdata"));
      assert.strictEqual(development.stateDir, path.join(baseDir, "dev"));
      assert.strictEqual(explicit.stateDir, path.join(baseDir, "userdata"));
    }),
  );

  it.effect("derives every state path under the state dir and shares the cache dir", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseDir = path.join("base", "cadsense");
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, new URL("http://localhost:1"));
      const { providerStatusCacheDir, stateDir, ...statePaths } = paths;

      // Provider status is shared by development and packaged runs of one base dir.
      assert.strictEqual(providerStatusCacheDir, path.join(baseDir, "caches"));
      for (const [name, value] of Object.entries(statePaths)) {
        assert.isTrue(value.startsWith(`${stateDir}${path.sep}`), `${name} is outside stateDir`);
      }
      assert.strictEqual(new Set(Object.values(statePaths)).size, Object.keys(statePaths).length);
      assert.strictEqual(
        paths.providerEventLogPath,
        path.join(paths.providerLogsDir, "events.log"),
      );
      assert.strictEqual(paths.serverLogPath, path.join(paths.logsDir, "server.log"));
    }),
  );

  it.effect("creates the server directories and removes only expired pending uploads", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const paths = yield* ServerConfig.deriveServerPaths(yield* makeBaseDir, undefined);
      yield* fileSystem.makeDirectory(paths.attachmentsDir, { recursive: true });
      const expired = path.join(paths.attachmentsDir, `${createPendingAttachmentId()}.png`);
      const fresh = path.join(paths.attachmentsDir, `${createPendingAttachmentId()}.png`);
      const claimed = path.join(
        paths.attachmentsDir,
        "thread-1-11111111-1111-4111-8111-111111111111.png",
      );
      // Epoch seconds: older than any pending-upload age limit.
      const expiredAt = 1;
      for (const filePath of [expired, fresh, claimed]) {
        yield* fileSystem.writeFileString(filePath, "image");
      }
      NodeFS.utimesSync(expired, expiredAt, expiredAt);
      NodeFS.utimesSync(claimed, expiredAt, expiredAt);

      yield* ServerConfig.ensureServerDirectories(paths);

      for (const directory of [
        paths.stateDir,
        paths.logsDir,
        paths.providerLogsDir,
        paths.attachmentsDir,
        paths.managedWorkspacesDir,
        paths.providerStatusCacheDir,
      ]) {
        assert.strictEqual((yield* fileSystem.stat(directory)).type, "Directory");
      }
      assert.isFalse(yield* fileSystem.exists(expired));
      assert.isTrue(yield* fileSystem.exists(fresh));
      assert.isTrue(yield* fileSystem.exists(claimed));
    }),
  );

  it.effect("builds a test config whose directories exist under the given base dir", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* makeBaseDir;
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest("/workspace", baseDir)),
      );

      assert.strictEqual(config.cwd, "/workspace");
      assert.strictEqual(config.baseDir, baseDir);
      assert.strictEqual(config.stateDir, path.join(baseDir, "userdata"));
      assert.strictEqual((yield* fileSystem.stat(config.attachmentsDir)).type, "Directory");
      assert.isUndefined(config.desktopBootstrapToken);
    }),
  );
});
