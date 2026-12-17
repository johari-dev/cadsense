// @effect-diagnostics nodeBuiltinImport:off - reads the plate fixture and the written GLB.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { touchedMeshes } from "../src/geometry/Change.ts";
import { runPreview, writePreview, type PreviewStep } from "../src/preview/Preview.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";

/**
 * The change a previewed feature makes, for a viewer to draw over the model: the edges that go
 * away (dashed "was here"), the edges it makes, and the material it adds.
 *
 * Failure modes:
 * - Edges the feature left alone are reported gone or made, so the whole model lights up.
 * - An edge it lengthened or shortened is reported along the part that stayed.
 * - A feature that only moves faces (Move face creates none) reports nothing.
 * - Added material is missing, or a feature that only removes material (a fillet) reports some.
 * - A failed feature, rolled back, reports a change.
 * - A change to a body of many edges reports nothing, because comparing them was given up on.
 * - The comparison runs when nobody asked (the file panel's runs pay for it), or changes what the
 *   preview reports: solids, volume, meshes.
 * - The written GLB has no change to draw, or a viewer can't tell its parts apart.
 * - A circle is drawn through a few points (a diamond): an edge a face edit left a coarse mesh on
 *   is drawn by that mesh, not the one the model is drawn with.
 */
const plateStep = NodeFS.readFileSync(new URL("../corpus/bolt-circle/plate.step", import.meta.url));
// The plate spans x 0..100, y 0..60 and z 0..10 mm.
/** A through-hole of `radius` mm at (80, 30). */
const holeOf = (radius: number) => `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Hole" }
export const hole = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        fCylinder(context, id + "tool", { "topCenter" : vector(80, 30, 12) * millimeter, "bottomCenter" : vector(80, 30, -2) * millimeter, "radius" : ${radius} * millimeter });
        opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : qCreatedBy(makeId("Base"), EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
    });
`;
const hole = holeOf(3);
const base = (kind: string, at: string) =>
  `qContainsPoint(qCreatedBy(makeId("Base"), EntityType.${kind}), vector(${at}) * millimeter)`;
const ALONG_X = base("EDGE", "50, 0, 0");
const moveFace = (faces: string, mm: number, opposite: boolean): PreviewStep => ({
  native: "moveFace",
  parameters: {
    moveFaces: faces,
    moveFaceType: "MoveFaceType.TRANSLATE",
    direction: ALONG_X,
    translationDistance: `${mm} * millimeter`,
    oppositeDirection: String(opposite),
  },
});

/** Total length of line segments (six numbers each), in mm. */
const lengthMm = (segments: Float32Array) => {
  let total = 0;
  for (let i = 0; i < segments.length; i += 6)
    total += Math.hypot(
      segments[i + 3]! - segments[i]!,
      segments[i + 4]! - segments[i + 1]!,
      segments[i + 5]! - segments[i + 2]!,
    );
  return total * 1000;
};
/** Total area of indexed triangles, in mm^2, and their bounds along x in mm. */
const surface = (mesh: { positions: Float32Array; indices: Uint32Array }) => {
  const p = (i: number) => [0, 1, 2].map((k) => mesh.positions[mesh.indices[i]! * 3 + k]!);
  let area = 0;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const [a, b, c] = [p(i), p(i + 1), p(i + 2)];
    const u = b.map((n, k) => n - a[k]!);
    const v = c.map((n, k) => n - a[k]!);
    area +=
      Math.hypot(
        u[1]! * v[2]! - u[2]! * v[1]!,
        u[2]! * v[0]! - u[0]! * v[2]!,
        u[0]! * v[1]! - u[1]! * v[0]!,
      ) / 2;
  }
  const xs = [...mesh.positions].filter((_, i) => i % 3 === 0).map((x) => x * 1000);
  return { areaMm2: area * 1e6, minX: Math.min(...xs), maxX: Math.max(...xs) };
};
// Edges are compared in pieces about half a millimeter long, so each place an edge starts or stops
// changing is found to within a piece.
const near = (actual: number, expected: number, slack: number) =>
  expect(
    Math.abs(actual - expected),
    `${actual} is not within ${slack} of ${expected}`,
  ).toBeLessThan(slack);

