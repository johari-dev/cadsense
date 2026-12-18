// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CadSnapshotId,
  CadSnapshotRoot,
  ProjectId,
  type CadSnapshotDraft,
} from "@cadsense/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Store from "../cad/CadSnapshotStore.ts";
import { layerTest, ServerConfig } from "../config.ts";
import { snapshotRootId } from "./OnshapeSnapshotManifest.ts";
import * as SyncState from "./OnshapeSyncState.ts";

const key = "a".repeat(64);
const revisionKey = "b".repeat(64);
const complete = {
  phase: "complete",
  revisionKey,
  snapshotId: CadSnapshotId.make("11111111-1111-4111-8111-111111111111"),
} as const;
const root = Schema.decodeUnknownSync(CadSnapshotRoot)({
  host: "https://cad.onshape.com",
  documentId: "1".repeat(24),
  elementId: "2".repeat(24),
  kind: "assembly",
  originalRevision: { kind: "w", id: "3".repeat(24) },
  microversionId: "4".repeat(24),
  configuration: "default",
  tessellationProfile: "test-profile",
});
const draft: CadSnapshotDraft = {
  schemaVersion: 1,
  snapshotId: complete.snapshotId,
  projectId: ProjectId.make("project"),
  createdAt: "2026-09-05T00:00:00Z",
  root,
  rootId: snapshotRootId(root),
  nodes: [],
  parts: [],
  dependencies: [],
};

const makeHarness = (availableBytes = 10 * 1024 ** 3) =>
  Effect.gen(function* () {
    const store = yield* Store.make.pipe(
      Effect.provideService(Store.CadDiskSpace, {
        availableBytes: () => Effect.succeed(availableBytes),
      }),
    );
    const state = yield* SyncState.make.pipe(Effect.provideService(Store.CadSnapshotStore, store));
    const directory = NodePath.join((yield* ServerConfig).stateDir, "onshape-sync");
    return { state, directory };
  });

const provideTestServices = <A, E>(
  effect: Effect.Effect<A, E, ServerConfig | NodeServices.NodeServices>,
) =>
  effect.pipe(
    Effect.provide(
      layerTest(process.cwd(), { prefix: "onshape-sync-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  );

describe("OnshapeSyncState", () => {
  it.effect("reads back a written checkpoint and forgets it once cleared", () =>
    Effect.gen(function* () {
      const { state, directory } = yield* makeHarness();
      const result = yield* state.withEntry(key, (entry) =>
        Effect.gen(function* () {
          const before = yield* entry.read();
          yield* entry.write(complete);
          const written = yield* entry.read();
          const files = yield* Effect.promise(() => NodeFSP.readdir(directory));
          yield* entry.clear();
          return { before, written, files, after: yield* entry.read() };
        }),
      );

      assert.isNull(result.before);
      assert.deepStrictEqual(result.written, complete);
      // The atomic write leaves only the checkpoint behind, never its temporary file.
      assert.deepStrictEqual(result.files, [`${key}.json`]);
      assert.isNull(result.after);
    }).pipe(provideTestServices),
  );

  it.effect("keeps checkpoints of different keys apart", () =>
    Effect.gen(function* () {
      const { state } = yield* makeHarness();
      yield* state.withEntry(key, (entry) => entry.write(complete));
      const other = yield* state.withEntry("c".repeat(64), (entry) => entry.read());
      assert.isNull(other);
    }).pipe(provideTestServices),
  );

  it.effect("verifies a saved download and drops it when the sync completes", () =>
    Effect.gen(function* () {
      const { state, directory } = yield* makeHarness();
      const bytes = new TextEncoder().encode("exported archive");
      const result = yield* state.withEntry(key, (entry) =>
        Effect.gen(function* () {
          const checkpoint = yield* entry.saveDownload(draft, revisionKey, bytes);
          const read = yield* entry.readDownload(checkpoint);
          const stored = yield* entry.read();
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(directory, `${key}.bin`), "tampered archive"),
          );
          const tampered = yield* entry.readDownload(checkpoint).pipe(Effect.flip);
          yield* entry.write(complete);
          return { checkpoint, read, stored, tampered };
        }),
      );

      assert.strictEqual(result.checkpoint.byteLength, bytes.length);
      assert.strictEqual(
        result.checkpoint.sha256,
        NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
      );
      assert.deepStrictEqual(new Uint8Array(result.read), bytes);
      assert.strictEqual(result.stored?.phase, "downloaded");
      assert.strictEqual(result.tampered.reason, "corrupt");
      assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(directory)), [
        `${key}.json`,
      ]);
    }).pipe(provideTestServices),
  );

  it.effect("rejects an empty download and a key that is not a hash", () =>
    Effect.gen(function* () {
      const { state } = yield* makeHarness();
      const empty = yield* state
        .withEntry(key, (entry) => entry.saveDownload(draft, revisionKey, new Uint8Array()))
        .pipe(Effect.flip);
      const unsafeKey = yield* state
        .withEntry("../escape", (entry) => entry.read())
        .pipe(Effect.flip);

      assert.strictEqual(empty.reason, "corrupt");
      assert.strictEqual(unsafeKey.reason, "corrupt");
    }).pipe(provideTestServices),
  );

  it.effect("reports a checkpoint that is not a regular file as corrupt", () =>
    Effect.gen(function* () {
      const { state, directory } = yield* makeHarness();
      yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(directory, `${key}.json`)));
      const error = yield* state.withEntry(key, (entry) => entry.read()).pipe(Effect.flip);
      assert.strictEqual(error.reason, "corrupt");
    }).pipe(provideTestServices),
  );

  it.effect("reports a replaced sync directory as corrupt instead of writing through it", () =>
    Effect.gen(function* () {
      const { state, directory } = yield* makeHarness();
      const elsewhere = `${directory}-elsewhere`;
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(elsewhere);
        await NodeFSP.rmdir(directory);
        await NodeFSP.symlink(elsewhere, directory);
      });
      const error = yield* state.withEntry(key, (entry) => entry.write(complete)).pipe(Effect.flip);

      assert.strictEqual(error.reason, "corrupt");
      assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(elsewhere)), []);
    }).pipe(provideTestServices),
  );

  it.effect("refuses to write a checkpoint when the disk reserve is exhausted", () =>
    Effect.gen(function* () {
      const { state, directory } = yield* makeHarness(0);
      const error = yield* state.withEntry(key, (entry) => entry.write(complete)).pipe(Effect.flip);

      assert.strictEqual(error.reason, "disk-space");
      assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(directory)), []);
    }).pipe(provideTestServices),
  );
});
