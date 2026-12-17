// @effect-diagnostics nodeBuiltinImport:off
// Sharded tessellation is checked against the whole file through the real occt workers: a
// large STEP file is split by body (see StepShards.ts), each shard is tessellated, and the merge
// must give exactly the model that one pass over the whole file gives.
//
// Ways a failed shard could break an import that works whole, which the fallback tests cover:
// 1. One shard that occt rejects fails the whole import, though the file imports whole.
// 2. The import returns the shards that did finish, so parts go missing, instead of the whole file.
// 3. The fallback runs but nothing says which shard failed or why.
// 4. A file over the split threshold never reaches the shard path, so the fallback is untested.
// Not covered here: a shard that fills occt's 2 GiB heap. Filling it takes a minute and 2 GiB;
// `tessellateStepShard` turns it into the same failure as case 1.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import {
  mergeShardModels,
  tessellateLocalCad,
  tessellateStepShard,
  tessellateWholeLocalCad,
  type LocalCadModel,
} from "./LocalCadTessellation.ts";
import { isStubMesh, splitStepGeometry } from "./StepShards.ts";

// Three solids (a bolt, a nut, a bracket) shared by seven occurrences, in inches.
const FIXTURE = NodeURL.fileURLToPath(new URL("./testFixtures/dm1-id-214.stp", import.meta.url));

const sameBytes = (a: ArrayBufferView, b: ArrayBufferView) =>
  Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
    Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );

/** Splits `bytes`, tessellates every shard in its own worker, and merges them. */
const shardedModel = (bytes: Uint8Array, shardCount: number) =>
  Effect.gen(function* () {
    const split = splitStepGeometry(bytes, shardCount);
    if (!split) return null;
    const shards = yield* Effect.forEach(split.shards, (shard) =>
      tessellateWholeLocalCad(shard, "step"),
    );
    return { shardCount: shards.length, merged: mergeShardModels(shards) };
  });

const assertSameModel = (actual: LocalCadModel, expected: LocalCadModel) => {
  assert.deepStrictEqual(actual.root, expected.root);
  assert.strictEqual(actual.meshes.length, expected.meshes.length);
  expected.meshes.forEach((mesh, slot) => {
    const other = actual.meshes[slot]!;
    assert.strictEqual(other.name, mesh.name, `mesh ${slot} name`);
    assert.deepStrictEqual(other.color, mesh.color, `mesh ${slot} color`);
    assert.deepStrictEqual(other.faces, mesh.faces, `mesh ${slot} faces`);
    assert.isTrue(sameBytes(other.position, mesh.position), `mesh ${slot} positions`);
    assert.isTrue(sameBytes(other.index, mesh.index), `mesh ${slot} triangles`);
  });
};

it.effect("shards of a STEP file merge into the whole-file model, byte for byte", () =>
  Effect.gen(function* () {
    const bytes = NodeFS.readFileSync(FIXTURE);
    const whole = yield* tessellateWholeLocalCad(bytes, "step");
    for (const shardCount of [2, 3]) {
      const sharded = yield* shardedModel(bytes, shardCount);
      assert.isNotNull(sharded, `${shardCount} shards split`);
      assert.strictEqual(sharded!.shardCount, shardCount);
      assert.isNotNull(sharded!.merged, `${shardCount} shards merge`);
      assertSameModel(sharded!.merged!, whole);
      // No marker survives the merge.
      assert.isTrue(sharded!.merged!.meshes.every((mesh) => !isStubMesh(mesh)));
    }
  }),
);

