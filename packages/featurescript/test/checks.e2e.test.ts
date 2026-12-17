// @effect-diagnostics nodeBuiltinImport:off - reads the plate fixture from the corpus.
import * as NodeFS from "node:fs";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { CHECK_TEXT_LIMIT, runPreview, type PreviewCheck } from "../src/preview/Preview.ts";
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
 * - A bound's text rewrites the comparison (`0) || (true`), so any reading passes.
 * - A bound that throws or is in other units throws the reading away with it.
 * - `passedBefore` copies the after result, or is true when there was no reading before.
 * - An area or volume shows as a raw units map, or a reading with 12 digits of float noise.
 * - A long reading or failure message fills the comment card.
 * - A measure that never ends holds the preview for the feature's whole step budget, twice.
 * - A check marks error entities or reports a status on the previewed feature's id (neither is in
 *   the state a rollback restores), so the feature shows a warning or red faces it never made.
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
      {
        label: edgeDistance.label,
        before: null,
        after: "17 mm",
        passed: true,
        passedBefore: false,
        failure: null,
      },
      {
        label: faces.label,
        before: "6",
        after: "7",
        passed: true,
        passedBefore: false,
        failure: null,
      },
      {
        label: oneSolid.label,
        before: "true",
        after: "true",
        passed: true,
        passedBefore: true,
        failure: null,
      },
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
    // The reading survives the bad bound, and the failure says which bound.
    expect(units).toMatchObject({ after: "17 mm", passed: false, passedBefore: false });
    expect(units?.failure).toMatch(/^atLeast: ./);
    expect(boundless?.passed).toBe(false);
    expect(boundless?.failure).toMatch(/true or false/);
  });

  it("takes a bound as one value, which can't rewrite the comparison", () => {
    // Pasted into `value >= (...)`, these made every reading pass.
    const checks = preview(hole(88), [
      { ...edgeDistance, atLeast: "0) || (true" },
      { ...edgeDistance, atLeast: "5 * millimeter", atMost: "0 * millimeter) || (true" },
      { ...edgeDistance, atLeast: 'evPlane(context, { "face" : qNothing() }).origin[0]' },
    ]).checks;
    for (const check of checks) {
      expect(check).toMatchObject({ after: "9 mm", passed: false, passedBefore: false });
      expect(check?.failure).toMatch(/^at(Least|Most): ./);
    }
    // A bound that closes the lambda early doesn't parse at all.
    expect(() =>
      preview(hole(88), [{ ...edgeDistance, atLeast: "0); } function(context) { return (true" }]),
    ).toThrow(/doesn't parse/);
  });

  it("says whether each check passed before the feature too", () => {
    const [stillFar, fewer] = preview(hole(80), [
      // The right face is 100 mm from the left one before and after: the feature didn't fix it.
      {
        label: "Plate is at least 90 mm long",
        measure: `evDistance(context, { "side0" : rightFace(), "side1" : qContainsPoint(qCreatedBy(makeId("Base"), EntityType.FACE), vector(0, 30, 5) * millimeter) }).distance`,
        atLeast: "90 * millimeter",
      },
      { ...faces, label: "At most 6 faces", atLeast: "0", atMost: "6" },
    ]).checks;
    expect(stillFar).toMatchObject({ before: "100 mm", passed: true, passedBefore: true });
    expect(fewer).toMatchObject({ before: "6", after: "7", passed: false, passedBefore: true });
  });

  it("shows areas, volumes and other quantities in units a person reads, to 6 digits", () => {
    const solid = "qBodyType(qEverything(EntityType.BODY), BodyType.SOLID)";
    const readings = preview(hole(80), [
      {
        label: "Volume",
        measure: `evVolume(context, { "entities" : ${solid} })`,
        atLeast: "0 * meter^3",
      },
      { label: "Area", measure: "2 * millimeter * 3 * millimeter", atLeast: "0 * meter^2" },
      { label: "Diagonal", measure: "sqrt(0.5) * millimeter", atLeast: "0 * meter" },
      { label: "Ratio", measure: "1 / 3", atLeast: "0" },
      { label: "Angle", measure: "PI / 3 * radian", atLeast: "0 * degree" },
      { label: "Density", measure: "7850 * kilogram / meter^3", atLeast: "0 * kilogram / meter^3" },
      { label: "Point", measure: "vector(80, 30, 1 / 3) * millimeter == 0" },
      { label: "Where", measure: "vector(80, 30, 1 / 3) * millimeter", atLeast: "0 * meter" },
    ]).checks;
    expect(readings.map((check) => [check.before, check.after])).toEqual([
      // 100 x 60 x 10 mm, less a 6 mm hole through it.
      ["60000 mm³", "59717.3 mm³"],
      ["6 mm²", "6 mm²"],
      ["0.707107 mm", "0.707107 mm"],
      ["0.333333", "0.333333"],
      ["60 deg", "60 deg"],
      ["7850 kilogram meter^-3", "7850 kilogram meter^-3"],
      ["false", "false"],
      ["(80 mm, 30 mm, 0.333333 mm)", "(80 mm, 30 mm, 0.333333 mm)"],
    ]);
    expect(readings.slice(0, 6).every((check) => check.passed && check.passedBefore)).toBe(true);
  });

  it("clips a long reading and a long failure to 200 characters", () => {
    const [reading, failure] = preview(hole(80), [
      { label: "Long reading", measure: `makeArray(300, 1 / 3)` },
      { label: "Long failure", measure: `(function() { throw "${"x".repeat(300)}"; })()` },
    ]).checks;
    expect(reading?.after).toHaveLength(CHECK_TEXT_LIMIT);
    expect(reading?.after).toMatch(/^\(0\.333333, .*…$/);
    expect(failure?.failure).toHaveLength(CHECK_TEXT_LIMIT);
    expect(failure?.failure).toMatch(/^x+…$/);
  });

  it("stops a measure that never ends, naming the check, within a second or two", () => {
    const started = performance.now();
    const [endless, after] = preview(hole(80), [
      {
        label: "Never ends",
        measure: "(function() { while (true) {} return true; })()",
      },
      faces,
    ]).checks;
    expect(endless).toMatchObject({ before: null, after: null, passed: false });
    expect(endless?.failure).toMatch(/^Check "Never ends" took too long to read\. Stopped after/);
    // The feature and later checks keep the usual budget and run as before.
    expect(after).toMatchObject({ before: "6", after: "7", passed: true });
    // Unbudgeted, each of the two readings ran for the feature's 2e8 steps (about 15 s each).
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("keeps a check from changing the previewed feature's status or error entities", () => {
    const plain = preview(hole(80), []);
    const base = 'qCreatedBy(makeId("Base"), EntityType.FACE)';
    const result = preview(hole(80), [
      {
        label: "Marks error entities on the feature",
        measure: `(function() { setErrorEntities(context, makeId("Feature1"), { "entities" : ${base} }); return true; })()`,
      },
      {
        label: "Reports a warning on the feature",
        measure: `(function() { reportFeatureWarning(context, makeId("Feature1"), "from a check"); return true; })()`,
      },
      {
        label: "Adds a manipulator to the feature",
        measure: `(function() { addManipulators(context, makeId("Feature1"), { "m" : flipManipulator({ "base" : vector(0, 0, 0) * meter, "direction" : vector(0, 0, 1), "flipped" : false }) }); return true; })()`,
      },
      {
        label: "Opens a feature and leaves it open",
        measure: `(function() { startFeature(context, makeId("Left")); return true; })()`,
      },
    ]);
    expect(result.checks.map((check) => [check.passedBefore, check.passed, check.failure])).toEqual(
      result.checks.map(() => [true, true, null]),
    );
    const run = result.features[0]?.run;
    expect(run).toMatchObject({ status: "OK", statusEnum: null, message: null, errorEntities: [] });
    expect(run?.manipulators.size).toBe(0);
    expect(result.features[0]?.notice).toBeNull();
    expect(result.errorEntities).toBe(0);
    expect(result.manipulators).toEqual([]);
    expect(result.meshes.map((mesh) => mesh.groups.map((group) => group.material))).toEqual(
      plain.meshes.map((mesh) => mesh.groups.map((group) => group.material)),
    );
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
        passedBefore: true,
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
