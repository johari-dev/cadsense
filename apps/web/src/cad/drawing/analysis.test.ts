import { describe, expect, it } from "vite-plus/test";
import { METERS_PER_INCH, analyzePart, projectView, viewSpecs, weldMesh } from "./analysis";

const INCH = METERS_PER_INCH;
const SEGMENTS = 64;

/** `SEGMENTS` vertices on a circle of `radius` at height `z`, counterclockwise seen from +z. */
const ring = (radius: number, z: number) =>
  Array.from({ length: SEGMENTS }, (_, i) => {
    const angle = (i / SEGMENTS) * Math.PI * 2;
    return [radius * Math.cos(angle), radius * Math.sin(angle), z];
  });

/** A flat ring about z with outward-facing triangles: a plate with one through hole. */
const washer = (outer: number, inner: number, thickness: number) => {
  const positions = [
    ...ring(outer, thickness),
    ...ring(inner, thickness),
    ...ring(outer, 0),
    ...ring(inner, 0),
  ].flat();
  const [topOuter, topInner, bottomOuter, bottomInner] = [0, 1, 2, 3].map((k) => k * SEGMENTS);
  const triangles: number[] = [];
  for (let i = 0; i < SEGMENTS; i++) {
    const j = (i + 1) % SEGMENTS;
    triangles.push(topOuter! + i, topOuter! + j, topInner! + j);
    triangles.push(topOuter! + i, topInner! + j, topInner! + i);
    triangles.push(bottomOuter! + i, bottomInner! + j, bottomOuter! + j);
    triangles.push(bottomOuter! + i, bottomInner! + i, bottomInner! + j);
    triangles.push(bottomOuter! + i, bottomOuter! + j, topOuter! + j);
    triangles.push(bottomOuter! + i, topOuter! + j, topOuter! + i);
    triangles.push(bottomInner! + i, topInner! + j, bottomInner! + j);
    triangles.push(bottomInner! + i, topInner! + i, topInner! + j);
  }
  return weldMesh(positions, triangles);
};

/** A solid bar about z with outward-facing triangles. */
const bar = (radius: number, length: number) => {
  const positions = [...ring(radius, length), ...ring(radius, 0), [0, 0, length], [0, 0, 0]].flat();
  const top = 0;
  const bottom = SEGMENTS;
  const topCenter = SEGMENTS * 2;
  const bottomCenter = SEGMENTS * 2 + 1;
  const triangles: number[] = [];
  for (let i = 0; i < SEGMENTS; i++) {
    const j = (i + 1) % SEGMENTS;
    triangles.push(topCenter, top + i, top + j);
    triangles.push(bottomCenter, bottom + j, bottom + i);
    triangles.push(bottom + i, bottom + j, top + j);
    triangles.push(bottom + i, top + j, top + i);
  }
  return weldMesh(positions, triangles);
};

describe("weldMesh", () => {
  it("merges the per-face copies of a vertex and drops triangles that collapse", () => {
    // Two triangles sharing an edge, unindexed, then a sliver whose corners weld together.
    const mesh = weldMesh(
      [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1e-9, 1, 0, 0],
      null,
    );
    expect(mesh.positions.length / 3).toBe(4);
    expect([...mesh.triangles]).toEqual([0, 1, 2, 1, 3, 2]);
  });
});

describe("analyzePart", () => {
  it("reads a round bar as turned stock with its true diameter and no holes", () => {
    const part = analyzePart(bar(0.5 * INCH, 4 * INCH));
    expect(part.shape.kind).toBe("turned");
    if (part.shape.kind !== "turned") return;
    expect(part.shape.diameter / INCH).toBeCloseTo(1, 4);
    expect(part.shape.length / INCH).toBeCloseTo(4, 6);
    // The bar's own end faces are its outline, not holes.
    expect(part.holes).toEqual([]);
    expect(part.steps).toEqual([]);
    expect(part.unresolved).toEqual({ holes: [], crossFeatures: 0, profile: false });
  });

  it("reads a thin ring as a plate with one through hole", () => {
    const part = analyzePart(washer(1 * INCH, 0.1005 * INCH, 0.25 * INCH));
    expect(part.shape.kind).toBe("plate");
    if (part.shape.kind !== "plate") return;
    expect(part.shape.thickness / INCH).toBeCloseTo(0.25, 6);
    expect(part.holes).toHaveLength(1);
    const group = part.holes[0]!;
    expect(group.diameter / INCH).toBeCloseTo(0.201, 4);
    expect(group).toMatchObject({
      depth: null,
      hex: false,
      countersink: null,
      farCountersink: null,
      bothEnds: false,
    });
    // Both openings belong to the one hole.
    expect(group.holes).toHaveLength(1);
    expect(part.unresolved.holes).toEqual([]);
  });

  it("draws a plate's front view as true circles in inches, the hole and the outline", () => {
    const part = analyzePart(washer(1 * INCH, 0.1005 * INCH, 0.25 * INCH));
    const view = projectView(part, viewSpecs(part.frame).front);
    expect(view.min[0]).toBeCloseTo(-1, 6);
    expect(view.max[0]).toBeCloseTo(1, 6);
    // The top and bottom loop of each edge project onto one circle.
    const radii = view.circles.map((circle) => circle.radius).sort((a, b) => a - b);
    expect(radii).toHaveLength(2);
    expect(radii[0]).toBeCloseTo(0.1005, 4);
    expect(radii[1]).toBeCloseTo(1, 4);
    expect(view.circles.every((circle) => !circle.hidden)).toBe(true);
    // Circles replace their polygon edges, and nothing else creases in this view.
    expect(view.visible).toEqual([]);
  });
});
