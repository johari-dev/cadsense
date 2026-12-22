// @effect-diagnostics nodeBuiltinImport:off
// Draft keys are digests computed at this trusted server boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";
import {
  CAD_CHECK_NAMES,
  CadCheckDraft,
  CadCheckFinding,
  CadChecksInput,
  CadChecksResult,
  CadViewError,
  type CadCheckName,
  type CadCompressionIntent,
  type CadSnapshotManifest,
  type CadTravelRange,
  type CadViewState,
} from "@cadsense/contracts";
import { clip } from "@cadsense/shared/String";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import Module from "manifold-3d";
import {
  analyzeCadDrivetrain,
  beltEndPlacement,
  type CadDrivetrainComment,
  type CadDrivetrainPart,
  type CadOverlap,
  countedList,
  distinctLabels,
  distinctPhrases,
  dot,
  FASTENER,
  fitCadAxis,
  fullName,
  GAME_PIECE,
  internalGearMeshes,
  isGamePiece,
  isPlacementCube,
  lineDistance,
  meshingPairs,
  norm,
  PARALLEL,
  partLabel,
  partList,
  partName,
  partPhrase,
  recognizeDrivetrainParts,
  rollerCompression,
  rotatingCollisions,
  scale,
  sub,
  upperFirst,
} from "./CadDrivetrain.ts";
import { MAX_PART_EXPORT_BYTES } from "./CadGeometry.ts";
import { CAD_TOOL_PAGE_BYTES, cadRevisionConflict, decodeCadToolInput } from "./CadViewState.ts";

/** Thresholds in meters (volume in cubic meters). Findings below them are treated as numerical noise. */
export const CAD_CHECK_LIMITS = {
  // Candidate pair evaluations per call after the sort-and-sweep broad phase.
  pairBudget: 250_000,
  // One cubic millimeter of bounding-box overlap.
  overlapVolume: 1e-9,
  // Max per-element transform difference for two placements to count as the same.
  coincidence: 1e-6,
  // Smallest bounding-box dimension that still counts as a solid.
  degenerate: 1e-7,
  // Triangles per part mesh; larger meshes are reported as unknown instead of intersected.
  meshTriangles: 500_000,
  pageSize: 50,
  // Serialized page budget shared with cad_hierarchy, so a page is never spilled to a file.
  pageBytes: CAD_TOOL_PAGE_BYTES,
  // Rollers this far short of a game piece are still reported, with a negative depth.
  compressionGap: 0.25 * 0.0254,
  // Travel samples at most this far apart, and this far past each end of the stated range.
  travelStepDegrees: 5,
  travelStepMeters: 0.5 * 0.0254,
  overtravelDegrees: 10,
  overtravelMeters: 0.0254,
  // Sampled positions per travel range, ends included; long ranges step more coarsely.
  travelPositions: 100,
  // Exact intersections per cad_checks call across every travel range.
  travelIntersections: 20_000,
  // Cosine of the largest angle between the given hinge axis and the pivot's fitted axis (25°).
  travelAxisMatch: Math.cos((25 * Math.PI) / 180),
  // Static parts this close to the hinge line, and parallel to it, are pivot hardware.
  travelCoaxial: 0.002,
  // A contact spanning this many degrees around the hinge is a fit around the pivot, not a hit.
  travelWrapDegrees: 170,
  // Moving parts listed on one travel collision; the summary counts the rest.
  travelCollisionParts: 5,
} as const;

type Vector3 = readonly [number, number, number];
/** Row-major 4x4 affine transform, the same layout Onshape uses for occurrence transforms. */
type Matrix = readonly number[];
export interface CadBounds {
  readonly min: Vector3;
  readonly max: Vector3;
}
const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const multiply = (a: Matrix, b: Matrix): Matrix =>
  Array.from({ length: 16 }, (_, index) => {
    const row = Math.floor(index / 4);
    const column = index % 4;
    return (
      a[row * 4]! * b[column]! +
      a[row * 4 + 1]! * b[4 + column]! +
      a[row * 4 + 2]! * b[8 + column]! +
      a[row * 4 + 3]! * b[12 + column]!
    );
  });
const applyPoint = (m: Matrix, [x, y, z]: Vector3): Vector3 => [
  m[0]! * x + m[1]! * y + m[2]! * z + m[3]!,
  m[4]! * x + m[5]! * y + m[6]! * z + m[7]!,
  m[8]! * x + m[9]! * y + m[10]! * z + m[11]!,
];
/** Transforms the eight corners of a box; the result is the axis-aligned box around them. */
const transformBounds = (m: Matrix, bounds: CadBounds): CadBounds => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let corner = 0; corner < 8; corner++) {
    const point = applyPoint(m, [
      corner & 1 ? bounds.max[0] : bounds.min[0],
      corner & 2 ? bounds.max[1] : bounds.min[1],
      corner & 4 ? bounds.max[2] : bounds.min[2],
    ]);
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], point[axis]);
      max[axis] = Math.max(max[axis], point[axis]);
    }
  }
  return { min, max };
};
const isFiniteBounds = (bounds: CadBounds) =>
  [...bounds.min, ...bounds.max].every((value) => Number.isFinite(value));
const size = (bounds: CadBounds): Vector3 => [
  bounds.max[0] - bounds.min[0],
  bounds.max[1] - bounds.min[1],
  bounds.max[2] - bounds.min[2],
];
const volume = ([x, y, z]: Vector3) => x * y * z;
/** A part occurrence's world box: its local asset bounds under the row-major occurrence transform.
 * Null when the local bounds are unknown or the placed box is not finite. */
export const worldCadBounds = (
  transform: Matrix,
  local: CadBounds | null | undefined,
): CadBounds | null => {
  if (!local) return null;
  const world = transformBounds(transform, local);
  return isFiniteBounds(world) ? world : null;
};

const nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Numbers = Schema.Array(Schema.Number);
const GltfDocument = Schema.Struct({
  scene: Schema.optionalKey(nonnegative),
  scenes: Schema.optionalKey(
    Schema.Array(Schema.Struct({ nodes: Schema.optionalKey(Schema.Array(nonnegative)) })),
  ),
  nodes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        mesh: Schema.optionalKey(nonnegative),
        children: Schema.optionalKey(Schema.Array(nonnegative)),
        matrix: Schema.optionalKey(Numbers),
        translation: Schema.optionalKey(Numbers),
        rotation: Schema.optionalKey(Numbers),
        scale: Schema.optionalKey(Numbers),
      }),
    ),
  ),
  meshes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        primitives: Schema.Array(
          Schema.Struct({
            attributes: Schema.Record(Schema.String, nonnegative),
            indices: Schema.optionalKey(nonnegative),
            mode: Schema.optionalKey(nonnegative),
          }),
        ),
      }),
    ),
  ),
  accessors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        bufferView: Schema.optionalKey(nonnegative),
        byteOffset: Schema.optionalKey(nonnegative),
        componentType: Schema.optionalKey(nonnegative),
        count: Schema.optionalKey(nonnegative),
        type: Schema.optionalKey(Schema.String),
        min: Schema.optionalKey(Numbers),
        max: Schema.optionalKey(Numbers),
        normalized: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  bufferViews: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        buffer: Schema.optionalKey(nonnegative),
        byteOffset: Schema.optionalKey(nonnegative),
        byteLength: nonnegative,
        byteStride: Schema.optionalKey(nonnegative),
      }),
    ),
  ),
});
type GltfDocument = typeof GltfDocument.Type;
type GltfMesh = NonNullable<GltfDocument["meshes"]>[number];
const decodeGltf = Schema.decodeUnknownOption(Schema.fromJsonString(GltfDocument));
const vector3 = (values: readonly number[] | undefined): Vector3 | null =>
  values?.length === 3 && values.every(Number.isFinite)
    ? [values[0]!, values[1]!, values[2]!]
    : null;
/** glTF stores matrices column-major and TRS as translation * rotation * scale. */
const gltfNodeMatrix = (node: NonNullable<GltfDocument["nodes"]>[number]): Matrix | null => {
  if (node.matrix !== undefined) {
    if (node.matrix.length !== 16 || !node.matrix.every(Number.isFinite)) return null;
    const m = node.matrix;
    return Array.from({ length: 16 }, (_, index) => m[(index % 4) * 4 + Math.floor(index / 4)]!);
  }
  const t = vector3(node.translation ?? [0, 0, 0]);
  const s = vector3(node.scale ?? [1, 1, 1]);
  const q = node.rotation ?? [0, 0, 0, 1];
  if (!t || !s || q.length !== 4 || !q.every(Number.isFinite)) return null;
  const [x, y, z, w] = q as [number, number, number, number];
  return [
    (1 - 2 * (y * y + z * z)) * s[0],
    2 * (x * y - z * w) * s[1],
    2 * (x * z + y * w) * s[2],
    t[0],
    2 * (x * y + z * w) * s[0],
    (1 - 2 * (x * x + z * z)) * s[1],
    2 * (y * z - x * w) * s[2],
    t[1],
    2 * (x * z - y * w) * s[0],
    2 * (y * z + x * w) * s[1],
    (1 - 2 * (x * x + y * y)) * s[2],
    t[2],
    0,
    0,
    0,
    1,
  ];
};

/** Splits a GLB into its decoded JSON document and optional binary chunk; null for anything else. */
const parseGlb = (glb: Uint8Array): { document: GltfDocument; bin: Uint8Array | null } | null => {
  if (glb.byteLength < 20 || glb.byteLength > MAX_PART_EXPORT_BYTES) return null;
  const header = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(16, true) !== 0x4e4f534a)
    return null;
  const jsonEnd = 20 + header.getUint32(12, true);
  if (jsonEnd > glb.byteLength) return null;
  const document = decodeGltf(new TextDecoder().decode(glb.subarray(20, jsonEnd)));
  if (document._tag === "None") return null;
  const binStart = jsonEnd + 8;
  if (binStart > glb.byteLength || header.getUint32(jsonEnd + 4, true) !== 0x004e4942)
    return { document: document.value, bin: null };
  const binEnd = binStart + header.getUint32(jsonEnd, true);
  if (binEnd > glb.byteLength) return null;
  return { document: document.value, bin: glb.subarray(binStart, binEnd) };
};

/** Every mesh instance in the default scene with its composed node transform.
 * Null for missing references, cycles, or invalid transforms. */
const sceneMeshes = (document: GltfDocument): { world: Matrix; mesh: GltfMesh }[] | null => {
  const { nodes = [], meshes = [] } = document;
  const roots = document.scenes?.[document.scene ?? 0]?.nodes;
  if (!roots) return null;
  const instances: { world: Matrix; mesh: GltfMesh }[] = [];
  const visited = new Set<number>();
  const pending = roots.map((index) => ({ index, parent: IDENTITY }));
  while (pending.length > 0) {
    const { index, parent } = pending.pop()!;
    const node = nodes[index];
    if (!node || visited.has(index)) return null;
    visited.add(index);
    const local = gltfNodeMatrix(node);
    if (!local) return null;
    const world = multiply(parent, local);
    for (const child of node.children ?? []) pending.push({ index: child, parent: world });
    if (node.mesh === undefined) continue;
    const mesh = meshes[node.mesh];
    if (!mesh) return null;
    instances.push({ world, mesh });
  }
  return instances;
};

/** Reads a normalized GLB's default scene bounds from POSITION accessor min/max without decoding vertices.
 * Returns null when the file cannot establish bounds, which callers report as unknown rather than empty. */
export const readCadGeometryBounds = (glb: Uint8Array): CadBounds | null => {
  const parsed = parseGlb(glb);
  if (!parsed) return null;
  const { accessors = [] } = parsed.document;
  const instances = sceneMeshes(parsed.document);
  if (!instances) return null;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const { world, mesh } of instances) {
    for (const primitive of mesh.primitives) {
      const position = primitive.attributes.POSITION;
      if (position === undefined) continue;
      const accessor = accessors[position];
      const localMin = vector3(accessor?.min);
      const localMax = vector3(accessor?.max);
      if (!accessor || accessor.normalized || !localMin || !localMax) return null;
      const box = transformBounds(world, { min: localMin, max: localMax });
      for (const axis of [0, 1, 2] as const) {
        min[axis] = Math.min(min[axis], box.min[axis]);
        max[axis] = Math.max(max[axis], box.max[axis]);
      }
    }
  }
  const bounds = { min, max };
  return isFiniteBounds(bounds) ? bounds : null;
};

/** Loads part bounds once per stored asset. Missing, oversized, or unreadable geometry maps to null. */
export const loadCadBounds = Effect.fn("loadCadBounds")(function* <E>(
  manifest: CadSnapshotManifest,
  readAsset: (sha256: string) => Effect.Effect<Uint8Array, E>,
  cache: Map<string, CadBounds | null>,
  geometryKeys: ReadonlySet<string>,
) {
  const assets = new Map(manifest.assets.map((asset) => [asset.geometryKey, asset]));
  const result = new Map<string, CadBounds | null>();
  for (const key of geometryKeys) {
    const asset = assets.get(key);
    if (!asset || asset.byteLength > MAX_PART_EXPORT_BYTES) {
      result.set(key, null);
      continue;
    }
    let bounds = cache.get(asset.sha256);
    if (bounds === undefined) {
      bounds = readCadGeometryBounds(yield* readAsset(asset.sha256));
      cache.set(asset.sha256, bounds);
    }
    result.set(key, bounds);
  }
  return result;
});

