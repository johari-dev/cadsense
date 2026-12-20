// @effect-diagnostics nodeBuiltinImport:off - writes preview artifacts to disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import { changeOverlay, type ChangeOverlay, type PickedInput } from "../geometry/Change.ts";
import { toGlb } from "../geometry/Glb.ts";
import {
  emptyGeometry,
  entitiesByBody,
  ordered,
  startsWith,
  type Entity,
  type GeometryState,
} from "../geometry/Model.ts";
import type { Oc, Shape } from "../geometry/occt.ts";
import { errorOverlay, isDrawnBody, tessellate, type BodyMesh } from "../geometry/Tessellate.ts";
import {
  thrownMessage,
  type FeatureRun,
  type FeatureScriptRuntime,
  type PickedConnector,
} from "../Runtime.ts";
import { FsFault, FsThrow, type FsFrame } from "../runtime/Errors.ts";
import { STD_PREFIX, type ModuleInstance } from "../runtime/Modules.ts";
import { formatValue, FsMap, FsTagged, untag, type FsValue } from "../runtime/Value.ts";
import {
  defaultDefinition,
  enumMemberLabel,
  featureSpecs,
  type FeatureSpec,
} from "../spec/FeatureSpec.ts";
import { positionAt } from "../syntax/Source.ts";
import {
  changedParameters,
  DIALOG_MODULE,
  dialogStep,
  editingState,
  evaluateInputs,
  plainValue,
  standingEdits,
  valueExpression,
  variableReferences,
  type DialogEditing,
  type EditingState,
  type ManipulatorChange,
  type PlainValue,
} from "./Dialog.ts";
import { dialogInputs } from "./Inputs.ts";
import { renderPng, type View } from "./Render.ts";

/** One feature to run: a script or one of Onshape's own features. */
export type PreviewStep = ScriptPreviewStep | NativePreviewStep;

/** A feature from a script: the module's source, which feature in it, and its inputs. */
export interface ScriptPreviewStep {
  readonly path: string;
  readonly source: string;
  /** The `defineFeature` constant; defaults to the module's first feature. */
  readonly feature?: string;
  /** Input id to a FeatureScript expression, e.g. `{ "count" : "8" }`. Unset inputs take their defaults. */
  readonly parameters?: Readonly<Record<string, string>>;
  /**
   * When `feature` isn't in the module (the file panel's saved choice, after the feature was
   * renamed or moved), run the first feature with its defaults instead of failing.
   */
  readonly fallbackToFirst?: boolean;
}

/**
 * One of Onshape's own features by its std name (`fillet`, `chamfer`, `moveFace`, ...), the feature
 * a person adds from Onshape's toolbar. Its inputs, and checks after it, are expressions with std's
 * geometry in scope (`qContainsPoint`, `vector`, `millimeter`), as in a Part Studio script.
 */
export interface NativePreviewStep {
  readonly native: string;
  /** Input id to a FeatureScript expression. Unset inputs take Onshape's defaults. */
  readonly parameters?: Readonly<Record<string, string>>;
}

/** Where std defines the native feature `name`: Onshape names each feature's file after it. */
export const nativeFeaturePath = (name: string) => `${STD_PREFIX}${name}.fs`;

/**
 * The scope native steps' inputs and checks evaluate in: std's own feature files don't import all of
 * its geometry. Not a workspace file (`<` and `>` aren't valid in one on Windows).
 */
export const NATIVE_SCOPE = {
  path: "<cadsense native features>.fs",
  source: `FeatureScript 3083;\nimport(path : "onshape/std/geometry.fs", version : "3083.0");\n`,
};

/**
 * A requirement the previewed feature must meet, read from the model before and after it.
 * `measure` is a FeatureScript expression in the previewed file's scope with `context` bound, such
 * as `evDistance(context, {...}).distance`. With `atLeast` or `atMost` (expressions in the same
 * units) it passes when the reading is inside them; without either, the reading must be `true`.
 */
export interface PreviewCheck {
  readonly label: string;
  readonly measure: string;
  readonly atLeast?: string;
  readonly atMost?: string;
}

/**
 * A check's readings as a person would type them (`17 mm`), null where the measure had no value
 * (it threw, or the feature didn't run). `passed` judges the reading after the feature and
 * `passedBefore` the one before it by the same test (false with no reading), so the two say whether
 * the feature is what made the check pass. `failure` says why a check didn't pass, other than its
 * reading being out of bounds. Readings and failures are at most {@link CHECK_TEXT_LIMIT} characters.
 */
export interface CheckResult {
  readonly label: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly passed: boolean;
  readonly passedBefore: boolean;
  readonly failure: string | null;
}

/** The longest reading or failure a check reports; longer text is cut and ends in `…`. */
export const CHECK_TEXT_LIMIT = 200;

/**
 * Interpreter steps one evaluation of a check's measure or bound may take, a hundredth of a
 * feature's: a measure reads the model, and a preview has many checks to read twice each.
 */
const CHECK_MAX_STEPS = 2e6;

export interface SolidSummary {
  readonly id: string;
  readonly createdBy: string;
  /** The name a feature gave it with `setProperty`. */
  readonly name: string | null;
  readonly volumeMm3: number;
  /** Its axis-aligned bounding box, up to the tessellation's deflection (0.05 mm) too large. */
  readonly boundsMm: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly faces: number;
  readonly edges: number;
  readonly vertices: number;
}

export interface PreviewResult {
  readonly features: readonly {
    readonly path: string;
    readonly module: ModuleInstance;
    readonly spec: FeatureSpec;
    /**
     * The definition it ran with: defaults, then the step's parameters (evaluated just before it
     * when they read variables), then what the editing logic changed.
     */
    readonly definition: FsMap;
    /** The inputs it was given, as expressions. */
    readonly parameters: Readonly<Record<string, string>>;
    /** What a person sets in Onshape's dialog to add it there by hand; see `stepInputs`. */
    readonly inputs: readonly StepInput[];
    /**
     * The inputs whose expression the dialog shows as typed (`#width`; see `dialogInputs`): its
     * parameters, less any the editing logic replaced with a value.
     */
    readonly shown: Readonly<Record<string, string>>;
    readonly run: FeatureRun | null;
    /** Its INFO or WARNING message; see {@link featureNotice}. */
    readonly notice: ReturnType<typeof featureNotice>;
  }[];
  readonly solids: readonly SolidSummary[];
  /**
   * The model after the last feature: its faces in the highlight material, and the entities it
   * marked as errors in the error material (in place, or in one extra mesh when they're gone).
   */
  readonly meshes: readonly BodyMesh[];
  /**
   * How many entities the last feature marked as errors (`setErrorEntities`) the meshes draw in
   * red; one with nothing to draw isn't counted.
   */
  readonly errorEntities: number;
  /**
   * When the run was asked to act as the dialog and the feature has an editing logic function:
   * the state to send with the next run.
   */
  readonly editing: EditingState | null;
  /** Manipulators the last feature added, for drawing them and sending one back dragged. */
  readonly manipulators: readonly PreviewManipulator[];
  /**
   * After a manipulator change: the last step's inputs as the change function set them, which the
   * caller keeps as the person's. Null otherwise, and when the change function failed.
   */
  readonly parameters: Readonly<Record<string, string>> | null;
  /** The model before the last feature, when asked for. */
  readonly meshesBefore: readonly BodyMesh[] | null;
  /** What the last feature did to the model; null without a kernel or when it didn't run. */
  readonly changes: PreviewChanges | null;
  /**
   * What the last feature changed, for a viewer to draw over `meshes`, when asked for: edges that
   * are gone, edges it made, material it added. With `inputs` too, its `picks` draw what to select
   * for each lettered input (see {@link StepInput.pick}). Null when it failed or changed nothing to
   * draw.
   */
  readonly change: ChangeOverlay | null;
  /** The `checks` it was given, in order, read before and after the last feature. */
  readonly checks: readonly CheckResult[];
  readonly elapsedMs: number;
}

