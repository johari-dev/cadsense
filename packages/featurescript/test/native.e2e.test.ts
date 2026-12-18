// @effect-diagnostics nodeBuiltinImport:off - reads the plate fixture from the corpus.
import * as NodeFS from "node:fs";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { featureFailure, runPreview, type PreviewCheck } from "../src/preview/Preview.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";

/**
 * A native step runs one of Onshape's own features (std's `fillet`, `chamfer`, ...) by name, so a
 * fix can be the feature a person adds in Onshape rather than a custom script.
 *
 * Failure modes:
 * - Its inputs can't use std's geometry functions (`qContainsPoint`, `vector`, `millimeter`)
 *   because they're evaluated in the feature's own std file, which doesn't import them all.
 * - A check on it can't compile for the same reason.
 * - An unknown name, or a std function that isn't a feature, runs something else instead of
 *   stopping the preview by name; a name that reaches outside std reads another file.
 * - A workspace script and a native feature in one run interfere: the script's earlier feature
 *   isn't in the model the native one changes.
 * - A failure inside the native feature is blamed on a line of a user file.
 * - It reports a path or type name other than Onshape's, so a card can't name it.
 */
const plateStep = NodeFS.readFileSync(new URL("../corpus/bolt-circle/plate.step", import.meta.url));
// The plate spans x 0..100, y 0..60 and z 0..10 mm; this is its top edge at x = 100.
const EDGE =
  'qContainsPoint(qCreatedBy(makeId("Base"), EntityType.EDGE), vector(100, 30, 10) * millimeter)';
const rounded: PreviewCheck = {
  label: "The edge is rounded",
  measure:
    "size(evaluateQuery(context, qGeometry(qOwnedByBody(qBodyType(qEverything(EntityType.BODY), BodyType.SOLID), EntityType.FACE), GeometryType.CYLINDER)))",
  atLeast: "1",
};
const fillet = (radius: number) => ({
  native: "fillet",
  parameters: { entities: EDGE, radius: `${radius} * millimeter` },
});

let runtime: FeatureScriptRuntime;
beforeAll(async () => {
  runtime = await FeatureScriptRuntime.withGeometry();
});

