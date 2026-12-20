// @effect-diagnostics nodeBuiltinImport:off - reads the plate fixture from the corpus.
import * as NodeFS from "node:fs";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { runPreview, type PreviewCheck } from "../src/preview/Preview.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";

/**
 * Onshape's Move face on the wall of a hole: growing it (for clearance or edge distance), shrinking
 * it and sliding it, on the corpus plate (x 0..100, y 0..60, z 0..10 mm). Offset moves a face along
 * its outward normal (away from the material), so on a hole's wall it shrinks the hole and the
 * flip arrow (`oppositeDirection`) grows it. Every volume is checked against hand math.
 *
 * Failure modes:
 * - Growing fills the old hole: the plug of empty space inside the old wall has its centre on the
 *   hole's axis, where "which side of the new wall" has no answer, so it's taken for material and
 *   comes back as a loose pin inside the bigger hole (two solids, stopped as "touching pieces").
 * - The wall moves the wrong way: a grow shrinks, or a shrink grows.
 * - The hole's depth changes: a blind hole's floor moves, or a through hole gets a cap.
 * - A counterbore's two walls are confused: growing one moves the other, or its shoulder is lost.
 * - A hole grown toward the plate's edge takes the thin wall beside it away.
 * - Sliding the wall sideways leaves the old hole open, or changes the plate's volume.
 * - A hole grown through the plate's edge, into its counterbore or into the hole beside it leaves
 *   a sliver, a second solid, or the wrong volume.
 * - A countersink's cone moves the wrong way: OpenCascade offsets some cones against the sign it
 *   offsets every other surface by, so a grow shrinks. A cone on a boss must keep moving the right
 *   way.
 * - A countersink's bore is plugged: the cone's new surface, carried on past its tip, comes back
 *   out as a second cone that closes off a stretch of the bore, which is then taken for swept
 *   material and filled (one solid, status OK, volume up by the plug).
 * - A pit is dug under a countersink's floor: the grown cone's tip below the floor is taken for
 *   swept material and removed.
 * - A spherical dimple or closed void grows or shrinks by the wrong amount, or its plug of space
 *   (centred where "which side of the new sphere" has no answer) is filled.
 * - The stop for a body left in pieces no longer fires for the case it was written for (an offset
 *   sphere that comes back as a ball and a shell); `faceOps.e2e.test.ts` holds that case.
 */
const plateStep = NodeFS.readFileSync(new URL("../corpus/bolt-circle/plate.step", import.meta.url));

interface Tool {
  readonly x: number;
  readonly radius: number;
  /** The tool's bottom, in mm above the plate's underside; it always passes the top. */
  readonly from: number;
}

/** A feature making tool bodies with `tools` (FeatureScript using `id`) and cutting them out of the plate. */
const cutWith = (tools: string) => ({
  path: "cut.fs",
  source: `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Cut" }
export const cut = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        ${tools}
        opBoolean(context, id + "cut", {
                "tools" : qCreatedBy(id, EntityType.BODY),
                "targets" : qCreatedBy(makeId("Base"), EntityType.BODY),
                "operationType" : BooleanOperationType.SUBTRACTION });
    });
`,
});

/** A cylinder along z at y = 30 mm, as a tool for {@link cutWith}. */
const cylinder = (tool: Tool, i = 0) => `fCylinder(context, id + "tool${i}", {
                "topCenter" : vector(${tool.x}, 30, 12) * millimeter,
                "bottomCenter" : vector(${tool.x}, 30, ${tool.from}) * millimeter,
                "radius" : ${tool.radius} * millimeter });`;

/** A cone along z at (50, 30) mm between two heights and radii in mm, as a tool or a boss. */
const cone = (top: number, topRadius: number, bottom: number, bottomRadius: number) =>
  `fCone(context, id + "cone", {
                "topCenter" : vector(50, 30, ${top}) * millimeter,
                "bottomCenter" : vector(50, 30, ${bottom}) * millimeter,
                "topRadius" : ${topRadius} * millimeter,
                "bottomRadius" : ${bottomRadius} * millimeter });`;

/** A sphere at x = 50, y = 30 mm, as a tool for {@link cutWith}. */
const sphere = (z: number, radius: number) =>
  `opSphere(context, id + "sphere", {
                "radius" : ${radius} * millimeter,
                "center" : vector(50, 30, ${z}) * millimeter });`;