export interface CadTriangleMesh {
  /** Part-space vertices in meters, xyz interleaved, with the GLB's own node transforms applied. */
  readonly positions: Float64Array;
  /** Three vertex indices per triangle. */
  readonly indices: Uint32Array;
}
const INDEX_BYTES: Readonly<Record<number, number>> = { 5121: 1, 5123: 2, 5125: 4 };

/** Decodes every triangle in a GLB's default scene. Returns null for anything it would have to guess
 * at (non-triangle primitives, non-float positions, out-of-range indices or byte ranges), so callers
 * report the part as unknown instead of intersecting a misread mesh. */
export const readCadTriangleMesh = (glb: Uint8Array): CadTriangleMesh | null => {
  const parsed = parseGlb(glb);
  if (!parsed?.bin) return null;
  const { document, bin } = parsed;
  const instances = sceneMeshes(document);
  if (!instances) return null;
  const { accessors = [], bufferViews = [] } = document;
  const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  // An accessor's first byte and stride inside the binary chunk, or null when any element falls outside it.
  const locate = (index: number, elementBytes: number) => {
    const accessor = accessors[index];
    const view = accessor?.bufferView === undefined ? undefined : bufferViews[accessor.bufferView];
    if (!accessor || accessor.count === undefined || !view || (view.buffer ?? 0) !== 0) return null;
    const stride = view.byteStride ?? elementBytes;
    const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const viewEnd = (view.byteOffset ?? 0) + view.byteLength;
    const end = start + Math.max(0, accessor.count - 1) * stride + elementBytes;
    if (stride < elementBytes || end > viewEnd || viewEnd > bin.byteLength) return null;
    return { count: accessor.count, start, stride };
  };
  const positions: number[] = [];
  const indices: number[] = [];
  for (const { world, mesh } of instances)
    for (const primitive of mesh.primitives) {
      const positionIndex = primitive.attributes.POSITION;
      const accessor = positionIndex === undefined ? undefined : accessors[positionIndex];
      if ((primitive.mode ?? 4) !== 4 || positionIndex === undefined || !accessor) return null;
      if (accessor.componentType !== 5126 || accessor.type !== "VEC3" || accessor.normalized)
        return null;
      const position = locate(positionIndex, 12);
      if (!position) return null;
      const base = positions.length / 3;
      for (let i = 0; i < position.count; i++) {
        const at = position.start + i * position.stride;
        positions.push(
          ...applyPoint(world, [
            data.getFloat32(at, true),
            data.getFloat32(at + 4, true),
            data.getFloat32(at + 8, true),
          ]),
        );
      }
      if (primitive.indices === undefined) {
        if (position.count % 3 !== 0) return null;
        for (let i = 0; i < position.count; i++) indices.push(base + i);
      } else {
        const indexAccessor = accessors[primitive.indices];
        const bytes = INDEX_BYTES[indexAccessor?.componentType ?? 0];
        const range =
          bytes && indexAccessor?.type === "SCALAR" ? locate(primitive.indices, bytes) : null;
        if (!bytes || !range || range.count % 3 !== 0) return null;
        for (let i = 0; i < range.count; i++) {
          const at = range.start + i * range.stride;
          const vertex =
            bytes === 1
              ? data.getUint8(at)
              : bytes === 2
                ? data.getUint16(at, true)
                : data.getUint32(at, true);
          if (vertex >= position.count) return null;
          indices.push(base + vertex);
        }
      }
      if (indices.length / 3 > CAD_CHECK_LIMITS.meshTriangles) return null;
    }
  if (indices.length === 0) return null;
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices) };
};

/** Reads each asset's triangles once per call. Missing, oversized, or unreadable geometry maps to null. */
export const loadCadMeshes = Effect.fn("loadCadMeshes")(function* <E>(
  manifest: CadSnapshotManifest,
  readAsset: (sha256: string) => Effect.Effect<Uint8Array, E>,
  geometryKeys: ReadonlySet<string>,
) {
  const assets = new Map(manifest.assets.map((asset) => [asset.geometryKey, asset]));
  const bySha = new Map<string, CadTriangleMesh | null>();
  const result = new Map<string, CadTriangleMesh | null>();
  for (const key of geometryKeys) {
    const asset = assets.get(key);
    if (!asset || asset.byteLength > MAX_PART_EXPORT_BYTES) {
      result.set(key, null);
      continue;
    }
    let mesh = bySha.get(asset.sha256);
    if (mesh === undefined) {
      mesh = readCadTriangleMesh(yield* readAsset(asset.sha256));
      bySha.set(asset.sha256, mesh);
    }
    result.set(key, mesh);
  }
  return result;
});

type CadSolidKernel = Awaited<ReturnType<typeof Module>>;
type CadSolid = InstanceType<CadSolidKernel["Manifold"]>;
let solidKernel: Promise<CadSolidKernel> | undefined;
/** The manifold-3d WASM module, instantiated once per process on first use. */
export const loadCadSolidKernel = Effect.promise(
  () =>
    (solidKernel ??= Module().then((kernel) => {
      kernel.setup();
      return kernel;
    })),
);
export interface CadCheckSolids {
  readonly meshes: ReadonlyMap<string, CadTriangleMesh | null>;
  readonly kernel: CadSolidKernel;
}

export interface PartOccurrence {
  readonly occurrenceId: string;
  readonly name: string;
  readonly geometryKey: string;
  readonly transform: Matrix;
}
interface WorldBox extends CadBounds {
  readonly occurrence: PartOccurrence;
}
const ref = ({ occurrenceId, name }: PartOccurrence) => ({ occurrenceId, name });
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byId = (a: PartOccurrence, b: PartOccurrence) => compare(a.occurrenceId, b.occurrenceId);
const byPair = (a: CadCheckFinding, b: CadCheckFinding) =>
  compare(a.occurrences[0]!.occurrenceId, b.occurrences[0]!.occurrenceId) ||
  compare(a.occurrences[1]?.occurrenceId ?? "", b.occurrences[1]?.occurrenceId ?? "");
const pair = (a: PartOccurrence, b: PartOccurrence) => [a, b].sort(byId).map(ref);
/**
 * When an agent may decline a cad_checks draft, in the words every agent-facing text uses. A plan
 * to change a part later does not excuse a defect drawn now, and a part named as a placeholder,
 * in chat or in the design brief, excuses only the draft its unfinished state explains; see
 * "Drafts, reminders, and the backstop" in CadChecks.md.
 */
export const CAD_DRAFT_DECLINE_RULE =
  'Decline a draft (declinedDrafts:[{publicationKey,explanation}]) only when the user said that part is a placeholder or not modeled yet, the user asked for no CAD comments, the user asked only a question rather than for a review, the user explicitly asked you to skip that part in this request ("skip the drivetrain"), one of your published comments already covers it, you asked the user about that part in this reply, or you inspected the parts and the draft is wrong for this model; say which in the explanation. A plan to rework, move, or merge parts later, calling the design a work in progress, or saying a part is unfinished or hard to place is never a reason, alone or together; only an explicit request to skip the part is. A placeholder excuses only the draft that its unfinished state explains, such as a stand-in belt with no pulleys: a second copy of that part, or another part running into it, is still a finding. When the user said a part is not modeled yet and the model has it, publish its drafts and tell the user the two disagree.';
/** What each check does and does not prove. Pages state these once instead of on every finding. */
export const CAD_CHECK_EXPLANATIONS = {
  drivetrain:
    "Reads gears, pulleys, belts, chains, shafts, bearings, gearboxes, motors, and rollers from vendor part names, fits each part's rotation axis from its mesh, and traces power from every motor. problem: true means the drive will not work as modeled (gears at the wrong center distance, a belt or chain with no pulley or sprocket at an end, a shaft with no bearing, rollers no motor reaches). Each one is a finding for a CAD comment. problem: false findings are traced facts such as ratios and power paths. Parts without vendor names are not recognized, so a part missing from a trace is unrecognized, not absent.",
  "mesh-interference":
    "The two solids share this volume in their original placements. Intended fits touch at zero volume, so this is usually a modeling error or a real collision: a duplicate part, a gear or shaft in the wrong spot, a plate through a tube. Parts modeled undeformed on purpose (a compressed game piece, press fits, threads) also appear. Pairs inside one subassembly are listed last because they are usually the kit author's modeling choice.",
  "overlapping-bounds":
    "World-space bounding boxes overlap. Boxes overlap for many valid designs (fasteners in holes, parts in pockets), so this is an interference lead, not proof; verify the surfaces visually before commenting.",
  "coincident-instances":
    "Two instances of the same part share a placement, which usually means a duplicate insertion. It does not prove which instance is redundant.",
  "degenerate-geometry":
    "The part's bounds are unavailable or nearly flat on one axis. Surface bodies and sheets can be intentional; unavailable bounds mean the geometry could not be measured, not that it is empty.",
  compression:
    "How far each recognized roller or wheel presses into a modeled game piece (depth in meters, per roller), or the gap when it stops less than a quarter inch short. withinIntent compares it with the stated compression and is null without one. A human double check: ask the user to confirm each depth against the squeeze they intend. Nothing is measured when no game piece is modeled (summary.gamePieces is 0).",
  travel:
    "Moves the stated parts through the stated range and past each end, and reports moving parts that run into parts that stay put, compared with the modeled pose so fits already touching there are left out. Mates are not read, so the range is only as right as the input, and a part left out of movingOccurrenceIds stays put: when a sprocket, motor, or cover that rides on the mechanism reads as hit, list it and sweep again. collision (problem: true) is one part that stays put and is hit inside the stated range, with the moving parts that reach it; stop is the first part met past an end; no-stop means nothing in the model stops it there. A fit that wraps the hinge, such as a tube turning in its bore, is not a hit. The sweep finding says how far the mechanism has moved in x, y, and z at each end: when that is not the way it should go, flip the axis or direction and sweep again before reporting anything. A human double check: show these to the user to confirm, since sampling every few degrees or half inch can step over a thin part.",
} satisfies Record<CadCheckName, string>;

/** Unsuppressed part occurrences at their original placement (explosion ignored). */
export const partOccurrences = (manifest: CadSnapshotManifest): PartOccurrence[] => {
  const nodes = new Map(manifest.nodes.map((node) => [node.id, node]));
  const suppressed = new Map<string, boolean>();
  const isSuppressed = (id: string): boolean => {
    const known = suppressed.get(id);
    if (known !== undefined) return known;
    const node = nodes.get(id);
    const result =
      !node || node.suppressed || (node.parentId !== null && isSuppressed(node.parentId));
    suppressed.set(id, result);
    return result;
  };
  return manifest.nodes.flatMap((node) =>
    node.kind === "part" && node.sourcePartKey !== null && !isSuppressed(node.id)
      ? [
          {
            occurrenceId: node.id,
            name: node.name,
            geometryKey: node.sourcePartKey,
            transform: node.transform,
          },
        ]
      : [],
  );
};

interface BoxPair {
  readonly a: WorldBox;
  readonly b: WorldBox;
  readonly overlapSize: Vector3;
  readonly overlapVolume: number;
}
/** Sort and sweep on X, then exact box tests on the survivors until the pair budget runs out.
 * The broad phase for both overlap checks. */
const overlappingBoxes = (boxes: readonly WorldBox[], budget: number) => {
  const sorted = [...boxes].sort((a, b) => a.min[0] - b.min[0] || byId(a.occurrence, b.occurrence));
  const pairs: BoxPair[] = [];
  let pairsEvaluated = 0;
  let budgetExhausted = false;
  sweep: for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      if (b.min[0] > a.max[0]) break;
      if (pairsEvaluated >= budget) {
        budgetExhausted = true;
        break sweep;
      }
      pairsEvaluated++;
      const overlap: CadBounds = {
        min: [
          Math.max(a.min[0], b.min[0]),
          Math.max(a.min[1], b.min[1]),
          Math.max(a.min[2], b.min[2]),
        ],
        max: [
          Math.min(a.max[0], b.max[0]),
          Math.min(a.max[1], b.max[1]),
          Math.min(a.max[2], b.max[2]),
        ],
      };
      const overlapSize = size(overlap);
      if (overlapSize.some((value) => value <= 0)) continue;
      const overlapVolume = volume(overlapSize);
      if (overlapVolume <= CAD_CHECK_LIMITS.overlapVolume) continue;
      pairs.push({ a, b, overlapSize, overlapVolume });
    }
  }
  return { pairs, pairsEvaluated, budgetExhausted };
};