export interface PreviewChanges {
  /** Total solid volume after the last feature minus before it. */
  readonly volumeMm3: number;
  /** Faces the last feature created, such as hole walls. */
  readonly createdFaces: number;
}

/** One manipulator a feature added with `addManipulators`. */
export interface PreviewManipulator {
  readonly key: string;
  /** Its `ManipulatorType` member: `LINEAR_1D`, `LINEAR_3D`, `ANGULAR`, `FLIP`, ... */
  readonly type: string;
  /** The `Manipulator` as an expression, to send back with a change; null if it has none. */
  readonly expression: string | null;
  /** Its fields (`base`, `direction`, `offset`, `angle`, `flipped`, ...) in meters and radians. */
  readonly fields: Readonly<Record<string, PlainValue>>;
}

/** A line in a user's script. */
export interface SourceLocation {
  readonly path: string;
  readonly line: number;
  readonly column: number;
}

export interface PreviewOptions {
  /** Also mesh the model before the last feature. */
  readonly before?: boolean;
  /** Points picked in the panel, made into mate connectors before the features run. */
  readonly connectors?: readonly PickedConnector[];
  /**
   * Run the last step as Onshape's feature dialog does, given the state the previous run returned
   * (null when the dialog opens): its "Editing Logic Function" runs when an input changed, and the
   * feature runs with (and the dialog shows) the definition it returns. See `dialogStep`.
   */
  readonly editing?: DialogEditing;
  /**
   * A manipulator of the last feature was dragged: run its "Manipulator Change Function" on the
   * context before the feature, then run the feature (and editing logic) with the inputs it set.
   */
  readonly manipulatorChange?: ManipulatorChange;
  /**
   * Roll back, as Onshape's rollback bar does: run only the first `rollback` steps and mesh the
   * model they leave, with nothing highlighted and no step run as the dialog. Every step's source
   * still counts, so the panel's unsaved text wins for an earlier step of the same file.
   */
  readonly rollback?: number;
  /** Also work out what the last feature changed; see {@link PreviewResult.change}. */
  readonly change?: boolean;
  /**
   * Also describe each step's dialog fields in Onshape's words (`features[].inputs`), which costs a
   * few query evaluations per selection input; without it every step's `inputs` is empty.
   */
  readonly inputs?: boolean;
  /** Requirements read before and after the last feature. A rollback reads none. */
  readonly checks?: readonly PreviewCheck[];
}

/**
 * Runs `steps` in order in one context (on top of `base`, a STEP file, if given) and summarizes the
 * result. Faces created by the last feature are highlighted in the meshes. Each preview loads its
 * sources fresh, so a warm runtime can preview a script again after it is edited.
 */
export function runPreview(
  runtime: FeatureScriptRuntime,
  steps: readonly PreviewStep[],
  base?: Uint8Array,
  options: PreviewOptions = {},
): PreviewResult {
  const { manipulatorChange, ...rest } = options;
  if (!manipulatorChange)
    return summarize(runtime, runSteps(runtime, steps, base, options), options);
  // The change function runs in a run of its own, which is thrown away; then the feature runs
  // with the inputs it set, as for any input change, editing logic included.
  const change = runSteps(runtime, steps, base, options);
  const target = change.prepared.at(-1);
  const given = untag(change.dialogs.at(-1)?.given.value);
  const changed = untag(change.dialogs.at(-1)?.resolved.value);
  if (!target || !(given instanceof FsMap) || !(changed instanceof FsMap))
    return {
      ...summarize(runtime, change, options),
      // The change failed, at its line; the dialog's state stays as it was.
      editing: options.editing?.previous ?? null,
    };
  const parameters = changedParameters(runtime, target, given, changed);
  const moved = steps.map((step, i) => (i === steps.length - 1 ? { ...step, parameters } : step));
  return { ...runPreview(runtime, moved, base, rest), parameters };
}

