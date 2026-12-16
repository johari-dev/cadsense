import { CadSnapshotManifest } from "@cadsense/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  glbExtents,
  isBoughtPart,
  partName,
  resolveDrawingSheets,
  shopRoute,
} from "./cadDrawing.ts";

const hash = (seed: string) => seed.padEnd(64, "0");
const entity = "a".repeat(24);
const studio = {
  host: "https://cad.onshape.com",
  documentId: entity,
  documentMicroversion: entity,
  documentVersion: null,
  elementId: entity,
  configuration: "",
  fullConfiguration: "",
};
const decodeManifest = Schema.decodeUnknownSync(CadSnapshotManifest);

interface NodeInput {
  readonly id: string;
  readonly parent?: string;
  readonly name: string;
  readonly part?: string;
  readonly suppressed?: boolean;
}

/** A manifest from short ids: every `part` key gets a part record named `partNames[key]` and a mesh. */
const manifest = (nodes: readonly NodeInput[], partNames: Record<string, string>) =>
  decodeManifest({
    schemaVersion: 1,
    snapshotId: "11111111-1111-4111-8111-111111111111",
    rootId: hash("f"),
    projectId: "project",
    createdAt: "2026-01-01T00:00:00.000Z",
    root: {
      host: studio.host,
      documentId: entity,
      elementId: entity,
      kind: "assembly",
      originalRevision: { kind: "w", id: entity },
      microversionId: entity,
      configuration: "",
      tessellationProfile: "default",
    },
    nodes: nodes.map((node) => ({
      id: hash(node.id),
      parentId: node.parent === undefined ? null : hash(node.parent),
      occurrencePath: [node.id],
      instanceId: node.id,
      name: node.name,
      kind: node.part === undefined ? "assembly" : "part",
      suppressed: node.suppressed ?? false,
      defaultVisible: true,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      sourcePartKey: node.part === undefined ? null : hash(node.part),
    })),
    parts: Object.entries(partNames).map(([key, name]) => ({
      geometryKey: hash(key),
      source: { ...studio, partId: key, tessellationProfile: "default" },
      geometryRequired: true,
      metadata: {
        name,
        bodyType: "solid",
        isHidden: null,
        isMesh: null,
        partIdentity: null,
        configurationId: null,
        appearance: null,
        material: { displayName: "6061 Aluminum" },
      },
    })),
    dependencies: [],
    assets: Object.keys(partNames).map((key) => ({
      geometryKey: hash(key),
      sha256: hash(`5${key}`),
      byteLength: 10,
      format: "glb",
      relativePath: `${hash(`5${key}`)}.glb`,
      complexity: { decodedBytes: 10, triangles: 12, drawCalls: 1, nodeCount: 1 },
    })),
  });

const robot = manifest(
  [
    { id: "a0", name: "Robot" },
    { id: "a1", parent: "a0", name: "Arm <1>" },
    { id: "a2", parent: "a0", name: "Spare Arm <1>", suppressed: true },
    { id: "b1", parent: "a1", name: "Arm Plate <1>", part: "c1" },
    { id: "b2", parent: "a1", name: "Arm Plate <2>", part: "c1" },
    { id: "b3", parent: "a1", name: "Bearing <1>", part: "c2" },
    { id: "b4", parent: "a0", name: "Arm Plate <3>", part: "c1", suppressed: true },
    { id: "b5", parent: "a0", name: "Bumper Bracket <1>", part: "c3" },
    { id: "b6", parent: "a2", name: "Arm Plate <4>", part: "c1" },
  ],
  { c1: "Arm Plate <1>", c2: "Bearing", c3: "Bumper Bracket" },
);

describe("resolveDrawingSheets", () => {
  it("offers each made part under an assembly once, with its count in the selection", () => {
    expect(resolveDrawingSheets(robot, [hash("a1")])).toEqual([
      {
        geometryKey: hash("c1"),
        sha256: hash("5c1"),
        name: "Arm Plate",
        material: "6061 Aluminum",
        partId: "c1",
        qty: 2,
        triangles: 12,
        named: false,
      },
    ]);
  });

  it("counts a part once when the selection names an assembly twice or inside another", () => {
    const sheets = resolveDrawingSheets(robot, [hash("a0"), hash("a1"), hash("a1")]);
    expect(sheets.map((sheet) => [sheet.name, sheet.qty])).toEqual([
      ["Arm Plate", 2],
      ["Bumper Bracket", 1],
    ]);
  });

  it("keeps a bought part that was picked by its own occurrence", () => {
    expect(resolveDrawingSheets(robot, [hash("b3")])).toMatchObject([
      { name: "Bearing", named: true, qty: 1 },
    ]);
  });

  it("gives a named part the quantity the whole assembly uses, not counting suppressed subtrees", () => {
    // b4 is suppressed itself and b6 sits under the suppressed Spare Arm: neither is built.
    expect(resolveDrawingSheets(robot, [hash("b1")])).toMatchObject([
      { name: "Arm Plate", named: true, qty: 2 },
    ]);
  });

  it("offers nothing for a part that is suppressed, alone or through its assembly", () => {
    expect(resolveDrawingSheets(robot, [hash("b4")])).toEqual([]);
    expect(resolveDrawingSheets(robot, [hash("b6")])).toEqual([]);
    expect(resolveDrawingSheets(robot, [hash("a2")])).toEqual([]);
  });

  it("ignores unknown occurrence ids", () => {
    expect(resolveDrawingSheets(robot, [hash("ee")])).toEqual([]);
  });
});