const overlappingBounds = (pairs: readonly BoxPair[]) =>
  pairs
    .map(
      ({
        a,
        b,
        overlapSize,
        overlapVolume,
      }): Extract<CadCheckFinding, { check: "overlapping-bounds" }> => {
        const sizeA = size(a);
        const sizeB = size(b);
        const smaller = Math.min(volume(sizeA), volume(sizeB));
        return {
          check: "overlapping-bounds",
          occurrences: pair(a.occurrence, b.occurrence),
          overlapSize,
          overlapVolume,
          overlapFraction: smaller > 0 ? Math.min(1, overlapVolume / smaller) : 1,
          contained: ([0, 1, 2] as const).every(
            (axis) => overlapSize[axis] === Math.min(sizeA[axis], sizeB[axis]),
          ),
        };
      },
    )
    .sort((a, b) => b.overlapVolume - a.overlapVolume || byPair(a, b));

/** Onshape's row-major occurrence transform as the column-major array manifold-3d expects. */
const columnMajor = (m: Matrix) =>
  Array.from(
    { length: 16 },
    (_, index) => m[(index % 4) * 4 + Math.floor(index / 4)]!,
  ) as Parameters<CadSolid["transform"]>[0];

/** True when the nearest assembly containing both occurrences is below the root. */
const sharesSubassembly = (manifest: CadSnapshotManifest) => {
  const parents = new Map(manifest.nodes.map((node) => [node.id, node.parentId]));
  const ancestors = (id: string) => {
    const chain: string[] = [];
    for (let parent = parents.get(id); parent; parent = parents.get(parent)) chain.push(parent);
    return chain;
  };
  return (a: string, b: string) => {
    const aboveB = new Set(ancestors(b));
    const common = ancestors(a).find((id) => aboveB.has(id));
    return common !== undefined && (parents.get(common) ?? null) !== null;
  };
};

const cubicInches = (cubicMeters: number) =>
  `${Number((cubicMeters / 1.6387064e-5).toPrecision(2))} in³`;

/**
 * Ranks an exact overlap and says what it usually means, so an agent can triage a long list
 * without decoding volumes: cross-subassembly duplicates and collisions first, then overlaps inside
 * one subassembly, then a squeezed game piece, then fastener threads, then gears the drivetrain
 * analysis reads as meshing (`meshing`). Ranking only orders the list; every overlap stays in it.
 */
export const readOverlap = (
  smaller: string,
  larger: string,
  volume: number,
  fraction: number,
  withinSubassembly: boolean,
  meshing = false,
): { rank: number; reading: string } => {
  const amount = `${cubicInches(volume)} (${Math.round(fraction * 100)}% of ${smaller})`;
  if (meshing)
    return {
      rank: 4,
      reading: `${smaller} and ${larger} share ${amount} where their teeth mesh. Modeled gear teeth overlap at every mesh, so this is not a collision; the drivetrain check judges their spacing.`,
    };
  if (GAME_PIECE.test(smaller) || GAME_PIECE.test(larger))
    return {
      rank: 2,
      reading: `${smaller} and ${larger} share ${amount}. Game pieces are modeled undeformed, so this is usually an intended squeeze; mention it only if that part should not touch the piece.`,
    };
  if (FASTENER.test(smaller) || FASTENER.test(larger))
    return {
      rank: 3,
      reading: `${smaller} and ${larger} share ${amount}. Fastener threads and nuts are often modeled overlapping, so this is usually not a problem.`,
    };
  const duplicate = `${smaller} sits almost entirely inside ${larger} (${amount}): a duplicate or stale copy, or a second part modeled in the same place. Remove or move one.`;
  if (withinSubassembly)
    return {
      rank: 1,
      reading:
        fraction >= 0.9
          ? duplicate
          : `${smaller} and ${larger} share ${amount} inside one subassembly. Vendor kits sometimes overlap like this, but parts the team placed should not; check how they are mated.`,
    };
  if (fraction >= 0.9) return { rank: 0, reading: duplicate };
  return {
    rank: 0,
    reading: `${smaller} runs into ${larger}, sharing ${amount}: a real collision or a part in the wrong place. Explain or fix it.`,
  };
};

/**
 * Per-asset solids for one pass, built on first use and kept until `dispose`. `intersect` places
 * two solids, intersects them, and frees its copies before returning, so WASM memory stays flat
 * however many pairs a pass checks (see "Mesh interference" in CadChecks.md).
 */
const solidCache = (solids: CadCheckSolids | undefined) => {
  const owned: CadSolid[] = [];
  const local = new Map<string, CadSolid | null>();
  const solid = (geometryKey: string) => {
    const known = local.get(geometryKey);
    if (known !== undefined) return known;
    const mesh = solids?.meshes.get(geometryKey);
    let built: CadSolid | null = null;
    if (solids && mesh)
      try {
        const input = new solids.kernel.Mesh({
          numProp: 3,
          vertProperties: Float32Array.from(mesh.positions),
          triVerts: mesh.indices,
        });
        input.merge();
        built = new solids.kernel.Manifold(input);
        owned.push(built);
      } catch {
        // manifold-3d throws for meshes that are not closed, consistently oriented solids.
        built = null;
      }
    local.set(geometryKey, built);
    return built;
  };
  /**
   * The intersection volume of two placed solids and each one's own volume. With `pointsOver`,
   * `points` are the shared solid's vertices in world meters (x, y, z in each `stride`) when its
   * volume is above that, so only contacts worth a second look are read back. Frees every copy.
   */
  const intersect = (
    solidA: CadSolid,
    placeA: Matrix,
    solidB: CadSolid,
    placeB: Matrix,
    pointsOver: number | null = null,
  ) => {
    const temporary: CadSolid[] = [];
    try {
      const placedA = solidA.transform(columnMajor(placeA));
      temporary.push(placedA);
      const placedB = solidB.transform(columnMajor(placeB));
      temporary.push(placedB);
      const common = placedA.intersect(placedB);
      temporary.push(common);
      const volume = common.volume();
      const mesh = pointsOver !== null && volume > pointsOver ? common.getMesh() : null;
      return {
        volume,
        volumeA: placedA.volume(),
        volumeB: placedB.volume(),
        points: mesh ? { values: mesh.vertProperties, stride: mesh.numProp } : null,
      };
    } finally {
      for (const placed of temporary) placed.delete();
    }
  };
  return {
    solid,
    intersect,
    dispose: () => {
      for (const built of owned) built.delete();
    },
  };
};

/** Exact intersection of every broad-phase pair whose parts both form closed solids. */
const meshInterference = (
  manifest: CadSnapshotManifest,
  occurrences: readonly PartOccurrence[],
  pairs: readonly BoxPair[],
  solids: CadCheckSolids | undefined,
  meshing: (a: string, b: string) => boolean,
) => {
  const cache = solidCache(solids);
  try {
    const meshUnknown = occurrences.filter(
      (occurrence) => !cache.solid(occurrence.geometryKey),
    ).length;
    const within = sharesSubassembly(manifest);
    const ranked = pairs.flatMap(
      ({
        a,
        b,
      }): { rank: number; finding: Extract<CadCheckFinding, { check: "mesh-interference" }> }[] => {
        const solidA = cache.solid(a.occurrence.geometryKey);
        const solidB = cache.solid(b.occurrence.geometryKey);
        if (!solidA || !solidB) return [];
        const {
          volume: intersectionVolume,
          volumeA,
          volumeB,
        } = cache.intersect(solidA, a.occurrence.transform, solidB, b.occurrence.transform);
        if (intersectionVolume <= CAD_CHECK_LIMITS.overlapVolume) return [];
        const [smaller, larger] =
          volumeA <= volumeB ? [a.occurrence, b.occurrence] : [b.occurrence, a.occurrence];
        const intersectionFraction = Math.min(1, intersectionVolume / Math.min(volumeA, volumeB));
        const withinSubassembly = within(a.occurrence.occurrenceId, b.occurrence.occurrenceId);
        const { rank, reading } = readOverlap(
          smaller.name,
          larger.name,
          intersectionVolume,
          intersectionFraction,
          withinSubassembly,
          meshing(a.occurrence.occurrenceId, b.occurrence.occurrenceId),
        );
        return [
          {
            rank,
            finding: {
              check: "mesh-interference",
              occurrences: pair(a.occurrence, b.occurrence),
              intersectionVolume,
              intersectionFraction,
              withinSubassembly,
              reading,
            },
          },
        ];
      },
    );
    ranked.sort(
      (a, b) =>
        a.rank - b.rank ||
        b.finding.intersectionVolume - a.finding.intersectionVolume ||
        byPair(a.finding, b.finding),
    );
    return { findings: ranked.map(({ finding }) => finding), meshUnknown };
  } finally {
    cache.dispose();
  }
};

/** Same source part, near-identical transform. Sorted by X translation so each group is a short sweep. */
const coincidentInstances = (occurrences: readonly PartOccurrence[]) => {
  const groups = new Map<string, PartOccurrence[]>();
  for (const occurrence of occurrences)
    groups.set(occurrence.geometryKey, [...(groups.get(occurrence.geometryKey) ?? []), occurrence]);
  const findings: Extract<CadCheckFinding, { check: "coincident-instances" }>[] = [];
  for (const group of groups.values()) {
    const sorted = group.sort((a, b) => a.transform[3]! - b.transform[3]! || byId(a, b));
    for (let i = 0; i < sorted.length; i++)
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i]!;
        const b = sorted[j]!;
        if (b.transform[3]! - a.transform[3]! > CAD_CHECK_LIMITS.coincidence) break;
        const maxDeviation = Math.max(
          ...a.transform.map((value, index) => Math.abs(value - b.transform[index]!)),
        );
        if (maxDeviation > CAD_CHECK_LIMITS.coincidence) continue;
        findings.push({
          check: "coincident-instances",
          occurrences: pair(a, b),
          maxDeviation,
        });
      }
  }
  return findings.sort(byPair);
};

const degenerateGeometry = (
  occurrences: readonly PartOccurrence[],
  bounds: ReadonlyMap<string, CadBounds | null>,
) =>
  [...occurrences]
    .sort(byId)
    .flatMap((occurrence): Extract<CadCheckFinding, { check: "degenerate-geometry" }>[] => {
      const local = bounds.get(occurrence.geometryKey) ?? null;
      const dimensions = local ? size(local) : null;
      if (dimensions && Math.min(...dimensions) >= CAD_CHECK_LIMITS.degenerate) return [];
      return [
        {
          check: "degenerate-geometry",
          occurrences: [ref(occurrence)],
          size: dimensions,
        },
      ];
    });

/** Stated intent from cad_checks input: what the compression and travel checks judge against. */
export interface CadCheckIntent {
  readonly compression?: CadCompressionIntent;
  readonly travel?: readonly CadTravelRange[];
}
const INCH = 0.0254;
const inches = (meters: number, digits = 2) => `${(meters / INCH).toFixed(digits)} in`;
const unit = (vector: Vector3) => scale(vector, 1 / norm(vector));

type CompressionFinding = Extract<CadCheckFinding, { check: "compression" }>;
/** Roller depths into game pieces, judged against the stated range: outside it first, then deepest. */
const compressionFindings = (
  parts: readonly CadDrivetrainPart[],
  pieces: readonly PartOccurrence[],
  meshes: ReadonlyMap<string, CadTriangleMesh | null>,
  intent: CadCompressionIntent | undefined,
): CompressionFinding[] =>
  rollerCompression(parts, pieces, meshes, CAD_CHECK_LIMITS.compressionGap)
    .map(({ roller, piece, depth }): CompressionFinding => {
      const measured =
        depth > 0
          ? `${roller.name} presses ${inches(depth, 3)} into ${piece.name}.`
          : `${roller.name} stops ${inches(-depth, 3)} short of ${piece.name}, so it does not touch the piece as modeled.`;
      if (!intent)
        return {
          check: "compression",
          occurrences: [{ occurrenceId: roller.occurrenceId, name: roller.name }, ref(piece)],
          depth,
          withinIntent: null,
          reading: `${measured} No compression was stated; ask the user whether this is the squeeze they intend.`,
        };
      const stated = `the stated ${inches(intent.minimumMeters, 3)} to ${inches(intent.maximumMeters, 3)} per roller`;
      const withinIntent = depth >= intent.minimumMeters && depth <= intent.maximumMeters;
      const judged = withinIntent
        ? `That is inside ${stated}.`
        : `That is ${
            depth < intent.minimumMeters
              ? `${inches(intent.minimumMeters - depth, 3)} less`
              : `${inches(depth - intent.maximumMeters, 3)} more`
          } than ${stated}; ask the user which one is intended.`;
      return {
        check: "compression",
        occurrences: [{ occurrenceId: roller.occurrenceId, name: roller.name }, ref(piece)],
        depth,
        withinIntent,
        reading: `${measured} ${judged}`,
      };
    })
    .sort(
      (a, b) =>
        Number(a.withinIntent !== false) - Number(b.withinIntent !== false) ||
        b.depth - a.depth ||
        byPair(a, b),
    );

