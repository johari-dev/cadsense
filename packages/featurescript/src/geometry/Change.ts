import { entitiesByBody, ordered, type GeometryState } from "./Model.ts";
import { subShapes, toList, type Oc, type Shape } from "./occt.ts";
import { meshShapes, type BodyMesh, type Point, type ShapeMesh } from "./Tessellate.ts";

/**
 * What a feature changed, for a viewer to draw over the model after it: the edges of the model
 * before that are gone (a dashed "was here"), the edges it made, and the material it added. All in
 * meters; `gone` and `made` are line segments, six numbers each, in the order their edges run.
 */
export interface ChangeOverlay {
  readonly gone: Float32Array;
  readonly made: Float32Array;
  /** The solids the feature added, as triangles; null when it added no material. */
  readonly added: ShapeMesh | null;
  /** The middle of everything above, to point a label at. */
  readonly at: Point;
  /** What to select in Onshape's dialog for the feature, one per lettered input, in its order. */
  readonly picks: readonly ChangePick[];
}

/**
 * A selection input of the feature, drawn on the model before it: the faces it picked as
 * triangles (null when it picked none), the edges as line segments, and a point on them for the
 * badge with its letter.
 */
export interface ChangePick {
  readonly letter: string;
  /** The input's label in the dialog (`Faces to move`). */
  readonly label: string;
  readonly faces: ShapeMesh | null;
  readonly edges: Float32Array;
  readonly at: Point;
}

/** A lettered selection input and the ids of the faces and edges it resolved to before the feature. */
export interface PickedInput {
  readonly letter: string;
  readonly label: string;
  readonly entities: readonly string[];
}

/**
 * Edges are compared as drawn: polylines within the mesher's deflection (0.05 mm) of their curves.
 * Two drawings of one curve can sit that far apart, so a point counts as on an edge within twice
 * that. A change smaller than this isn't found.
 */
const ON_EDGE = 1e-4;
/** Added solids below this volume (0.01 mm^3) are slivers of the boolean, not material. */
const MIN_ADDED_VOLUME = 1e-11;
/** Past this many faces in the changed bodies, added material isn't computed. */
const MAX_BOOLEAN_FACES = 5000;

const squaredDistanceToSegment = (
  px: number,
  py: number,
  pz: number,
  s: Float32Array,
  i: number,
): number => {
  const ax = s[i]!,
    ay = s[i + 1]!,
    az = s[i + 2]!;
  const dx = s[i + 3]! - ax,
    dy = s[i + 4]! - ay,
    dz = s[i + 5]! - az;
  const lengthSquared = dx * dx + dy * dy + dz * dz;
  const t =
    lengthSquared === 0
      ? 0
      : Math.min(
          1,
          Math.max(0, ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / lengthSquared),
        );
  const x = ax + t * dx - px,
    y = ay + t * dy - py,
    z = az + t * dz - pz;
  return x * x + y * y + z * z;
};

/** Where a point at integer coordinates hashes to. Points that collide only cost time. */
const cellKey = (x: number, y: number, z: number) =>
  Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);

/** Whether the segment at `i` can be placed: a mesh with an infinite or NaN coordinate can't. */
const allFinite = (s: Float32Array, i: number) =>
  Number.isFinite(s[i]! + s[i + 1]! + s[i + 2]! + s[i + 3]! + s[i + 4]! + s[i + 5]!);

/**
 * The grid's cells are at least this wide. Finer ones cost more than they save: the `ON_EDGE` margin
 * around a segment then puts it in many more cells.
 */
const MIN_CELL = ON_EDGE * 4;
/** The steps a grid is walked in, at least, and per segment. They bound its memory. */
const GRID_STEPS = 1 << 16;
const GRID_STEPS_PER_SEGMENT = 8;

/**
 * Segments by the cells of a grid they pass within `ON_EDGE` of, so a point is tested against the
 * few segments near it rather than all of them. Each value is offsets into `segments`. A segment is
 * walked in steps of at most `cell`, so a long diagonal one fills the cells along it and not its
 * whole bounding box.
 */
