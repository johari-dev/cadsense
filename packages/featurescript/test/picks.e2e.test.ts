// @effect-diagnostics nodeBuiltinImport:off - reads the plate fixture and the written GLB.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { runPreview, writePreview, type PreviewStep } from "../src/preview/Preview.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";

/**
 * What to select in Onshape: each selection of the last step that picks faces or edges of the
 * model gets a letter (`a`, `b`, ... in dialog order), which the card shows beside the input and
 * the preview draws on the faces and edges, as the model was before the step.
 *
 * Failure modes:
 * - A selection that picks a body, a vertex or nothing gets a letter, so the card names a badge
 *   the model doesn't show.
 * - An earlier step's selections get letters, though the person picks only on the last one.
 * - Letters skip (`a`, `c`) or follow the spec's order and not the dialog's rows.
 * - The drawn geometry is the model after the step (a moved face drawn where it went), or another
 *   face or edge than the one picked: the face index of another body, an edge's neighbors.
 * - A face pick draws edges, or an edge pick faces.
 * - The badge sits off the geometry: the middle of a hole's wall is on its axis, in the air.
 * - Asking for no change still costs the drawing, or drops the letters from the inputs.
 * - The GLB doesn't say which primitive draws which letter, or where its badge goes.
 */
const plateStep = NodeFS.readFileSync(new URL("../corpus/bolt-circle/plate.step", import.meta.url));
// The plate spans x 0..100, y 0..60 and z 0..10 mm.
const base = (kind: string, at: string) =>
  `qContainsPoint(qCreatedBy(makeId("Base"), EntityType.${kind}), vector(${at}) * millimeter)`;
/** A 3 mm through-hole at (80, 30). */
const hole = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
annotation { "Feature Type Name" : "Hole" }
export const hole = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        fCylinder(context, id + "tool", { "topCenter" : vector(80, 30, 12) * millimeter, "bottomCenter" : vector(80, 30, -2) * millimeter, "radius" : 3 * millimeter });
        opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : qCreatedBy(makeId("Base"), EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
    });