type TravelFinding = Extract<CadCheckFinding, { check: "travel" }>;
type SolidCache = ReturnType<typeof solidCache>;
/** What every travel range in one call shares, including one intersection budget. */
interface TravelScene {
  readonly occurrences: readonly PartOccurrence[];
  readonly bounds: ReadonlyMap<string, CadBounds | null>;
  readonly meshes: ReadonlyMap<string, CadTriangleMesh | null> | undefined;
  readonly cache: SolidCache;
  readonly parents: ReadonlyMap<string, string | null>;
  readonly names: ReadonlyMap<string, string>;
  readonly budget: { remaining: number };
}
/** Row-major rotation by `degrees` about the line through `center` along unit `axis`. */
const rotation = (center: Vector3, axis: Vector3, degrees: number): Matrix => {
  const angle = (degrees * Math.PI) / 180;
  const [c, s, k] = [Math.cos(angle), Math.sin(angle), 1 - Math.cos(angle)];
  const [x, y, z] = axis;
  const r = [
    [c + x * x * k, x * y * k - z * s, x * z * k + y * s],
    [y * x * k + z * s, c + y * y * k, y * z * k - x * s],
    [z * x * k - y * s, z * y * k + x * s, c + z * z * k],
  ] as const;
  // Translate so the line through `center` stays put.
  const t = r.map((row, i) => center[i]! - dot(row, center));
  return [...r[0], t[0]!, ...r[1], t[1]!, ...r[2], t[2]!, 0, 0, 0, 1];
};
const translation = ([x, y, z]: Vector3, distance: number): Matrix => [
  1,
  0,
  0,
  x * distance,
  0,
  1,
  0,
  y * distance,
  0,
  0,
  1,
  z * distance,
  0,
  0,
  0,
  1,
];
const boxesMeet = (a: CadBounds, b: CadBounds) =>
  ([0, 1, 2] as const).every((k) => a.min[k] < b.max[k] && b.min[k] < a.max[k]);
const counted = (count: number) => `${count} ${count === 1 ? "part" : "parts"}`;

/**
 * Sweeps one stated range: samples inside it and past each end, moves every part under the moving
 * occurrences, and records contacts with parts that stay put that grow past what they share at the
 * modeled pose. See "Travel" in CadChecks.md.
 */
const sweepTravel = (range: CadTravelRange, scene: TravelScene): TravelFinding[] => {
  const { occurrences, bounds, meshes, cache, parents, names, budget } = scene;
  const limits = CAD_CHECK_LIMITS;
  const rotate = range.motion === "rotate";
  // The two ends may come in either order: "from stow down 15 degrees" is 0 to -15.
  const stated =
    range.motion === "rotate"
      ? [range.fromDegrees, range.toDegrees]
      : [range.fromMeters, range.toMeters];
  const [from, to] = [Math.min(...stated), Math.max(...stated)];
  const at = (position: number) =>
    rotate ? `${Number(position.toFixed(1)) + 0}°` : inches(position);
  const margin = rotate ? `${limits.overtravelDegrees}°` : inches(limits.overtravelMeters);
  const given = range.movingOccurrenceIds.map((occurrenceId) => ({
    occurrenceId,
    name: names.get(occurrenceId) ?? occurrenceId,
  }));
  // Leads every summary as a label. Agents name the mechanism or the range, so it is never the
  // subject of a sentence.
  const label = range.name ?? given.map((part) => part.name).join(", ");
  const pivot =
    range.motion === "rotate"
      ? occurrences.find((occurrence) => occurrence.occurrenceId === range.pivotOccurrenceId)
      : undefined;
  const listed = [...given, ...(pivot ? [ref(pivot)] : [])];
  const sweep = (summary: string): TravelFinding => ({
    check: "travel",
    kind: "sweep",
    problem: false,
    positions: null,
    summary,
    occurrences: listed,
  });
  const moving = new Set(range.movingOccurrenceIds);
  const isMoving = (id: string) => {
    for (let node: string | null | undefined = id; node; node = parents.get(node))
      if (moving.has(node)) return true;
    return false;
  };
  const movers = occurrences.filter((occurrence) => isMoving(occurrence.occurrenceId));
  if (movers.length === 0)
    return [
      sweep(`${label}: no unsuppressed part is among the moving occurrences, so nothing moved.`),
    ];

  let motion: (position: number) => Matrix;
  let hinge: { readonly center: Vector3; readonly axis: Vector3 } | null = null;
  let how: string;
  if (range.motion === "rotate") {
    const axis = unit(range.axis);
    const mesh = pivot ? meshes?.get(pivot.geometryKey) : undefined;
    const fit = pivot && mesh ? fitCadAxis(mesh, pivot.transform) : null;
    if (!pivot || !fit)
      return [
        sweep(
          `${label}: ${pivot?.name ?? "the pivot"} is suppressed or has no readable mesh, so no hinge axis could be fitted. Pick a shaft or bearing on the pivot.`,
        ),
      ];
    // The pivot's principal axis nearest the given one, turned to agree with it.
    const closest = fit.candidates.reduce((best, candidate) =>
      Math.abs(dot(candidate.axis, axis)) > Math.abs(dot(best.axis, axis)) ? candidate : best,
    );
    const alignment = Math.abs(dot(closest.axis, axis));
    if (alignment < limits.travelAxisMatch)
      return [
        sweep(
          `${label}: none of ${pivot.name}'s fitted axes is within 25° of the given axis (the closest is ${Math.round((Math.acos(Math.min(1, alignment)) * 180) / Math.PI)}° off), so the hinge is unknown. Give the axis the pivot turns about.`,
        ),
      ];
    const line = {
      center: closest.center,
      axis: dot(closest.axis, axis) < 0 ? scale(closest.axis, -1) : closest.axis,
    };
    hinge = line;
    motion = (degrees) => rotation(line.center, line.axis, degrees);
    how = `about ${pivot.name}`;
  } else {
    const direction = unit(range.direction);
    motion = (meters) => translation(direction, meters);
    how = `along [${direction.map((value) => Number(value.toFixed(3)) + 0).join(", ")}]`;
  }

  // Inside the range at most one step apart, then past each end. Long ranges step more coarsely.
  // The epsilon keeps an exact multiple (one inch in half-inch steps) from rounding up a step.
  const step = rotate ? limits.travelStepDegrees : limits.travelStepMeters;
  const over = rotate ? limits.overtravelDegrees : limits.overtravelMeters;
  const overSteps = Math.ceil(over / step - 1e-9);
  const insideSteps = Math.min(
    Math.max(1, Math.ceil((to - from) / step - 1e-9)),
    limits.travelPositions - 1 - 2 * overSteps,
  );
  type Side = "inside" | "from" | "to";
  const samples: { readonly position: number; readonly side: Side }[] = [
    ...Array.from({ length: insideSteps + 1 }, (_, i) => ({
      position: from + ((to - from) * i) / insideSteps,
      side: "inside" as const,
    })),
    ...Array.from({ length: overSteps }, (_, i) => ({
      position: from - (over * (i + 1)) / overSteps,
      side: "from" as const,
    })),
    ...Array.from({ length: overSteps }, (_, i) => ({
      position: to + (over * (i + 1)) / overSteps,
      side: "to" as const,
    })),
  ];

  // Parts that stay put.
  const fixed = occurrences.flatMap((occurrence) => {
    if (isMoving(occurrence.occurrenceId)) return [];
    const box = worldCadBounds(occurrence.transform, bounds.get(occurrence.geometryKey));
    return box ? [{ occurrence, box }] : [];
  });
  // The pivot shaft, its bearings and spacers: parallel to the hinge and on it.
  const coaxial = new Map<string, boolean>();
  const isPivotHardware = (occurrence: PartOccurrence) => {
    if (!hinge) return false;
    let known = coaxial.get(occurrence.occurrenceId);
    if (known === undefined) {
      const mesh = meshes?.get(occurrence.geometryKey);
      const fit = mesh ? fitCadAxis(mesh, occurrence.transform) : null;
      known =
        fit !== null &&
        Math.abs(dot(fit.axis, hinge.axis)) >= PARALLEL &&
        lineDistance(fit.center, hinge.center, hinge.axis) <= limits.travelCoaxial;
      coaxial.set(occurrence.occurrenceId, known);
    }
    return known;
  };

  // Two directions across the hinge, to measure angles around it.
  const across = ((): readonly [Vector3, Vector3] | null => {
    if (!hinge) return null;
    const [x, y, z] = hinge.axis;
    // Start from the world axis the hinge leans on least, so the cross product is never short.
    const seed: Vector3 =
      Math.abs(x) <= Math.abs(y) && Math.abs(x) <= Math.abs(z)
        ? [1, 0, 0]
        : Math.abs(y) <= Math.abs(z)
          ? [0, 1, 0]
          : [0, 0, 1];
    const u = unit([
      y * seed[2] - z * seed[1],
      z * seed[0] - x * seed[2],
      x * seed[1] - y * seed[0],
    ]);
    return [u, [y * u[2] - z * u[1], z * u[0] - x * u[2], x * u[1] - y * u[0]]];
  })();
  /**
   * True when a shared solid wraps the hinge: its vertices span `travelWrapDegrees` or more around
   * the hinge line. A boss turning in its bore overlaps it in slivers all the way around, while a
   * part the motion runs into sits to one side. See "Travel" in CadChecks.md.
   */
  const wrapsHinge = (points: { readonly values: Float32Array; readonly stride: number }) => {
    if (!hinge || !across) return false;
    const angles: number[] = [];
    for (let i = 0; i + 2 < points.values.length; i += points.stride) {
      const offset = sub(
        [points.values[i]!, points.values[i + 1]!, points.values[i + 2]!],
        hinge.center,
      );
      const [u, v] = [dot(offset, across[0]), dot(offset, across[1])];
      // A vertex on the hinge line has no direction around it.
      if (Math.hypot(u, v) > 1e-5) angles.push(Math.atan2(v, u));
    }
    if (angles.length < 2) return false;
    angles.sort((a, b) => a - b);
    let gap = angles[0]! + 2 * Math.PI - angles.at(-1)!;
    for (let i = 1; i < angles.length; i++) gap = Math.max(gap, angles[i]! - angles[i - 1]!);
    return 2 * Math.PI - gap >= (limits.travelWrapDegrees * Math.PI) / 180;
  };

  interface Contact {
    readonly mover: PartOccurrence;
    readonly other: PartOccurrence;
    readonly hits: { readonly position: number; readonly side: Side; readonly volume: number }[];
  }
  const contacts = new Map<string, Contact>();
  const baselines = new Map<string, number>();
  const unchecked = new Set<string>();
  let stoppedAt: number | null = null;
  sampling: for (const [index, sample] of samples.entries()) {
    const move = motion(sample.position);
    for (const mover of movers) {
      const local = bounds.get(mover.geometryKey);
      const placed = multiply(move, mover.transform);
      const box = worldCadBounds(placed, local);
      if (!box) {
        unchecked.add(mover.occurrenceId);
        continue;
      }
      const solid = cache.solid(mover.geometryKey);
      for (const { occurrence: other, box: otherBox } of fixed) {
        if (!boxesMeet(box, otherBox) || isPivotHardware(other)) continue;
        const otherSolid = cache.solid(other.geometryKey);
        if (!solid || !otherSolid) {
          unchecked.add(solid ? other.occurrenceId : mover.occurrenceId);
          continue;
        }
        // At most two intersections follow: the modeled pose once per pair, then this position.
        if (budget.remaining < 2) {
          stoppedAt = index;
          break sampling;
        }
        const key = `${mover.occurrenceId} ${other.occurrenceId}`;
        const baseline =
          baselines.get(key) ??
          (() => {
            const start = worldCadBounds(mover.transform, local);
            let shared = 0;
            if (start && boxesMeet(start, otherBox)) {
              budget.remaining--;
              shared = cache.intersect(solid, mover.transform, otherSolid, other.transform).volume;
            }
            baselines.set(key, shared);
            return shared;
          })();
        budget.remaining--;
        // A contact must more than double what the pair shares as modeled.
        const threshold = baseline + Math.max(limits.overlapVolume, baseline);
        const { volume, points } = cache.intersect(
          solid,
          placed,
          otherSolid,
          other.transform,
          hinge ? threshold : null,
        );
        if (volume <= threshold) continue;
        if (points && wrapsHinge(points)) continue;
        const contact = contacts.get(key) ?? { mover, other, hits: [] };
        contact.hits.push({ ...sample, volume });
        contacts.set(key, contact);
      }
    }
  }
  const sampled = (side: Side) =>
    stoppedAt === null || samples.slice(stoppedAt).every((sample) => sample.side !== side);

  // One collision for each part that stays put and is hit inside the range, however many moving
  // parts reach it: an arm that swings into a frame tube hits it with every plate and screw.
  const struck = new Map<string, { other: PartOccurrence; reached: Contact[] }>();
  for (const contact of contacts.values()) {
    if (!contact.hits.some((hit) => hit.side === "inside")) continue;
    const entry = struck.get(contact.other.occurrenceId) ?? { other: contact.other, reached: [] };
    entry.reached.push(contact);
    struck.set(contact.other.occurrenceId, entry);
  }
  const collisions = [...struck.values()]
    .map(({ other, reached }) => {
      const deepest = (contact: Contact) =>
        Math.max(...contact.hits.flatMap((hit) => (hit.side === "inside" ? [hit.volume] : [])));
      const movers = reached
        .map((contact) => ({ mover: contact.mover, volume: deepest(contact) }))
        .sort((a, b) => b.volume - a.volume || byId(a.mover, b.mover));
      const positions = reached.flatMap((contact) =>
        contact.hits.flatMap((hit) => (hit.side === "inside" ? [hit.position] : [])),
      );
      const [first, last] = [Math.min(...positions), Math.max(...positions)];
      const reach =
        movers.length === 1
          ? `with ${movers[0]!.mover.name}`
          : `with ${movers.length} of its parts, deepest ${movers[0]!.mover.name}`;
      const finding: TravelFinding = {
        check: "travel",
        kind: "collision",
        problem: true,
        positions: [first, last],
        summary: `${label}: it runs into ${other.name} (${reach}) ${first === last ? `at ${at(first)}` : `from ${at(first)} to ${at(last)}`}, inside the stated ${at(from)} to ${at(to)} travel. At the deepest they share ${cubicInches(movers[0]!.volume)}.`,
        occurrences: [
          ref(other),
          ...movers.slice(0, limits.travelCollisionParts).map(({ mover }) => ref(mover)),
        ],
      };
      return { first, finding };
    })
    .sort((a, b) => a.first - b.first || byPair(a.finding, b.finding))
    .map(({ finding }) => finding);

  /** The first part met past one end, or that nothing is met within the margin. */
  const end = (side: "from" | "to"): TravelFinding[] => {
    if (!sampled(side)) return [];
    const limit = side === "from" ? from : to;
    let best: { contact: Contact; position: number; volume: number } | null = null;
    for (const contact of contacts.values())
      for (const hit of contact.hits) {
        if (hit.side !== side) continue;
        const distance = Math.abs(hit.position - limit);
        const bestDistance = best ? Math.abs(best.position - limit) : Infinity;
        if (distance < bestDistance || (distance === bestDistance && hit.volume > best!.volume))
          best = { contact, position: hit.position, volume: hit.volume };
      }
    if (!best)
      return [
        {
          check: "travel",
          kind: "no-stop",
          problem: false,
          positions: null,
          summary: `${label}: nothing in the model stops it within ${margin} past ${at(limit)}. Ask the user whether a hard stop, or a soft limit in code, holds it at that end.`,
          occurrences: listed,
        },
      ];
    return [
      {
        check: "travel",
        kind: "stop",
        problem: false,
        positions: [best.position, best.position],
        summary: `${label}: past ${at(limit)}, it first meets ${best.contact.other.name} (with ${best.contact.mover.name}) at ${at(best.position)}. Ask the user whether that is the stop they intend.`,
        occurrences: [ref(best.contact.other), ref(best.contact.mover)],
      },
    ];
  };

  // Where the mechanism ends up, so a turn or direction read backwards shows in the result: how
  // far the moving part farthest from the hinge has gone at each end of the range.
  let tracked: { mover: PartOccurrence; point: Vector3; reach: number } | null = null;
  for (const mover of movers) {
    const box = worldCadBounds(mover.transform, bounds.get(mover.geometryKey));
    if (!box) continue;
    const point: Vector3 = [
      (box.min[0] + box.max[0]) / 2,
      (box.min[1] + box.max[1]) / 2,
      (box.min[2] + box.max[2]) / 2,
    ];
    const reach = hinge ? lineDistance(point, hinge.center, hinge.axis) : 0;
    if (!tracked || reach > tracked.reach) tracked = { mover, point, reach };
  }
  const ends = tracked
    ? [from, to]
        // An end at the modeled pose has moved nowhere.
        .filter((position) => position !== 0)
        .map((position) => {
          const moved = sub(applyPoint(motion(position), tracked.point), tracked.point)
            .map((meters) => Number((meters / INCH).toFixed(2)) + 0)
            .join(", ");
          const what = hinge ? `its part farthest from the hinge, ${tracked.mover.name},` : "it";
          return `At ${at(position)} ${what} has moved [${moved}] in (x, y, z from the modeled pose; Z is up).`;
        })
    : [];

  const notes = [
    `${label}: swept ${counted(movers.length)} ${how} from ${at(from)} to ${at(to)} in ${insideSteps + 1} positions, plus ${margin} past each end.`,
    ...ends,
    collisions.length > 0
      ? `It runs into ${collisions.length === 1 ? "1 part that stays put" : `${collisions.length} parts that stay put`} inside the range.`
      : "Nothing new touches it inside the range.",
    ...(unchecked.size > 0
      ? [
          `${counted(unchecked.size)} near the motion ${unchecked.size === 1 ? "is not a closed solid or has" : "are not closed solids or have"} unknown bounds, so ${unchecked.size === 1 ? "it was" : "they were"} not checked.`,
        ]
      : []),
    ...(stoppedAt !== null
      ? [
          `The intersection budget ran out at ${at(samples[stoppedAt]!.position)}; that position and the ones after it were not checked.`,
        ]
      : []),
  ];
  return [sweep(notes.join(" ")), ...collisions, ...end("from"), ...end("to")];
};

