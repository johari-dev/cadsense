// @effect-diagnostics nodeBuiltinImport:off
// SolidWorks part keys are SHA-256 hex, like the bridge makes them.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CadSnapshotDraft,
  CadSnapshotId,
  ProjectId,
  type CadSnapshotManifest,
} from "@cadsense/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { CadSnapshotStore, type CadSnapshotStoreShape } from "../cad/CadSnapshotStore.ts";
import { completeSnapshotManifest, snapshotRootId } from "../onshape/OnshapeSnapshotManifest.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  localCadFilesMicroversionId,
  localCadMicroversionId,
  localCadRootIdentity,
} from "./LocalCadFiles.ts";
import { readCadTriangleMesh } from "../cad/CadChecks.ts";
import { transformCadMeshPoint } from "../cad/CadMeshGeometry.ts";
import { buildLocalCadDraft, localCadMeshGlb, make as makeImport } from "./LocalCadImport.ts";
import {
  LOCAL_CAD_TESSELLATION_PROFILE,
  type LocalCadMesh,
  type LocalCadModel,
  type Rgb,
} from "./LocalCadTessellation.ts";
import { SolidWorks, type SolidWorksNode } from "./SolidWorksBridge.ts";
import {
  buildSolidWorksDraft,
  mergeLocalCadMeshes,
  reusableSolidWorksParts,
  solidWorksTransform,
  type SolidWorksPartGeometry,
} from "./SolidWorksImport.ts";

// One triangle, so every component holding it becomes a part.
const triangle = {
  name: "SOLID",
  color: null,
  faces: [{ first: 0, last: 0, color: null }],
  position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
  normal: null,
  index: new Uint32Array([0, 1, 2]),
};

/** Occurrence paths of the parts under one assembly whose components have these names. */
const siblingPaths = (names: readonly string[]) => {
  const root = {
    ...localCadRootIdentity(ProjectId.make("local-cad-draft"), "robot.step", "default"),
    kind: "assembly" as const,
    microversionId: localCadMicroversionId(new Uint8Array([1])),
    tessellationProfile: LOCAL_CAD_TESSELLATION_PROFILE,
  };
  const model: LocalCadModel = {
    root: {
      name: "robot",
      meshes: [],
      children: names.map((name) => ({ name, meshes: [0], children: [] })),
    },
    meshes: [triangle],
  };
  const { draft } = buildLocalCadDraft(
    {
      root,
      rootId: snapshotRootId(root),
      projectId: ProjectId.make("local-cad-draft"),
      snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000003"),
      createdAt: "2026-10-15T00:00:00.000Z",
    },
    model,
    "robot.step",
  );
  const parts = draft.nodes.filter((node) => node.kind === "part");
  return {
    paths: parts.map((node) => node.occurrencePath.join("/")),
    ids: new Set(parts.map((node) => node.id)),
  };
};

describe("buildLocalCadDraft", () => {
  it("numbers repeated sibling names, so their ids stay stable across imports", () => {
    assert.deepStrictEqual(siblingPaths(["bolt", "bolt", "bolt"]).paths, [
      "bolt",
      "bolt#2",
      "bolt#3",
    ]);
  });

  it("keeps sibling ids unique when a name already ends in a number suffix", () => {
    const { paths, ids } = siblingPaths(["bolt", "bolt#2", "bolt"]);
    assert.strictEqual(ids.size, 3, JSON.stringify(paths));
    assert.deepStrictEqual(paths, ["bolt", "bolt#2", "bolt#3"]);
  });
});

/** A SolidWorks part key: the SHA-256 of a file and configuration, as the bridge reports it. */
const partKey = (seed: string) => NodeCrypto.createHash("sha256").update(seed).digest("hex");
const swPart = (name: string, key: string, configuration = "Default"): SolidWorksNode => ({
  name,
  kind: "part",
  configuration,
  suppressed: false,
  visible: true,
  transform: null,
  key,
  children: [],
});
const swContext = () => {
  const root = {
    ...localCadRootIdentity(ProjectId.make("local-cad-draft"), "Pillow.SLDASM", "NPD-16"),
    kind: "assembly" as const,
    microversionId: localCadMicroversionId(new Uint8Array([2])),
    tessellationProfile: LOCAL_CAD_TESSELLATION_PROFILE,
  };
  return {
    root,
    rootId: snapshotRootId(root),
    projectId: ProjectId.make("local-cad-draft"),
    snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000002"),
    createdAt: "2026-10-22T00:00:00.000Z",
  };
};
const decodeDraft = Schema.decodeUnknownSync(CadSnapshotDraft);

