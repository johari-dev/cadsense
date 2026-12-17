import * as THREE from "three";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";

/** The fix color: the amber the FeatureScript preview gives a feature's own faces. */
const FIX_AMBER = 0xf4c25e;
/** What the student selects in Onshape: teal, since the app's blue already means "this part". */
const PICK_TEAL = 0x5eead4;
/** Line widths in CSS pixels: wide enough to read over the model's own one-pixel edges. */
const GONE_WIDTH = 2;
const MADE_WIDTH = 2.5;
const PICK_WIDTH = 3;
/** A dark edge this much wider under each white dash, so it reads on light parts and on amber. */
const HALO_WIDTH = GONE_WIDTH + 2.5;
const HALO_COLOR = 0x101114;
/** How strongly a line shows where the fixed model is in front of it. */
const HIDDEN_OPACITY = 0.22;
/** A picked face's fill: see-through so the face's own shading stays readable, fainter behind. */
const PICK_FILL_OPACITY = 0.38;
const PICK_FILL_HIDDEN_OPACITY = 0.1;
/** About this many dashes along the longest side of what's gone, whatever the part's size. */
const DASHES = 28;

const isPoint = (value: unknown): value is [number, number, number] =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((n) => typeof n === "number" && Number.isFinite(n));

const isPick = (
  value: unknown,
): value is { letter: string; label: string; at: [number, number, number] } =>
  typeof value === "object" &&
  value !== null &&
  "letter" in value &&
  typeof value.letter === "string" &&
  "label" in value &&
  typeof value.label === "string" &&
  "at" in value &&
  isPoint(value.at);

/** One thing the student selects in Onshape's feature dialog, named by the badge beside its input. */
export interface FixPick {
  readonly letter: string;
  /** The dialog input it goes in, e.g. "Faces to move". */
  readonly label: string;
  /** Where to hang its badge, in the model's world coordinates. */
  readonly at: THREE.Vector3;
}

/** A primitive's points in world coordinates, as a flat array of segment ends. */
function worldPoints(source: THREE.LineSegments): Float32Array {
  const positions = source.geometry.getAttribute("position");
  const points = new Float32Array(positions.count * 3);
  const point = new THREE.Vector3();
  for (let i = 0; i < positions.count; i++)
    point
      .fromBufferAttribute(positions, i)
      .applyMatrix4(source.matrixWorld)
      .toArray(points, i * 3);
  return points;
}

/**
 * A fat line through `points`. `hidden` draws it faintly over everything; otherwise it shows only
 * where nothing is in front of it, pulled toward the eye so it wins over the faces it bounds.
 */
function fatLine(
  points: Float32Array,
  options: {
    readonly name: string;
    readonly color: number;
    readonly linewidth: number;
    readonly renderOrder: number;
    readonly hidden?: boolean;
    /** Dash length in meters, for a dashed line. */
    readonly dash?: number;
  },
): LineSegments2 {
  const hidden = options.hidden ?? false;
  const dash = options.dash ?? 0;
  const fat = new LineSegments2(
    new LineSegmentsGeometry().setPositions(points),
    new LineMaterial({
      color: options.color,
      linewidth: options.linewidth,
      dashed: dash > 0,
      dashSize: dash,
      gapSize: dash * 0.7,
      depthTest: !hidden,
      depthWrite: false,
      transparent: true,
      opacity: hidden ? HIDDEN_OPACITY : 1,
      polygonOffset: !hidden,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    }),
  );
  // Dashes run on along an edge's segments instead of restarting at each.
  if (dash > 0) fat.computeLineDistances();
  fat.name = options.name;
  fat.frustumCulled = false;
  fat.renderOrder = options.renderOrder;
  return fat;
}

/** Frees a primitive taken out of the loaded model, once what draws it has been made. */
function discard(source: THREE.Mesh | THREE.LineSegments, keepGeometry = false) {
  source.removeFromParent();
  if (!keepGeometry) source.geometry.dispose();
  for (const material of [source.material].flat()) material.dispose();
}

/**
 * What a fix changes, taken out of its loaded model (the GLB's change node; see
 * `packages/featurescript/src/geometry/Glb.ts`) to draw over it:
 *
 * - `lines`: the edges that are gone as dashed white lines with a dark edge, a "was here", and
 *   the edges the fix makes as amber ones. Each is drawn twice: faintly over everything, so an old
 *   edge now inside new material still shows, then in full where nothing of the fixed model is in
 *   front of it. A hole's far rim, seen through the part, so stays quiet beside its near one. The
 *   caller draws them after the fixed model, on its depth.
 * - `at`: the middle of the change, to hang a label on; null when the model carries no change.
 * - `pickMarks`: what the student selects in Onshape's dialog (primitives whose material extras
 *   say `pick: "<letter>"`), on the model as it is: faces as a teal fill, edges as teal lines,
 *   each full where visible and faint behind. The caller draws them after the model as it is, on
 *   its depth, and never with the fix.
 * - `picks`: each pick's letter, dialog input and badge point, from the change node's extras.
 *
 * Lines and marks are removed from `object`, and the caller owns and frees them. The material the
 * fix adds stays in `object`, in amber, and wins over the faces it lies on.
 */