/** Every stated travel range, sharing one solid cache and one intersection budget. */
const travelFindings = (
  manifest: CadSnapshotManifest,
  occurrences: readonly PartOccurrence[],
  bounds: ReadonlyMap<string, CadBounds | null>,
  solids: CadCheckSolids | undefined,
  ranges: readonly CadTravelRange[],
) => {
  const cache = solidCache(solids);
  try {
    const scene: TravelScene = {
      // Game pieces are held or carried, and placement cubes locate parts: neither is a part of
      // the robot, so they neither stop a mechanism nor move with it.
      occurrences: occurrences.filter(
        (occurrence) => !isGamePiece(occurrence.name) && !isPlacementCube(occurrence.name),
      ),
      bounds,
      meshes: solids?.meshes,
      cache,
      parents: new Map(manifest.nodes.map((node) => [node.id, node.parentId])),
      names: new Map(manifest.nodes.map((node) => [node.id, node.name])),
      budget: { remaining: CAD_CHECK_LIMITS.travelIntersections },
    };
    return ranges.flatMap((range) => sweepTravel(range, scene));
  } finally {
    cache.dispose();
  }
};

/**
 * Where a check-placed comment marker goes: a surface point in the part's own coordinates, the
 * world direction to look at it from, the parts an inspection should show, and a description of the
 * spot for the agent to confirm against the inspection image.
 */
export interface CadCheckPlacement {
  readonly occurrenceId: string;
  readonly point: Vector3;
  readonly normal: Vector3;
  readonly isolate: readonly string[];
  readonly expected: string;
}

/** Inverse of a row-major affine transform. */
const inverseAffine = (m: Matrix): Matrix => {
  const [a, b, c, d, e, f, g, h, i] = [
    m[0]!,
    m[1]!,
    m[2]!,
    m[4]!,
    m[5]!,
    m[6]!,
    m[8]!,
    m[9]!,
    m[10]!,
  ];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const r = [
    (e * i - f * h) / det,
    (c * h - b * i) / det,
    (b * f - c * e) / det,
    (f * g - d * i) / det,
    (a * i - c * g) / det,
    (c * d - a * f) / det,
    (d * h - e * g) / det,
    (b * g - a * h) / det,
    (a * e - b * d) / det,
  ];
  const t = [m[3]!, m[7]!, m[11]!];
  return [
    r[0]!,
    r[1]!,
    r[2]!,
    -(r[0]! * t[0]! + r[1]! * t[1]! + r[2]! * t[2]!),
    r[3]!,
    r[4]!,
    r[5]!,
    -(r[3]! * t[0]! + r[4]! * t[1]! + r[5]! * t[2]!),
    r[6]!,
    r[7]!,
    r[8]!,
    -(r[6]! * t[0]! + r[7]! * t[1]! + r[8]! * t[2]!),
    0,
    0,
    0,
    1,
  ];
};

/**
 * The point where the subject's surface enters the other part, nearest the middle of their overlap:
 * a vertex of the exact intersection shared by triangles from both parts' surfaces, moved
 * SEAM_OFFSET out into the open corner between them (the bisector of both outward normals), so the
 * marker is not buried in either solid. The view direction is that bisector. Null when the meshes
 * are not closed solids or do not overlap.
 */
const seamPoint = (
  kernel: CadSolidKernel,
  subject: { mesh: CadTriangleMesh; transform: Matrix },
  other: { mesh: CadTriangleMesh; transform: Matrix },
): { point: Vector3; normal: Vector3 } | null => {
  const owned: CadSolid[] = [];
  const keep = (solid: CadSolid) => {
    owned.push(solid);
    return solid;
  };
  try {
    const place = ({ mesh, transform }: typeof subject) => {
      const input = new kernel.Mesh({
        numProp: 3,
        vertProperties: Float32Array.from(mesh.positions),
        triVerts: mesh.indices,
      });
      input.merge();
      const local = keep(new kernel.Manifold(input));
      return keep(keep(local.transform(columnMajor(transform))).asOriginal());
    };
    const a = place(subject);
    const b = place(other);
    const common = keep(a.intersect(b));
    if (common.volume() <= CAD_CHECK_LIMITS.overlapVolume) return null;
    const out = common.getMesh();
    const vertices = out.vertProperties.length / out.numProp;
    const at = (v: number): Vector3 => [
      out.vertProperties[v * out.numProp]!,
      out.vertProperties[v * out.numProp + 1]!,
      out.vertProperties[v * out.numProp + 2]!,
    ];
    // Vertices can repeat at boundaries between the two inputs' triangles; merge them by position.
    const keyOf = (v: number) =>
      at(v)
        .map((value) => Math.round(value * 1e7))
        .join(",");
    const canonical = new Map<string, number>();
    const merged = Array.from({ length: vertices }, (_, v) => {
      const key = keyOf(v);
      if (!canonical.has(key)) canonical.set(key, v);
      return canonical.get(key)!;
    });
    const sides = new Uint8Array(vertices);
    // Outward normals summed per vertex: index 0 for the subject's surface, 1 for the other part's.
    const normals = [
      new Map<number, [number, number, number]>(),
      new Map<number, [number, number, number]>(),
    ];
    const subjectId = a.originalID();
    for (let run = 0; run < out.runOriginalID.length; run++) {
      const bit = out.runOriginalID[run] === subjectId ? 1 : 2;
      for (let t = out.runIndex[run]!; t < out.runIndex[run + 1]!; t += 3) {
        const corners = [out.triVerts[t]!, out.triVerts[t + 1]!, out.triVerts[t + 2]!];
        for (const corner of corners) sides[merged[corner]!]! |= bit;
        const sums = normals[bit - 1]!;
        const [p, q, r] = corners.map(at) as [Vector3, Vector3, Vector3];
        const u = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
        const w = [r[0] - p[0], r[1] - p[1], r[2] - p[2]];
        const n: [number, number, number] = [
          u[1]! * w[2]! - u[2]! * w[1]!,
          u[2]! * w[0]! - u[0]! * w[2]!,
          u[0]! * w[1]! - u[1]! * w[0]!,
        ];
        for (const corner of corners) {
          const key = merged[corner]!;
          const sum = sums.get(key) ?? [0, 0, 0];
          sums.set(key, [sum[0] + n[0], sum[1] + n[1], sum[2] + n[2]]);
        }
      }
    }
    const middle: [number, number, number] = [0, 0, 0];
    for (let v = 0; v < vertices; v++) {
      const [x, y, z] = at(v);
      middle[0] += x / vertices;
      middle[1] += y / vertices;
      middle[2] += z / vertices;
    }
    let best: number | null = null;
    let bestDistance = Infinity;
    for (let v = 0; v < vertices; v++) {
      if (merged[v] !== v || sides[v] !== 3) continue;
      const [x, y, z] = at(v);
      const distance = Math.hypot(x - middle[0], y - middle[1], z - middle[2]);
      if (distance < bestDistance) {
        best = v;
        bestDistance = distance;
      }
    }
    if (best === null) return null;
    const seam = at(best);
    const unit = (v: readonly number[]) => {
      const length = Math.hypot(...v);
      return length > 0 ? v.map((value) => value / length) : [0, 0, 0];
    };
    // Out of both solids: the bisector of the two outward normals points into the open corner.
    const outward = unit(
      [0, 1, 2].map(
        (axis) =>
          unit(normals[0]!.get(best) ?? [0, 0, 0])[axis]! +
          unit(normals[1]!.get(best) ?? [0, 0, 0])[axis]!,
      ),
    );
    const direction =
      Math.hypot(...outward) > 0 ? outward : unit(seam.map((v, i) => v - middle[i]!));
    // A point exactly on both surfaces reads as hidden behind them, so sit just outside the seam.
    const world: Vector3 = [
      seam[0] + direction[0]! * SEAM_OFFSET,
      seam[1] + direction[1]! * SEAM_OFFSET,
      seam[2] + direction[2]! * SEAM_OFFSET,
    ];
    return {
      point: applyPoint(inverseAffine(subject.transform), world),
      normal: [direction[0]!, direction[1]!, direction[2]!],
    };
  } catch {
    // manifold-3d throws for meshes that are not closed, consistently oriented solids.
    return null;
  } finally {
    for (const solid of owned) solid.delete();
  }
};