describe("buildSolidWorksDraft", () => {
  it("names each part's material and gives a mass only when SolidWorks knows it", () => {
    const [screw, bearing, weight] = ["screw", "bearing", "weight"].map(partKey);
    const tree: SolidWorksNode = {
      ...swPart("Pillow", "", "NPD-16"),
      kind: "assembly",
      key: null,
      children: [
        swPart("socket head cap screw-1", screw!, ".375-16 X1.50 LONG SHCS"),
        swPart("bearing-1", bearing!, "NPD-16"),
        swPart("weight-1", weight!),
      ],
    };
    const geometry = new Map<string, SolidWorksPartGeometry>([
      [
        screw!,
        {
          kind: "mesh",
          name: "socket head cap screw",
          mesh: triangle,
          material: "Alloy Steel",
          massKg: 0.0251,
        },
      ],
      // No material: SolidWorks' own mass comes from a default density, so the bridge sent none.
      [bearing!, { kind: "mesh", name: "bearing", mesh: triangle, material: null, massKg: null }],
      // A mass the user typed in, on a part with no material.
      [weight!, { kind: "mesh", name: "weight", mesh: triangle, material: null, massKg: 2.5 }],
    ]);
    const { draft } = buildSolidWorksDraft(swContext(), tree, "Pillow.SLDASM", geometry);
    decodeDraft(draft);
    const metadata = new Map(draft.parts.map((part) => [part.metadata?.name, part.metadata]));
    assert.deepStrictEqual(metadata.get("socket head cap screw")?.material, {
      displayName: "Alloy Steel",
    });
    assert.strictEqual(metadata.get("socket head cap screw")?.massKg, 0.0251);
    assert.strictEqual(metadata.get("bearing")?.material, null);
    // Absent, not zero: a missing massKg means unknown.
    assert.isFalse(Object.hasOwn(metadata.get("bearing")!, "massKg"));
    assert.strictEqual(metadata.get("weight")?.material, null);
    assert.strictEqual(metadata.get("weight")?.massKg, 2.5);
    // Each part's source names the configuration its component uses.
    assert.strictEqual(
      draft.parts.find((part) => part.metadata?.name === "socket head cap screw")?.source
        .configuration,
      ".375-16 X1.50 LONG SHCS",
    );
  });

  it("keeps the material and mass of a part reused from the latest snapshot", () => {
    const screw = partKey("screw");
    const tree: SolidWorksNode = {
      ...swPart("Pillow", "", "NPD-16"),
      kind: "assembly",
      key: null,
      children: [swPart("socket head cap screw-1", screw)],
    };
    const first = buildSolidWorksDraft(
      swContext(),
      tree,
      "Pillow.SLDASM",
      new Map<string, SolidWorksPartGeometry>([
        [
          screw,
          {
            kind: "mesh",
            name: "socket head cap screw",
            mesh: triangle,
            material: "Alloy Steel",
            massKg: 0.0251,
          },
        ],
      ]),
    ).draft;
    // The next revision skips the screw's export, so the latest snapshot's part is all it has.
    const reusable = reusableSolidWorksParts(first.parts, LOCAL_CAD_TESSELLATION_PROFILE);
    const next = buildSolidWorksDraft(
      swContext(),
      tree,
      "Pillow.SLDASM",
      new Map<string, SolidWorksPartGeometry>([
        [screw, { kind: "reused", part: reusable.get(screw)! }],
      ]),
    ).draft;
    decodeDraft(next);
    assert.deepStrictEqual(next.parts[0]!.metadata, first.parts[0]!.metadata);
    assert.strictEqual(next.parts[0]!.metadata?.massKg, 0.0251);
  });
});