let runtime: FeatureScriptRuntime;
beforeAll(async () => {
  runtime = await FeatureScriptRuntime.withGeometry();
});
const run = (steps: readonly PreviewStep[], change = true) =>
  runPreview(runtime, steps, plateStep, { change });

describe("the change a previewed feature makes", () => {
  it("draws an extended end as its old edges gone, its new ones made, and a slab added", () => {
    // Whichever way the edge runs, one of the two directions lengthens the plate.
    const end = base("FACE", "100, 30, 5");
    const result = [false, true]
      .map((opposite) => run([moveFace(end, 6, opposite)]))
      .find((candidate) => (candidate.changes?.volumeMm3 ?? 0) > 0)!;
    expect(result.changes?.volumeMm3).toBeCloseTo(3600, 0);
    const change = result.change!;
    // The old end's rectangle: two 60 mm edges and two 10 mm ones. The long sides only grew, so
    // nothing of them is gone.
    near(lengthMm(change.gone), 140, 3);
    // The new end's rectangle and the four 6 mm pieces the long sides grew by.
    near(lengthMm(change.made), 164, 5);
    const slab = surface(change.added!);
    near(slab.areaMm2, 2 * (6 * 60 + 6 * 10 + 60 * 10), 1);
    near(slab.minX, 100, 0.01);
    near(slab.maxX, 106, 0.01);
    // Where to point at: the middle of what changed.
    near(change.at[0] * 1000, 103, 0.5);
    near(change.at[1] * 1000, 30, 0.5);
  });

  it("reports a hole a Move face moved, though the feature creates no faces", () => {
    const wall =
      'qGeometry(qCreatedBy(makeId("Feature1"), EntityType.FACE), GeometryType.CYLINDER)';
    const result = run([{ path: "hole.fs", source: hole }, moveFace(wall, 8, false)]);
    expect(result.features.map((feature) => feature.run?.status)).toEqual(["OK", "OK"]);
    expect(result.changes?.createdFaces).toBe(0);
    const change = result.change!;
    const rims = 2 * 2 * Math.PI * 3;
    near(lengthMm(change.gone), rims, 1);
    near(lengthMm(change.made), rims, 1);
    // The old hole, filled: a 3 mm cylinder 10 mm tall.
    near(surface(change.added!).areaMm2, 2 * Math.PI * 3 * 10 + 2 * Math.PI * 9, 2);
  });

  it("draws a resized hole's rims as circles, top and bottom, gone and made", () => {
    // A 16 mm hole shrunk to 8 mm by offsetting its wall. The edit meshes faces coarsely to pick
    // points on them, and the new rims were once drawn through that mesh's four nodes.
    const wall =
      'qGeometry(qCreatedBy(makeId("Feature1"), EntityType.FACE), GeometryType.CYLINDER)';
    const result = run([
      { path: "hole.fs", source: holeOf(8) },
      {
        native: "moveFace",
        parameters: {
          moveFaces: wall,
          moveFaceType: "MoveFaceType.OFFSET",
          offsetDistance: "4 * millimeter",
        },
      },
    ]);
    expect(result.features.map((feature) => feature.run?.status)).toEqual(["OK", "OK"]);
    const change = result.change!;
    /** The segments of the rim at height `z` mm: how many, and how far their chords leave it. */
    const rim = (segments: Float32Array, z: number, radius: number) => {
      let count = 0,
        deviation = 0;
      for (let i = 0; i < segments.length; i += 6) {
        const [ax, ay, az, bx, by, bz] = [...segments.subarray(i, i + 6)].map((n) => n * 1000);
        if (Math.abs(az! - z) > 1e-3 || Math.abs(bz! - z) > 1e-3) continue;
        count++;
        // A chord is furthest from its circle at its middle, and nearest at its ends.
        for (const [x, y] of [
          [ax!, ay!],
          [bx!, by!],
          [(ax! + bx!) / 2, (ay! + by!) / 2],
        ])
          deviation = Math.max(deviation, Math.abs(Math.hypot(x! - 80, y! - 30) - radius));
      }
      return { count, deviationMm: deviation };
    };
    for (const z of [0, 10]) {
      for (const [segments, radius] of [
        [change.gone, 8],
        [change.made, 4],
      ] as const) {
        const drawn = rim(segments, z, radius);
        // Within the mesher's deflection (0.05 mm) of the circle, which takes some 20 chords.
        expect(drawn.deviationMm, `radius ${radius} at z ${z}`).toBeLessThan(0.06);
        expect(drawn.count, `radius ${radius} at z ${z}`).toBeGreaterThan(20);
      }
    }
    near(lengthMm(change.gone), 2 * 2 * Math.PI * 8, 1);
    near(lengthMm(change.made), 2 * 2 * Math.PI * 4, 1);
  });

  it("adds no material for a fillet, and marks only the edges it trimmed", () => {
    const result = run([
      {
        native: "fillet",
        parameters: { entities: base("EDGE", "100, 30, 10"), radius: "4 * millimeter" },
      },
    ]);
    const change = result.change!;
    expect(change.added).toBeNull();
    // The sharp 60 mm edge, and 4 mm off each of the four edges that met its ends.
    near(lengthMm(change.gone), 60 + 4 * 4, 4);
    // Two 60 mm tangent edges and two quarter circles of radius 4.
    near(lengthMm(change.made), 120 + Math.PI * 4, 3);
  });

  it("reports nothing for a failed feature, and nothing unless asked", () => {
    const failed = run([
      {
        native: "fillet",
        parameters: { entities: base("EDGE", "100, 30, 10"), radius: "50 * millimeter" },
      },
    ]);
    expect(failed.features[0]?.run?.status).toBe("ERROR");
    expect(failed.change).toBeNull();
    const asked = run([{ path: "hole.fs", source: hole }]);
    const unasked = run([{ path: "hole.fs", source: hole }], false);
    expect(unasked.change).toBeNull();
    // Asking changes nothing else the preview reports.
    expect(asked.solids).toEqual(unasked.solids);
    expect(asked.changes).toEqual(unasked.changes);
    expect(asked.meshes.length).toBe(unasked.meshes.length);
    // A new hole: two rims made, nothing gone, nothing added.
    expect(asked.change!.gone.length).toBe(0);
    near(lengthMm(asked.change!.made), 2 * 2 * Math.PI * 3, 1);
    expect(asked.change!.added).toBeNull();
  });

  it("compares only the bodies the feature touched", () => {
    // Failure modes: every body's edges are compared (on a robot of hundreds of bodies, nearly
    // all of them untouched), or a touched body is skipped and its change lost.
    const cube = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Cube" }
export const cube = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        fCuboid(context, id + "c", { "corner1" : vector(200, 0, 0) * millimeter, "corner2" : vector(210, 10, 10) * millimeter });
    });
`;
    const alone = run([{ path: "hole.fs", source: hole }]);
    const steps = [
      { path: "cube.fs", source: cube },
      { path: "hole.fs", source: hole },
    ];
    const withCube = runPreview(runtime, steps, plateStep, { change: true, before: true });
    expect(withCube.solids).toHaveLength(2);
    // The cube is one mesh, shared by the model before and after; the plate is not.
    const touched = touchedMeshes(withCube.meshes, withCube.meshesBefore!);
    expect(touched.map((mesh) => mesh.bodyId)).toEqual(
      withCube.meshes.filter((mesh) => mesh.name.startsWith("Base")).map((mesh) => mesh.bodyId),
    );
    expect(touched).toHaveLength(1);
    expect(touchedMeshes(withCube.meshesBefore!, withCube.meshes)).toHaveLength(1);
    // The change is the hole's, as without the cube.
    near(lengthMm(withCube.change!.made), lengthMm(alone.change!.made), 0.01);
    expect(withCube.change!.gone.length).toBe(0);
    expect(withCube.change!.added).toBeNull();
  });

  it("reports the change to a body of many edges, all of it", () => {
    // A plate of 144 holes is some 10,000 drawn edge segments. Comparing each against each was
    // once given up on at that size, and the fix drew as no change at all.
    const n = 12;
    const holes = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Holes" }
export const holes = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        var tools = [];
        for (var i = 0; i < ${n}; i += 1)
            for (var j = 0; j < ${n}; j += 1)
            {
                const x = 5 + 80 * i / ${n - 1};
                const y = 5 + 50 * j / ${n - 1};
                tools = append(tools, qCreatedBy(id + ("t" ~ i ~ "_" ~ j), EntityType.BODY));
                fCylinder(context, id + ("t" ~ i ~ "_" ~ j), { "topCenter" : vector(x, y, 12) * millimeter, "bottomCenter" : vector(x, y, -2) * millimeter, "radius" : 1.2 * millimeter });
            }
        opBoolean(context, id + "cut", { "tools" : qUnion(tools), "targets" : qCreatedBy(makeId("Base"), EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
    });
`;
    const lift = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Lift" }
export const lift = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        opTransform(context, id + "move", { "bodies" : qCreatedBy(makeId("Base"), EntityType.BODY), "transform" : transform(vector(0, 0, 0.5) * millimeter) });
    });
