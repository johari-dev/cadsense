import type { FeatureScriptRuntime } from "../Runtime.ts";
import { compileCheck, NATIVE_SCOPE, readCheck, type PreviewCheck } from "./Preview.ts";

/**
 * Where a fix's checks evaluate, as its last step: std's geometry for one of Onshape's own features,
 * or the step's script module for a custom one. A stored fix step (`kind` and, for a script, its
 * `path` and `source` as checked) is one.
 */
export type MeasureScope =
  | { readonly kind: "native" }
  | { readonly kind: "custom"; readonly path: string; readonly source: string };

/** A check read once on a model: as a person would type it, null where the measure had no value. */
export interface MeasuredCheck {
  readonly label: string;
  readonly reading: string | null;
  readonly passed: boolean;
}

/**
 * Reads `checks` once each on `base` (a STEP file) with no feature run, as a preview reads them
 * before its last feature: compiled in `scope`, each read in isolation with a check's step budget.
 * Tells whether a fix the student applied by hand landed in a newer revision of the model. A check
 * that doesn't parse throws, naming it; one that throws while reading reads as null.
 */
export function measureChecks(
  runtime: FeatureScriptRuntime,
  base: Uint8Array,
  checks: readonly PreviewCheck[],
  scope: MeasureScope,
): MeasuredCheck[] {
  runtime.loader.unloadUserModules();
  // The script as it was checked, which its own imports of the file read too.
  const { path, source } = scope.kind === "native" ? NATIVE_SCOPE : scope;
  if (scope.kind === "custom") runtime.loader.useSources(new Map([[path, source]]));
  const module = runtime.load(path, source);
  const compiled = checks.map((check) => compileCheck(runtime, module, check));
  let readings: ReturnType<typeof readCheck>[] = [];
  runtime.runFeatures([], {
    base,
    inspect: (context, _stage, isolated) => {
      readings = compiled.map((check) => isolated(() => readCheck(runtime, check, context)));
    },
  });
  return checks.map(({ label }, i) => ({
    label,
    reading: readings[i]?.value ?? null,
    passed: readings[i]?.passed ?? false,
  }));
}
