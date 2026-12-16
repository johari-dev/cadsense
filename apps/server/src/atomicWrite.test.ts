import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { writeFileStringAtomically } from "./atomicWrite.ts";

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-atomic-write-" });
});

it.layer(NodeServices.layer)("writeFileStringAtomically", (it) => {
  it.effect("creates missing parent directories and leaves only the target behind", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join(yield* makeTempDir, "nested", "state");
      const filePath = path.join(directory, "settings.json");

      yield* writeFileStringAtomically({ filePath, contents: '{"a":1}\n' });

      assert.strictEqual(yield* fileSystem.readFileString(filePath), '{"a":1}\n');
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), ["settings.json"]);
    }),
  );

  it.effect("replaces an existing file with the new contents", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* makeTempDir;
      const filePath = path.join(directory, "settings.json");
      yield* fileSystem.writeFileString(filePath, "a much longer previous document\n");

      yield* writeFileStringAtomically({ filePath, contents: "short\n" });

      assert.strictEqual(yield* fileSystem.readFileString(filePath), "short\n");
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), ["settings.json"]);
    }),
  );

  it.effect("removes its temporary directory and keeps the target when the rename fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* makeTempDir;
      // A non-empty directory at the target path cannot be replaced by a file.
      const filePath = path.join(directory, "settings.json");
      yield* fileSystem.makeDirectory(filePath);
      yield* fileSystem.writeFileString(path.join(filePath, "keep.txt"), "keep\n");

      const error = yield* writeFileStringAtomically({ filePath, contents: "new\n" }).pipe(
        Effect.flip,
      );

      assert.strictEqual(error._tag, "PlatformError");
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), ["settings.json"]);
      assert.deepStrictEqual(yield* fileSystem.readDirectory(filePath), ["keep.txt"]);
    }),
  );
});