`;
    const result = run([
      { path: "holes.fs", source: holes },
      { path: "lift.fs", source: lift },
    ]);
    expect(result.features.map((feature) => feature.run?.status)).toEqual(["OK", "OK"]);
    const drawn = result.meshes.reduce((sum, mesh) => sum + (mesh.outline?.edges.length ?? 0), 0);
    expect(drawn / 6).toBeGreaterThan(10_000);
    const change = result.change!;
    // Lifted half a millimeter, every edge is off its old place but the four upright ones, which
    // slide along themselves: 0.5 mm of each is gone at the bottom and made at the top.
    expect(change.gone.length).toBe(drawn);
    expect(change.made.length).toBe(drawn);
    const moved = 2 * 2 * (100 + 60) + 4 * 0.5 + n * n * 2 * 2 * Math.PI * 1.2;
    near(lengthMm(change.gone), moved, 6);
    near(lengthMm(change.made), moved, 6);
    near(change.at[2] * 1000, 5.25, 0.01);
  }, 20_000);

  it("writes the change into the GLB as one overlay node a viewer can tell apart", () => {
    const wall =
      'qGeometry(qCreatedBy(makeId("Feature1"), EntityType.FACE), GeometryType.CYLINDER)';
    const result = run([{ path: "hole.fs", source: hole }, moveFace(wall, 8, false)]);
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-change-"));
    try {
      writePreview(result, dir);
      const glb = NodeFS.readFileSync(NodePath.join(dir, "result.glb"));
      const json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8")) as {
        nodes: { mesh: number; extras: { change?: boolean; overlay?: boolean; at?: number[] } }[];
        meshes: { primitives: { material: number; mode?: number }[] }[];
        materials: { extras?: { change?: string } }[];
      };
      const nodes = json.nodes.filter((node) => node.extras.change === true);
      expect(nodes).toHaveLength(1);
      // Not part of the model: nothing to pick.
      expect(nodes[0]!.extras.overlay).toBe(true);
      expect(nodes[0]!.extras.at).toHaveLength(3);
      const kinds = json.meshes[nodes[0]!.mesh]!.primitives.map((primitive) => [
        json.materials[primitive.material]!.extras?.change,
        primitive.mode ?? 4,
      ]);
      expect(kinds).toEqual([
        ["added", 4],
        ["gone", 1],
        ["made", 1],
      ]);
      // A run nobody asked a change of writes the model alone.
      writePreview(run([{ path: "hole.fs", source: hole }], false), dir);
      const plain = NodeFS.readFileSync(NodePath.join(dir, "result.glb"));
      expect(plain.subarray(20, 20 + plain.readUInt32LE(12)).toString("utf8")).not.toContain(
        '"change"',
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
