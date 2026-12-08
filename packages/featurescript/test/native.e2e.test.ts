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
