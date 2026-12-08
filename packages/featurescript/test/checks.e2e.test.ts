// @effect-diagnostics nodeBuiltinImport:off - reads the plate fixture from the corpus.
import * as NodeFS from "node:fs";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { runPreview, type PreviewCheck } from "../src/preview/Preview.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";

/**
 * Checks state a requirement as a FeatureScript expression read before and after the previewed
 * feature, so a fix is judged by the model and not by the agent's description of it.
 *
 * Failure modes:
 * - Both readings come from the same model (both after, or "before" from the base alone when
 *   earlier steps ran), so a check can't show what the feature changed.
 * - A measure that throws before the feature (the face it reads doesn't exist yet) fails the whole
 *   preview instead of reading as no value.
 * - A measure that throws after the feature, or a bound in the wrong units, reads as passed.
 * - A check without bounds that isn't true or false passes.
 * - A check that doesn't parse is blamed on the feature, or skipped, instead of stopping the preview
 *   with the check named.
 * - A check changes the model it reads (a measure that builds geometry or sets a variable), so the
 *   solids, meshes, later checks or the feature itself differ from a run without it.
 * - The previewed feature failed and its checks pass on the rolled-back model.
 * - Values show in meters, not the millimeters a person reads.
 * - A measure calls a helper from the feature's own file and can't see it.
 */
const plateStep = NodeFS.readFileSync(new URL("../corpus/bolt-circle/plate.step", import.meta.url));
// The plate spans x 0..100, y 0..60 and z 0..10 mm. The feature cuts a 6 mm hole through it.
const hole = (x: number) => `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
export function rightFace() returns Query
{
    return qContainsPoint(qCreatedBy(makeId("Base"), EntityType.FACE), vector(100, 30, 5) * millimeter);
}
annotation { "Feature Type Name" : "Hole" }
export const hole = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        fCylinder(context, id + "tool", {
                "topCenter" : vector(${x}, 30, 12) * millimeter,
                "bottomCenter" : vector(${x}, 30, -2) * millimeter,
                "radius" : 3 * millimeter });
        opBoolean(context, id + "cut", {
                "tools" : qCreatedBy(id + "tool", EntityType.BODY),
                "targets" : qCreatedBy(makeId("Base"), EntityType.BODY),
                "operationType" : BooleanOperationType.SUBTRACTION });
    });
`;
const HOLE_WALL =
  'qGeometry(qCreatedBy(makeId("Feature1"), EntityType.FACE), GeometryType.CYLINDER)';
const edgeDistance: PreviewCheck = {
  label: "Hole is at least 2x its diameter from the right edge",
  measure: `evDistance(context, { "side0" : ${HOLE_WALL}, "side1" : rightFace() }).distance`,
  atLeast: "12 * millimeter",
};
// Solid faces only: std's default planes are faces too.
const faces: PreviewCheck = {
  label: "Adds the hole wall",
  measure:
    "size(evaluateQuery(context, qOwnedByBody(qBodyType(qEverything(EntityType.BODY), BodyType.SOLID), EntityType.FACE)))",
  atLeast: "7",
};
const oneSolid: PreviewCheck = {
  label: "Still one solid",
  measure:
    "size(evaluateQuery(context, qBodyType(qEverything(EntityType.BODY), BodyType.SOLID))) == 1",
};

let runtime: FeatureScriptRuntime;
beforeAll(async () => {
  runtime = await FeatureScriptRuntime.withGeometry();
});
const preview = (source: string, checks: readonly PreviewCheck[]) =>
  runPreview(runtime, [{ path: "hole.fs", source }], plateStep, { checks });