export function takeFixChange(object: THREE.Object3D): {
  readonly lines: LineSegments2[];
  readonly at: THREE.Vector3 | null;
  readonly pickMarks: THREE.Object3D[];
  readonly picks: readonly FixPick[];
} {
  object.updateMatrixWorld(true);
  const plain: { readonly source: THREE.LineSegments; readonly kind: "gone" | "made" }[] = [];
  const marked: (THREE.Mesh | THREE.LineSegments)[] = [];
  let at: THREE.Vector3 | null = null;
  const picks: FixPick[] = [];
  object.traverse((child) => {
    if (child.userData.change === true) {
      const point: unknown = child.userData.at;
      if (isPoint(point)) at = new THREE.Vector3(...point).applyMatrix4(child.matrixWorld);
      const listed: unknown = child.userData.picks;
      if (Array.isArray(listed))
        for (const pick of listed)
          if (isPick(pick))
            picks.push({
              letter: pick.letter,
              label: pick.label,
              at: new THREE.Vector3(...pick.at).applyMatrix4(child.matrixWorld),
            });
    }
    if (!(child instanceof THREE.LineSegments || child instanceof THREE.Mesh)) return;
    // Which part of the change this primitive draws, from its material's extras.
    const extras: Record<string, unknown> | undefined = [child.material].flat()[0]?.userData;
    if (typeof extras?.pick === "string") {
      marked.push(child);
      return;
    }
    const kind = extras?.change;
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
    const points = worldPoints(source);
    const bounds = new THREE.Box3().setFromArray(points);
    const dash = Math.max(bounds.getSize(new THREE.Vector3()).length() / DASHES, 1e-5);
    discard(source);
    // The faint lines first, then gone edges before made ones, so an edge the fix made over a
    // gone one reads as made.
    return kind === "gone"
      ? [
          fatLine(points, {
            name: "fix gone hidden",
            color: 0xffffff,
            linewidth: GONE_WIDTH,
            renderOrder: 0,
            hidden: true,
            dash,
          }),
          fatLine(points, {
            name: "fix gone halo",
            color: HALO_COLOR,
            linewidth: HALO_WIDTH,
            renderOrder: 2,
            dash,
          }),
          fatLine(points, {
            name: "fix gone",
            color: 0xffffff,
            linewidth: GONE_WIDTH,
            renderOrder: 3,
            dash,
          }),
        ]
      : [
          fatLine(points, {
            name: "fix made hidden",
            color: FIX_AMBER,
            linewidth: MADE_WIDTH,
            renderOrder: 1,
            hidden: true,
          }),
          fatLine(points, {
            name: "fix made",
            color: FIX_AMBER,
            linewidth: MADE_WIDTH,
            renderOrder: 4,
          }),
        ];
  });
  // Faint marks first, faces under edges, so an edge picked on a picked face still reads.
  const pickMarks = marked.flatMap((source): THREE.Object3D[] => {
    if (source instanceof THREE.LineSegments) {
      const points = worldPoints(source);
      discard(source);
      return [
        fatLine(points, {
          name: "pick edge hidden",
          color: PICK_TEAL,
          linewidth: PICK_WIDTH,
          renderOrder: 1,
          hidden: true,
        }),
        fatLine(points, {
          name: "pick edge",
          color: PICK_TEAL,
          linewidth: PICK_WIDTH,
          renderOrder: 3,
        }),
      ];
    }
    // The face's own geometry, moved into world coordinates: it's drawn outside the model.
    const geometry = source.geometry.applyMatrix4(source.matrixWorld);
    discard(source, true);
    const fill = (name: string, hidden: boolean, renderOrder: number) => {
      const mesh = new THREE.Mesh(
        geometry,
        new THREE.MeshBasicMaterial({
          color: PICK_TEAL,
          transparent: true,
          opacity: hidden ? PICK_FILL_HIDDEN_OPACITY : PICK_FILL_OPACITY,
          side: THREE.DoubleSide,
          depthTest: !hidden,
          depthWrite: false,
          // The fill lies on the model's own face: pulled toward the eye so it wins over it.
          polygonOffset: !hidden,
          polygonOffsetFactor: -1,
          polygonOffsetUnits: -1,
        }),
      );
      mesh.name = name;
      mesh.frustumCulled = false;
      mesh.renderOrder = renderOrder;
      return mesh;
    };
    return [fill("pick face hidden", true, 0), fill("pick face", false, 2)];
  });
  return {
    lines: lines.toSorted((a, b) => a.renderOrder - b.renderOrder),
    at,
    pickMarks: pickMarks.toSorted((a, b) => a.renderOrder - b.renderOrder),
    picks,
  };
}