function segmentGrid(segments: Float32Array, cell: number): Map<number, number[]> {
  const grid = new Map<number, number[]>();
  for (let i = 0; i < segments.length; i += 6) {
    if (!allFinite(segments, i)) continue;
    const ax = segments[i]!,
      ay = segments[i + 1]!,
      az = segments[i + 2]!;
    const dx = segments[i + 3]! - ax,
      dy = segments[i + 4]! - ay,
      dz = segments[i + 5]! - az;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / cell));
    for (let step = 0; step < steps; step++) {
      const t0 = step / steps,
        t1 = (step + 1) / steps;
      const low = (a: number, d: number) =>
        Math.floor((a + Math.min(t0 * d, t1 * d) - ON_EDGE) / cell);
      const high = (a: number, d: number) =>
        Math.floor((a + Math.max(t0 * d, t1 * d) + ON_EDGE) / cell);
      const x1 = high(ax, dx),
        y1 = high(ay, dy),
        z1 = high(az, dz);
      for (let x = low(ax, dx); x <= x1; x++)
        for (let y = low(ay, dy); y <= y1; y++)
          for (let z = low(az, dz); z <= z1; z++) {
            const key = cellKey(x, y, z);
            const inCell = grid.get(key);
            if (!inCell) grid.set(key, [i]);
            // Consecutive steps of one segment share cells; list it once.
            else if (inCell[inCell.length - 1] !== i) inCell.push(i);
          }
    }
  }
  return grid;
}

/**
 * The side of the grid's cells for `on`: `piece`, or finer when the grid can afford it, down to
 * `MIN_CELL`. Fine detail in a large model (a thread, a spring) would otherwise share a few cells,
 * and every point there would be tested against all of it.
 */
function cellSide(on: Float32Array, piece: number): number {
  let length = 0;
  for (let i = 0; i < on.length; i += 6)
    if (allFinite(on, i))
      length += Math.hypot(on[i + 3]! - on[i]!, on[i + 4]! - on[i + 1]!, on[i + 5]! - on[i + 2]!);
  const steps = Math.max(GRID_STEPS, (on.length / 6) * GRID_STEPS_PER_SEGMENT);
  return Math.max(MIN_CELL, Math.min(piece, length / steps));
}

/**
 * The parts of `from`'s segments that don't lie on any of `on`'s, each segment cut into pieces at
 * most `piece` long and its consecutive pieces that are off joined again. So an edge that grew or
 * shrank gives only the part that differs. A segment with a coordinate that isn't finite is skipped.
 *
 * No comparison is too large to finish, and none is given up on. Most edges are untouched and drawn
 * identically in both, and those drop out by lookup. The rest are tested against the segments in
 * their grid cell, so the work grows with the edge count and the total edge length over the cell
 * side, not with the product of the two edge counts. The exception is detail packed closer than
 * the grid can go (many segments within `MIN_CELL` of each other, or more total length than the
 * grid's steps cover finely): a point there is tested against every segment sharing its cell.
 */