/** Prepares `steps` (each as Onshape's dialog would run it) and runs them; see `runPreview`. */
function runSteps(
  runtime: FeatureScriptRuntime,
  steps: readonly PreviewStep[],
  base: Uint8Array | undefined,
  options: PreviewOptions,
) {
  runtime.loader.unloadUserModules();
  // A step's source is that file's text for the whole run, imports included, and a later step's
  // wins: the panel's unsaved text for its file over the copy an earlier step read from disk.
  const sources = new Map(
    steps.flatMap((step) => ("native" in step ? [] : [[step.path, step.source] as const])),
  );
  runtime.loader.useSources(sources);
  const running = options.rollback === undefined ? steps : steps.slice(0, options.rollback);
  const prepared = running.map((step) => {
    if ("native" in step) return prepareNative(runtime, step);
    const module = runtime.load(step.path, sources.get(step.path));
    const specs = featureSpecs(runtime.interpreter, module);
    const named = step.feature
      ? specs.find((candidate) => candidate.name === step.feature)
      : specs[0];
    // The inputs were set for the missing feature, so the fallback runs with its own defaults.
    const fallback = !named && step.fallbackToFirst === true && specs.length > 0;
    const spec = fallback ? specs[0] : named;
    if (!spec)
      throw new Error(
        step.feature
          ? `${step.path} has no feature named ${step.feature}.`
          : `${step.path} defines no feature.`,
      );
    const parameters = fallback ? {} : (step.parameters ?? {});
    const { values, lazy } = evaluateInputs(runtime, module, parameters);
    return {
      path: step.path,
      module,
      scope: module,
      spec,
      parameters,
      lazy,
      values,
      definition: defaultDefinition(spec, values),
    };
  });
  // Each step as Onshape's dialog would run it, where that differs from calling the feature: its
  // inputs read variables, or it's the previewed feature and the dialog is open on it.
  const dialogs = prepared.map((step, i) =>
    dialogStep(
      runtime,
      step,
      i === prepared.length - 1 && options.rollback === undefined
        ? {
            ...(options.editing ? { editing: options.editing } : {}),
            ...(options.manipulatorChange ? { manipulatorChange: options.manipulatorChange } : {}),
          }
        : {},
    ),
  );
  // Compiled before anything runs, so a check that doesn't parse stops the preview by name.
  const checkModule = prepared.at(-1)?.scope;
  const checks =
    options.rollback === undefined && checkModule
      ? (options.checks ?? []).map((check) => compileCheck(runtime, checkModule, check))
      : [];
  const readings: { before: CheckReading[]; after: CheckReading[] } = { before: [], after: [] };
  const picked = options.inputs ? pickCounter(runtime, prepared) : null;
  const started = NodePerfHooks.performance.now();
  const run = runtime.runFeatures(
    prepared.map(
      ({ module, spec, definition }, i) => dialogs[i] ?? { module, feature: spec.name, definition },
    ),
    {
      ...(base ? { base } : {}),
      ...(options.connectors ? { connectors: options.connectors } : {}),
      ...(picked ? { beforeStep: picked.read } : {}),
      ...(checks.length
        ? {
            inspect: (context, stage, isolated) => {
              readings[stage] = checks.map((check) =>
                isolated(() => readCheck(runtime, check, context)),
              );
            },
          }
        : {}),
    },
  );
  const elapsedMs = NodePerfHooks.performance.now() - started;
  return { prepared, dialogs, run, elapsedMs, readings, picked };
}

/**
 * Prepares one of Onshape's own features. Only a feature std defines in its own file runs, so a
 * name can't reach another file or a std function that isn't a feature.
 */
function prepareNative(runtime: FeatureScriptRuntime, step: NativePreviewStep) {
  const path = nativeFeaturePath(step.native);
  const unknown = () => new Error(`${step.native} is not one of Onshape's features.`);
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(step.native)) throw unknown();
  let module: ModuleInstance;
  try {
    module = runtime.load(path);
  } catch (error) {
    throw new Error(`${step.native} is not one of Onshape's features.`, { cause: error });
  }
  const spec = featureSpecs(runtime.interpreter, module).find(
    (candidate) => candidate.name === step.native,
  );
  if (!spec) throw unknown();
  const scope = runtime.load(NATIVE_SCOPE.path, NATIVE_SCOPE.source);
  const parameters = step.parameters ?? {};
  const { values, lazy } = evaluateInputs(runtime, scope, parameters);
  return {
    path,
    module,
    scope,
    spec,
    parameters,
    lazy,
    values,
    definition: defaultDefinition(spec, values),
  };
}

/**
 * A dialog field a person sets to add a step in Onshape, in the dialog's own words: the field's
 * label and its value as the dialog shows it (`Radius`, `4 mm`; `Hollow`, `on`).
 */
export interface StepInput {
  readonly label: string;
  readonly value: string;
  /**
   * On the last step, a selection that picked at least one face or edge of the model before it:
   * its letter (`a`, `b`, ... in the dialog's order), which `PreviewResult.change.picks` draws on
   * those faces and edges. Null for other inputs and steps.
   */
  readonly pick: string | null;
}

const PICKED = [
  ["EDGE", "edge", "edges"],
  ["FACE", "face", "faces"],
  ["VERTEX", "vertex", "vertices"],
  ["BODY", "body", "bodies"],
] as const;

/**
 * What a pick means in a direction input (`QueryFilterCompound.ALLOWS_DIRECTION`, read by std's
 * `extractDirection`): a plane gives its normal, a line its direction, the round ones their axis.
 */
const DIRECTIONS = [
  ["PLANE", "normal to", "face", "faces"],
  ["LINE", "along", "edge", "edges"],
  ["CYLINDER", "axis of", "cylinder", "cylinders"],
  ["CIRCLE", "axis of", "circle", "circles"],
  ["ARC", "axis of", "arc", "arcs"],
] as const;

/**
 * Counts what each step's query inputs resolve to, for {@link stepInputs}: `read` is
 * `runFeatures`' `beforeStep`, and fills `picks[index]` with input id to `4 edges` or
 * `1 edge, 2 faces`. A direction input reads as what the pick means, `normal to 1 face` or
 * `along 1 edge`. A query that reads a variable, or that doesn't evaluate, has no entry. For the
 * last step it also fills `entities` with input id to the ids of the faces and edges it picked (an
 * empty list when it picked none), so the preview can draw them.
 */
function pickCounter(
  runtime: FeatureScriptRuntime,
  prepared: readonly {
    readonly spec: FeatureSpec;
    readonly definition: FsMap;
    readonly lazy: FsMap;
  }[],
) {
  const picks = prepared.map(() => new Map<string, string>());
  const entities = new Map<string, readonly string[]>();
  // A lambda of (context, query), compiled when first called.
  const lambda = (body: string) => {
    let compiled: FsValue;
    return (context: FsValue, query: FsValue) => {
      compiled ??= runtime.evaluate(
        runtime.load(NATIVE_SCOPE.path, NATIVE_SCOPE.source),
        `function(context, query) { return ${body}; }`,
      );
      return untag(runtime.interpreter.callFunction(compiled, [context, query]));
    };
  };
  // A lambda of (context, query) returning how many entities each of `filters` keeps.
  const tally = (filters: readonly string[]) => {
    const count = lambda(
      `[${filters.map((filter) => `size(evaluateQuery(context, ${filter}))`).join(", ")}]`,
    );
    return (context: FsValue, query: FsValue): readonly FsValue[] => {
      const counts = count(context, query);
      return Array.isArray(counts) ? counts.map(untag) : [];
    };
  };
  const facesAndEdges = lambda(
    "evaluateQuery(context, qUnion([qEntityFilter(query, EntityType.FACE), qEntityFilter(query, EntityType.EDGE)]))",
  );
  // The transient ids of the faces and edges a query picks.
  const pickedIds = (context: FsValue, query: FsValue): readonly string[] => {
    const found = facesAndEdges(context, query);
    return (Array.isArray(found) ? found : []).flatMap((transient) => {
      const fields = untag(transient);
      const id = fields instanceof FsMap ? untag(fields.getField("transientId")) : undefined;
      return typeof id === "string" ? [id] : [];
    });
  };
  const byEntity = tally(PICKED.map(([type]) => `qEntityFilter(query, EntityType.${type})`));
  const byGeometry = tally(DIRECTIONS.map(([type]) => `qGeometry(query, GeometryType.${type})`));
  const some = (count: FsValue, one: string, many: string) =>
    typeof count === "number" && count > 0 ? [`${count} ${count === 1 ? one : many}`] : [];
  const read = (context: FsValue, index: number) => {
    const step = prepared[index];
    if (!step) return;
    for (const input of step.spec.inputs) {
      const query = step.definition.get(input.id);
      if (
        input.kind !== "query" ||
        step.lazy.get(input.id) !== undefined ||
        !(query instanceof FsTagged) ||
        query.tag.name !== "Query"
      )
        continue;
      try {
        const directions = input.filter?.includes("ALLOWS_DIRECTION")
          ? byGeometry(context, query).flatMap((count, i) => {
              const [, means, one, many] = DIRECTIONS[i] ?? DIRECTIONS[0];
              return some(count, one, many).map((picked) => `${means} ${picked}`);
            })
          : [];
        // A direction pick of another kind (a mate connector) falls back to the plain count.
        const found = directions.length
          ? directions
          : byEntity(context, query).flatMap((count, i) => {
              const [, one, many] = PICKED[i] ?? PICKED[0];
              return some(count, one, many);
            });
        picks[index]?.set(input.id, found.length ? found.join(", ") : "nothing");
        if (index === prepared.length - 1) entities.set(input.id, pickedIds(context, query));
      } catch (error) {
        // The feature reports a query it can't use; the card then has no count for it.
        if (!(error instanceof FsThrow || error instanceof FsFault)) throw error;
      }
    }
  };
  return { picks, entities, read };
}