// A SolidWorks import's profile versions what the bridge reads, beside the tessellation. Snapshots
// from before materials and masses were read have the plain tessellation profile, so they must be
// converted again in full: not returned as unchanged, and none of their parts reused.
describe("SolidWorks import profile", () => {
  it.effect(
    "converts a SolidWorks file again when its snapshot predates materials and masses",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-sw-profile-" });
        const filePath = "Part.SLDPRT";
        const bytes = new Uint8Array([1, 2, 3]);
        yield* fs.writeFile(NodePath.join(workspaceRoot, filePath), bytes);
        const projectId = ProjectId.make("local-cad-sw-profile");
        const root = {
          ...localCadRootIdentity(projectId, filePath, "default"),
          kind: "assembly" as const,
          microversionId: localCadFilesMicroversionId([{ path: filePath, bytes }]),
          tessellationProfile: LOCAL_CAD_TESSELLATION_PROFILE,
        };
        const context = {
          projectId,
          root,
          rootId: snapshotRootId(root),
          snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000001"),
          createdAt: "2026-10-21T00:00:00.000Z",
        };
        const key = "1".repeat(64);
        const node: SolidWorksNode = {
          name: "Part",
          kind: "part",
          configuration: "Default",
          suppressed: false,
          visible: true,
          transform: null,
          key,
          children: [],
        };
        const legacyDraft = buildSolidWorksDraft(
          context,
          node,
          filePath,
          new Map([
            [key, { kind: "mesh", name: "Part", material: null, massKg: null, mesh: triangle }],
          ]),
        ).draft;
        const legacySha = "2".repeat(64);
        const legacy = yield* completeSnapshotManifest(legacyDraft, [
          {
            geometryKey: legacyDraft.parts[0]!.geometryKey,
            sha256: legacySha,
            byteLength: 1,
            relativePath: `${legacySha}.glb`,
            format: "glb",
          },
        ]);
        let latest: CadSnapshotManifest = legacy;
        const store = {
          checkReserve: () => Effect.void,
          findGeometry: () => Effect.succeed([]),
          putAsset: (asset: Uint8Array) =>
            Effect.sync(() => {
              const sha256 = NodeCrypto.createHash("sha256").update(asset).digest("hex");
              return {
                sha256,
                byteLength: asset.length,
                relativePath: `${sha256}.glb`,
                format: "glb" as const,
              };
            }),
          publish: (manifest: CadSnapshotManifest) =>
            Effect.sync(() => {
              latest = manifest;
            }),
          load: () => Effect.sync(() => latest),
          list: () => Effect.sync(() => [{ ...latest, byteLength: 1 }]),
          readAsset: () => Effect.die("No asset reads"),
          remove: () => Effect.die("No removals"),
          putThumbnail: () => Effect.die("No thumbnails"),
          withPinned: () => Effect.die("No pins"),
          withAcquisition: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        } satisfies CadSnapshotStoreShape;
        const skipped: (readonly string[])[] = [];
        const step = NodeFS.readFileSync(new URL("./testFixtures/dm1-id-214.stp", import.meta.url));
        const service = yield* makeImport.pipe(
          Effect.provideService(CadSnapshotStore, store),
          Effect.provideService(SolidWorks, {
            exportParts: (input, prepare) => {
              skipped.push(input.skip);
              return prepare(step).pipe(
                Effect.map((geometry) => ({
                  root: node,
                  parts: new Map([
                    [key, { name: "Part", geometry, material: "Alloy Steel", massKg: 1.5 }],
                  ]),
                  warnings: [],
                })),
              );
            },
          }),
        );
        const result = yield* service.acquire({
          projectId,
          workspaceRoot,
          filePath,
          configuration: "default",
        });
        assert.notStrictEqual(result.snapshotId, legacy.snapshotId);
        assert.deepStrictEqual(skipped, [[]]);
        assert.notStrictEqual(result.root.tessellationProfile, LOCAL_CAD_TESSELLATION_PROFILE);
        assert.strictEqual(result.rootId, legacy.rootId);
        assert.strictEqual(result.parts[0]!.metadata?.material?.displayName, "Alloy Steel");
        assert.strictEqual(result.parts[0]!.metadata?.massKg, 1.5);
      }).pipe(
        Effect.provide(WorkspacePaths.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        Effect.scoped,
      ),
  );
});