export function segmentsOff(from: Float32Array, on: Float32Array, piece: number): Float32Array {
  // Segments by their bits, either way round. One that loses its slot to a hash collision is found
  // by the grid instead.
  const fromBits = new Int32Array(from.buffer, from.byteOffset, from.length),
    onBits = new Int32Array(on.buffer, on.byteOffset, on.length);
  const hash = (bits: Int32Array, i: number) =>
    (cellKey(bits[i]!, bits[i + 1]!, bits[i + 2]!) +
      cellKey(bits[i + 3]!, bits[i + 4]!, bits[i + 5]!)) |
    0;
  const same = new Map<number, number>();
  for (let j = 0; j < on.length; j += 6) same.set(hash(onBits, j), j);
  const isSame = (i: number) => {
    const j = same.get(hash(fromBits, i));
    if (j === undefined) return false;
    const matches = (a: number, b: number) =>
      fromBits[i] === onBits[j + a] &&
      fromBits[i + 1] === onBits[j + a + 1] &&
      fromBits[i + 2] === onBits[j + a + 2] &&
      fromBits[i + 3] === onBits[j + b] &&
      fromBits[i + 4] === onBits[j + b + 1] &&
      fromBits[i + 5] === onBits[j + b + 2];
    return matches(0, 3) || matches(3, 0);
  };
  const cell = cellSide(on, piece);
  // Built for the first segment that needs it: a comparison of identical edges never does.
  let grid: Map<number, number[]> | undefined;
  const off: number[] = [];
  for (let i = 0; i < from.length; i += 6) {
    if (!allFinite(from, i) || isSame(i)) continue;
    grid ??= segmentGrid(on, cell);
    const ax = from[i]!,
      ay = from[i + 1]!,
      az = from[i + 2]!;
    const dx = from[i + 3]! - ax,
      dy = from[i + 4]! - ay,
      dz = from[i + 5]! - az;
    const pieces = Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / piece));
    // The start of the run of pieces that are off, in pieces; -1 between runs.
    let run = -1;
    for (let p = 0; p <= pieces; p++) {
      let isOff = false;
      if (p < pieces) {
        const t = (p + 0.5) / pieces;
        const px = ax + t * dx,
          py = ay + t * dy,
          pz = az + t * dz;
        isOff = true;
        const near =
          grid.get(cellKey(Math.floor(px / cell), Math.floor(py / cell), Math.floor(pz / cell))) ??
          [];
        for (const j of near)
          if (squaredDistanceToSegment(px, py, pz, on, j) <= ON_EDGE * ON_EDGE) {
            isOff = false;
            break;
          }
      }
      if (isOff && run < 0) run = p;
      if (!isOff && run >= 0) {
        const t0 = run / pieces,
          t1 = p / pieces;
        off.push(
          ax + t0 * dx,
          ay + t0 * dy,
          az + t0 * dz,
          ax + t1 * dx,
          ay + t1 * dy,
          az + t1 * dz,
        );
        run = -1;
      }
    }
  }
  return new Float32Array(off);
}

const solids = (state: GeometryState): Shape[] =>
  ordered(state, (entity) => entity.type === "BODY" && entity.bodyType === "SOLID").map(
    (body) => body.shape,
  );

/**
 * The material the model `after` has that `before` didn't, as solids: the changed bodies after, less
 * the changed bodies before. A body nothing touched is the same shape in both and is left out. Null
 * when no material was added, or the kernel can't say.
 */
function addedSolids(oc: Oc, before: GeometryState, after: GeometryState): Shape[] | null {
  const was = solids(before),
    is = solids(after);
  const changedAfter = is.filter((shape) => !was.some((other) => other.IsSame(shape)));
  const changedBefore = was.filter((shape) => !is.some((other) => other.IsSame(shape)));
  if (changedAfter.length === 0) return null;
  const faces = [...changedAfter, ...changedBefore].reduce(
    (sum, shape) => sum + subShapes(oc, shape, "FACE").length,
    0,
  );
  if (faces > MAX_BOOLEAN_FACES) return null;
  let candidates = changedAfter;
  if (changedBefore.length > 0) {
    // Freed here: the kernel's heap isn't collected. The solids taken from the result outlive it.
    const cut = new oc.BRepAlgoAPI_Cut();
    const targets = toList(oc, changedAfter),
      tools = toList(oc, changedBefore);
    const progress = new oc.Message_ProgressRange();
    try {
      cut.SetArguments(targets);
      cut.SetTools(tools);
      cut.SetNonDestructive(true);
      cut.Build(progress);
      if (cut.HasErrors()) return null;
      candidates = subShapes(oc, cut.Shape(), "SOLID");
    } finally {
      progress.delete();
      tools.delete();
      targets.delete();
      cut.delete();
    }
  }
  const added = candidates.filter((solid) => {
    const props = new oc.GProp_GProps();
    oc.BRepGProp.VolumeProperties(solid, props, false, false, false);
    const volume = props.Mass();
    props.delete();
    return volume > MIN_ADDED_VOLUME;
  });
  return added.length > 0 ? added : null;
}

/**
 * The meshes of `meshes` that aren't in `other`: the bodies a feature touched. A preview draws a
 * body the feature left alone once and gives both models that one mesh (see `runPreview`), so
 * such a body has nothing to compare, and in a model of many bodies that is nearly all of them.
 */
