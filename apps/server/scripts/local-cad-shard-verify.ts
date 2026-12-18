// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off
/**
 * Checks sharded tessellation of one STEP file against a single pass over the whole file. It runs
 * `tessellateLocalCad` as an import does (split, shards, merge, and the whole-file fallback, whose
 * warnings it records), then `tessellateWholeLocalCad`, and compares the parts an import would
 * store (`buildLocalCadDraft`): count, names in order, each part's bounding box, and triangles. It
 * also compares every mesh by a hash of its vertices and triangles. Writes `verify-<label>.json`
 * under --out, with both run times:
 *
 *   node apps/server/scripts/local-cad-shard-verify.ts --out .cadsense/shard-verify \
 *     --file "path/to/model.step" [--label after] [--skip-whole]
 *
 * --skip-whole skips the single pass, for a file occt cannot tessellate whole (over about 45 MB).
 * Some large parts mesh finer in a shard than whole, so a few meshes differ in hash and triangle
 * count; their bounding boxes must still agree within `BOX_TOLERANCE_M`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { CadSnapshotId, OnshapeWorkspaceId, ProjectId } from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { snapshotRootId } from "../src/onshape/OnshapeSnapshotManifest.ts";
import { localCadRootIdentity } from "../src/localCad/LocalCadFiles.ts";
import { buildLocalCadDraft } from "../src/localCad/LocalCadImport.ts";
import {
  LOCAL_CAD_TESSELLATION_PROFILE,
  tessellateLocalCad,
  tessellateWholeLocalCad,
  type LocalCadMesh,
  type LocalCadModel,
} from "../src/localCad/LocalCadTessellation.ts";

/** Two parts match when every face of their bounding boxes is this close, in metres. */
const BOX_TOLERANCE_M = 0.001;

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

// The context an import of this file would build, so the parts are the ones it would store.
const projectId = ProjectId.make("shard-verify");
const root = {
  ...localCadRootIdentity(projectId, NodePath.basename(file), "default"),
  kind: "assembly" as const,
  microversionId: OnshapeWorkspaceId.make("0".repeat(24)),
  tessellationProfile: LOCAL_CAD_TESSELLATION_PROFILE,
};
const context = {
  root,
  rootId: snapshotRootId(root),
  projectId,
  snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000000"),
  createdAt: new Date().toISOString(),
};

const box = (mesh: LocalCadMesh) => {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  for (let at = 0; at < mesh.position.length; at += 3)
    for (let axis = 0; axis < 3; axis += 1) {
      const value = mesh.position[at + axis]!;
      if (value < low[axis]!) low[axis] = value;
      if (value > high[axis]!) high[axis] = value;
    }
  return [...low, ...high];
};

/** The parts an import stores, in order, with what this script compares. */
const parts = (model: LocalCadModel) => {
  const { draft, meshes } = buildLocalCadDraft(context, model, NodePath.basename(file));
  return draft.parts.map((part) => {
    const mesh = meshes.get(part.geometryKey)!;
    return {
      name: part.metadata?.name ?? "",
      triangles: mesh.index.length / 3,
      box: box(mesh),
    };
  });
};

const meshHashes = (model: LocalCadModel) =>
  model.meshes.map((mesh) =>
    NodeCrypto.createHash("sha1").update(mesh.position).update(mesh.index).digest("hex"),
  );

const timed = async <A>(run: () => Promise<A>) => {
  const started = performance.now();
  const value = await run();
  return { value, seconds: Math.round(performance.now() - started) / 1000 };
};

const warnings: string[] = [];
const recordWarnings = Logger.layer(
  [
    Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(JSON.stringify(message));
    }),
  ],
  { mergeWithExisting: false },
);

const sharded = await timed(() =>
  Effect.runPromise(tessellateLocalCad(bytes, "step").pipe(Effect.provide(recordWarnings))),
);
const shardedParts = parts(sharded.value);
const result: Record<string, unknown> = {
  file,
  bytes: bytes.length,
  shardedSeconds: sharded.seconds,
  // Empty when the shards merged; otherwise why the file fell back to whole.
  shardedWarnings: warnings,
  meshes: sharded.value.meshes.length,
  parts: shardedParts.length,
  triangles: shardedParts.reduce((total, part) => total + part.triangles, 0),
};
if (!skipWhole) {
  const whole = await timed(() => Effect.runPromise(tessellateWholeLocalCad(bytes, "step")));
  const wholeParts = parts(whole.value);
  const shardedHashes = meshHashes(sharded.value);
  const wholeHashes = meshHashes(whole.value);
  const sameNames =
    wholeParts.length === shardedParts.length &&
    wholeParts.every((part, at) => part.name === shardedParts[at]!.name);
  const boxOffsets = sameNames
    ? wholeParts.map((part, at) =>
        Math.max(...part.box.map((value, axis) => Math.abs(value - shardedParts[at]!.box[axis]!))),
      )
    : [];
  const wholeTriangles = wholeParts.reduce((total, part) => total + part.triangles, 0);
  Object.assign(result, {
    wholeSeconds: whole.seconds,
    sameTree: JSON.stringify(whole.value.root) === JSON.stringify(sharded.value.root),
    wholeMeshes: whole.value.meshes.length,
    wholeParts: wholeParts.length,
    sameNames,
    maxBoxOffsetMm: boxOffsets.length > 0 ? Math.max(...boxOffsets) * 1000 : null,
    partsBoxOffOverTolerance: boxOffsets.filter((offset) => offset > BOX_TOLERANCE_M).length,
    wholeTriangles,
    triangleRatio: Math.round(((result.triangles as number) / wholeTriangles) * 1e4) / 1e4,
    partsWithOtherTriangleCount: sameNames
      ? wholeParts.filter((part, at) => part.triangles !== shardedParts[at]!.triangles).length
      : null,
    identicalMeshes: wholeHashes.filter((hash, at) => hash === shardedHashes[at]).length,
  });
}
NodeFS.mkdirSync(out, { recursive: true });
NodeFS.writeFileSync(NodePath.join(out, `verify-${label}.json`), JSON.stringify(result, null, 1));
console.log(JSON.stringify(result));
