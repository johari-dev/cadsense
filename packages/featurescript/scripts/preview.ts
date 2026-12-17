// @effect-diagnostics globalConsole:off - a CLI that prints its report.
// @effect-diagnostics nodeBuiltinImport:off - reads scripts and writes artifacts directly.
/**
 * Previews a FeatureScript feature locally, without Onshape:
 *
 *   node packages/featurescript/scripts/preview.ts (path/to/feature.fs | --native fillet) \
 *     [--feature boltCircle] [--param 'count=8' --param 'face=qContainsPoint(...)'] \
 *     [--before path/to/setup.fs:plate] [--base base.step] [--checks checks.json] [--out dir]
 *
 * `--native` runs one of Onshape's own features by its std name instead of a file's feature.
 * Runs `--before` features first (in order), then the feature, as Feature1, Feature2, ... on top of
 * `--base` (a STEP file whose bodies are created by `makeId("Base")`). Parameters are FeatureScript
 * expressions; unset inputs take their defaults. Prints a summary and writes iso/top/front/right PNGs
 * (faces the feature created in amber), result.glb and report.json to `--out`
 * (default `.cadsense/fs-preview/<file name>`). `--checks` is a JSON array of
 * `{ label, measure, atLeast?, atMost? }` read before and after the feature (see `PreviewCheck`);
 * their readings print, with whether each passed after and before the feature, and go into
 * report.json, and result.glb gets the node showing what the feature changed. Exits 1 if any
 * feature or check fails.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  describePreview,
  runPreview,
  writePreview,
  type PreviewCheck,
  type PreviewStep,
} from "../src/preview/Preview.ts";
import { ModuleLoadError } from "../src/runtime/Modules.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { formatDiagnostic, locate } from "../src/syntax/Diagnostic.ts";

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    feature: { type: "string" },
    native: { type: "string" },
    param: { type: "string", multiple: true, default: [] },
    before: { type: "string", multiple: true, default: [] },
    base: { type: "string" },
    checks: { type: "string" },
    out: { type: "string" },
  },
});
const file = positionals[0];
if (!file && !values.native) {
  console.error(
    "Usage: preview.ts (<feature.fs> [--feature name] | --native name) [--param id=expression]... [--before file.fs:feature]... [--base model.step] [--checks checks.json] [--out dir]",
  );
  process.exit(2);
}

const step = (
  path: string,
  feature?: string,
  parameters?: Record<string, string>,
): PreviewStep => ({
  path,
  source: NodeFS.readFileSync(path, "utf8"),
  ...(feature ? { feature } : {}),
  ...(parameters ? { parameters } : {}),
});
const parameters = Object.fromEntries(
  values.param.map((pair) => {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`--param needs id=expression, got ${pair}`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  }),
);
const steps = [
  ...values.before.map((spec) => {
    const [path, feature] = spec.split(":");
    return step(path!, feature);
  }),
  values.native ? { native: values.native, parameters } : step(file!, values.feature, parameters),
];
const name = values.native ?? NodePath.basename(file!, ".fs");
/** A `--checks` entry as the file wrote it: `label` and `measure`, and optional string bounds. */
const isCheck = (value: unknown): value is PreviewCheck => {
  if (typeof value !== "object" || value === null) return false;
  const fields = new Map(Object.entries(value));
  const text = (key: string, optional = false) =>
    fields.has(key) ? typeof fields.get(key) === "string" : optional;
  return text("label") && text("measure") && text("atLeast", true) && text("atMost", true);
};
const readChecks = (file: string): readonly PreviewCheck[] => {
  const parsed: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  if (!Array.isArray(parsed) || !parsed.every(isCheck))
    throw new Error(`${file} must be an array of {label, measure, atLeast?, atMost?} strings.`);
  return parsed;
};
const checks = values.checks ? readChecks(values.checks) : [];
const out = values.out ?? NodePath.join(".cadsense", "fs-preview", name);

const runtime = await FeatureScriptRuntime.withGeometry();
try {
  const result = runPreview(
    runtime,
    steps,
    values.base ? NodeFS.readFileSync(values.base) : undefined,
    // With checks, result.glb carries what the feature changed, as the app draws a checked fix.
    { checks, change: checks.length > 0, inputs: true },
  );
  console.log(describePreview(runtime, result));
  for (const check of result.checks)
    console.log(
      `check ${check.passed ? "PASS" : "FAIL"} (before: ${check.passedBefore ? "PASS" : "FAIL"}) ${check.label}: ${check.before ?? "-"} -> ${check.after ?? "-"}${check.failure ? ` (${check.failure})` : ""}`,
    );
  for (const path of writePreview(result, out, { file: file ?? values.native, parameters }))
    console.log(`wrote ${path}`);
  const ok =
    result.features.every(({ run }) => run?.status === "OK") &&
    result.checks.every((check) => check.passed);
  process.exit(ok ? 0 : 1);
} catch (error) {
  if (error instanceof ModuleLoadError) {
    for (const diagnostic of error.diagnostics)
      console.error(
        error.file ? formatDiagnostic(locate(error.file, diagnostic)) : diagnostic.message,
      );
    process.exit(1);
  }
  // A script that loads but can't be read: a missing type in its precondition, a bad parameter.
  if (error instanceof Error) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