/** An input's "UIHint" annotation: one hint or a list, as enum values or their names. */
const uiHints = (annotation: FsMap): readonly FsValue[] => {
  const hints = untag(annotation.getField("UIHint"));
  return (Array.isArray(hints) ? hints : [hints]).map(untag);
};

/**
 * What a person sets in Onshape's dialog to add `step` there by hand, in the dialog's order and
 * words, given the `definition` it ran with and its `picks` (see {@link pickCounter}). Of the inputs
 * the dialog shows for that definition, it lists:
 * - every input the step set, except a checkbox or arrow set to off that starts off;
 * - inputs Onshape opens at the person's last choice (`UIHint.REMEMBER_PREVIOUS_VALUE`: fillet's
 *   "Measurement" and "Control", chamfer's "Chamfer type"), since another choice makes other
 *   geometry;
 * - lengths and angles left at their default, since Onshape's default depends on the document's
 *   units and the run used the millimeter and degree ones;
 * - "Tangent propagation" (fillet, chamfer), which starts on: it is why picking `1 edge`
 *   highlights the whole tangent chain.
 *
 * Lengths read `4 mm`, angles `30°`, checkboxes `on` or `off`, enums by their member's "Name",
 * selections as what they resolved to (`4 edges`), and an input that reads a variable as typed
 * (`#width`). `UIHint.OPPOSITE_DIRECTION` and `OPPOSITE_DIRECTION_CIRCULAR` draw an arrow
 * button, not a checkbox, so it reads `flipped (click the arrow)`, or `not flipped (click the
 * arrow)` for one that starts flipped. Labels are std's even where the dialog shows none beside a
 * dropdown (move face's "Move face type"): the value names the choice to pick.
 *
 * A listed selection with faces or edges in `entities` (the last step's; see `pickCounter`) gets
 * the next letter, and `picked` lists those with their faces and edges, to draw.
 */
function stepInputs(
  runtime: FeatureScriptRuntime,
  step: {
    readonly module: ModuleInstance;
    readonly spec: FeatureSpec;
    readonly parameters: Readonly<Record<string, string>>;
  },
  definition: FsMap,
  picks: ReadonlyMap<string, string> | undefined,
  entities: ReadonlyMap<string, readonly string[]>,
): { readonly inputs: StepInput[]; readonly picked: PickedInput[] } {
  const rows = dialogInputs(runtime, step.module, step.spec, definition);
  const picked: PickedInput[] = [];
  const inputs = step.spec.inputs.flatMap((input, i): StepInput[] => {
    const hints = uiHints(input.annotation);
    if (rows[i]?.visible !== true || hints.includes("ALWAYS_HIDDEN")) return [];
    const value = definition.getField(input.id) ?? input.defaultValue;
    const inner = untag(value);
    const source = step.parameters[input.id];
    const starts = untag(input.defaultValue);
    const set =
      source !== undefined && !(input.kind === "boolean" && inner === false && starts !== true);
    const quantity = input.kind === "length" || input.kind === "angle";
    if (
      !set &&
      !quantity &&
      !hints.includes("REMEMBER_PREVIOUS_VALUE") &&
      input.id !== "tangentPropagation"
    )
      return [];
    const arrow =
      hints.includes("OPPOSITE_DIRECTION") || hints.includes("OPPOSITE_DIRECTION_CIRCULAR");
    const shown = () => {
      if (source !== undefined && variableReferences(source) !== null) return source.trim();
      if (input.kind === "query") return picks?.get(input.id) ?? formatInput(value);
      if (input.kind === "boolean" && arrow)
        return `${inner === true ? "flipped" : "not flipped"} (click the arrow)`;
      if (input.kind === "boolean") return inner === true ? "on" : "off";
      if (input.kind === "angle") return formatInput(value).replace(/ deg$/, "°");
      if (input.kind === "array" && Array.isArray(inner))
        return `${inner.length} ${inner.length === 1 ? "item" : "items"}`;
      if (value instanceof FsTagged && value.tag.kind === "enum" && typeof inner === "string")
        return enumMemberLabel(runtime.interpreter, runtime.loader.loaded, value.tag, inner);
      return formatInput(value);
    };
    const ids = input.kind === "query" ? (entities.get(input.id) ?? []) : [];
    const pick = ids.length > 0 ? String.fromCharCode(97 + picked.length) : null;
    if (pick !== null) picked.push({ letter: pick, label: input.label, entities: ids });
    return [{ label: input.label, value: shown(), pick }];
  });
  return { inputs, picked };
}

/**
 * A check's measure and bounds, each its own lambda of `context`, so a bound's text is one value
 * and can't change the comparison or the measure. `holds` is the bound's test, a lambda of the
 * reading and the bound's value.
 */
interface CompiledCheck {
  readonly check: PreviewCheck;
  readonly measure: FsValue;
  readonly bounds: readonly {
    readonly name: "atLeast" | "atMost";
    readonly value: FsValue;
    readonly holds: FsValue;
  }[];
}
interface CheckReading {
  readonly value: string | null;
  readonly passed: boolean;
  readonly failure: string | null;
}

const BOUND_TESTS = { atLeast: ">=", atMost: "<=" } as const;

/**
 * Compiles `check` in `module`'s scope (the previewed feature's), so a check that doesn't parse
 * stops the preview before anything runs, naming the check.
 */
