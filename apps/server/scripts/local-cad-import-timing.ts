// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off
/**
 * Times a real local CAD import end to end: the same `LocalCadImport.acquire` a Sync runs, with the
 * real SolidWorks bridge, occt workers, and snapshot store, on a fresh data directory so nothing is
 * reused. Appends one line to `timings.jsonl` under --out per run, so runs before and after a change
 * can be compared:
 *
 *   node apps/server/scripts/local-cad-import-timing.ts --out .cadsense/import-timing \
 *     --folder "path/to/project folder" --file "Robot.SLDASM" [--file "Arm.step"] [--label after]
 *
 * --file is relative to --folder. Repeat it to run several imports at once in this one process, as
 * several Syncs would on one server, so they share its occt worker cap. The line records each
 * import's time and outcome, and the peak resident memory of the whole process, workers included.
 * A SolidWorks file needs SolidWorks on this machine or its Windows host.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { CadDiskSpace, CadSnapshotStore, make as makeStore } from "../src/cad/CadSnapshotStore.ts";
import { ServerConfig } from "../src/config.ts";
import * as LocalCadImport from "../src/localCad/LocalCadImport.ts";
import * as SolidWorksBridge from "../src/localCad/SolidWorksBridge.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    folder: { type: "string" },
    file: { type: "string", multiple: true },
    label: { type: "string" },
  },
});
if (!values.out || !values.folder || !values.file?.length)
  throw new Error(
    "Usage: --out <dir> --folder <project folder> --file <file in it>... [--label x]",
  );
const folder = NodePath.resolve(values.folder);
const files = values.file;

const layer = LocalCadImport.layer.pipe(
  Layer.provideMerge(SolidWorksBridge.layer),
  Layer.provideMerge(
    Layer.effect(CadSnapshotStore, makeStore).pipe(
      Layer.provide(
        Layer.succeed(CadDiskSpace, { availableBytes: () => Effect.succeed(10 ** 12) }),
      ),
    ),
  ),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-import-timing-" })),
  Layer.provideMerge(NodeServices.layer),
);

const seconds = (since: number) => Math.round((performance.now() - since) / 100) / 10;

const started = performance.now();
const imports = await Effect.runPromise(
  Effect.gen(function* () {
    const service = yield* LocalCadImport.LocalCadImport;
    return yield* Effect.forEach(
      files,
      (filePath, index) =>
        Effect.gen(function* () {
          const start = performance.now();
          const exit = yield* Effect.exit(
            service.acquire({
              projectId: ProjectId.make(`import-timing-${index}`),
              workspaceRoot: folder,
              filePath,
              configuration: "default",
            }),
          );
          if (Exit.isFailure(exit))
            return { file: filePath, seconds: seconds(start), failed: String(exit.cause) };
          const manifest = exit.value;
          return {
            file: filePath,
            seconds: seconds(start),
            nodes: manifest.nodes.length,
            parts: manifest.parts.length,
            assets: manifest.assets.length,
            assetBytes: manifest.assets.reduce((total, asset) => total + asset.byteLength, 0),
            // Same digest, same part geometry: compares the output of runs before and after a
            // change.
            assetDigest: NodeCrypto.createHash("sha256")
              .update(
                manifest.assets.map((asset) => `${asset.geometryKey}:${asset.sha256}`).join("\n"),
              )
              .digest("hex")
              .slice(0, 16),
          };
        }),
      { concurrency: "unbounded" },
    );
  }).pipe(Effect.provide(layer)),
);
const run = {
  label: values.label ?? null,
  at: new Date().toISOString(),
  seconds: seconds(started),
  // maxRSS is in KiB and covers every thread, so every occt worker.
  peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  imports,
};
NodeFS.mkdirSync(values.out, { recursive: true });
NodeFS.appendFileSync(NodePath.join(values.out, "timings.jsonl"), `${JSON.stringify(run)}\n`);
console.log(JSON.stringify(run));