describe("native steps", () => {
  it("runs Onshape's fillet with std's geometry in scope, and checks it", () => {
    const result = runPreview(runtime, [fillet(4)], plateStep, { checks: [rounded] });
    const [step] = result.features;
    expect(step?.run?.status).toBe("OK");
    expect(step?.spec.typeName).toBe("Fillet");
    expect(step?.path).toBe("onshape/std/fillet.fs");
    // A 4 mm round off a 60 mm edge removes (16 - 4 * PI) * 60 mm^3.
    expect(result.changes?.volumeMm3).toBeCloseTo(-(16 - 4 * Math.PI) * 60, 0);
    expect(result.checks[0]).toMatchObject({ before: "0", after: "1", passed: true });
  });

  it("runs after a workspace script's feature, on the model it left", () => {
    const block = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Block" }
export const block = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        fCuboid(context, id + "b", { "corner1" : vector(200, 0, 0) * millimeter, "corner2" : vector(210, 10, 10) * millimeter });
    });
`;
    const result = runPreview(
      runtime,
      [
        { path: "block.fs", source: block },
        {
          native: "fillet",
          parameters: {
            entities:
              'qContainsPoint(qCreatedBy(makeId("Feature1"), EntityType.EDGE), vector(210, 5, 10) * millimeter)',
            radius: "2 * millimeter",
          },
        },
      ],
      plateStep,
    );
    expect(result.features.map((feature) => feature.run?.status)).toEqual(["OK", "OK"]);
    expect(result.changes?.volumeMm3).toBeCloseTo(-(4 - Math.PI) * 10, 0);
  });

  it("chamfers the edge, and lists Onshape's dialog fields for it", () => {
    const result = runPreview(
      runtime,
      [{ native: "chamfer", parameters: { entities: EDGE, width: "2 * millimeter" } }],
      plateStep,
      { inputs: true },
    );
    const [step] = result.features;
    expect(step?.run?.status).toBe("OK");
    expect(step?.spec.typeName).toBe("Chamfer");
    // A 2 mm equal-distance chamfer off a 60 mm edge removes a 2 x 2 mm triangle along it.
    expect(result.changes).toMatchObject({ createdFaces: 1 });
    expect(result.changes?.volumeMm3).toBeCloseTo(-2 * 60, 3);
    // "Measurement" and "Chamfer type" weren't set: Onshape opens them at the person's last choice.
    expect(step?.inputs).toEqual([
      { label: "Entities to chamfer", value: "1 edge", pick: "a" },
      { label: "Measurement", value: "Offset", pick: null },
      { label: "Chamfer type", value: "Equal distance", pick: null },
      { label: "Distance", value: "2 mm", pick: null },
      { label: "Tangent propagation", value: "on", pick: null },
    ]);
  });

  it("propagates a fillet along the tangent chain, as Onshape's Tangent propagation does", () => {
    // Rounding the plate's vertical edge at (100, 60) by 10 mm joins the top edges at x = 100 and
    // y = 60 through an arc: one tangent chain of a 50 mm line, a quarter circle and a 90 mm line.
    const corner =
      'qContainsPoint(qCreatedBy(makeId("Base"), EntityType.EDGE), vector(100, 60, 5) * millimeter)';
    const top = (extra: Record<string, string> = {}) =>
      runPreview(
        runtime,
        [
          { native: "fillet", parameters: { entities: corner, radius: "10 * millimeter" } },
          {
            native: "fillet",
            parameters: {
              entities:
                "qContainsPoint(qEverything(EntityType.EDGE), vector(100, 30, 10) * millimeter)",
              radius: "2 * millimeter",
              ...extra,
            },
          },
        ],
        plateStep,
        { inputs: true },
      );
    const result = top();
    expect(result.features.map((feature) => feature.run?.status)).toEqual(["OK", "OK"]);
    // One face per edge of the chain, from the one edge picked.
    expect(result.changes?.createdFaces).toBe(3);
    // The round removes a sliver of (1 - PI / 4) r^2 along both lines, and around the arc (Pappus)
    // at the sliver's centroid, r (5 / 6 - PI / 4) / (1 - PI / 4) inside the 10 mm radius.
    const r = 2;
    const sliver = (1 - Math.PI / 4) * r * r;
    const centroid = 10 - (r * (5 / 6 - Math.PI / 4)) / (1 - Math.PI / 4);
    expect(result.changes?.volumeMm3).toBeCloseTo(
      -sliver * (50 + 90 + (Math.PI / 2) * centroid),
      2,
    );
    // The card counts what the person picks; the dialog's default propagation does the rest, and
    // its row says why one pick highlights three edges.
    expect(result.features[1]?.inputs).toEqual([
      { label: "Entities to fillet", value: "1 edge", pick: "a" },
      { label: "Tangent propagation", value: "on", pick: null },
      { label: "Measurement", value: "Radius", pick: null },
      { label: "Control", value: "Distance", pick: null },
      { label: "Radius", value: "2 mm", pick: null },
    ]);
    // Turned off, the checkbox is a field to set, since the dialog starts with it on. One edge of
    // a chain alone isn't supported locally, and says so.
    const alone = top({ tangentPropagation: "false" });
    expect(alone.features[1]?.inputs).toContainEqual({
      label: "Tangent propagation",
      value: "off",
      pick: null,
    });
    expect(featureFailure(runtime, alone.features[1]?.run ?? null)).toMatchObject({
      unsupported: true,
    });
  });

  /**
   * A step's `inputs` are what the card tells a person to set in Onshape's dialog. Failure modes:
   * - A label is the input's id (`translationDistance`) and not the dialog's ("Distance").
   * - An enum shows its member (`TWO_OFFSETS`) and not the dialog's name ("Two distances").
   * - A value isn't as the dialog shows it: `0.004 meter`, `30 deg`, `true`, a query's source.
   * - A selection counts the wrong thing, or nothing, when its query resolves in the run.
   * - An input the chosen type hides is listed (`width` under "Two distances"), or the order
   *   isn't the dialog's.
   * - An input Onshape remembers from the person's last feature is left out when the step didn't
   *   set it, so their last choice makes other geometry.
   * - A length or angle left at its default is left out, though Onshape's default follows the
   *   document's units.
   * - A checkbox left off is listed, or one turned off that starts on isn't.
   * - A direction arrow reads `on` like a checkbox, so the person looks for a box to tick.
   * - A dropdown with no label in the dialog is named by a label the person can't find there.
   * - A direction pick reads `1 face`, which doesn't say the face's normal is the direction.
   * - Tangent propagation left on isn't listed, so `1 edge` doesn't explain the chain it rounds.
   * - A hidden input (`defaultsChanged`, `outputType`) is listed.
   */
  describe("dialog inputs", () => {
    const TOP =
      'qContainsPoint(qCreatedBy(makeId("Base"), EntityType.FACE), vector(50, 30, 10) * millimeter)';
    const inputsOf = (native: string, parameters: Record<string, string>) =>
      runPreview(runtime, [{ native, parameters }], plateStep, { inputs: true }).features[0]
        ?.inputs;

    it("leaves them out unless asked, so the file panel's runs don't pay for them", () => {
      const result = runPreview(
        runtime,
        [{ native: "fillet", parameters: { radius: "4 * millimeter" } }],
        plateStep,
      );
      expect(result.features[0]?.inputs).toEqual([]);
    });

    it("lists a fillet's, with the radius it left at Onshape's millimeter default", () => {
      expect(
        inputsOf("fillet", { entities: 'qCreatedBy(makeId("Base"), EntityType.EDGE)' }),
      ).toEqual([
        { label: "Entities to fillet", value: "12 edges", pick: "a" },
        { label: "Tangent propagation", value: "on", pick: null },
        { label: "Measurement", value: "Radius", pick: null },
        { label: "Control", value: "Distance", pick: null },
        { label: "Radius", value: "5 mm", pick: null },
      ]);
    });

    it("lists a chamfer's by its type, whether or not the type runs locally", () => {
      expect(
        inputsOf("chamfer", {
          entities: EDGE,
          chamferType: "ChamferType.TWO_OFFSETS",
          width1: "2 * millimeter",
          width2: "3 * millimeter",
        }),
      ).toEqual([
        { label: "Entities to chamfer", value: "1 edge", pick: "a" },
        { label: "Measurement", value: "Offset", pick: null },
        { label: "Chamfer type", value: "Two distances", pick: null },
        { label: "Distance 1", value: "2 mm", pick: null },
        { label: "Distance 2", value: "3 mm", pick: null },
        { label: "Tangent propagation", value: "on", pick: null },
      ]);
      expect(
        inputsOf("chamfer", {
          entities: EDGE,
          chamferType: "ChamferType.OFFSET_ANGLE",
          width: "2 * millimeter",
          angle: "30 * degree",
          oppositeDirection: "false",
          tangentPropagation: "false",
        }),
      ).toEqual([
        { label: "Entities to chamfer", value: "1 edge", pick: "a" },
        { label: "Measurement", value: "Offset", pick: null },
        { label: "Chamfer type", value: "Distance and angle", pick: null },
        { label: "Distance", value: "2 mm", pick: null },
        { label: "Angle", value: "30°", pick: null },
        { label: "Tangent propagation", value: "off", pick: null },
      ]);
    });

    it("lists a move face's for Translate and for Offset", () => {
      expect(
        inputsOf("moveFace", {
          moveFaces: TOP,
          moveFaceType: "MoveFaceType.TRANSLATE",
          direction: TOP,
          translationDistance: "3 * millimeter",
        }),
      ).toEqual([
        { label: "Faces to move", value: "1 face", pick: "a" },
        { label: "Move face type", value: "Translate", pick: null },
        { label: "Direction", value: "normal to 1 face", pick: "b" },
        { label: "Distance", value: "3 mm", pick: null },
      ]);
      // A line gives its own direction; the arrow left alone isn't a field to set.
      expect(
        inputsOf("moveFace", {
          moveFaces: TOP,
          moveFaceType: "MoveFaceType.TRANSLATE",
          direction: EDGE,
          translationDistance: "3 * millimeter",
          oppositeDirection: "false",
        }),
      ).toContainEqual({ label: "Direction", value: "along 1 edge", pick: "b" });
      expect(
        inputsOf("moveFace", {
          moveFaces: TOP,
          moveFaceType: "MoveFaceType.OFFSET",
          offsetDistance: "3 * millimeter",
          oppositeDirection: "true",
        }),
      ).toEqual([
        { label: "Faces to move", value: "1 face", pick: "a" },
        { label: "Move face type", value: "Offset", pick: null },
        { label: "Distance", value: "3 mm", pick: null },
        { label: "Opposite direction", value: "flipped (click the arrow)", pick: null },
      ]);
    });

    it("lists a shell's, by faces removed and hollow", () => {
      expect(inputsOf("shell", { entities: TOP, thickness: "2 * millimeter" })).toEqual([
        { label: "Faces to remove", value: "1 face", pick: "a" },
        { label: "Shell thickness", value: "2 mm", pick: null },
      ]);
      expect(
        inputsOf("shell", {
          isHollow: "true",
          parts: 'qCreatedBy(makeId("Base"), EntityType.BODY)',
          thickness: "2 * millimeter",
        }),
      ).toEqual([
        { label: "Hollow", value: "on", pick: null },
        { label: "Parts to hollow", value: "1 body", pick: null },
        { label: "Shell thickness", value: "2 mm", pick: null },
      ]);
    });

    it("lists a script feature's the same way, and a variable as typed", () => {
      const slot = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
export enum SlotEnd
{
    annotation { "Name" : "Rounded end" }
    ROUND,
    annotation { "Name" : "Square end" }
    SQUARE
}
annotation { "Feature Type Name" : "Slot" }
export const slot = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Face to cut", "Filter" : EntityType.FACE, "MaxNumberOfPicks" : 1 }
        definition.face is Query;
        annotation { "Name" : "End shape" }
        definition.end is SlotEnd;
        annotation { "Name" : "Slot width" }
        isLength(definition.width, LENGTH_BOUNDS);
        annotation { "Name" : "Slot length" }
        isLength(definition.length, LENGTH_BOUNDS);
        annotation { "Name" : "Through" }
        definition.through is boolean;
    }
    {
        setVariable(context, "made", definition.width);
    });
`;
      const widths = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Widths" }
export const widths = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        setVariable(context, "slotWidth", 6 * millimeter);
    });