describe("preview checks", () => {
  it("reads each check before and after the feature, in millimeters", () => {
    const result = preview(hole(80), [edgeDistance, faces, oneSolid]);
    expect(result.features[0]?.run?.status).toBe("OK");
    expect(result.checks).toEqual([
      // No hole wall before the feature: no value, not a failed preview.
      { label: edgeDistance.label, before: null, after: "17 mm", passed: true, failure: null },
      { label: faces.label, before: "6", after: "7", passed: true, failure: null },
      { label: oneSolid.label, before: "true", after: "true", passed: true, failure: null },
    ]);
  });

  it("fails a check the feature doesn't meet, and one whose measure throws after it", () => {
    const tooClose = preview(hole(88), [edgeDistance]).checks[0];
    expect(tooClose).toMatchObject({ after: "9 mm", passed: false, failure: null });
    const missing = preview(hole(80), [
      {
        label: "Reads a face that isn't there",
        measure: 'evPlane(context, { "face" : qNothing() }).origin[0]',
        atLeast: "0 * millimeter",
      },
    ]).checks[0];
    expect(missing?.passed).toBe(false);
    expect(missing?.after).toBeNull();
    expect(missing?.failure).toMatch(/./);
  });

  it("fails a bound in other units and a boundless check that isn't true or false", () => {
    const [units, boundless] = preview(hole(80), [
      { ...edgeDistance, atLeast: "12" },
      { label: "A number with no bound", measure: "3" },
    ]).checks;
    expect(units?.passed).toBe(false);
    expect(units?.failure).toMatch(/./);
    expect(boundless?.passed).toBe(false);
    expect(boundless?.failure).toMatch(/true or false/);
  });

  it("stops the preview on a check that doesn't parse, naming it", () => {
    expect(() =>
      preview(hole(80), [{ label: "Broken", measure: "size(evaluateQuery(context," }]),
    ).toThrow(/Broken/);
  });

  it("leaves the model as the feature made it, even when a measure builds geometry", () => {
    const plain = preview(hole(80), []);
    const built = preview(hole(80), [
      {
        label: "Builds a cube while measuring",
        measure: `(function() { fCuboid(context, makeId("Check"), { "corner1" : vector(0, 0, 0) * meter, "corner2" : vector(1, 1, 1) * meter }); return true; })()`,
      },
      faces,
    ]);
    expect(built.solids.map((s) => Math.round(s.volumeMm3))).toEqual(
      plain.solids.map((s) => Math.round(s.volumeMm3)),
    );
    expect(built.meshes.length).toBe(plain.meshes.length);
    // The later check reads the feature's model, not the cube.
    expect(built.checks[1]).toMatchObject({ after: "7", passed: true });
  });

  it("keeps a variable a measure sets from the feature and from later checks", () => {
    // The feature reads no variable, so a leak would show in the next check, and before the
    // feature too: the same context runs it.
    const result = preview(hole(80), [
      {
        label: "Sets a variable while measuring",
        measure: `(function() { setVariable(context, "leaked", 1); return true; })()`,
      },
      { label: "Reads it", measure: `getVariable(context, "leaked") == 1` },
    ]);
    expect(result.features[0]?.run?.status).toBe("OK");
    expect(result.checks[0]?.passed).toBe(true);
    expect(result.checks[1]).toMatchObject({ before: null, after: null, passed: false });
    expect(result.features[0]?.run?.variables.size).toBe(0);
  });

  it("passes nothing when the previewed feature failed", () => {
    const failing = hole(80).replace("fCylinder(", 'throw regenError("no"); fCylinder(');
    const result = preview(failing, [oneSolid]);
    expect(result.features[0]?.run?.status).toBe("ERROR");
    expect(result.checks).toEqual([
      {
        label: oneSolid.label,
        before: "true",
        after: null,
        passed: false,
        failure: "The feature didn't run, so this wasn't checked.",
      },
    ]);
  });

  it("reads the model the earlier steps left as before, not the base alone", () => {
    const first = hole(20).replaceAll("hole", "first").replace('"Hole"', '"First"');
    const result = runPreview(
      runtime,
      [
        { path: "first.fs", source: first },
        { path: "hole.fs", source: hole(80) },
      ],
      plateStep,
      { checks: [faces] },
    );
    expect(result.checks[0]).toMatchObject({ before: "7", after: "8", passed: true });
  });
});
