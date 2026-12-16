// @effect-diagnostics nodeBuiltinImport:off
// Sharded tessellation is checked against the whole file through the real occt workers: a
// large STEP file is split by body (see StepShards.ts), each shard is tessellated, and the merge
// must give exactly the model that one pass over the whole file gives.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  mergeShardModels,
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