/** How far a seam marker sits off the surfaces it joins, in meters. */
const SEAM_OFFSET = 0.0003;

/**
 * Placements for the drivetrain findings whose spot the geometry proves: a spinning part running
 * into another part and two gears set so close they overlap (the seam of the overlap), and a belt or
 * chain with a bare end (that end of the loop).
 */
const drivetrainPlacements = (
  findings: readonly CadCheckFinding[],
  occurrences: readonly PartOccurrence[],
  parts: readonly CadDrivetrainPart[],
  overlaps: readonly CadOverlap[],
  solids: CadCheckSolids,
) => {
  const byId = new Map(occurrences.map((occurrence) => [occurrence.occurrenceId, occurrence]));
  const recognized = new Map(parts.map((part) => [part.occurrenceId, part]));
  const overlapping = new Set(
    overlaps.map((overlap) =>
      overlap.occurrences
        .map((side) => side.occurrenceId)
        .sort()
        .join("|"),
    ),
  );
  const solidOf = (occurrenceId: string) => {
    const occurrence = byId.get(occurrenceId);
    const mesh = occurrence ? solids.meshes.get(occurrence.geometryKey) : null;
    return occurrence && mesh ? { mesh, transform: occurrence.transform } : null;
  };
  const placements = new Map<CadCheckFinding, CadCheckPlacement>();
  for (const finding of findings) {
    if (finding.check !== "drivetrain" || !finding.problem) continue;
    const [first, second] = finding.occurrences;
    if (
      (finding.kind === "collision" || finding.kind === "gear-mesh") &&
      first &&
      second &&
      overlapping.has([first.occurrenceId, second.occurrenceId].sort().join("|"))
    ) {
      const subject = solidOf(first.occurrenceId);
      const other = solidOf(second.occurrenceId);
      const seam = subject && other ? seamPoint(solids.kernel, subject, other) : null;
      if (seam)
        placements.set(finding, {
          occurrenceId: first.occurrenceId,
          ...seam,
          isolate: [first.occurrenceId, second.occurrenceId],
          expected: `where ${fullName(first.name)} meets ${fullName(second.name)}`,
        });
    }
    if (finding.kind === "loop" && first) {
      const belt = recognized.get(first.occurrenceId);
      const occurrence = byId.get(first.occurrenceId);
      const mesh = occurrence ? solids.meshes.get(occurrence.geometryKey) : null;
      const end =
        belt && occurrence && mesh
          ? beltEndPlacement(belt, mesh, occurrence.transform, parts)
          : null;
      if (end)
        placements.set(finding, {
          occurrenceId: first.occurrenceId,
          ...end,
          isolate: finding.occurrences.map((occurrence) => occurrence.occurrenceId),
          expected: `at the end of ${fullName(first.name)} that has no pulley`,
        });
    }
  }
  return placements;
};

/** Pure, deterministic pass over one snapshot. Same inputs always yield the same ordered findings. */
export const runCadChecks = (
  manifest: CadSnapshotManifest,
  bounds: ReadonlyMap<string, CadBounds | null>,
  checks: ReadonlySet<CadCheckName>,
  pairBudget: number = CAD_CHECK_LIMITS.pairBudget,
  solids?: CadCheckSolids,
  intent: CadCheckIntent = {},
) => {
  const occurrences = partOccurrences(manifest);
  const boxes = occurrences.flatMap((occurrence): WorldBox[] => {
    const world = worldCadBounds(occurrence.transform, bounds.get(occurrence.geometryKey));
    return world ? [{ ...world, occurrence }] : [];
  });
  const broad =
    checks.has("overlapping-bounds") || checks.has("mesh-interference")
      ? overlappingBoxes(boxes, pairBudget)
      : { pairs: [], pairsEvaluated: 0, budgetExhausted: false };
  const parts =
    (checks.has("drivetrain") || checks.has("compression") || checks.has("mesh-interference")) &&
    solids
      ? recognizeDrivetrainParts(occurrences, solids.meshes)
      : [];
  // Gear meshes come first: mesh-interference and the collision check both leave them out.
  const analysis =
    (checks.has("drivetrain") || checks.has("mesh-interference")) && solids
      ? [...analyzeCadDrivetrain(parts), ...internalGearMeshes(parts, occurrences, solids.meshes)]
      : [];
  const interference = checks.has("mesh-interference")
    ? meshInterference(manifest, occurrences, broad.pairs, solids, meshingPairs(analysis))
    : { findings: [], meshUnknown: 0 };
  const pieces = checks.has("compression")
    ? occurrences.filter((occurrence) => isGamePiece(occurrence.name))
    : [];
  const compression =
    checks.has("compression") && solids
      ? compressionFindings(parts, pieces, solids.meshes, intent.compression)
      : [];
  const travel = checks.has("travel")
    ? travelFindings(manifest, occurrences, bounds, solids, intent.travel ?? [])
    : [];
  const byId = new Map(occurrences.map((occurrence) => [occurrence.occurrenceId, occurrence]));
  const recognized = new Map(parts.map((part) => [part.occurrenceId, part]));
  // Exact overlaps, with each side's axis, for the collision check and its placements.
  const overlaps: CadOverlap[] = interference.findings.flatMap((finding) => {
    const sides = finding.occurrences.map((side) => {
      const occurrence = byId.get(side.occurrenceId);
      const mesh = occurrence ? solids?.meshes.get(occurrence.geometryKey) : null;
      return {
        ...side,
        fit:
          recognized.get(side.occurrenceId)?.fit ??
          (occurrence && mesh ? fitCadAxis(mesh, occurrence.transform) : null),
      };
    });
    const [a, b] = sides;
    return a && b
      ? [
          {
            occurrences: [a, b],
            volume: finding.intersectionVolume,
            withinSubassembly: finding.withinSubassembly,
          },
        ]
      : [];
  });
  // Each drivetrain finding's student wording stays beside it, like its placement: the agent sees
  // the summary, and only a draft publishes the comment.
  const comments = new Map<CadCheckFinding, CadDrivetrainComment>();
  const drivetrain =
    checks.has("drivetrain") && solids
      ? [...analysis, ...rotatingCollisions(parts, overlaps, analysis)]
          // Problems first; the sort is stable, so each group keeps occurrence order.
          .sort((a, b) => Number(b.problem) - Number(a.problem))
          .map(({ comment, ...finding }) => {
            const converted: CadCheckFinding = { check: "drivetrain", ...finding };
            if (comment !== undefined) comments.set(converted, comment);
            return converted;
          })
      : [];
  const placements = solids
    ? drivetrainPlacements(drivetrain, occurrences, parts, overlaps, solids)
    : new Map<CadCheckFinding, CadCheckPlacement>();
  const findings: CadCheckFinding[] = [
    ...drivetrain,
    ...travel,
    ...compression,
    ...interference.findings,
    ...(checks.has("overlapping-bounds") ? overlappingBounds(broad.pairs) : []),
    ...(checks.has("coincident-instances") ? coincidentInstances(occurrences) : []),
    ...(checks.has("degenerate-geometry") ? degenerateGeometry(occurrences, bounds) : []),
  ];
  return {
    findings,
    placements,
    comments,
    summary: {
      totalFindings: findings.length,
      partOccurrences: occurrences.length,
      boundsUnknown: occurrences.length - boxes.length,
      meshUnknown: interference.meshUnknown,
      pairsEvaluated: broad.pairsEvaluated,
      pairBudget,
      budgetExhausted: broad.budgetExhausted,
      ...(checks.has("compression") ? { gamePieces: pieces.length } : {}),
    },
  };
};

const invalid = (details: string) => new CadViewError({ reason: "invalid-operation", details });
const encodeFindingJson = Schema.encodeSync(Schema.fromJsonString(CadCheckFinding));
const encodeResultJson = Schema.encodeSync(Schema.fromJsonString(CadChecksResult));
const encodeDraftJson = Schema.encodeSync(Schema.fromJsonString(CadCheckDraft));
const significant = (value: number) => Number(value.toPrecision(4));
const significant3 = ([x, y, z]: Vector3): Vector3 => [
  significant(x),
  significant(y),
  significant(z),
];
/** A world box as sent to the agent, rounded like findings. Null if rounding overflows a coordinate. */
export const presentCadBounds = (bounds: CadBounds) => {
  const presented = {
    min: significant3(bounds.min),
    max: significant3(bounds.max),
    size: significant3(size(bounds)),
  };
  return Object.values(presented).flat().every(Number.isFinite) ? presented : null;
};
/** A finding as sent to the agent: four significant digits, since float noise only costs tokens. */
const presentFinding = (finding: CadCheckFinding): CadCheckFinding => {
  switch (finding.check) {
    case "mesh-interference":
      return {
        ...finding,
        intersectionVolume: significant(finding.intersectionVolume),
        intersectionFraction: significant(finding.intersectionFraction),
      };
    case "overlapping-bounds":
      return {
        ...finding,
        overlapSize: significant3(finding.overlapSize),
        overlapVolume: significant(finding.overlapVolume),
        overlapFraction: significant(finding.overlapFraction),
      };
    case "coincident-instances":
      return { ...finding, maxDeviation: significant(finding.maxDeviation) };
    case "degenerate-geometry":
      return { ...finding, size: finding.size && significant3(finding.size) };
    case "compression":
      return { ...finding, depth: significant(finding.depth) };
    case "travel":
      return {
        ...finding,
        positions: finding.positions && [
          significant(finding.positions[0]),
          significant(finding.positions[1]),
        ],
      };
    case "drivetrain":
      return finding;
  }
};
type DraftedKind = Exclude<
  Extract<CadCheckFinding, { check: "drivetrain" }>["kind"],
  "power-path" | "loop-length"
>;
// Each draft's body ends with a next step: a backstop comment is published as drafted, and a defect
// without one tells the student what is wrong but not what to do.
const DRAFT_LABELS = {
  "gear-mesh": {
    title: "Gears are at the wrong spacing",
    severity: "blocker",
    category: "interference",
  },
  loop: {
    title: "Belt or chain does not fit its pulleys",
    severity: "blocker",
    category: "assembly",
  },
  "shaft-support": { title: "Shaft has no bearing", severity: "blocker", category: "structure" },
  "stacked-shafts": { title: "Two shafts on one axis", severity: "concern", category: "assembly" },
  unpowered: { title: "Motor does not reach the rollers", severity: "blocker", category: "other" },
  collision: {
    title: "A spinning part runs into another part",
    severity: "blocker",
    category: "interference",
  },
  "motor-mount": {
    title: "Motor is not held by its plate",
    severity: "blocker",
    category: "assembly",
  },
} satisfies Record<DraftedKind, Pick<CadCheckDraft, "title" | "severity" | "category">>;
type MergedKind = "shaft-support" | "stacked-shafts" | "collision";
type DrivetrainFinding = Extract<CadCheckFinding, { check: "drivetrain" }>;
/**
 * Findings that state one problem across several parts share a key and become one comment with
 * several targets: every shaft without a bearing, every doubled shaft, and every spinning part
 * that runs into the same other part.
 */
const mergeKey = (finding: DrivetrainFinding) =>
  finding.kind === "shaft-support" || finding.kind === "stacked-shafts"
    ? finding.kind
    : finding.kind === "collision"
      ? `collision:${finding.occurrences[1]?.occurrenceId}`
      : null;
/**
 * A draft's key names the defect: its kind and parts on this snapshot. Every call that drafts the
 * defect on the snapshot gives it the same key, whichever other checks ran, and a new snapshot
 * gives new keys, so a later review in the chat never reuses a key published for another comment.
 */
const draftKey = (kind: string, snapshotId: string, targets: CadCheckDraft["targets"]) => {
  const parts = targets.flatMap((target) => (target.kind === "part" ? [target.occurrenceId] : []));
  const digest = NodeCrypto.createHash("sha256")
    .update([snapshotId, kind, ...parts.toSorted()].join("|"))
    .digest("hex");
  return `check-${kind}-${digest.slice(0, 6)}`;
};
const WHOLE_PART = "The problem is where this part sits, not one spot on it.";
/**
 * Draft bodies stop short of the 4000 characters a comment allows, so the note the backstop
 * appends (`BACKSTOP_NOTE`) always fits.
 */
const DRAFT_BODY_LIMIT = 3950;
/** A draft body: the problem, trimmed if it must be, then its whole next step. */
const withStep = (problem: string, step: string) =>
  `${clip(problem, DRAFT_BODY_LIMIT - step.length - 1)} ${step}`;
/**
 * The body of a merged draft, worded once for all its findings in the names a student would use.
 * A merged kind's findings only name parts, so the wording needs nothing else from them. Lists are
 * bounded so the longest names (120-character labels) and the longest lists still fit
 * DRAFT_BODY_LIMIT whole: a list inside a list names two parts, and a place names three shafts.
 */