export const touchedMeshes = (
  meshes: readonly BodyMesh[],
  other: readonly BodyMesh[],
): BodyMesh[] => {
  const shared = new Set(other);
  return meshes.filter((mesh) => !shared.has(mesh));
};

/** The point of segment `a`-`b` nearest `p`. */
const nearestOnSegment = (p: Point, a: Point, b: Point): Point => {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const;
  const lengthSquared = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  const t =
    lengthSquared === 0
      ? 0
      : Math.min(
          1,
          Math.max(
            0,
            ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1] + (p[2] - a[2]) * d[2]) / lengthSquared,
          ),
        );
  return [a[0] + t * d[0], a[1] + t * d[1], a[2] + t * d[2]];
};

const squaredDistance = (a: Point, b: Point) =>
  (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/**
 * The point of triangle `a`-`b`-`c` nearest `p`: its projection on the triangle's plane when that
 * falls inside, else the nearest point on its sides.
 */
const nearestOnTriangle = (p: Point, a: Point, b: Point, c: Point): Point => {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const;
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const;
  const w = [p[0] - a[0], p[1] - a[1], p[2] - a[2]] as const;
  const dot = (x: readonly number[], y: readonly number[]) =>
    x[0]! * y[0]! + x[1]! * y[1]! + x[2]! * y[2]!;
  const [uu, uv, vv, wu, wv] = [dot(u, u), dot(u, v), dot(v, v), dot(w, u), dot(w, v)];
  const det = uu * vv - uv * uv;
  if (det > 0) {
    // Barycentric coordinates of the projection.
    const s = (vv * wu - uv * wv) / det;
    const t = (uu * wv - uv * wu) / det;
    if (s >= 0 && t >= 0 && s + t <= 1)
      return [a[0] + s * u[0] + t * v[0], a[1] + s * u[1] + t * v[1], a[2] + s * u[2] + t * v[2]];
  }
  return [nearestOnSegment(p, a, b), nearestOnSegment(p, b, c), nearestOnSegment(p, c, a)].reduce(
    (best, candidate) =>
      squaredDistance(candidate, p) < squaredDistance(best, p) ? candidate : best,
  );
};

/**
 * The faces and edges `entities` name, as `meshes` (the drawing of `state`) draw them, and the point
 * on them nearest the middle of their bounds, so a badge there sits on them rather than in the air
 * (the middle of a hole's wall is on its axis). A face or edge of a body that isn't drawn, or that
 * has no triangles or segments, is left out; null when nothing is left.
 */
export function pickedGeometry(
  state: GeometryState,
  meshes: readonly BodyMesh[],
  entities: readonly string[],
): Omit<ChangePick, "letter" | "label"> | null {
  const entitiesOf = entitiesByBody(state);
  const meshOf = new Map(meshes.flatMap((mesh) => (mesh.overlay ? [] : [[mesh.bodyId, mesh]])));
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const edges: number[] = [];
  for (const id of entities) {
    const entity = state.entities.get(id);
    const mesh = entity && meshOf.get(entity.body);
    if (!entity || !mesh) continue;
    if (entity.type === "FACE") {
      // A body mesh numbers its faces in the order `entitiesByBody` lists them (see `tessellate`).
      const face = entitiesOf(entity.body).FACE.indexOf(entity);
      for (const group of mesh.groups) {
        // The face's vertices, numbered again from where this face starts in `positions`.
        const renumbered = new Map<number, number>();
        for (let i = 0; i < group.indices.length; i += 3) {
          // A triangle's corners are all on one face.
          if (group.faces[group.indices[i]!] !== face) continue;
          for (const corner of group.indices.subarray(i, i + 3)) {
            let index = renumbered.get(corner);
            if (index === undefined) {
              index = positions.length / 3;
              renumbered.set(corner, index);
              positions.push(...group.positions.subarray(corner * 3, corner * 3 + 3));
              normals.push(...group.normals.subarray(corner * 3, corner * 3 + 3));
            }
            indices.push(index);
          }
        }
      }
    } else if (entity.type === "EDGE" && mesh.outline) {
      const edge = entitiesOf(entity.body).EDGE.indexOf(entity);
      const { edges: segments, edgeOf } = mesh.outline;
      // Each segment's two ends name its edge.
      for (let s = 0; s < segments.length / 6; s++)
        if (edgeOf[s * 2] === edge) edges.push(...segments.subarray(s * 6, s * 6 + 6));
    }
  }
  if (indices.length === 0 && edges.length === 0) return null;
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (const points of [positions, edges])
    for (let i = 0; i < points.length; i++) {
      min[i % 3] = Math.min(min[i % 3]!, points[i]!);
      max[i % 3] = Math.max(max[i % 3]!, points[i]!);
    }
  const middle: Point = [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2];
  const point = (array: readonly number[], i: number): Point => [
    array[i]!,
    array[i + 1]!,
    array[i + 2]!,
  ];
  let at = middle;
  let nearest = Infinity;
  const consider = (candidate: Point) => {
    const distance = squaredDistance(candidate, middle);
    if (distance < nearest) [at, nearest] = [candidate, distance];
  };
  for (let i = 0; i < indices.length; i += 3)
    consider(
      nearestOnTriangle(
        middle,
        point(positions, indices[i]! * 3),
        point(positions, indices[i + 1]! * 3),
        point(positions, indices[i + 2]! * 3),
      ),
    );
  for (let i = 0; i < edges.length; i += 6)
    consider(nearestOnSegment(middle, point(edges, i), point(edges, i + 3)));
  return {
    faces:
      indices.length > 0
        ? {
            positions: new Float32Array(positions),
            normals: new Float32Array(normals),
            indices: new Uint32Array(indices),
          }
        : null,
    edges: new Float32Array(edges),
    at,
  };
}

/**
 * The change between the model `before` a feature and `after` it, given both as drawn, with the
 * feature's `picks` drawn on the model before it (see {@link pickedGeometry}; a pick with nothing
 * drawn is left out). Null when nothing a viewer could draw changed, picks aside. It's for display:
 * when the kernel fails on the added material, that part is left out rather than failing.
 */
export function changeOverlay(
  oc: Oc,
  before: { readonly state: GeometryState; readonly meshes: readonly BodyMesh[] },
  after: { readonly state: GeometryState; readonly meshes: readonly BodyMesh[] },
  picks: readonly PickedInput[] = [],
): ChangeOverlay | null {
  const edgesOf = (meshes: readonly BodyMesh[]) => {
    const all = meshes.map((mesh) => mesh.outline?.edges ?? new Float32Array(0));
    const joined = new Float32Array(all.reduce((sum, edges) => sum + edges.length, 0));
    let offset = 0;
    for (const edges of all) {
      joined.set(edges, offset);
      offset += edges.length;
    }
    return joined;
  };
  const was = edgesOf(touchedMeshes(before.meshes, after.meshes)),
    is = edgesOf(touchedMeshes(after.meshes, before.meshes));
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  const grow = (points: Float32Array) => {
    for (let i = 0; i < points.length; i++) {
      // One coordinate that isn't finite would make the extent, and so every piece, meaningless.
      if (!Number.isFinite(points[i]!)) continue;
      min[i % 3] = Math.min(min[i % 3]!, points[i]!);
      max[i % 3] = Math.max(max[i % 3]!, points[i]!);
    }
  };
  grow(was);
  grow(is);
  const extent = Math.hypot(max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!);
  const piece = Math.max(extent / 256, ON_EDGE * 2);
  const gone = segmentsOff(was, is, piece);
  const made = segmentsOff(is, was, piece);
  let added: ShapeMesh | null = null;
  try {
    const shapes = addedSolids(oc, before.state, after.state);
    added = shapes ? meshShapes(oc, shapes) : null;
  } catch {
    // A kernel exception: draw the edges alone.
  }
  if (gone.length === 0 && made.length === 0 && added === null) return null;
  min.fill(Infinity);
  max.fill(-Infinity);
  grow(gone);
  grow(made);
  if (added) grow(added.positions);
  return {
    gone,
    made,
    added,
    at: [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2],
    picks: picks.flatMap(({ letter, label, entities }) => {
      const drawn = pickedGeometry(before.state, before.meshes, entities);
      return drawn ? [{ letter, label, ...drawn }] : [];
    }),
  };
}