/** A feature cutting cylinders along z at y = 30 mm out of the plate. */
const cut = (tools: readonly Tool[]) => cutWith(tools.map(cylinder).join("\n        "));

/** The face of a geometry type (`CYLINDER`, `CONE`, `SPHERE`) through a point at y = 30, in mm. */
const faceAt = (type: string, x: number, z: number) =>
  `qContainsPoint(qGeometry(qEverything(EntityType.FACE), GeometryType.${type}), vector(${x}, 30, ${z}) * millimeter)`;

/** The hole wall through a point, in mm. */
const wallAt = (x: number, z: number) => faceAt("CYLINDER", x, z);

/** Move face offsetting `wall` by `mm`; `grow` moves it into the material (Onshape's flip arrow). */
const offset = (wall: string, mm: number, grow: boolean) => ({
  native: "moveFace",
  parameters: {
    moveFaces: wall,
    moveFaceType: "MoveFaceType.OFFSET",
    offsetDistance: `${mm} * millimeter`,
    oppositeDirection: `${grow}`,
  },
});

/** The radius of the wall through a point, as a check that it is `mm`. */
const radiusIs = (x: number, z: number, mm: number): PreviewCheck => ({
  label: `The wall at x = ${x} has a ${mm} mm radius`,
  measure: `evSurfaceDefinition(context, { "face" : ${wallAt(x, z)} }).radius`,
  atLeast: `${mm - 1e-6} * millimeter`,
  atMost: `${mm + 1e-6} * millimeter`,
});

/** A check that the face of a geometry type passes through a point at y = 30, in mm. */
const passesThrough = (type: string, x: number, z: number): PreviewCheck => ({
  label: `The ${type.toLowerCase()} passes through x = ${x}, z = ${z}`,
  measure: `evDistance(context, { "side0" : qGeometry(qEverything(EntityType.FACE), GeometryType.${type}), "side1" : vector(${x}, 30, ${z}) * millimeter }).distance`,
  atMost: "0.000001 * millimeter",
});

/** The volume a wall of `depth` takes with it going from radius `from` to `to`, in mm^3. */
const ring = (from: number, to: number, depth: number) => Math.PI * (to * to - from * from) * depth;

/** The volume of a cone's frustum between two radii, in mm^3. */
const frustum = (a: number, b: number, height: number) =>
  (Math.PI * height * (a * a + a * b + b * b)) / 3;

/** The area of a circle of `radius` beyond a chord `distance` from its center, in mm^2. */
const segment = (radius: number, distance: number) =>
  radius * radius * Math.acos(distance / radius) -
  distance * Math.sqrt(radius * radius - distance * distance);

/** The volume of a ball, in mm^3. */
const ball = (radius: number) => (4 / 3) * Math.PI * radius ** 3;

let runtime: FeatureScriptRuntime;
beforeAll(async () => {
  runtime = await FeatureScriptRuntime.withGeometry();
});

/** Runs `steps` on the plate and expects them all to work and leave one solid. */
function run(steps: Parameters<typeof runPreview>[1], checks: readonly PreviewCheck[] = []) {
  const result = runPreview(runtime, steps, plateStep, { checks });
  expect(result.features.map((feature) => feature.run?.status)).toEqual(steps.map(() => "OK"));
  expect(result.solids).toHaveLength(1);
  for (const check of result.checks) expect(check, check.label).toMatchObject({ passed: true });
  return result;
}