const mergedBody = (kind: MergedKind, findings: readonly DrivetrainFinding[]) => {
  const several = findings.length > 1;
  switch (kind) {
    case "shaft-support": {
      // Each finding names its shaft first, then the parts on it.
      const shafts = countedList(
        findings.map(({ occurrences: [shaft, ...carried] }) =>
          carried.length > 0
            ? `${partPhrase(shaft!.name)} (which carries ${partList(
                carried.map((part) => part.name),
                2,
              )})`
            : partPhrase(shaft!.name),
        ),
      );
      return several
        ? withStep(
            `${upperFirst(shafts)} have no bearings, so nothing holds them in line.`,
            "Add a bearing where each shaft passes through a plate.",
          )
        : withStep(
            `${upperFirst(shafts)} has no bearing, so nothing holds it in line.`,
            "Add a bearing where it passes through a plate.",
          );
    }
    case "stacked-shafts": {
      // Shafts modeled inside one another are one place when every two of them overlap: three
      // copies of one shaft make three pairs but one place. Otherwise, as for three shafts in a row
      // that overlap only their neighbors, each overlapping pair is a place. Places that read the
      // same are counted (one on each roller).
      const overlapping = new Set<string>();
      const parent = new Map<string, string>();
      const find = (id: string): string => {
        const up = parent.get(id) ?? id;
        return up === id ? id : find(up);
      };
      const named = new Map<string, string>();
      for (const { occurrences } of findings) {
        const [a, b] = occurrences;
        named.set(a!.occurrenceId, a!.name).set(b!.occurrenceId, b!.name);
        overlapping
          .add(`${a!.occurrenceId} ${b!.occurrenceId}`)
          .add(`${b!.occurrenceId} ${a!.occurrenceId}`);
        const [rootA, rootB] = [find(a!.occurrenceId), find(b!.occurrenceId)];
        if (rootA !== rootB) parent.set(rootA, rootB);
      }
      const groups = new Map<string, Map<string, string>>();
      for (const [id, name] of named)
        groups.set(find(id), (groups.get(find(id)) ?? new Map<string, string>()).set(id, name));
      const sets = [...groups.values()].flatMap((group): string[][] => {
        const ids = [...group.keys()];
        return ids.every((x, i) => ids.slice(i + 1).every((y) => overlapping.has(`${x} ${y}`)))
          ? [[...group.values()]]
          : findings
              .filter(({ occurrences }) => group.has(occurrences[0]!.occurrenceId))
              .map(({ occurrences }) => occurrences.map((part) => part.name));
      });
      const places = new Map<string, number>();
      for (const set of sets) {
        const inside =
          set.length === 2 ? "one modeled inside the other" : "modeled inside one another";
        const sentence = set.every((name) => partName(name) === partName(set[0]!))
          ? `${set.length === 2 ? "Two" : set.length} copies of ${partPhrase(set[0]!)} sit on the same axis, ${inside}`
          : `${upperFirst(countedList(distinctPhrases(set), 3))} sit on the same axis, ${inside}`;
        places.set(sentence, (places.get(sentence) ?? 0) + 1);
      }
      const most = Math.max(...sets.map((set) => set.length));
      const step = `keep the shaft the parts are designed for and remove the ${most > 2 ? "others" : "other"}.`;
      return withStep(
        [...places]
          .slice(0, 6)
          .map(([sentence, count]) => `${sentence}${count > 1 ? `, in ${count} places` : ""}.`)
          .join(" ") +
          (places.size > 6
            ? ` ${[...places.values()].slice(6).reduce((sum, count) => sum + count, 0)} more places have the same problem.`
            : ""),
        sets.length > 1 ? `In each place, ${step}` : upperFirst(step),
      );
    }
    case "collision": {
      const subjects = findings.map((finding) => finding.occurrences[0]!.name);
      const other = findings[0]!.occurrences[1]!.name;
      return withStep(
        `${upperFirst(partList(subjects))} ${several ? "run" : "runs"} into ${partPhrase(other)}, so ${several ? "they" : "it"} can't turn as drawn.`,
        several
          ? `Move them or ${partPhrase(other)}, or cut clearance, then check each gap through a full turn.`
          : `Move ${partPhrase(subjects[0]!)} or ${partPhrase(other)}, or cut clearance, then check the gap through a full turn.`,
      );
    }
  }
};
type DraftPart = { readonly occurrenceId: string; readonly name: string };
/**
 * The body of a duplicate draft: a pair of parts in one place, or a stack of copies of one part.
 * Only occurrences of one part are called copies; the overlap alone proves where they sit.
 */
const duplicateBody = (parts: readonly DraftPart[]) => {
  const names = parts.map((part) => part.name);
  if (parts.length > 2)
    return `${parts.length} copies of ${partPhrase(names[0]!)} sit in the same place and overlap almost completely, so all but one are likely stale copies. Keep one and remove the others.`;
  if (partName(names[0]!) === partName(names[1]!))
    return `Two copies of ${partPhrase(names[0]!)} sit in the same place, one almost entirely inside the other, so one is likely a stale copy. Keep one and remove the other.`;
  const [a, b] = distinctPhrases(names);
  return withStep(
    `${upperFirst(a!)} and ${b!} sit in the same place, one almost entirely inside the other. One is likely a duplicate or stale copy, or a part in the wrong place.`,
    "Remove or move one.",
  );
};

/**
 * Publishable drafts for the defects the checks prove outright: drivetrain problems and near-total
 * duplicates. Partial collisions are left to the agent, because exact overlaps there mix real
 * problems (a gear through a tube) with tessellation noise (a bearing pressed into its plate).
 * Smaller models found these defects but rarely spent the effort to publish them; a draft makes
 * the right action one call. A duplicate whose parts a drivetrain draft already names is skipped.
 * Bodies are written for the student, since a draft may be published as offered: a drivetrain
 * finding brings its own `comments` entry, and merged and duplicate drafts are worded here.
 */
export const draftCadComments = (
  findings: readonly CadCheckFinding[],
  snapshotId: CadCheckDraft["inspectedSnapshotId"],
  placements: ReadonlyMap<CadCheckFinding, CadCheckPlacement> = new Map(),
  comments: ReadonlyMap<CadCheckFinding, CadDrivetrainComment> = new Map(),
): CadCheckDraft[] => {
  const names = new Map<string, string>();
  const target = (occurrence: DraftPart) => {
    names.set(occurrence.occurrenceId, occurrence.name);
    return {
      kind: "part" as const,
      // Replaced below with the name the student reads; see the end of this function.
      label: fullName(occurrence.name),
      occurrenceId: occurrence.occurrenceId,
      preciseLocationLimitation: WHOLE_PART,
    };
  };
  const partOf = (occurrence: DraftPart): DraftPart => ({
    occurrenceId: occurrence.occurrenceId,
    name: occurrence.name,
  });
  // Each draft with the kind its key names.
  const drafts: { kind: string; draft: CadCheckDraft }[] = [];
  const merged = new Map<
    string,
    { kind: MergedKind; draft: CadCheckDraft; findings: DrivetrainFinding[] }
  >();
  const named = new Set<string>();
  for (const finding of findings) {
    // A length mismatch is a finding, not a draft: its fix depends on parts the check cannot see.
    if (
      finding.check !== "drivetrain" ||
      !finding.problem ||
      finding.kind === "power-path" ||
      finding.kind === "loop-length"
    )
      continue;
    for (const occurrence of finding.occurrences) named.add(occurrence.occurrenceId);
    // A bearing draft is about the shaft; the parts it carries are named in the text. Targeting
    // them too would let an unrelated comment on a carried gear count as covering this draft.
    const subjects =
      finding.kind === "shaft-support" ? finding.occurrences.slice(0, 1) : finding.occurrences;
    const targets = subjects.slice(0, 20).map(target);
    const placement = placements.get(finding);
    const key = mergeKey(finding);
    const prior = key === null ? undefined : merged.get(key);
    if (prior) {
      const known = new Set(
        prior.draft.targets.flatMap((t) => (t.kind === "part" ? [t.occurrenceId] : [])),
      );
      prior.findings.push(finding);
      prior.draft = {
        ...prior.draft,
        targets: [
          ...prior.draft.targets,
          ...targets.filter((t) => !known.has(t.occurrenceId)),
        ].slice(0, 20),
        ...(placement || prior.draft.placements
          ? {
              placements: [
                ...(prior.draft.placements ?? []),
                ...(placement ? [placement] : []),
              ].slice(0, 20),
            }
          : {}),
      };
      continue;
    }
    const draft: CadCheckDraft = {
      kind: "new",
      // A merged draft's key and body are set below, once all its parts are known.
      publicationKey: draftKey(finding.kind, snapshotId, targets),
      inspectedSnapshotId: snapshotId,
      ...DRAFT_LABELS[finding.kind],
      ...(comments.get(finding)?.title ? { title: comments.get(finding)!.title! } : {}),
      body: clip(comments.get(finding)?.body ?? finding.summary, DRAFT_BODY_LIMIT),
      targets,
      ...(placement ? { placements: [placement] } : {}),
    };
    if (
      finding.kind === "shaft-support" ||
      finding.kind === "stacked-shafts" ||
      finding.kind === "collision"
    )
      merged.set(key!, { kind: finding.kind, draft, findings: [finding] });
    else drafts.push({ kind: finding.kind, draft });
  }
  // A merged draft is worded once, after every instance. A collision's title names its parts.
  for (const { kind, draft, findings: group } of merged.values()) {
    const subjects = group.map((finding) => partLabel(finding.occurrences[0]!.name));
    const other = group[0]!.occurrences[1]?.name;
    const title =
      kind === "collision" && other
        ? clip(
            upperFirst(
              `${countedList(subjects)} ${subjects.length > 1 ? "run" : "runs"} into ${partLabel(other)}`,
            ),
            160,
          )
        : draft.title;
    drafts.push({
      kind,
      draft: {
        ...draft,
        title,
        publicationKey: draftKey(kind, snapshotId, draft.targets),
        body: mergedBody(kind, group),
      },
    });
  }
  // Copies of one part form stacks: one draft per stack, not one per pair. Same-named parts that
  // overlap are grouped, and a group becomes one stack only when every two of its parts overlap;
  // otherwise, and for parts of different names (a spacer inside two bearings, two parts inside one
  // plate), each overlapping pair is its own draft.
  const pairs: { a: DraftPart; b: DraftPart }[] = [];
  const overlapping = new Set<string>();
  for (const finding of findings) {
    if (
      finding.check !== "mesh-interference" ||
      finding.withinSubassembly ||
      finding.intersectionFraction < 0.9 ||
      finding.occurrences.every((occurrence) => named.has(occurrence.occurrenceId)) ||
      readOverlap(finding.occurrences[0]!.name, finding.occurrences[1]?.name ?? "", 0, 1, false)
        .rank !== 0
    )
      continue;
    const [a, b] = [partOf(finding.occurrences[0]!), partOf(finding.occurrences[1]!)];
    pairs.push({ a, b });
    overlapping
      .add(`${a.occurrenceId} ${b.occurrenceId}`)
      .add(`${b.occurrenceId} ${a.occurrenceId}`);
  }
  const baseName = (part: DraftPart) => partName(part.name);
  const groupOf = new Map<string, string>();
  const root = (id: string): string => {
    const up = groupOf.get(id) ?? id;
    return up === id ? id : root(up);
  };
  for (const { a, b } of pairs)
    if (baseName(a) === baseName(b)) groupOf.set(root(a.occurrenceId), root(b.occurrenceId));
  const groups = new Map<string, Map<string, DraftPart>>();
  for (const { a, b } of pairs)
    if (baseName(a) === baseName(b)) {
      const group = groups.get(root(a.occurrenceId)) ?? new Map();
      groups.set(root(a.occurrenceId), group.set(a.occurrenceId, a).set(b.occurrenceId, b));
    }
  const isStack = (group: Map<string, DraftPart>) => {
    const ids = [...group.keys()];
    return ids.every((x, i) => ids.slice(i + 1).every((y) => overlapping.has(`${x} ${y}`)));
  };
  // Each stacked part's group, so only pairs inside one stack are left out below.
  const stacked = new Map<string, string>();
  const duplicateDraft = (parts: readonly DraftPart[]) => {
    const targets = parts.slice(0, 20).map(target);
    drafts.push({
      kind: "duplicate",
      draft: {
        kind: "new",
        publicationKey: draftKey("duplicate", snapshotId, targets),
        inspectedSnapshotId: snapshotId,
        title: "Duplicate part",
        body: duplicateBody(parts),
        severity: "concern",
        category: "assembly",
        targets,
      },
    });
  };
  for (const group of groups.values())
    if (group.size > 2 && isStack(group)) {
      duplicateDraft([...group.values()]);
      for (const id of group.keys()) stacked.set(id, root(id));
    }
  for (const { a, b } of pairs)
    if (
      stacked.get(a.occurrenceId) === undefined ||
      stacked.get(a.occurrenceId) !== stacked.get(b.occurrenceId)
    )
      duplicateDraft([a, b]);
  // Drafts that read the same word for word and share no part are one problem in several places,
  // such as one finding repeated in each instance of a subassembly. Apart, they read as one comment
  // posted twice. Drafts that share a part (a spacer inside two copies) stay apart.
  const targetId = (target: CadCheckDraft["targets"][number]) =>
    target.kind === "part" ? target.occurrenceId : target.label;
  const repeats: { kind: string; wording: string; group: CadCheckDraft[]; ids: Set<string> }[] = [];
  for (const { kind, draft } of drafts) {
    const wording = [kind, draft.title, draft.body, draft.severity, draft.category].join("\u0000");
    const ids = draft.targets.map(targetId);
    const prior = repeats.find(
      (repeat) => repeat.wording === wording && ids.every((id) => !repeat.ids.has(id)),
    );
    if (prior) {
      prior.group.push(draft);
      for (const id of ids) prior.ids.add(id);
    } else repeats.push({ kind, wording, group: [draft], ids: new Set(ids) });
  }
  const combined = repeats.map(({ kind, group }) => {
    const [first, ...others] = group;
    if (others.length === 0) return first!;
    const targets = group.flatMap((draft) => draft.targets).slice(0, 20);
    const placements = group.flatMap((draft) => draft.placements ?? []).slice(0, 20);
    const lead = first!.body.startsWith("The ") ? `the ${first!.body.slice(4)}` : first!.body;
    const body = `In ${group.length} places, ${lead}`;
    return {
      ...first!,
      publicationKey: draftKey(kind, snapshotId, targets),
      // Never at the cost of the next step at the end of the body.
      body: body.length <= DRAFT_BODY_LIMIT ? body : first!.body,
      targets,
      ...(placements.length > 0 ? { placements } : {}),
    };
  });
  // Target labels use the names the body uses ("40T gear"). Different parts whose labels match
  // keep their specs, and copies of one part are numbered ("(2 of 3)"): each roller's rounded hex
  // is instance <1> of its own roller kit, so instance tags would not tell them apart.
  return combined.map((draft) => {
    const labels = distinctLabels(
      draft.targets.map((target) =>
        target.kind === "part" ? (names.get(target.occurrenceId) ?? target.label) : target.label,
      ),
    );
    const total = new Map<string, number>();
    for (const label of labels) total.set(label, (total.get(label) ?? 0) + 1);
    const seen = new Map<string, number>();
    return {
      ...draft,
      targets: draft.targets.map((target, index) => {
        const label = labels[index]!;
        const count = total.get(label)!;
        if (count === 1) return { ...target, label };
        const nth = (seen.get(label) ?? 0) + 1;
        seen.set(label, nth);
        const suffix = ` (${nth} of ${count})`;
        return { ...target, label: `${clip(label, 120 - suffix.length)}${suffix}` };
      }),
    };
  });
};