describe("partName", () => {
  it("drops only a trailing instance suffix", () => {
    expect(partName({ name: "Plate <12>" })).toBe("Plate");
    expect(partName({ name: "Plate <1> Left" })).toBe("Plate <1> Left");
  });
});

describe("isBoughtPart", () => {
  it.each([
    "WCP-0785 Bearing Block",
    "Brass Insert_94459A230",
    "Pillow Block Bearing",
    "MAXPlanetary Gearbox",
    "Vortex Shaft",
    "Spacer (10-pack)",
    "16T Sprocket (#25, MAXSpline Bore)",
  ])("%s is bought", (name) => {
    expect(isBoughtPart(name)).toBe(true);
  });

  it.each([
    "Bearing Block",
    "Motor Mount Plate",
    "Gearbox Plate - Bearing Side",
    "Arm Plate Motor Side",
    "Plate, Motor",
    "MAXPlanetary Mount",
    "Tube 6061T6",
    "Intake Shaft",
    "Widget",
  ])("%s is made", (name) => {
    expect(isBoughtPart(name)).toBe(false);
  });
});

describe("shopRoute", () => {
  const inch = 0.0254;

  it("prints printed materials whatever their shape", () => {
    expect(shopRoute("PETG", [inch, inch, inch])).toBe("print");
    expect(shopRoute("3D Printed Onyx", null)).toBe("print");
  });

  it("routes thin flat stock to the router and everything else to a drawing", () => {
    expect(shopRoute("6061 Aluminum", [0.3, 0.25 * inch, 0.2])).toBe("cnc");
    expect(shopRoute("6061 Aluminum", [0.3, 0.5 * inch, 0.2])).toBe("cnc");
    expect(shopRoute("6061 Aluminum", [0.3, 0.75 * inch, 0.2])).toBe("drawing");
    // Thin, but a rod rather than a plate.
    expect(shopRoute("6061 Aluminum", [0.3, 0.25 * inch, 0.5 * inch])).toBe("drawing");
    expect(shopRoute("6061 Aluminum", null)).toBe("drawing");
  });
});

describe("glbExtents", () => {
  const glb = (document: unknown) => {
    const json = new TextEncoder().encode(JSON.stringify(document));
    const bytes = new Uint8Array(20 + json.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, bytes.length, true);
    view.setUint32(12, json.length, true);
    view.setUint32(16, 0x4e4f534a, true);
    bytes.set(json, 20);
    return bytes;
  };

  it("spans the POSITION bounds of every primitive", () => {
    const bytes = glb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }, { attributes: { POSITION: 1 } }] }],
      accessors: [
        { min: [0, 0, 0], max: [1, 2, 3] },
        { min: [-1, 1, 1], max: [0.5, 5, 2] },
      ],
    });
    expect(glbExtents(bytes)).toEqual([2, 5, 3]);
  });

  it("reads a GLB that is a view into a larger buffer", () => {
    const bytes = glb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ min: [0, 0, 0], max: [1, 1, 1] }],
    });
    const padded = new Uint8Array(bytes.length + 8);
    padded.set(bytes, 8);
    expect(glbExtents(padded.subarray(8))).toEqual([1, 1, 1]);
  });

  it("returns null for anything without usable bounds", () => {
    expect(glbExtents(new Uint8Array(4))).toBeNull();
    expect(glbExtents(new TextEncoder().encode("not a glb, but longer than a header"))).toBeNull();
    expect(glbExtents(glb({ meshes: [] }))).toBeNull();
    expect(
      glbExtents(glb({ meshes: [{ primitives: [{ attributes: {} }] }], accessors: [] })),
    ).toBeNull();
    expect(
      glbExtents(
        glb({
          meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
          accessors: [{ min: [0, 0], max: [1, 1] }],
        }),
      ),
    ).toBeNull();
    expect(glbExtents(glb({ meshes: 7 }))).toBeNull();
    const truncated = glb({ meshes: [] }).slice(0, 24);
    expect(glbExtents(truncated)).toBeNull();
  });
});
