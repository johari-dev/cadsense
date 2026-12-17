import * as THREE from "three";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";

/** The fix color: the amber the FeatureScript preview gives a feature's own faces. */
const FIX_AMBER = 0xf4c25e;
/** Line widths in CSS pixels: wide enough to read over the model's own one-pixel edges. */
const GONE_WIDTH = 2;
const MADE_WIDTH = 2.5;
/** A dark edge this much wider under each white dash, so it reads on light parts and on amber. */
const HALO_WIDTH = GONE_WIDTH + 2.5;
const HALO_COLOR = 0x101114;
/** How strongly a line shows where the fixed model is in front of it. */
const HIDDEN_OPACITY = 0.22;
/** About this many dashes along the longest side of what's gone, whatever the part's size. */
const DASHES = 28;

const isPoint = (value: unknown): value is [number, number, number] =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((n) => typeof n === "number" && Number.isFinite(n));

/**
 * What a fix changes, taken out of its loaded model (the GLB's change node; see
 * `packages/featurescript/src/geometry/Glb.ts`) to draw over it:
 *
 * - `lines`: the edges that are gone as dashed white lines with a dark edge, a "was here", and
 *   the edges the fix makes as amber ones. Each is drawn twice: faintly over everything, so an old
 *   edge now inside new material still shows, then in full where nothing of the fixed model is in
 *   front of it. A hole's far rim, seen through the part, so stays quiet beside its near one. The
 *   caller draws them after the fixed model, on its depth. They're removed from `object`, and the
 *   caller owns and frees them.
 * - `at`: the middle of the change, to hang a label on; null when the model carries no change.
 *
 * The material the fix adds stays in `object`, in amber, and wins over the faces it lies on.
 */
export function takeFixChange(object: THREE.Object3D): {
  readonly lines: LineSegments2[];
  readonly at: THREE.Vector3 | null;
} {
  object.updateMatrixWorld(true);
  const plain: { readonly source: THREE.LineSegments; readonly kind: "gone" | "made" }[] = [];
  let at: THREE.Vector3 | null = null;
  object.traverse((child) => {
    const point: unknown = child.userData.change === true ? child.userData.at : undefined;
    if (isPoint(point)) at = new THREE.Vector3(...point).applyMatrix4(child.matrixWorld);
    if (!(child instanceof THREE.LineSegments || child instanceof THREE.Mesh)) return;
    // Which part of the change this primitive draws, from its material's extras.
    const kind: unknown = [child.material].flat()[0]?.userData.change;
    if (child instanceof THREE.LineSegments) {
      if (kind === "gone" || kind === "made") plain.push({ source: child, kind });
    } else if (kind === "added")
      for (const material of [child.material].flat()) {
        material.polygonOffset = true;
        material.polygonOffsetFactor = -1;
        material.polygonOffsetUnits = -1;
        material.side = THREE.DoubleSide;
      }
  });
  const lines = plain.flatMap(({ source, kind }) => {
    const positions = source.geometry.getAttribute("position");
    const points = new Float32Array(positions.count * 3);
    const point = new THREE.Vector3();
    for (let i = 0; i < positions.count; i++)
      point
        .fromBufferAttribute(positions, i)
        .applyMatrix4(source.matrixWorld)
        .toArray(points, i * 3);
    const bounds = new THREE.Box3().setFromArray(points);
    const dash = Math.max(bounds.getSize(new THREE.Vector3()).length() / DASHES, 1e-5);
    const line = (
      name: string,
      color: number,
      linewidth: number,
      renderOrder: number,
      hidden = false,
    ) => {
      const fat = new LineSegments2(
        new LineSegmentsGeometry().setPositions(points),
        new LineMaterial({
          color,
          linewidth,
          dashed: kind === "gone",
          dashSize: dash,
          gapSize: dash * 0.7,
          depthTest: !hidden,
          depthWrite: false,
          transparent: true,
          opacity: hidden ? HIDDEN_OPACITY : 1,
          // An edge lies on the faces it bounds: pulled toward the eye so it wins over them.
          polygonOffset: !hidden,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -4,
        }),
      );
      // Dashes run on along an edge's segments instead of restarting at each.
      if (kind === "gone") fat.computeLineDistances();
      fat.name = name;
      fat.frustumCulled = false;
      fat.renderOrder = renderOrder;
      return fat;
    };
    source.removeFromParent();
    source.geometry.dispose();
    for (const material of [source.material].flat()) material.dispose();
    // The faint lines first, then gone edges before made ones, so an edge the fix made over a
    // gone one reads as made.
    return kind === "gone"
      ? [
          line("fix gone hidden", 0xffffff, GONE_WIDTH, 0, true),
          line("fix gone halo", HALO_COLOR, HALO_WIDTH, 2),
          line("fix gone", 0xffffff, GONE_WIDTH, 3),
        ]
      : [
          line("fix made hidden", FIX_AMBER, MADE_WIDTH, 1, true),
          line("fix made", FIX_AMBER, MADE_WIDTH, 4),
        ];
  });
  return { lines: lines.toSorted((a, b) => a.renderOrder - b.renderOrder), at };
}