/** Exact interference replaces bounding-box leads unless the agent asks for them, and travel runs
 * only with stated ranges. */
export const CAD_DEFAULT_CHECKS: readonly CadCheckName[] = CAD_CHECK_NAMES.filter(
  (name) => name !== "overlapping-bounds" && name !== "travel",
);
const encodeInputJson = Schema.encodeSync(Schema.fromJsonString(CadChecksInput));
/**
 * Why stated intent cannot be used, checked before any geometry is read, or null. Range limits
 * and finite numbers are the schema's; this checks what depends on the snapshot or on two fields.
 */
const intentProblem = (manifest: CadSnapshotManifest, input: CadChecksInput): string | null => {
  const { compression, travel = [] } = input;
  if (compression && compression.minimumMeters > compression.maximumMeters)
    return "compression.minimumMeters must not exceed compression.maximumMeters.";
  const nodes = new Map(manifest.nodes.map((node) => [node.id, node]));
  for (const [index, range] of travel.entries()) {
    const at = `travel[${index}]`;
    const [from, to, direction] =
      range.motion === "rotate"
        ? [range.fromDegrees, range.toDegrees, range.axis]
        : [range.fromMeters, range.toMeters, range.direction];
    if (from === to) return `${at}: the two ends of the range must differ.`;
    if (!(norm(direction) > 1e-9))
      return `${at}: ${range.motion === "rotate" ? "axis" : "direction"} must not be zero.`;
    const missing = range.movingOccurrenceIds.find((id) => !nodes.has(id));
    if (missing !== undefined)
      return `${at}: ${missing.slice(0, 8)} is not an occurrence in this snapshot. Copy IDs from cad_hierarchy or cad_find_parts.`;
    if (range.motion === "rotate" && nodes.get(range.pivotOccurrenceId)?.kind !== "part")
      return `${at}: pivotOccurrenceId must be a part occurrence in this snapshot, such as the pivot shaft or a bearing on it.`;
  }
  return null;
};
/** Per-asset geometry readers, keyed by geometry key. */
export interface CadCheckGeometry {
  readonly bounds: (
    geometryKeys: ReadonlySet<string>,
  ) => Effect.Effect<ReadonlyMap<string, CadBounds | null>, CadViewError>;
  readonly meshes: (
    geometryKeys: ReadonlySet<string>,
  ) => Effect.Effect<ReadonlyMap<string, CadTriangleMesh | null>, CadViewError>;
}
export type CadCheckRun = ReturnType<typeof runCadChecks>;
/** Full passes kept for one activation, keyed like cursors (snapshot and selected checks), so paging
 * and repeat calls never intersect again. A pass is deterministic for its key. */
export type CadCheckRuns = Map<string, CadCheckRun>;

/** One pass for CadChecksWorker.ts: runCadChecks' inputs without the WASM kernel, which the worker
 * loads when `meshes` is set. */
export interface CadChecksJob {
  readonly manifest: CadSnapshotManifest;
  readonly bounds: ReadonlyMap<string, CadBounds | null>;
  readonly checks: ReadonlySet<CadCheckName>;
  readonly meshes: ReadonlyMap<string, CadTriangleMesh | null> | undefined;
  readonly intent: CadCheckIntent;
}
// Node also posts on a worker's parent port (watch mode reports every require there), so the
// result carries a type the listener filters on.
export const CAD_CHECKS_RESULT = "cadsense-cad-checks-result";
const isCadChecksResult = (
  message: unknown,
): message is { readonly type: typeof CAD_CHECKS_RESULT; readonly run: CadCheckRun } =>
  typeof message === "object" &&
  message !== null &&
  "type" in message &&
  message.type === CAD_CHECKS_RESULT;

/**
 * Runs one pass in a worker thread, so a large model's mesh booleans cannot stall the server's
 * HTTP and WebSocket traffic. Structured cloning keeps the findings that key `placements` and
 * `comments` the same objects. Interrupting the effect terminates the worker.
 */
const runCadChecksInWorker = (job: CadChecksJob) =>
  Effect.callback<CadCheckRun>((resume) => {
    let settled = false;
    const settle = (result: Effect.Effect<CadCheckRun>) => {
      if (settled) return;
      settled = true;
      resume(result);
    };
    // Bundled builds ship the worker beside the server entry (see apps/server/vite.config.ts); from
    // source it runs as TypeScript.
    const bundled = NodePath.join(import.meta.dirname, "cad-checks-worker.mjs");
    const worker = new NodeWorkerThreads.Worker(
      NodeFS.existsSync(bundled)
        ? NodeURL.pathToFileURL(bundled)
        : new URL("./CadChecksWorker.ts", import.meta.url),
      { workerData: job },
    );
    worker.on("message", (message: unknown) => {
      if (isCadChecksResult(message)) settle(Effect.succeed(message.run));
    });
    worker.once("error", (error) => settle(Effect.die(error)));
    // Covers a worker killed by WASM running out of memory, which posts nothing.
    worker.once("exit", (code) =>
      settle(Effect.die(new Error(`The cad_checks worker exited with code ${code}.`))),
    );
    return Effect.promise(() => worker.terminate()).pipe(Effect.asVoid);
  });
/** Tool entry point. Cursors are bound to the snapshot and the selected checks, like cad_hierarchy. */
export const readCadChecks = Effect.fn("readCadChecks")(function* (
  manifest: CadSnapshotManifest,
  state: CadViewState,
  geometry: CadCheckGeometry,
  rawInput: unknown,
  runs: CadCheckRuns = new Map(),
): Effect.fn.Return<CadChecksResult, CadViewError> {
  const input = yield* decodeCadToolInput(CadChecksInput, rawInput);
  if (input.expectedRevision !== state.revision) return yield* cadRevisionConflict(state);
  const stated = input.compression !== undefined || input.travel !== undefined;
  // Stated intent alone runs only the checks that read it: an agent needs part IDs before it can
  // state a range, so that call follows the default one and must not repeat it. With `checks`,
  // intent adds its check to the selection.
  const selected = new Set<CadCheckName>(input.checks ?? (stated ? [] : CAD_DEFAULT_CHECKS));
  if (input.compression) selected.add("compression");
  if (input.travel) selected.add("travel");
  if (selected.has("travel") && !input.travel)
    return yield* invalid(
      'travel needs travel ranges: [{motion:"rotate",movingOccurrenceIds,pivotOccurrenceId,axis,fromDegrees,toDegrees}] or [{motion:"slide",movingOccurrenceIds,direction,fromMeters,toMeters}].',
    );
  const problem = intentProblem(manifest, input);
  if (problem !== null) return yield* invalid(problem);
  const intent: CadCheckIntent = {
    ...(input.compression ? { compression: input.compression } : {}),
    ...(input.travel ? { travel: input.travel } : {}),
  };
  const checks = CAD_CHECK_NAMES.filter((name) => selected.has(name));
  // A pass depends on the stated intent too, so its digest keys the cursor and the cached pass.
  const digest = stated
    ? `@${NodeCrypto.createHash("sha256")
        .update(encodeInputJson({ expectedRevision: 0, ...intent }))
        .digest("hex")
        .slice(0, 12)}`
    : "";
  const prefix = `${state.snapshotId}:${checks.join("+")}${digest}:`;
  const suffix = input.cursor?.slice(prefix.length);
  if (
    input.cursor !== undefined &&
    (!input.cursor.startsWith(prefix) || !suffix || !/^(0|[1-9][0-9]*)$/.test(suffix))
  )
    return yield* invalid(
      "cursor does not belong to this snapshot and check selection. Start again without a cursor.",
    );
  const offset = suffix === undefined ? 0 : Number(suffix);
  let run = runs.get(prefix);
  if (!run) {
    const keys = new Set(partOccurrences(manifest).map((occurrence) => occurrence.geometryKey));
    const needsBounds =
      selected.has("mesh-interference") ||
      selected.has("overlapping-bounds") ||
      selected.has("degenerate-geometry") ||
      selected.has("travel");
    const bounds = needsBounds ? yield* geometry.bounds(keys) : new Map<string, CadBounds | null>();
    const meshes =
      selected.has("mesh-interference") ||
      selected.has("drivetrain") ||
      selected.has("compression") ||
      selected.has("travel")
        ? yield* geometry.meshes(keys)
        : undefined;
    run = yield* runCadChecksInWorker({ manifest, bounds, checks: selected, meshes, intent });
    runs.set(prefix, run);
  }
  const { findings, summary, placements, comments } = run;
  if (!Number.isSafeInteger(offset) || offset > findings.length)
    return yield* invalid("cursor is past the end of the findings. Start again without a cursor.");
  const explanations = Object.fromEntries(
    checks.map((check) => [check, CAD_CHECK_EXPLANATIONS[check]]),
  );
  const limit = input.limit ?? CAD_CHECK_LIMITS.pageSize;
  const bytes = (value: CadCheckFinding | CadChecksResult) =>
    new TextEncoder().encode("check" in value ? encodeFindingJson(value) : encodeResultJson(value))
      .byteLength;
  // Drafts get at most half the page, in the order they are drafted (drivetrain problems first),
  // so a model with dozens of duplicates still fits; the findings list every problem regardless.
  const drafts: CadCheckDraft[] = [];
  let draftBytes = 0;
  for (const draft of offset === 0
    ? draftCadComments(findings, state.snapshotId, placements, comments)
    : []) {
    draftBytes += new TextEncoder().encode(encodeDraftJson(draft)).byteLength + 1;
    if (draftBytes > CAD_CHECK_LIMITS.pageBytes / 2) break;
    drafts.push(draft);
  }
  const withDrafts = drafts.length > 0 ? { drafts } : {};
  // Reserve room for the longest cursor this page could carry, then add findings until the budget runs out.
  let used = bytes({
    revision: state.revision,
    snapshotId: state.snapshotId,
    checks,
    explanations,
    findings: [],
    ...withDrafts,
    nextCursor: `${prefix}${findings.length}`,
    summary,
  });
  const page: CadCheckFinding[] = [];
  let end = offset;
  while (end < findings.length && page.length < limit) {
    const finding = presentFinding(findings[end]!);
    const cost = bytes(finding) + (page.length > 0 ? 1 : 0);
    if (page.length > 0 && used + cost > CAD_CHECK_LIMITS.pageBytes) break;
    page.push(finding);
    used += cost;
    end++;
  }
  return {
    revision: state.revision,
    snapshotId: state.snapshotId,
    checks,
    explanations,
    findings: page,
    ...withDrafts,
    nextCursor: end < findings.length ? `${prefix}${end}` : null,
    summary,
  };
});