describe("solidWorksTransform", () => {
  // Ways this can fail: the rotation is read transposed, so every turned part turns the other
  // way; the scale reaches the translation; a root or a short array is not the identity.
  it("turns a part the way SolidWorks placed it", () => {
    // SolidWorks multiplies row vectors: this turns +X to +Y, then moves by (10, 20, 30).
    const placed = solidWorksTransform([0, 1, 0, -1, 0, 0, 0, 0, 1, 10, 20, 30, 1, 0, 0, 0]);
    assert.deepStrictEqual(transformCadMeshPoint([1, 0, 0], placed), [10, 21, 30]);
    assert.deepStrictEqual(transformCadMeshPoint([0, 1, 0], placed), [9, 20, 30]);
  });

  it("scales the part but not where it sits, and reads a zero scale as one", () => {
    const doubled = solidWorksTransform([1, 0, 0, 0, 1, 0, 0, 0, 1, 10, 20, 30, 2, 0, 0, 0]);
    assert.deepStrictEqual(transformCadMeshPoint([1, 2, 3], doubled), [12, 24, 36]);
    const unscaled = solidWorksTransform([1, 0, 0, 0, 1, 0, 0, 0, 1, 10, 20, 30, 0, 0, 0, 0]);
    assert.deepStrictEqual(transformCadMeshPoint([1, 2, 3], unscaled), [11, 22, 33]);
  });

  it("places the root, and a transform too short to read, at the identity", () => {
    for (const data of [null, [1, 0, 0, 0, 1, 0, 0, 0, 1, 5, 5, 5]])
      assert.deepStrictEqual(
        transformCadMeshPoint([1, 2, 3], solidWorksTransform(data)),
        [1, 2, 3],
      );
  });
});

const RED: Rgb = [1, 0, 0];
const GREEN: Rgb = [0, 1, 0];
const BLUE: Rgb = [0, 0, 1];
const GRAY: Rgb = [0.5, 0.5, 0.5];
/** A body of separate triangles in the XY plane, triangle `t` at x = `offset + t`. */
const body = (triangles: number, offset: number, extra: Partial<LocalCadMesh> = {}) => {
  const position: number[] = [];
  for (let t = 0; t < triangles; t++)
    position.push(offset + t, 0, 0, offset + t + 1, 0, 0, offset + t, 1, 0);
  return {
    name: "body",
    color: null,
    faces: [],
    position: Float32Array.from(position),
    normal: null,
    index: Uint32Array.from({ length: triangles * 3 }, (_, i) => i),
    ...extra,
  } satisfies LocalCadMesh;
};
const decodeGlbJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      accessors: Schema.Array(Schema.Struct({ bufferView: Schema.Number, count: Schema.Number })),
      bufferViews: Schema.Array(
        Schema.Struct({ byteOffset: Schema.Number, byteLength: Schema.Number }),
      ),
      materials: Schema.Array(
        Schema.Struct({
          pbrMetallicRoughness: Schema.Struct({ baseColorFactor: Schema.Array(Schema.Number) }),
        }),
      ),
      meshes: Schema.Array(
        Schema.Struct({
          primitives: Schema.Array(
            Schema.Struct({ indices: Schema.Number, material: Schema.Number }),
          ),
        }),
      ),
    }),
  ),
);
/**
 * What a part's GLB draws: each triangle's color by the x of its first vertex, and the normals.
 * Triangles come from `body`, so that x names the triangle.
 */
const drawn = (mesh: LocalCadMesh) => {
  const glb = localCadMeshGlb(mesh, "part");
  const header = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLength = header.getUint32(12, true);
  const document = decodeGlbJson(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength)));
  const bin = new DataView(glb.buffer, glb.byteOffset + 28 + jsonLength);
  const view = (accessor: number) =>
    document.bufferViews[document.accessors[accessor]!.bufferView]!;
  const colors = new Map<number, readonly number[]>();
  for (const primitive of document.meshes[0]!.primitives) {
    const { byteOffset } = view(primitive.indices);
    for (let i = 0; i < document.accessors[primitive.indices]!.count; i += 3) {
      const vertex = bin.getUint32(byteOffset + i * 4, true);
      colors.set(
        bin.getFloat32(view(0).byteOffset + vertex * 12, true),
        document.materials[primitive.material]!.pbrMetallicRoughness.baseColorFactor.slice(0, 3),
      );
    }
  }
  const normals = Array.from({ length: document.accessors[1]!.count * 3 }, (_, i) =>
    bin.getFloat32(view(1).byteOffset + i * 4, true),
  );
  return { glb, colors: [...colors].sort(([a], [b]) => a - b), normals };
};