describe("move face on a hole wall", () => {
  const through = cut([{ x: 50, radius: 3, from: -2 }]);

  it.each([0.5, 0.1])("grows a through hole by %s mm", (by) => {
    const result = run([through, offset(wallAt(53, 5), by, true)], [radiusIs(53 + by, 5, 3 + by)]);
    expect(result.changes?.volumeMm3).toBeCloseTo(-ring(3, 3 + by, 10), 3);
    // The plate's six faces and the wall: no cap, no pin.
    expect(result.solids[0]?.faces).toBe(7);
  });

  it("shrinks a through hole", () => {
    const result = run([through, offset(wallAt(53, 5), 0.5, false)], [radiusIs(52.5, 5, 2.5)]);
    expect(result.changes?.volumeMm3).toBeCloseTo(ring(2.5, 3, 10), 3);
    expect(result.solids[0]?.faces).toBe(7);
  });

  it("grows a blind hole's wall and leaves its floor where it was", () => {
    const blind = cut([{ x: 50, radius: 3, from: 4 }]);
    const result = run([blind, offset(wallAt(53, 7), 0.5, true)], [radiusIs(53.5, 7, 3.5)]);
    expect(result.changes?.volumeMm3).toBeCloseTo(-ring(3, 3.5, 6), 3);
    expect(result.solids[0]?.faces).toBe(8);
  });

  it("grows a hole 1 mm from the plate's edge", () => {
    const nearEdge = cut([{ x: 96, radius: 3, from: -2 }]);
    const result = run([nearEdge, offset(wallAt(93, 5), 0.5, true)], [radiusIs(92.5, 5, 3.5)]);
    expect(result.changes?.volumeMm3).toBeCloseTo(-ring(3, 3.5, 10), 3);
    expect(result.solids[0]?.faces).toBe(7);
  });

  it("grows a hole through the plate's edge", () => {
    const nearEdge = cut([{ x: 96, radius: 3, from: -2 }]);
    const result = run([nearEdge, offset(wallAt(93, 5), 2, true)], [radiusIs(91, 5, 5)]);
    // The 5 mm hole, less the part of it past the edge 4 mm from its axis.
    expect(result.changes?.volumeMm3).toBeCloseTo(
      -(Math.PI * 25 - segment(5, 4) - Math.PI * 9) * 10,
      3,
    );
  });

  it("grows two holes until they merge", () => {
    const pair = cut([
      { x: 50, radius: 3, from: -2 },
      { x: 57, radius: 3, from: -2 },
    ]);
    const both = `qUnion([${wallAt(47, 5)}, ${wallAt(60, 5)}])`;
    const result = run([pair, offset(both, 1, true)]);
    // Two 4 mm holes 7 mm apart share a lens: two segments 3.5 mm from each axis.
    expect(result.changes?.volumeMm3).toBeCloseTo(
      -(2 * Math.PI * 16 - 2 * segment(4, 3.5) - 2 * Math.PI * 9) * 10,
      3,
    );
  });

  describe("on a counterbored hole", () => {
    // A 3 mm bore through the plate under a 5 mm counterbore 4 mm deep.
    const counterbored = cut([
      { x: 50, radius: 3, from: -2 },
      { x: 50, radius: 5, from: 6 },
    ]);

    it("grows the bore under the counterbore", () => {
      const result = run(
        [counterbored, offset(wallAt(53, 3), 0.5, true)],
        [radiusIs(53.5, 3, 3.5), radiusIs(55, 8, 5)],
      );
      expect(result.changes?.volumeMm3).toBeCloseTo(-ring(3, 3.5, 6), 3);
      expect(result.solids[0]?.faces).toBe(9);
    });

    it("grows the counterbore over the bore", () => {
      const result = run(
        [counterbored, offset(wallAt(55, 8), 0.5, true)],
        [radiusIs(55.5, 8, 5.5), radiusIs(53, 3, 3)],
      );
      expect(result.changes?.volumeMm3).toBeCloseTo(-ring(5, 5.5, 4), 3);
      expect(result.solids[0]?.faces).toBe(9);
    });

    it("grows the bore to the counterbore's radius", () => {
      const result = run([counterbored, offset(wallAt(53, 3), 2, true)], [radiusIs(55, 3, 5)]);
      expect(result.changes?.volumeMm3).toBeCloseTo(-ring(3, 5, 6), 3);
    });
  });

  describe("on a countersunk hole", () => {
    // A 3 mm bore under a 45 degree countersink 3 mm deep: radius z - 4 from z = 7 to the top.
    const countersunk = cutWith(`${cylinder({ x: 50, radius: 3, from: -2 })}
        ${cone(10, 6, 7, 3)}`);
    const sink = faceAt("CONE", 54.5, 8.5);
    // An offset of 0.5 mm moves the cone's wall 0.5 * sqrt(2) along the plate.
    const s = 0.5 * Math.SQRT2;

    it("grows the countersink and leaves the bore open", () => {
      const result = run(
        [countersunk, offset(sink, 0.5, true)],
        [passesThrough("CONE", 55 + s, 9), radiusIs(53, 3, 3)],
      );
      // The cone is now radius z - 4 + s: it meets the bore s lower and the top s wider.
      expect(result.changes?.volumeMm3).toBeCloseTo(
        -(frustum(6 + s, 3, 3 + s) - frustum(6, 3, 3) - Math.PI * 9 * s),
        3,
      );
      expect(result.solids[0]?.faces).toBe(8);
    });

    it("shrinks the countersink and leaves the bore open", () => {
      const result = run(
        [countersunk, offset(sink, 0.5, false)],
        [passesThrough("CONE", 55 - s, 9), radiusIs(53, 3, 3)],
      );
      expect(result.changes?.volumeMm3).toBeCloseTo(
        frustum(6, 3, 3) - frustum(6 - s, 3, 3 - s) - Math.PI * 9 * s,
        3,
      );
      expect(result.solids[0]?.faces).toBe(8);
    });
  });

  describe("on a cone", () => {
    const s = 0.5 * Math.SQRT2;
    // A blind countersink: radius z - 4 from a flat floor at z = 7 to the top.
    const pocket = cutWith(cone(10, 6, 7, 3));
    // A boss on the plate's top: radius 16 - z from z = 10 to 14.
    const boss = {
      path: "boss.fs",
      source: `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Boss" }
export const boss = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        ${cone(14, 2, 10, 6)}
        opBoolean(context, id + "join", {
                "tools" : qUnion([qCreatedBy(makeId("Base"), EntityType.BODY), qCreatedBy(id, EntityType.BODY)]),
                "operationType" : BooleanOperationType.UNION });
    });
`,
    };

    it("offsets a concave cone along its outward normal, into the pocket", () => {
      const result = run(
        [pocket, offset(faceAt("CONE", 54.5, 8.5), 0.5, false)],
        [passesThrough("CONE", 55 - s, 9)],
      );
      expect(result.changes?.volumeMm3).toBeCloseTo(frustum(6, 3, 3) - frustum(6 - s, 3 - s, 3), 3);
      expect(result.solids[0]?.faces).toBe(8);
    });

    it("offsets a concave cone against its normal and leaves the floor flat", () => {
      const result = run(
        [pocket, offset(faceAt("CONE", 54.5, 8.5), 0.5, true)],
        [passesThrough("CONE", 55 + s, 9)],
      );
      expect(result.changes?.volumeMm3).toBeCloseTo(
        -(frustum(6 + s, 3 + s, 3) - frustum(6, 3, 3)),
        3,
      );
      expect(result.solids[0]?.faces).toBe(8);
    });

    it.each([
      { grow: false, volume: frustum(6 + s, 2 + s, 4) - frustum(6, 2, 4) },
      { grow: true, volume: -(frustum(6, 2, 4) - frustum(6 - s, 2 - s, 4)) },
    ])("offsets a boss's cone (opposite direction $grow)", ({ grow, volume }) => {
      const result = run([boss, offset(faceAt("CONE", 54, 12), 0.5, grow)]);
      expect(result.changes?.volumeMm3).toBeCloseTo(volume, 3);
    });
  });

  describe("on a sphere", () => {
    it("grows a dimple in the plate's top", () => {
      const dimple = cutWith(sphere(10, 4));
      const result = run([dimple, offset(faceAt("SPHERE", 50, 6), 1, true)]);
      expect(result.changes?.volumeMm3).toBeCloseTo(-(ball(5) - ball(4)) / 2, 3);
    });

    it("grows a closed void", () => {
      const result = run([cutWith(sphere(5, 2)), offset(faceAt("SPHERE", 50, 3), 1, true)]);
      expect(result.changes?.volumeMm3).toBeCloseTo(-(ball(3) - ball(2)), 3);
    });

    it("shrinks a closed void", () => {
      const result = run([cutWith(sphere(5, 3)), offset(faceAt("SPHERE", 50, 2), 1, false)]);
      expect(result.changes?.volumeMm3).toBeCloseTo(ball(3) - ball(2), 3);
    });
  });

  it("slides a through hole 2 mm along the plate", () => {
    const result = run(
      [
        through,
        {
          native: "moveFace",
          parameters: {
            moveFaces: wallAt(53, 5),
            moveFaceType: "MoveFaceType.TRANSLATE",
            // The plate's face at x = 100: its normal is +x.
            direction:
              'qContainsPoint(qCreatedBy(makeId("Base"), EntityType.FACE), vector(100, 30, 5) * millimeter)',
            translationDistance: "2 * millimeter",
          },
        },
      ],
      [radiusIs(55, 5, 3)],
    );
    expect(result.changes?.volumeMm3).toBeCloseTo(0, 3);
    expect(result.solids[0]?.faces).toBe(7);
  });
});