`;
      const result = runPreview(
        runtime,
        [
          { path: "widths.fs", source: widths },
          {
            path: "slot.fs",
            source: slot,
            parameters: { face: TOP, end: "SlotEnd.SQUARE", width: "#slotWidth", through: "false" },
          },
        ],
        plateStep,
        { inputs: true },
      );
      expect(result.features.map((feature) => feature.run?.status)).toEqual(["OK", "OK"]);
      expect(result.features[0]?.inputs).toEqual([]);
      expect(result.features[1]?.inputs).toEqual([
        { label: "Face to cut", value: "1 face", pick: "a" },
        { label: "End shape", value: "Square end", pick: null },
        { label: "Slot width", value: "#slotWidth", pick: null },
        { label: "Slot length", value: "25 mm", pick: null },
      ]);
    });
  });

  it("stops on a name that isn't one of Onshape's features", () => {
    expect(() => runPreview(runtime, [{ native: "notAFeature" }], plateStep)).toThrow(
      /notAFeature/,
    );
    // A std function, not a feature.
    expect(() => runPreview(runtime, [{ native: "evaluateQuery" }], plateStep)).toThrow(
      /evaluateQuery/,
    );
    expect(() => runPreview(runtime, [{ native: "../Runtime" }], plateStep)).toThrow(/Runtime/);
  });

  it("reports a failure inside the feature without blaming a user file", () => {
    const result = runPreview(runtime, [fillet(50)], plateStep, { checks: [rounded] });
    expect(result.features[0]?.run?.status).toBe("ERROR");
    const failure = featureFailure(runtime, result.features[0]?.run ?? null);
    expect(failure?.location).toBeNull();
    expect(failure?.message).toMatch(/./);
    expect(result.checks[0]?.passed).toBe(false);
  });
});
