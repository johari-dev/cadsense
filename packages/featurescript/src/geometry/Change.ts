import { ordered, type GeometryState } from "./Model.ts";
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
}

/**
 * Edges are compared as drawn: polylines within the mesher's deflection (0.05 mm) of their curves.
 * Two drawings of one curve can sit that far apart, so a point counts as on an edge within twice
 * that. A change smaller than this isn't found.
 */
const ON_EDGE = 1e-4;
/** Past this many point-to-segment tests the comparison is skipped; it's for display only. */
const MAX_TESTS = 5e7;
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

/**
 * The parts of `from`'s segments that don't lie on any of `on`'s, each segment cut into pieces at
 * most `piece` long and its consecutive pieces that are off joined again. So an edge that grew or
 * shrank gives only the part that differs. Null when the comparison would take too long.
 */
export function segmentsOff(
  from: Float32Array,
  on: Float32Array,
  piece: number,
): Float32Array | null {
  // Most edges are untouched and drawn identically in both; those drop out by lookup.
  const key = (s: Float32Array, i: number, flip: boolean) => {
    const a = flip ? i + 3 : i,
      b = flip ? i : i + 3;
    return [s[a], s[a + 1], s[a + 2], s[b], s[b + 1], s[b + 2]]
      .map((n) => Math.round(n! * 1e7))
      .join(",");
  };
  const same = new Set<string>();
  for (let i = 0; i < on.length; i += 6) {
    same.add(key(on, i, false));
    same.add(key(on, i, true));
  }
  const off: number[] = [];
  let tests = 0;
  for (let i = 0; i < from.length; i += 6) {
    if (same.has(key(from, i, false))) continue;
    const ax = from[i]!,
      ay = from[i + 1]!,
      az = from[i + 2]!;
    const dx = from[i + 3]! - ax,
      dy = from[i + 4]! - ay,
      dz = from[i + 5]! - az;
    const pieces = Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / piece));
    tests += pieces * (on.length / 6);
    if (tests > MAX_TESTS) return null;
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
        for (let j = 0; j < on.length; j += 6)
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
    const cut = new oc.BRepAlgoAPI_Cut();
    cut.SetArguments(toList(oc, changedAfter));
    cut.SetTools(toList(oc, changedBefore));
    cut.SetNonDestructive(true);
    cut.Build(new oc.Message_ProgressRange());
    if (cut.HasErrors()) return null;
    candidates = subShapes(oc, cut.Shape(), "SOLID");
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

/**
 * The change between the model `before` a feature and `after` it, given both as drawn. Null when
 * nothing a viewer could draw changed. It's for display: when the kernel fails on the added
 * material, or the edges are too many to compare, that part is left out rather than failing.
 */
export function changeOverlay(
  oc: Oc,
  before: { readonly state: GeometryState; readonly meshes: readonly BodyMesh[] },
  after: { readonly state: GeometryState; readonly meshes: readonly BodyMesh[] },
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
      min[i % 3] = Math.min(min[i % 3]!, points[i]!);
      max[i % 3] = Math.max(max[i % 3]!, points[i]!);
    }
  };
  grow(was);
  grow(is);
  const extent = Math.hypot(max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!);
  const piece = Math.max(extent / 256, ON_EDGE * 2);
  const gone = segmentsOff(was, is, piece) ?? new Float32Array(0);
  const made = segmentsOff(is, was, piece) ?? new Float32Array(0);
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
  };
}