export function compileCheck(
  runtime: FeatureScriptRuntime,
  module: ModuleInstance,
  check: PreviewCheck,
): CompiledCheck {
  // Each expression parses alone: one that closes the lambda's parenthesis early doesn't parse.
  const lambda = (expression: string) =>
    runtime.evaluate(module, `function(context) { return (${expression}); }`);
  try {
    return {
      check,
      measure: lambda(check.measure),
      bounds: (["atLeast", "atMost"] as const).flatMap((name) => {
        const bound = check[name];
        return bound === undefined
          ? []
          : [
              {
                name,
                value: lambda(bound),
                // In the file's scope, so std's unit comparison is the one the file imports.
                holds: runtime.evaluate(
                  module,
                  `function(value, bound) { return value ${BOUND_TESTS[name]} bound; }`,
                ),
              },
            ];
      }),
    };
  } catch (error) {
    throw new Error(`Check "${check.label}" doesn't parse: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/**
 * Reads one check on `context`. A measure that throws reads as no value and doesn't pass. A bound
 * that throws, or doesn't compare with the reading (other units), fails the check and keeps the
 * reading. Each evaluation gets {@link CHECK_MAX_STEPS} steps.
 */
export function readCheck(
  runtime: FeatureScriptRuntime,
  { check, measure, bounds }: CompiledCheck,
  context: FsValue,
): CheckReading {
  const { interpreter } = runtime;
  const explain = (error: unknown) =>
    error instanceof FsFault && error.reason === "limit"
      ? `Check "${check.label}" took too long to read. ${error.message}`
      : errorMessage(error);
  return interpreter.withMaxSteps(CHECK_MAX_STEPS, () => {
    let value: FsValue;
    try {
      value = interpreter.callFunction(measure, [context]);
    } catch (error) {
      return { value: null, passed: false, failure: clip(explain(error)) };
    }
    if (value === undefined) return { value: null, passed: false, failure: "No reading." };
    const reading = clip(formatReading(value));
    if (bounds.length === 0)
      return typeof untag(value) === "boolean"
        ? { value: reading, passed: untag(value) === true, failure: null }
        : {
            value: reading,
            passed: false,
            failure: "A check without atLeast or atMost must be true or false.",
          };
    for (const bound of bounds) {
      try {
        const limit = interpreter.callFunction(bound.value, [context]);
        if (untag(interpreter.callFunction(bound.holds, [value, limit])) !== true)
          return { value: reading, passed: false, failure: null };
      } catch (error) {
        return { value: reading, passed: false, failure: clip(`${bound.name}: ${explain(error)}`) };
      }
    }
    return { value: reading, passed: true, failure: null };
  });
}

// Cut by code points, so a cut never leaves half an emoji (this package can't use @cadsense/shared).
const clip = (text: string) => {
  const points = Array.from(text);
  return points.length > CHECK_TEXT_LIMIT
    ? `${points.slice(0, CHECK_TEXT_LIMIT - 1).join("")}…`
    : text;
};

/**
 * A check's reading as a person reads it: `formatInput` to 6 significant digits, with a vector's
 * components each formatted (`(80 mm, 30 mm, 0 mm)`).
 */
function formatReading(value: FsValue): string {
  const inner = untag(value);
  if (typeof inner === "number") return formatValue(+inner.toPrecision(6));
  if (Array.isArray(inner)) return `(${inner.map(formatReading).join(", ")})`;
  return formatInput(value, 6);
}

const errorMessage = (error: unknown) =>
  error instanceof FsThrow
    ? thrownMessage(error.value)
    : error instanceof Error
      ? error.message
      : String(error);

/** The result of steps `runSteps` ran: models, solids, changes, and each feature's dialog. */
function summarize(
  runtime: FeatureScriptRuntime,
  { prepared, dialogs, run, elapsedMs, readings, picked }: ReturnType<typeof runSteps>,
  options: PreviewOptions,
): PreviewResult {
  const { oc, geometry, geometryBeforeLast } = run;
  const last = prepared.at(-1);
  const dialog = dialogs.at(-1) ?? null;
  const lastFeature = [`Feature${prepared.length}`];
  // Rolled back, the last step that ran isn't the previewed feature: nothing is its.
  const previewed = options.rollback === undefined && run.features.length === prepared.length;
  const createdByLast = (face: { readonly createdBy: readonly string[] }) =>
    options.rollback === undefined && startsWith(face.createdBy, lastFeature);
  // The previewed feature's error entities: faces and bodies still drawn turn red in place, and
  // anything else (a rolled-back body, edges, vertices) is drawn over the model.
  const errors = previewed ? (run.features.at(-1)?.errorEntities ?? []) : [];
  const errorIds = new Set(errors.map((entity) => entity.id));
  const drawn = (entity: Entity) => {
    const body = geometry?.entities.get(entity.body);
    return (
      (entity.type === "FACE" || entity.type === "BODY") &&
      geometry?.entities.get(entity.id) !== undefined &&
      body !== undefined &&
      isDrawnBody(geometry, body)
    );
  };
  // Tessellating first leaves each face's triangulation for the bounds below.
  const overlay = oc && errors.length > 0 ? errorOverlay(oc, errors, drawn) : null;
  const drawnErrors = errors.filter(drawn).length + (overlay?.drawn ?? 0);
  const bodyMeshes =
    oc && geometry
      ? tessellate(oc, geometry, {
          highlight: createdByLast,
          error: (face) => errorIds.has(face.id) || errorIds.has(face.body),
        })
      : [];
  const meshes = [...bodyMeshes, ...(overlay?.mesh ? [overlay.mesh] : [])];
  // A solid in both models is measured once.
  const volumes = new Map<Shape, number>();
  const entitiesOf = entitiesByBody(geometry ?? emptyGeometry);
  const solids = oc && geometry ? summarizeSolids(oc, geometry, volumes, entitiesOf) : [];
  // The model before the last feature is drawn for the panel's Before view, and to work out what
  // the feature changed. A body the feature left alone is the same mesh before it, unless the
  // feature marked it as an error: in a model of many bodies (a STEP assembly) that is nearly all
  // of them.
  const wantsBefore = options.before === true || options.change === true;
  const unchanged =
    wantsBefore && geometry && geometryBeforeLast
      ? unchangedBodies(geometryBeforeLast, geometry)
      : new Set<string>();
  const plain = new Map(
    bodyMeshes.flatMap((mesh) =>
      unchanged.has(mesh.bodyId) && mesh.groups.every((group) => group.material === 0)
        ? [[mesh.bodyId, mesh] as const]
        : [],
    ),
  );
  const drawnBefore =
    wantsBefore && oc && geometryBeforeLast
      ? tessellate(oc, geometryBeforeLast, { meshed: (body) => plain.get(body.id) })
      : null;
  const meshesBefore = options.before ? drawnBefore : null;
  // The definition each dialog step ran its feature with, or had before that failed.
  const ranWith = (i: number) => {
    const resolved = untag(dialogs[i]?.resolved.value);
    return resolved instanceof FsMap ? resolved : dialogs[i]?.unresolved;
  };
  // Each step's dialog fields, when asked for; the last step's lettered selections are drawn below.
  const stepped = prepared.map(({ module, spec, definition, parameters }, i) =>
    picked
      ? stepInputs(
          runtime,
          { module, spec, parameters },
          ranWith(i) ?? definition,
          picked.picks[i],
          i === prepared.length - 1 ? picked.entities : new Map(),
        )
      : null,
  );
  // A feature that failed was rolled back: the model is as it was.
  const change =
    options.change &&
    previewed &&
    oc &&
    geometry &&
    geometryBeforeLast &&
    drawnBefore &&
    run.features.at(-1)?.status !== "ERROR"
      ? changeOverlay(
          oc,
          { state: geometryBeforeLast, meshes: drawnBefore },
          { state: geometry, meshes: bodyMeshes },
          stepped.at(-1)?.picked,
        )
      : null;
  // Only when the previewed (last) feature ran; a fault earlier stops the run before it.
  const changes =
    oc && geometry && geometryBeforeLast && previewed
      ? {
          volumeMm3:
            solids.reduce((sum, solid) => sum + solid.volumeMm3, 0) -
            solidVolumeMm3(oc, geometryBeforeLast, volumes),
          // Only faces the preview draws, so the count matches the amber faces on screen.
          createdFaces: ordered(geometry, (body) => isDrawnBody(geometry, body)).reduce(
            (sum, body) => sum + entitiesOf(body.id).FACE.filter(createdByLast).length,
            0,
          ),
        }
      : null;
  const evaluated = untag(dialog?.evaluated.value);
  const returned = untag(dialog?.resolved.value);
  // Onshape's UI spec lets editing logic return a quantity as an expression string. Locally a string
  // can't be evaluated inside the run (and Onshape's own syntax, "3/8 in", isn't FeatureScript), so
  // instead of the feature failing its precondition the run stops on it.
  const quantityText =
    dialog?.logic && last && returned instanceof FsMap
      ? last.spec.inputs.find(
          (input) =>
            ["length", "angle", "integer", "real"].includes(input.kind) &&
            typeof untag(returned.get(input.id)) === "string",
        )
      : undefined;
  const lastRun = run.features.at(-1);
  const stoppedLast: FeatureRun | null =
    quantityText && lastRun && run.features.length === prepared.length
      ? {
          ...lastRun,
          status: "ERROR",
          fault: {
            reason: "unsupported-builtin",
            message: `The Editing Logic Function set ${quantityText.id} to a string; evaluating quantity expressions an editing logic returns is not supported locally yet.`,
            stack: [],
          },
        }
      : null;
  const runOf = (i: number) =>
    i === prepared.length - 1 && stoppedLast ? stoppedLast : (run.features[i] ?? null);
  const editing =
    !options.editing || !dialog?.logic || !last
      ? null
      : returned instanceof FsMap
        ? editingState(
            runtime,
            last,
            returned,
            evaluated instanceof FsMap ? evaluated : FsMap.empty,
          )
        : // The logic threw or an input's variable was missing: no definition came back, and the
          // dialog's state stays as it was, as Onshape leaves a failed regeneration's inputs.
          options.editing.previous;
  // The inputs the dialog shows the logic's values for: what it set this run, or after a failed
  // run, its earlier edits that still stand (not to an input the person just set, say).
  const logicSet =
    !options.editing || editing === null || !last
      ? {}
      : returned instanceof FsMap
        ? editing.edited
        : standingEdits(options.editing, last.parameters);
  return {
    features: prepared.map(({ path, module, spec, definition, parameters }, i) => ({
      path,
      module,
      spec,
      definition: ranWith(i) ?? definition,
      parameters,
      inputs: stepped[i]?.inputs ?? [],
      // The logic's values replace the expressions it overrode, as Onshape's dialog shows them.
      shown:
        i === prepared.length - 1
          ? Object.fromEntries(
              Object.entries(parameters).filter(([id]) => logicSet[id] === undefined),
            )
          : parameters,
      run: runOf(i),
      notice: featureNotice(runOf(i)),
    })),
    solids,
    meshes,
    errorEntities: drawnErrors,
    editing,
    manipulators:
      last && previewed
        ? (run.features.at(-1)?.manipulators.entries() ?? []).map(([key, manipulator]) =>
            previewManipulator(runtime, last.module, key, manipulator),
          )
        : [],
    parameters: null,
    meshesBefore,
    changes,
    change,
    // A feature that failed was rolled back, so its checks would read the model it didn't change.
    checks:
      options.rollback === undefined
        ? (options.checks ?? []).map((check, i): CheckResult => {
            const before = readings.before[i]?.value ?? null;
            const passedBefore = readings.before[i]?.passed ?? false;
            const after =
              runOf(prepared.length - 1)?.status === "ERROR" ? undefined : readings.after[i];
            return after
              ? {
                  label: check.label,
                  before,
                  after: after.value,
                  passed: after.passed,
                  passedBefore,
                  failure: after.failure,
                }
              : {
                  label: check.label,
                  before,
                  after: null,
                  passed: false,
                  passedBefore,
                  failure: "The feature didn't run, so this wasn't checked.",
                };
          })
        : [],
    elapsedMs,
  };
}

/** A manipulator the feature in `module` added under `key`, for the caller to draw or send back. */
function previewManipulator(
  runtime: FeatureScriptRuntime,
  module: ModuleInstance,
  key: FsValue,
  manipulator: FsValue,
): PreviewManipulator {
  const fields = untag(manipulator);
  const entries = fields instanceof FsMap ? fields.entries() : [];
  return {
    key: String(untag(key)),
    type: String(untag(fields instanceof FsMap ? fields.getField("manipulatorType") : undefined)),
    expression: valueExpression(runtime, module, manipulator),
    fields: Object.fromEntries(
      entries.flatMap(([name, value]) =>
        typeof name === "string" && name !== "manipulatorType" ? [[name, plainValue(value)]] : [],
      ),
    ),
  };
}

const solidBodies = (geometry: GeometryState) =>
  ordered(geometry, (entity) => entity.type === "BODY" && entity.bodyType === "SOLID");

/** A shape's volume, computed once per shape and kept in `known`. */
const volumeMm3 = (oc: Oc, shape: Shape, known: Map<Shape, number>) => {
  const measured = known.get(shape);
  if (measured !== undefined) return measured;
  const props = new oc.GProp_GProps();
  oc.BRepGProp.VolumeProperties(shape, props, false, false, false);
  const volume = props.Mass() * 1e9;
  known.set(shape, volume);
  return volume;
};

/** Total volume of the solid bodies. */
const solidVolumeMm3 = (oc: Oc, geometry: GeometryState, known: Map<Shape, number>) =>
  solidBodies(geometry).reduce((sum, body) => sum + volumeMm3(oc, body.shape, known), 0);

/**
 * Ids of the bodies that are the same in `before` and `after`: each entity either state has for
 * them is the same object in the other. Entities are immutable, so such a body's shape, faces,
 * edges and vertices are the same too.
 */
function unchangedBodies(before: GeometryState, after: GeometryState): Set<string> {
  const changed = new Set<string>();
  for (const [id, entity] of before.entities)
    if (after.entities.get(id) !== entity) changed.add(entity.body);
  for (const [id, entity] of after.entities)
    if (before.entities.get(id) !== entity) changed.add(entity.body);
  const unchanged = new Set<string>();
  for (const entity of before.entities.values())
    if (!changed.has(entity.body)) unchanged.add(entity.body);
  return unchanged;
}

/**
 * Volume, bounds and topology counts of every solid body, in creation order. Bounds come from the
 * faces' triangulation when they're tessellated (exact bounds of curved faces take about a
 * thousand times longer), so they can sit up to the tessellation's deflection outside the solid.
 */
function summarizeSolids(
  oc: Oc,
  geometry: GeometryState,
  volumes: Map<Shape, number>,
  entitiesOf: ReturnType<typeof entitiesByBody>,
): SolidSummary[] {
  return solidBodies(geometry).map((body) => {
    const owned = entitiesOf(body.id);
    const box = new oc.Bnd_Box();
    oc.BRepBndLib.AddOptimal(body.shape, box, true, false);
    const name = untag(body.properties.get("NAME") ?? "");
    return {
      id: body.id,
      createdBy: body.createdBy.join("."),
      name: typeof name === "string" && name !== "" ? name : null,
      volumeMm3: volumeMm3(oc, body.shape, volumes),
      boundsMm: {
        min: [box.GetXMin() * 1e3, box.GetYMin() * 1e3, box.GetZMin() * 1e3],
        max: [box.GetXMax() * 1e3, box.GetYMax() * 1e3, box.GetZMax() * 1e3],
      },
      faces: owned.FACE.length,
      edges: owned.EDGE.length,
      vertices: owned.VERTEX.length,
    };
  });
}

/**
 * Where `stack` enters the user's own code: the first frame in a loaded module outside std. A failure
 * inside std (a precondition, say) is reported at the user's line that called into it.
 */
export function userLocation(
  runtime: FeatureScriptRuntime,
  stack: readonly FsFrame[],
): SourceLocation | null {
  for (const frame of stack) {
    // The dialog's step and the native scope are ours, not the user's; a failure in them is located
    // in std or not at all.
    if (
      frame.file.startsWith(STD_PREFIX) ||
      frame.file === DIALOG_MODULE ||
      frame.file === NATIVE_SCOPE.path
    )
      continue;
    const module = [...runtime.loader.loaded].find((candidate) => candidate.path === frame.file);
    if (!module) continue;
    return { path: frame.file, ...positionAt(module.file, frame.span.start) };
  }
  return null;
}

/**
 * The exception behind a failed feature, if it was raised. Std catches it last, so it's the last
 * one carrying the reported error (its `regenError` message or enum), or for std's generic
 * `REGEN_ERROR` the last one raised from the user's code; anything std throws while reporting it
 * comes after and has no user frame.
 */
function failureCause(
  runtime: FeatureScriptRuntime,
  run: FeatureRun,
): FeatureRun["exceptions"][number] | undefined {
  const reported = run.message ?? (run.statusEnum === "REGEN_ERROR" ? null : run.statusEnum);
  if (reported !== null)
    return run.exceptions.findLast((exception) => exception.message === reported);
  return (
    run.exceptions.findLast((exception) => userLocation(runtime, exception.stack) !== null) ??
    run.exceptions.at(-1)
  );
}

/** Why a feature failed, and where: the fault that stopped it, or the exception it raised. */
export function featureFailure(
  runtime: FeatureScriptRuntime,
  run: FeatureRun | null,
): {
  readonly message: string;
  readonly location: SourceLocation | null;
  /** The local runtime can't run something the script calls; it isn't a bug in the script. */
  readonly unsupported: boolean;
} | null {
  if (run?.status !== "ERROR") return null;
  const unsupported = run.fault?.reason === "unsupported-builtin";
  const cause = run.fault ?? failureCause(runtime, run);
  if (cause)
    return { message: cause.message, location: userLocation(runtime, cause.stack), unsupported };
  return {
    message: run.message ?? run.statusEnum ?? "The feature failed.",
    location: null,
    unsupported,
  };
}

/**
 * What a feature that worked but reported INFO or WARNING says, as Onshape shows it beside the
 * feature: its custom message, or else its `ErrorStringEnum` member. Error entities this runtime
 * couldn't find to draw add a sentence (an INFO of their own for OK and ERROR features). Null
 * otherwise.
 */
export function featureNotice(run: FeatureRun | null): {
  readonly status: "INFO" | "WARNING";
  readonly message: string;
} | null {
  const undrawn = run?.undrawnErrorEntities[0];
  const drawing =
    undrawn === undefined ? null : `Some error entities can't be drawn locally: ${undrawn}`;
  if (run?.status === "INFO" || run?.status === "WARNING") {
    const own = run.message ?? run.statusEnum ?? run.status;
    return { status: run.status, message: drawing ? `${own} ${drawing}` : own };
  }
  return drawing ? { status: "INFO", message: drawing } : null;
}

export const VIEWS: readonly View[] = ["iso", "top", "front", "right"];

/** Writes `<view>.png` for each view, `result.glb` and `report.json` into `dir`. Returns the paths. */
export function writePreview(
  result: PreviewResult,
  dir: string,
  extra: Record<string, unknown> = {},
): string[] {
  NodeFS.mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  const write = (name: string, data: Uint8Array | string) => {
    const path = NodePath.join(dir, name);
    NodeFS.writeFileSync(path, data);
    files.push(path);
  };
  for (const view of VIEWS) write(`${view}.png`, renderPng(result.meshes, view));
  write("result.glb", toGlb(result.meshes, result.change));
  write(
    "report.json",
    `${JSON.stringify(
      {
        ...extra,
        elapsedMs: Math.round(result.elapsedMs),
        features: result.features.map(({ path, spec, run }) => ({
          path,
          feature: spec.name,
          status: run?.status ?? "NOT_RUN",
          statusEnum: run?.statusEnum,
          message: run?.message,
          fault: run?.fault,
          exceptions: run?.exceptions,
        })),
        solids: result.solids,
        changes: result.changes,
        checks: result.checks,
      },
      null,
      2,
    )}\n`,
  );
  return files;
}

/** `file:line:column  source line` for a stack frame, when the file is loaded. */
export function locateFrame(runtime: FeatureScriptRuntime, frame: FsFrame): string {
  const module = [...runtime.loader.loaded].find((candidate) => candidate.path === frame.file);
  if (!module) return `${frame.function} (${frame.file})`;
  const { line, column } = positionAt(module.file, frame.span.start);
  return `${frame.file}:${line}:${column} in ${frame.function}: ${module.file.text.split("\n")[line - 1]?.trim() ?? ""}`;
}

/**
 * A parameter value as a person would type it: lengths in mm (areas mm², volumes mm³), angles in
 * degrees, other quantities in std's base units (`7850 kilogram meter^-3`), enum names, queries
 * summarized. Quantities are rounded to `digits` significant digits.
 */
export function formatInput(value: FsValue, digits = 12): string {
  const inner = untag(value);
  if (value instanceof FsTagged && value.tag.kind === "enum")
    return `${value.tag.name}.${String(inner)}`;
  if (inner instanceof FsMap) {
    const magnitude = inner.getField("value");
    const unit = untag(inner.getField("unit"));
    if (typeof magnitude === "number" && unit instanceof FsMap) {
      const quantity = formatQuantity(magnitude, unit, digits);
      if (quantity !== null) return quantity;
    }
    if (inner.getField("queryType") !== undefined) return describeQuery(inner);
  }
  return formatValue(value);
}

const SUPERSCRIPTS: Readonly<Record<number, string>> = { 1: "", 2: "²", 3: "³" };

/**
 * `magnitude` in std's base units (`unit` maps each to its power) as text, or null when a power
 * isn't a number. Any power of a length shows in millimeters, and an angle in degrees.
 */
function formatQuantity(magnitude: number, unit: FsMap, digits: number): string | null {
  const powers: (readonly [string, number])[] = [];
  for (const [name, power] of unit.entries()) {
    if (typeof name !== "string" || typeof power !== "number") return null;
    if (power !== 0) powers.push([name, power]);
  }
  const rounded = (n: number) => formatValue(+n.toPrecision(digits));
  const raised = (name: string, power: number) => `${name}${SUPERSCRIPTS[power] ?? `^${power}`}`;
  const [only] = powers;
  if (only === undefined) return rounded(magnitude);
  if (powers.length === 1 && only[0] === "meter")
    return `${rounded(magnitude * 1000 ** only[1])} ${raised("mm", only[1])}`;
  if (powers.length === 1 && only[0] === "radian" && only[1] === 1)
    return `${rounded((magnitude * 180) / Math.PI)} deg`;
  return `${rounded(magnitude)} ${powers.map(([name, power]) => (power === 1 ? name : `${name}^${power}`)).join(" ")}`;
}

/** A query as a short phrase: `created by Feature1.port`, `closest to (10, 0, 5) mm`. */
function describeQuery(query: FsMap): string {
  const field = (name: string) => untag(query.getField(name) ?? "");
  const type = field("queryType");
  const subquery = field("subquery");
  const millimeters = (point: ReturnType<typeof field>) =>
    `(${Array.isArray(point) ? point.map((n) => +(Number(untag(n)) * 1000).toFixed(2)).join(", ") : "?"}) mm`;
  if (type === "NOTHING") return "(nothing selected)";
  if (type === "CONTAINS_POINT" && subquery instanceof FsMap)
    return `${describeQuery(subquery)} at ${millimeters(field("point"))}`;
  if (type === "NTH_ELEMENT" && subquery instanceof FsMap)
    return `item ${Number(field("n")) + 1} of ${describeQuery(subquery)}`;
  if (type === "CREATED_BY") {
    const id = field("featureId");
    return `created by ${Array.isArray(id) ? id.map((part) => String(untag(part))).join(".") : "?"}`;
  }
  if (type === "CLOSEST_TO") return `closest to ${millimeters(field("point"))}`;
  if (type === "UNION") {
    const parts = field("subqueries");
    if (!Array.isArray(parts)) return "union";
    return parts.length > 3
      ? `${parts.length} selections`
      : parts.map((part) => formatInput(part)).join(" + ");
  }
  const words = String(type).toLowerCase().replaceAll("_", " ");
  if (!(subquery instanceof FsMap)) return words;
  // Filters narrow their subquery, which says what was picked; anything else picks from it.
  return /_FILTER$|^BODY_TYPE$|^GEOMETRY$/.test(String(type))
    ? describeQuery(subquery)
    : `${words} of ${describeQuery(subquery)}`;
}

/** A plain-text summary for people and agents: inputs, outcome per feature, and the resulting solids. */
export function describePreview(runtime: FeatureScriptRuntime, result: PreviewResult): string {
  const lines: string[] = [];
  for (const { path, spec, run } of result.features) {
    lines.push(
      `${spec.typeName} (${spec.name} in ${path}): ${run?.status ?? "NOT RUN"}${run?.statusEnum ? ` ${run.statusEnum}` : ""}${run?.message ? `: ${run.message}` : ""}`,
    );
    for (const input of spec.inputs)
      lines.push(
        `  input ${input.id} (${input.kind}) default ${formatInput(input.defaultValue).slice(0, 80)}${input.conditions.length ? ` when ${input.conditions.map((condition) => condition.replace(/\s+/g, " ").trim()).join(" && ")}` : ""}`,
      );
    if (run?.fault) {
      lines.push(`  stopped: ${run.fault.message}`);
      for (const frame of run.fault.stack.slice(0, 6))
        lines.push(`    at ${locateFrame(runtime, frame)}`);
    }
    const cause = run?.status === "ERROR" && !run.fault ? failureCause(runtime, run) : undefined;
    if (cause) {
      lines.push(`  cause: ${cause.message}`);
      for (const frame of cause.stack.slice(0, 4))
        lines.push(`    at ${locateFrame(runtime, frame)}`);
    }
    for (const output of run?.console ?? []) lines.push(`  print: ${output.trimEnd()}`);
  }
  const point = (xyz: readonly number[]) => `(${xyz.map((n) => n.toFixed(2)).join(", ")})`;
  for (const solid of result.solids)
    lines.push(
      `solid ${solid.id}${solid.name ? ` "${solid.name}"` : ""} from ${solid.createdBy}: ${solid.volumeMm3.toFixed(3)} mm^3, ${solid.faces} faces, ${solid.edges} edges, ${solid.vertices} vertices, bounds ${point(solid.boundsMm.min)} to ${point(solid.boundsMm.max)} mm`,
    );
  lines.push(`ran in ${Math.round(result.elapsedMs)} ms`);
  return lines.join("\n");
}