it.effect("splits files whose names hold STEP delimiters, quotes and comments", () =>
  Effect.gen(function* () {
    // `;`, `#12`, `''` and `/* */` inside a string must not end a statement or make a reference.
    const hostile = "bolt;#12 it''s /* x */ #1=";
    const text = NodeFS.readFileSync(FIXTURE, "latin1").replaceAll(
      "PRODUCT('bolt',",
      `PRODUCT('${hostile}',`,
    );
    assert.include(text, hostile);
    const bytes = Buffer.from(text, "latin1");
    const whole = yield* tessellateWholeLocalCad(bytes, "step");
    const sharded = yield* shardedModel(bytes, 3);
    assert.isNotNull(sharded?.merged);
    assertSameModel(sharded!.merged!, whole);
    assert.isTrue(whole.meshes.some((mesh) => mesh.name === "bolt;#12 it's /* x */ #1="));
  }),
);

it.effect("does not split what it cannot split safely", () =>
  Effect.sync(() => {
    const text = NodeFS.readFileSync(FIXTURE, "latin1");
    const bytes = Buffer.from(text, "latin1");
    // Not a STEP file.
    assert.isNull(splitStepGeometry(Buffer.from("not a step file"), 4));
    assert.isNull(splitStepGeometry(Buffer.from("DATA;\n#1=;\nENDSEC;"), 4));
    // One shard is the whole file.
    assert.isNull(splitStepGeometry(bytes, 1));
    // Markers are sized from the length unit, so a file without one is not split.
    assert.isNull(
      splitStepGeometry(Buffer.from(text.replaceAll("LENGTH_UNIT()", "LENGTH_UNIX()")), 3),
    );
    // An unterminated statement is not guessed at.
    assert.isNull(splitStepGeometry(Buffer.from(text.replace("ENDSEC;\nEND-ISO", "END-ISO")), 3));
  }),
);

/**
 * The fixture grown past the 8 MiB split threshold by comment lines, which occt skips and the
 * split leaves out of every shard, so it still splits into one shard per solid. occt rejects a
 * single 8 MiB comment, so the padding is many short ones.
 */
const largeFixture = () => {
  const text = NodeFS.readFileSync(FIXTURE, "latin1");
  const padding = `/* ${"x".repeat(76)} */\n`.repeat((8 * 1024 ** 2) / 80);
  return Buffer.from(text.replace("DATA;\n", `DATA;\n${padding}`), "latin1");
};

/** Runs `effect` and returns what it logged as warnings, as JSON. */
const withWarnings = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const warnings: string[] = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(JSON.stringify(message));
    });
    const value = yield* effect.pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    return { value, warnings };
  });

it.effect("falls back to the whole file when occt rejects one shard", () =>
  Effect.gen(function* () {
    const bytes = largeFixture();
    const whole = yield* tessellateWholeLocalCad(bytes, "step");
    const tessellated: number[] = [];
    const run = (failing: number | null) =>
      withWarnings(
        tessellateLocalCad(bytes, "step", {
          // The real shard and worker, except that shard `failing` loses everything after its
          // DATA keyword, which occt rejects as it would a shard it cannot parse.
          tessellateShard: (shard, index) => {
            tessellated.push(index);
            const cut = Buffer.from(shard).indexOf("DATA;") + "DATA;".length;
            return tessellateStepShard(index === failing ? shard.subarray(0, cut) : shard);
          },
        }),
      );

    // Case 4: the file takes the shard path, and with no failure the shards merge silently.
    const merged = yield* run(null);
    assert.deepStrictEqual(tessellated.toSorted(), [0, 1, 2]);
    assert.deepStrictEqual(merged.warnings, []);
    assertSameModel(merged.value, whole);

    // Cases 1 and 2: the import still succeeds, with every part of the whole file.
    const fallback = yield* run(1);
    assertSameModel(fallback.value, whole);
    // Case 3: the log names the shard, then the worker's reason.
    assert.isTrue(
      fallback.warnings.some(
        (warning) =>
          warning.includes("Local CAD shard failed; tessellating the whole file") &&
          warning.includes('"shard":1'),
      ),
      fallback.warnings.join("\n"),
    );
    assert.isTrue(
      fallback.warnings.some((warning) => warning.includes("Local CAD tessellation failed")),
    );
  }),
);