describe("mergeLocalCadMeshes", () => {
  // Ways this can fail: a second body's triangles point at the first body's vertices; a body's
  // color spreads to the body beside it, or covers a face that has its own; a body with no
  // triangles is merged; normals from one body are kept while another has none.
  it("returns nothing for no usable body, and a lone body as it is", () => {
    const empty = body(0, 0);
    const one = body(1, 0);
    assert.isNull(mergeLocalCadMeshes([]));
    assert.isNull(mergeLocalCadMeshes([empty]));
    assert.strictEqual(mergeLocalCadMeshes([empty, one]), one);
  });

  it("keeps every body's triangles on its own vertices", () => {
    const merged = mergeLocalCadMeshes([body(2, 0), body(0, 50), body(1, 10)]);
    assert.isNotNull(merged);
    assert.deepStrictEqual([...merged.index], [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // The third triangle is the last body's: its first vertex sits at x = 10.
    assert.strictEqual(merged.position[merged.index[6]! * 3], 10);
    const mesh = readCadTriangleMesh(localCadMeshGlb(merged, "part"));
    assert.strictEqual(mesh?.indices.length, 9);
  });

  it("colors each triangle by its face, then its body, then gray", () => {
    const merged = mergeLocalCadMeshes([
      body(2, 0, { color: GREEN, faces: [{ first: 1, last: 1, color: RED }] }),
      body(2, 10),
      body(1, 20, { color: BLUE }),
    ]);
    assert.isNotNull(merged);
    assert.deepStrictEqual(drawn(merged).colors, [
      [0, GREEN],
      [1, RED],
      [10, GRAY],
      [11, GRAY],
      [20, BLUE],
    ]);
  });

  it("drops normals unless every body has them", () => {
    const up = (triangles: number) =>
      Float32Array.from({ length: triangles * 9 }, (_, i) => (i % 3 === 2 ? 1 : 0));
    assert.isNull(mergeLocalCadMeshes([body(1, 0, { normal: up(1) }), body(1, 10)])?.normal);
    assert.deepStrictEqual(
      mergeLocalCadMeshes([body(1, 0, { normal: up(1) }), body(2, 10, { normal: up(2) })])?.normal,
      up(3),
    );
  });
});

describe("localCadMeshGlb", () => {
  // Ways this can fail: a face without a color loses its triangles, or a triangle is drawn twice;
  // a part with no colors is not gray; missing normals are left zero, which renders black.
  it("draws a part with no colors gray, in one primitive", () => {
    assert.deepStrictEqual(drawn(body(2, 0)).colors, [
      [0, GRAY],
      [1, GRAY],
    ]);
  });

  it("gives triangles outside every colored face the body's color, each triangle once", () => {
    const { glb, colors } = drawn(
      body(4, 0, {
        color: BLUE,
        faces: [
          { first: 0, last: 1, color: RED },
          { first: 1, last: 2, color: GREEN },
          // A range past the mesh is ignored whole.
          { first: 3, last: 9, color: RED },
        ],
      }),
    );
    assert.deepStrictEqual(colors, [
      [0, RED],
      [1, RED],
      [2, GREEN],
      [3, BLUE],
    ]);
    assert.strictEqual(readCadTriangleMesh(glb)?.indices.length, 12);
  });

  it("computes unit normals when the tessellator gave none", () => {
    // Counterclockwise in XY, so +Z. The second triangle has no area and falls back to +Z.
    const flat = body(1, 0, {
      position: new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0, 5, 5, 5, 5, 5, 5, 5, 5, 5]),
      index: new Uint32Array([0, 1, 2, 3, 4, 5]),
    });
    assert.deepStrictEqual(
      drawn(flat).normals,
      Array.from({ length: 18 }, (_, i) => (i % 3 === 2 ? 1 : 0)),
    );
  });
});
