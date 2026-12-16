// @effect-diagnostics nodeBuiltinImport:off globalConsole:off preferSchemaOverJson:off
// Prints the compression and travel findings cad_checks reports for a stored snapshot, with the
// intent an agent would pass. Either a directory holding manifest.json and assets/, or a CAD data
// directory (userdata/cad) plus a snapshot ID. Intent is a JSON file holding cad_checks'
// {compression?, travel?} fields:
//   node apps/server/scripts/cad-assembly-checks-probe.ts <dir> [snapshot-id] --intent <file.json>
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { CadChecksInput } from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  loadCadSolidKernel,
  partOccurrences,
  readCadGeometryBounds,
  readCadTriangleMesh,
  runCadChecks,
} from "../src/cad/CadChecks.ts";

const args = process.argv.slice(2);
const flag = args.indexOf("--intent");
const intentFile = flag >= 0 ? args[flag + 1] : undefined;
const [dir, snapshotId] = flag < 0 ? args : args.filter((_, i) => i !== flag && i !== flag + 1);
const manifestFile = NodeFS.existsSync(NodePath.join(dir!, "manifest.json"))
  ? NodePath.join(dir!, "manifest.json")
  : NodePath.join(dir!, "manifests", `${snapshotId}.json`);
const manifest = JSON.parse(NodeFS.readFileSync(manifestFile, "utf8"));
// Decoded like a tool call, so the probe rejects intent the tool would reject.
const { compression, travel } = Schema.decodeUnknownSync(CadChecksInput)({
  expectedRevision: 0,
  ...(intentFile ? JSON.parse(NodeFS.readFileSync(intentFile, "utf8")) : {}),
});
const assets = new Map<string, string>(
  manifest.assets.map((a: { geometryKey: string; relativePath: string }) => [
    a.geometryKey,
    a.relativePath,
  ]),
);
const keys = new Set(partOccurrences(manifest).map((o) => o.geometryKey));
const glbs = new Map(
  [...keys].flatMap((key) => {
    const file = assets.get(key);
    return file ? [[key, NodeFS.readFileSync(NodePath.join(dir!, "assets", file))] as const] : [];
  }),
);
const meshes = new Map([...glbs].map(([key, glb]) => [key, readCadTriangleMesh(glb)]));
const bounds = new Map([...glbs].map(([key, glb]) => [key, readCadGeometryBounds(glb)]));
const kernel = await Effect.runPromise(loadCadSolidKernel);
const started = performance.now();
const result = runCadChecks(
  manifest,
  bounds,
  new Set(travel ? (["compression", "travel"] as const) : (["compression"] as const)),
  undefined,
  { meshes, kernel },
  { ...(compression ? { compression } : {}), ...(travel ? { travel } : {}) },
);
console.log(
  `${result.summary.partOccurrences} parts, ${result.summary.gamePieces} game pieces, ${Math.round(performance.now() - started)} ms`,
);
for (const finding of result.findings) {
  if (finding.check === "compression")
    console.log(
      `\n[compression${finding.withinIntent === false ? " OUTSIDE INTENT" : ""}] ${finding.reading}`,
    );
  if (finding.check === "travel")
    console.log(
      `\n[travel ${finding.kind}${finding.problem ? " PROBLEM" : ""}] ${finding.summary}`,
    );
}
