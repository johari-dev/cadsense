// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * Times each phase of a large STEP import on its own: the split, every shard's tessellation (start
 * and end, so worker imbalance shows), the merge, the draft, and the per-part GLB, normalize,
 * measure, and hash steps. It does not write to a snapshot store; use local-cad-import-timing.ts
 * for the end-to-end number. Prints one JSON line:
 *
 *   node apps/server/scripts/local-cad-phase-profile.ts --file path/to/model.step [--workers 8]
 *
 * --workers above `OCCT_WORKER_PERMITS` still waits on the server-wide worker cap.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import { measureCadGeometry } from "@cadsense/shared/cadSceneBudget";
import * as Effect from "effect/Effect";
import { normalizeCadGeometry } from "../src/cad/CadGeometry.ts";
import { localCadMeshGlb } from "../src/localCad/LocalCadImport.ts";
import {
  mergeShardModels,
  tessellateWholeLocalCad,
  type LocalCadModel,
} from "../src/localCad/LocalCadTessellation.ts";
import { splitStepGeometry } from "../src/localCad/StepShards.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    file: { type: "string" },
    workers: { type: "string" },
    shards: { type: "string" },
  },
});
if (!values.file) throw new Error("Usage: --file <STEP file> [--workers n] [--shards n]");
const bytes = NodeFS.readFileSync(values.file);
const workers = Number(values.workers ?? 8);
const shardCount = Number(values.shards ?? Math.ceil(bytes.byteLength / (4 * 1024 ** 2)));
const t0 = performance.now();
// Peak resident memory of this process (all workers included) per phase, sampled every 50 ms.
let peak = 0;
const sampler = setInterval(() => {
  peak = Math.max(peak, process.memoryUsage.rss());
}, 50);
const peakMb = () => {
  const value = Math.round(Math.max(peak, process.memoryUsage.rss()) / 1024 ** 2);
  peak = 0;
  return value;
};
const since = (start: number) => Math.round(performance.now() - start) / 1000;

const splitStart = performance.now();
const split = splitStepGeometry(bytes, shardCount);
if (!split) throw new Error("The file did not split.");
const splitSeconds = since(splitStart);

const shardTimes: {
  shard: number;
  bytes: number;
  start: number;
  end: number;
}[] = [];
const models = await Effect.runPromise(
  Effect.forEach(
    split.shards.map((shard, index) => ({ shard, index })),
    ({ shard, index }) =>
      Effect.suspend(() => {
        const start = since(t0);
        return tessellateWholeLocalCad(shard, "step").pipe(
          Effect.tap(() =>
            Effect.sync(() =>
              shardTimes.push({
                shard: index,
                bytes: shard.byteLength,
                start,
                end: since(t0),
              }),
            ),
          ),
        );
      }),
    { concurrency: workers },
  ),
);
const tessellateSeconds = since(t0) - splitSeconds;
const tessellatePeakMb = peakMb();

const mergeStart = performance.now();
const merged: LocalCadModel | null = mergeShardModels(models);
if (!merged) throw new Error("The shards did not merge.");
const mergeSeconds = since(mergeStart);

const phases = { glb: 0, normalize: 0, measure: 0, hash: 0 };
const time = <A>(phase: keyof typeof phases, run: () => A) => {
  const start = performance.now();
  const value = run();
  phases[phase] += (performance.now() - start) / 1000;
  return value;
};
let assetBytes = 0;
for (const mesh of merged.meshes) {
  if (mesh.index.length < 3) continue;
  const glb = time("glb", () => localCadMeshGlb(mesh, mesh.name));
  const start = performance.now();
  const normalized = await Effect.runPromise(normalizeCadGeometry(glb));
  phases.normalize += (performance.now() - start) / 1000;
  time("measure", () => measureCadGeometry(normalized));
  time("hash", () =>
    NodeCrypto.createHash("sha256").update(Uint8Array.from(normalized)).digest("hex"),
  );
  assetBytes += normalized.byteLength;
}
clearInterval(sampler);
const partsPeakMb = peakMb();
console.log(
  JSON.stringify({
    tessellatePeakMb,
    partsPeakMb,
    file: values.file,
    shards: split.shards.length,
    workers,
    splitSeconds,
    tessellateSeconds,
    mergeSeconds,
    perPart: Object.fromEntries(
      Object.entries(phases).map(([key, value]) => [key, Math.round(value * 1000) / 1000]),
    ),
    assetBytes,
    shardTimes: shardTimes.toSorted((a, b) => a.shard - b.shard),
  }),
);
