import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * What a FeatureScript preview may run, what it did to the model, and how it was checked.
 * Shared by the `cad_featurescript_preview` tool and the fixes stored on CAD comments.
 */

/**
 * Onshape's own features a preview can run by name, as a fix the student adds from Onshape's
 * toolbar. Fillet, chamfer and shell are checked against Onshape recordings
 * (`packages/featurescript/conformance`); move face against local face-operation tests. Extrude
 * isn't one: Onshape's dialog flips its direction and picks its operation as the student edits it,
 * so the values a preview ran with don't reproduce in the dialog.
 */
export const NATIVE_FEATURES = ["fillet", "chamfer", "moveFace", "shell"] as const;
export const NativeFeature = Schema.Literals(NATIVE_FEATURES);
export type NativeFeature = typeof NativeFeature.Type;

/** What the previewed (last) feature did to the model. */
export const FeatureScriptChanges = Schema.Struct({
  /** Solid volume after the feature minus before it. */
  volumeMm3: Schema.Number,
  /** Faces the feature created, the ones drawn in amber. */
  createdFaces: Schema.Int,
});
export type FeatureScriptChanges = typeof FeatureScriptChanges.Type;

/**
 * A requirement the previewed feature must meet, read before and after it. `measure` is a
 * FeatureScript expression in the previewed file's scope with `context` bound. With `atLeast` or
 * `atMost` (expressions in the measure's units, such as `12 * millimeter`) it passes when the
 * reading is inside them; without either, the reading must be `true`.
 */
export const FeatureScriptCheck = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  measure: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  atLeast: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  atMost: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
});
export type FeatureScriptCheck = typeof FeatureScriptCheck.Type;

/**
 * A check's readings as a person would type them (`17 mm`); null where the measure had no value.
 * `passed` is the reading after the feature; `passedBefore` the same test on the reading before it,
 * so a check that states the finding fails before and passes after. `failure` says why it didn't
 * pass after, other than a reading outside its bounds.
 */
export const FeatureScriptCheckResult = Schema.Struct({
  label: Schema.String,
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
  // Results stored before checks read a pass before decode as not passing before.
  passedBefore: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  passed: Schema.Boolean,
  failure: Schema.NullOr(Schema.String),
});
export type FeatureScriptCheckResult = typeof FeatureScriptCheckResult.Type;