`;
const WALL = 'qGeometry(qCreatedBy(makeId("Feature1"), EntityType.FACE), GeometryType.CYLINDER)';
/** The hole's wall moved 8 mm along the plate's end face's normal (x). */
const moveWall: PreviewStep = {
  native: "moveFace",
  parameters: {
    moveFaces: WALL,
    moveFaceType: "MoveFaceType.TRANSLATE",
    direction: base("FACE", "100, 30, 5"),
    translationDistance: "8 * millimeter",
  },
};
const filletEdge: PreviewStep = {
  native: "fillet",
  parameters: { entities: base("EDGE", "100, 30, 10"), radius: "4 * millimeter" },
};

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
/** Total area of indexed triangles in mm^2, and their bounds in mm. */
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
  const axis = (k: number) =>
    [...mesh.positions].filter((_, i) => i % 3 === k).map((n) => n * 1000);
  const span = (k: number) => [Math.min(...axis(k)), Math.max(...axis(k))];
  return { areaMm2: area * 1e6, x: span(0), y: span(1), z: span(2) };
};
const near = (actual: number, expected: number, slack: number) =>
  expect(
    Math.abs(actual - expected),
    `${actual} is not within ${slack} of ${expected}`,
  ).toBeLessThan(slack);

let runtime: FeatureScriptRuntime;
beforeAll(async () => {
  runtime = await FeatureScriptRuntime.withGeometry();
});

describe("what to select in Onshape", () => {
  it("letters a fillet's one edge and draws that edge, with no faces", () => {
    const result = runPreview(runtime, [filletEdge], plateStep, { inputs: true, change: true });
    expect(result.features[0]?.run?.status).toBe("OK");
    expect(result.features[0]?.inputs).toEqual([
      { label: "Entities to fillet", value: "1 edge", pick: "a" },
      { label: "Tangent propagation", value: "on", pick: null },
      { label: "Measurement", value: "Radius", pick: null },
      { label: "Control", value: "Distance", pick: null },
      { label: "Radius", value: "4 mm", pick: null },
    ]);
    const picks = result.change?.picks ?? [];
    expect(picks.map(({ letter, label }) => ({ letter, label }))).toEqual([
      { letter: "a", label: "Entities to fillet" },
    ]);
    const [edge] = picks;
    expect(edge?.faces).toBeNull();
    // The sharp 60 mm edge along y at x = 100, z = 10, as it was before the fillet rounded it.
    near(lengthMm(edge!.edges), 60, 0.01);
    for (let i = 0; i < edge!.edges.length; i += 3) {
      near(edge!.edges[i]! * 1000, 100, 0.01);
      near(edge!.edges[i + 2]! * 1000, 10, 0.01);
    }
    // The badge sits on the edge, at its middle.
    near(edge!.at[0] * 1000, 100, 0.01);
    near(edge!.at[1] * 1000, 30, 0.5);
    near(edge!.at[2] * 1000, 10, 0.01);
  });

  it("letters a move face's faces and direction, drawn as they were before it", () => {
    const result = runPreview(runtime, [{ path: "hole.fs", source: hole }, moveWall], plateStep, {
      inputs: true,
      change: true,
    });
    expect(result.features.map((feature) => feature.run?.status)).toEqual(["OK", "OK"]);
    // The person picks only on the last step.
    expect(result.features[0]?.inputs).toEqual([]);
    expect(result.features[1]?.inputs).toEqual([
      { label: "Faces to move", value: "1 face", pick: "a" },
      { label: "Move face type", value: "Translate", pick: null },
      { label: "Direction", value: "normal to 1 face", pick: "b" },
      { label: "Distance", value: "8 mm", pick: null },
    ]);
    const picks = result.change?.picks ?? [];
    expect(picks.map(({ letter, label }) => ({ letter, label }))).toEqual([
      { letter: "a", label: "Faces to move" },
      { letter: "b", label: "Direction" },
    ]);
    const [wall, direction] = picks;
    // The wall where it was, around (80, 30), not where the step moved it (88, 30).
    const drawnWall = surface(wall!.faces!);
    near(drawnWall.areaMm2, 2 * Math.PI * 3 * 10, 1);
    near(drawnWall.x[0]!, 77, 0.1);
    near(drawnWall.x[1]!, 83, 0.1);
    expect(wall!.edges.length).toBe(0);
    // On the wall, not on its axis.
    near(Math.hypot(wall!.at[0] * 1000 - 80, wall!.at[1] * 1000 - 30), 3, 0.06);
    near(wall!.at[2] * 1000, 5, 1);
    // The end face at x = 100, 60 by 10 mm.
    const drawnEnd = surface(direction!.faces!);
    near(drawnEnd.areaMm2, 600, 0.01);
    near(drawnEnd.x[0]!, 100, 0.01);
    near(drawnEnd.x[1]!, 100, 0.01);
    expect(direction!.edges.length).toBe(0);
    near(direction!.at[0] * 1000, 100, 0.01);
  });

  it("letters no body, vertex or empty pick, and only the picks that hit faces or edges", () => {
    const result = runPreview(
      runtime,
      [
        {
          native: "shell",
          parameters: {
            isHollow: "true",
            parts: 'qCreatedBy(makeId("Base"), EntityType.BODY)',
            thickness: "2 * millimeter",
          },
        },
      ],
      plateStep,
      { inputs: true, change: true },
    );
    expect(result.features[0]?.inputs).toContainEqual({
      label: "Parts to hollow",
      value: "1 body",
      pick: null,
    });
    expect(result.change?.picks ?? []).toEqual([]);
    // A vertex picked as a fillet's entity resolves to no face or edge.
    const vertex = runPreview(
      runtime,
      [
        {
          native: "chamfer",
          parameters: {
            entities: `qUnion([${base("VERTEX", "100, 60, 10")}, ${base("EDGE", "100, 30, 10")}])`,
            width: "1 * millimeter",
          },
        },
      ],
      plateStep,
      { inputs: true },
    );
    // A mixed pick is lettered for its edge.
    expect(vertex.features[0]?.inputs[0]).toEqual({
      label: "Entities to chamfer",
      value: "1 edge, 1 vertex",
      pick: "a",
    });
  });

  it("letters the inputs without a change asked for, and draws nothing then", () => {
    const result = runPreview(runtime, [filletEdge], plateStep, { inputs: true });
    expect(result.change).toBeNull();
    expect(result.features[0]?.inputs[0]).toEqual({
      label: "Entities to fillet",
      value: "1 edge",
      pick: "a",
    });
    // Without inputs, a change has no picks to draw.
    expect(runPreview(runtime, [filletEdge], plateStep, { change: true }).change?.picks).toEqual(
      [],
    );
  });

  it("writes each pick into the GLB as its own primitives, material and badge", () => {
    const result = runPreview(runtime, [{ path: "hole.fs", source: hole }, moveWall], plateStep, {
      inputs: true,
      change: true,
    });
    const fillet = runPreview(runtime, [filletEdge], plateStep, { inputs: true, change: true });
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-picks-"));
    type Gltf = {
      nodes: {
        mesh: number;
        extras: {
          change?: boolean;
          picks?: { letter: string; label: string; at: number[] }[];
        };
      }[];
      meshes: {
        primitives: {
          material: number;
          mode?: number;
          attributes: Record<string, number>;
          indices?: number;
        }[];
      }[];
      materials: {
        name: string;
        pbrMetallicRoughness: { baseColorFactor: number[] };
        extras?: { change?: string; pick?: string };
      }[];
    };
    const read = (written: typeof result): Gltf => {
      writePreview(written, dir);
      const glb = NodeFS.readFileSync(NodePath.join(dir, "result.glb"));
      // The binary chunk starts 4-byte aligned after the JSON.
      const jsonLength = glb.readUInt32LE(12);
      expect(jsonLength % 4).toBe(0);
      expect(glb.readUInt32LE(20 + jsonLength + 4)).toBe(0x004e4942);
      return JSON.parse(glb.subarray(20, 20 + jsonLength).toString("utf8")) as Gltf;
    };
    try {
      const json = read(result);
      const node = json.nodes.find((candidate) => candidate.extras.change === true)!;
      expect(node.extras.picks?.map(({ letter, label }) => ({ letter, label }))).toEqual([
        { letter: "a", label: "Faces to move" },
        { letter: "b", label: "Direction" },
      ]);
      // In meters, on the end face for b.
      near(node.extras.picks![1]!.at[0]! * 1000, 100, 0.01);
      const kinds = json.meshes[node.mesh]!.primitives.map((primitive) => {
        const material = json.materials[primitive.material]!;
        return [material.extras?.change ?? material.extras?.pick, primitive.mode ?? 4];
      });
      // The change's own, then each pick's faces.
      expect(kinds).toEqual([
        ["added", 4],
        ["gone", 1],
        ["made", 1],
        ["a", 4],
        ["b", 4],
      ]);
      const pickA = json.materials.find((material) => material.extras?.pick === "a")!;
      expect(pickA.name).toBe("pick-a");
      // Teal, #5eead4 in linear RGB.
      expect(pickA.pbrMetallicRoughness.baseColorFactor.map((n) => +n.toFixed(3))).toEqual([
        0.112, 0.823, 0.658, 1,
      ]);
      const faces = json.meshes[node.mesh]!.primitives[3]!;
      expect(Object.keys(faces.attributes).sort()).toEqual(["NORMAL", "POSITION"]);
      expect(faces.indices).toBeTypeOf("number");
      // An edge pick is lines.
      const edged = read(fillet);
      const filletNode = edged.nodes.find((candidate) => candidate.extras.change === true)!;
      const last = edged.meshes[filletNode.mesh]!.primitives.at(-1)!;
      expect([edged.materials[last.material]!.extras?.pick, last.mode]).toEqual(["a", 1]);
      expect(filletNode.extras.picks).toEqual([
        { letter: "a", label: "Entities to fillet", at: expect.any(Array) },
      ]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
