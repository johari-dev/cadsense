// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off
/**
 * Checks sharded tessellation of one STEP file against a single pass over the whole file, mesh by
 * mesh: name, color, face ranges, and a hash of the vertices and triangles. Writes
 * `verify-<label>.json` under --out, with both run times, so a change to `StepShards.ts` or the
 * worker pool can be compared before and after:
 *
 *   node apps/server/scripts/local-cad-shard-verify.ts --out .cadsense/shard-verify \
 *     --file "path/to/model.step" [--label after] [--skip-whole]
 *
 * --skip-whole skips the single pass, for a file occt cannot tessellate whole (over about 45 MB).
 * Some large parts mesh finer in a shard than whole, so a few differing meshes are expected; what
 * must match is the part tree and the mesh count, names, and order.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import {
  tessellateLocalCad,
  tessellateWholeLocalCad,
  type LocalCadModel,
} from "../src/localCad/LocalCadTessellation.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    file: { type: "string" },
    label: { type: "string" },
    "skip-whole": { type: "boolean" },
  },
});
if (!values.out || !values.file)
  throw new Error("Usage: --out <dir> --file <STEP file> [--label x] [--skip-whole]");
const file = values.file;
const out = values.out;
const label = values.label ?? NodePath.basename(file);
const skipWhole = values["skip-whole"] === true;
const bytes = NodeFS.readFileSync(file);

const fingerprint = (model: LocalCadModel) =>
  model.meshes.map((mesh) => ({
    name: mesh.name,
    triangles: mesh.index.length / 3,
    faces: mesh.faces.length,
    color: mesh.color,
    hash: NodeCrypto.createHash("sha1")
      .update(mesh.position)
      .update(mesh.index)
      .digest("hex")
      .slice(0, 12),
  }));

const timed = async <A>(run: () => Promise<A>) => {
  const started = performance.now();
  const value = await run();
  return { value, seconds: (performance.now() - started) / 1000 };
};

const sharded = await timed(() => Effect.runPromise(tessellateLocalCad(bytes, "step")));
const shardedPrint = fingerprint(sharded.value);
const shardedRoot = JSON.stringify(sharded.value.root);
const result: Record<string, unknown> = {
  file,
  bytes: bytes.length,
  shardedSeconds: sharded.seconds,
  meshes: shardedPrint.length,
  nonEmpty: shardedPrint.filter((m) => m.triangles > 0).length,
  triangles: shardedPrint.reduce((n, m) => n + m.triangles, 0),
};
if (!skipWhole) {
  const whole = await timed(() => Effect.runPromise(tessellateWholeLocalCad(bytes, "step")));
  const wholePrint = fingerprint(whole.value);
  const differing = wholePrint.flatMap((mesh, index) => {
    const other = shardedPrint[index]!;
    return JSON.stringify(mesh) === JSON.stringify(other)
      ? []
      : [{ index, whole: mesh, sharded: other }];
  });
  Object.assign(result, {
    wholeSeconds: whole.seconds,
    wholeTriangles: wholePrint.reduce((n, m) => n + m.triangles, 0),
    sameTree: JSON.stringify(whole.value.root) === shardedRoot,
    sameMeshCount: wholePrint.length === shardedPrint.length,
    identicalMeshes: wholePrint.length - differing.length,
    differing: differing.length,
    differingSample: differing.slice(0, 5),
  });
}
NodeFS.mkdirSync(out, { recursive: true });
NodeFS.writeFileSync(NodePath.join(out, `verify-${label}.json`), JSON.stringify(result, null, 1));
console.log(JSON.stringify({ ...result, differingSample: undefined }));
