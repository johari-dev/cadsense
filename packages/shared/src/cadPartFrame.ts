// Measure parts in their own axes for both shop routing and drawing analysis.
export type Vec3 = readonly [number, number, number];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const length = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a: Vec3): Vec3 => scale(a, 1 / (length(a) || 1));

/** The drawing frame: u is the longest extent, w the smallest, (u, v, w) right-handed. */
export interface PartFrame {
  readonly u: Vec3;
  readonly v: Vec3;
  readonly w: Vec3;
  readonly min: Vec3;
  readonly max: Vec3;
  /** Extents along u, v, w in meters. */
  readonly size: Vec3;
}

export const point = (positions: Float64Array, index: number): Vec3 => [
  positions[index * 3]!,
  positions[index * 3 + 1]!,
  positions[index * 3 + 2]!,
];

const AXES = {
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
} as const satisfies Record<string, Vec3>;

/** The box around every vertex on axes u, v, and w = u × v. */
export const boxFrame = (positions: Float64Array, u: Vec3, v: Vec3): PartFrame => {
  const w = cross(u, v);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length / 3; i++) {
    const p = point(positions, i);
    const values = [dot(p, u), dot(p, v), dot(p, w)];
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k]!, values[k]!);
      max[k] = Math.max(max[k]!, values[k]!);
    }
  }
  return { u, v, w, min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
};

/** The box on two square directions, reordered so u is the longest extent and w the smallest. */
const sortedFrame = (positions: Float64Array, a: Vec3, b: Vec3): PartFrame => {
  const box = boxFrame(positions, a, b);
  const axes = [box.u, box.v, box.w];
  const order = [0, 1, 2].sort((i, j) => box.size[j]! - box.size[i]!);
  return boxFrame(positions, axes[order[0]!]!, axes[order[1]!]!);
};

const isPartAxis = (n: Vec3) =>
  Object.values(AXES).some((axis) => Math.abs(dot(axis, n)) > 1 - 1e-6);

/** A unit direction within float noise of a part axis becomes that axis exactly. */
export const snapToAxis = (n: Vec3): Vec3 =>
  isPartAxis(n) ? [Math.round(n[0]), Math.round(n[1]), Math.round(n[2])] : n;

/**
 * The drawing frame. Most parts are modeled square to their own axes. One modeled at an angle
 * is boxed on its own axes instead, when that box is smaller: along the normals of its largest
 * flat faces (a tube laid on a diagonal), or along the axis of round or hex stock. Cylinder
 * facets are narrow strips, so they never lead the flat faces.
 */
export const partFrame = (positions: Float64Array, triangles: Uint32Array): PartFrame => {
  const axes = sortedFrame(positions, AXES.x, AXES.y);
  // Flat area per normal direction; opposite faces share a direction.
  const bins = new Map<string, { area: number; sum: Vec3 }>();
  // Area-weighted spread of the normals, n nᵀ summed.
  const spread = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  let total = 0;
  for (let t = 0; t < triangles.length; t += 3) {
    const a = point(positions, triangles[t]!);
    const n = cross(
      sub(point(positions, triangles[t + 1]!), a),
      sub(point(positions, triangles[t + 2]!), a),
    );
    const area = length(n) / 2;
    if (area === 0) continue;
    total += area;
    const lead = [0, 1, 2].reduce((best, k) => (Math.abs(n[k]!) > Math.abs(n[best]!) ? k : best));
    const unit = scale(n, (n[lead]! < 0 ? -1 : 1) / (2 * area));
    const key = unit.map((x) => Math.round(x * 1000)).join(",");
    const bin = bins.get(key) ?? { area: 0, sum: [0, 0, 0] };
    bins.set(key, { area: bin.area + area, sum: add(bin.sum, scale(unit, area)) });
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++) spread[i * 3 + j]! += area * unit[i]! * unit[j]!;
  }
  const ranked = [...bins.values()].sort((p, q) => q.area - p.area);
  // Side faces square to `a`, largest first.
  const squareTo = (a: Vec3) =>
    ranked
      .map((bin) => ({ n: normalize(bin.sum), area: bin.area }))
      .filter((side) => side.area >= total * 0.02 && Math.abs(dot(side.n, a)) < 0.002);
  // With no side to go by, keep the part axis most square to `a`.
  const across = (a: Vec3, seed: Vec3 | undefined) => {
    const from =
      seed ??
      Object.values(AXES).reduce((best, axis) =>
        Math.abs(dot(axis, a)) < Math.abs(dot(best, a)) ? axis : best,
      );
    return snapToAxis(normalize(sub(from, scale(a, dot(from, a)))));
  };
  const flatFrame = (): PartFrame | null => {
    const first = ranked[0];
    if (!first || first.area < total * 0.1) return null;
    const a = snapToAxis(normalize(first.sum));
    // Side faces square to the first. One along a part axis keeps the part square to its axes.
    // Otherwise a side counts when it is large (a tube's side) or has a side square to it (a
    // rectangle's edges); angled edges in mirrored pairs are styling, not the part's axes.
    const square = squareTo(a);
    const second =
      square.find((side) => isPartAxis(side.n)) ??
      square.find(
        (side) =>
          side.area >= total * 0.1 ||
          square.some((other) => Math.abs(dot(other.n, side.n)) < 0.002),
      );
    return sortedFrame(positions, a, across(a, second?.n));
  };

  // Round and hex stock: the side normals all lie square to the axis and spread evenly around
  // it, so the axis is the one direction the normals barely reach. Hex flats, when present, set
  // the second direction.
  const stockFrame = (): PartFrame | null => {
    const apply = (x: Vec3): Vec3 => [
      spread[0]! * x[0] + spread[1]! * x[1] + spread[2]! * x[2],
      spread[3]! * x[0] + spread[4]! * x[1] + spread[5]! * x[2],
      spread[6]! * x[0] + spread[7]! * x[1] + spread[8]! * x[2],
    ];
    const trace = spread[0]! + spread[4]! + spread[8]!;
    if (trace === 0) return null;
    // Power iteration on (trace I - spread) finds spread's smallest direction.
    let e: Vec3 = normalize([1, 0.37, 0.21]);
    for (let k = 0; k < 100; k++) e = normalize(sub(scale(e, trace), apply(e)));
    const p = across(e, undefined);
    const q = cross(e, p);
    const least = dot(e, apply(e));
    const pp = dot(p, apply(p));
    const qq = dot(q, apply(q));
    const pq = dot(p, apply(q));
    const mean = (pp + qq) / 2;
    const uneven = Math.hypot(pp - qq, 2 * pq);
    if (least > mean * 0.5 || uneven > mean * 0.2) return null;
    const a = snapToAxis(e);
    return sortedFrame(positions, a, across(a, squareTo(a)[0]?.n));
  };

  const volume = (frame: PartFrame) => frame.size[0] * frame.size[1] * frame.size[2];
  const candidates = [flatFrame(), stockFrame()].filter((frame) => frame !== null);
  const best = candidates.reduce(
    (smallest, frame) => (volume(frame) < volume(smallest) ? frame : smallest),
    axes,
  );
  return volume(best) < volume(axes) * 0.995 ? best : axes;
};
