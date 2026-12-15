import type { CadPartMetadata } from "@cadsense/contracts";
import * as THREE from "three";
import type { CadSnapshotSource } from "../CadSceneRenderer";
import { resolveCadFinish, type CadFinish } from "./cadSnapshotFinish";

/** A finish as plain data, its color as linear RGB. */
export type CadSnapshotFinish = Omit<CadFinish, "color"> & {
  readonly color: readonly [number, number, number];
};

/**
 * What a snapshot renders, as plain data the snapshot worker can receive: each distinct geometry
 * once, the meshes that place them, their finishes, and the viewer's camera. Matrices are
 * column-major, as `Matrix4.toArray` gives them, in the viewer's Z-up space.
 */
export interface CadSnapshotScene {
  readonly geometries: ReadonlyArray<{
    readonly position: Float32Array;
    readonly normal: Float32Array | null;
    readonly index: Uint32Array | null;
    readonly groups: ReadonlyArray<{ start: number; count: number; materialIndex: number }>;
  }>;
  readonly meshes: ReadonlyArray<{
    readonly geometry: number;
    readonly matrixWorld: readonly number[];
    /** One index into `finishes` per material slot; a single entry covers the whole mesh. */
    readonly finishes: readonly number[];
  }>;
  readonly finishes: readonly CadSnapshotFinish[];
  readonly camera: { readonly matrixWorld: readonly number[]; readonly zoom: number } & (
    | { readonly kind: "perspective"; readonly fov: number }
    | {
        readonly kind: "orthographic";
        readonly left: number;
        readonly right: number;
        readonly top: number;
        readonly bottom: number;
      }
  );
  /** The viewer's width over height, which the camera's frame was set up for. */
  readonly aspect: number;
}

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

/** A tightly packed copy of a three-component attribute, whatever its storage. */
const floats = (attribute: Attribute) => {
  if (
    attribute instanceof THREE.BufferAttribute &&
    attribute.array instanceof Float32Array &&
    attribute.itemSize === 3
  )
    return attribute.array.slice(0, attribute.count * 3);
  const copy = new Float32Array(attribute.count * 3);
  for (let index = 0; index < attribute.count; index++) {
    copy[index * 3] = attribute.getX(index);
    copy[index * 3 + 1] = attribute.getY(index);
    copy[index * 3 + 2] = attribute.getZ(index);
  }
  return copy;
};

/**
 * Copies a view's snapshot source into plain data. The copies are the snapshot's own, so the
 * caller transfers `buffers` to the worker instead of cloning them again; the viewer's geometry
 * is left as it is. Finishes are resolved here, where the part metadata lives.
 */
export const serializeCadSnapshot = (source: CadSnapshotSource) => {
  const geometries: Array<CadSnapshotScene["geometries"][number]> = [];
  const geometryIndex = new Map<THREE.BufferGeometry, number>();
  const finishes: CadSnapshotFinish[] = [];
  const finishIndex = new Map<THREE.Material, Map<CadPartMetadata | null, number>>();
  const buffers: ArrayBuffer[] = [];
  const geometryOf = (geometry: THREE.BufferGeometry) => {
    const known = geometryIndex.get(geometry);
    if (known !== undefined) return known;
    const position = floats(geometry.getAttribute("position"));
    const normals = geometry.getAttribute("normal");
    const normal = normals ? floats(normals) : null;
    const index = geometry.index ? new Uint32Array(geometry.index.array) : null;
    buffers.push(position.buffer);
    if (normal) buffers.push(normal.buffer);
    if (index) buffers.push(index.buffer);
    geometryIndex.set(geometry, geometries.length);
    const groups = geometry.groups.map(({ start, count, materialIndex = 0 }) => ({
      start,
      count,
      materialIndex,
    }));
    return geometries.push({ position, normal, index, groups }) - 1;
  };
  const finishOf = (material: THREE.Material, metadata: CadPartMetadata | null) => {
    const variants = finishIndex.get(material) ?? new Map<CadPartMetadata | null, number>();
    finishIndex.set(material, variants);
    const known = variants.get(metadata);
    if (known !== undefined) return known;
    const color =
      "color" in material && material.color instanceof THREE.Color
        ? material.color
        : new THREE.Color(0xb0b0b0);
    const finish = resolveCadFinish(metadata, color);
    variants.set(metadata, finishes.length);
    return (
      finishes.push({ ...finish, color: [finish.color.r, finish.color.g, finish.color.b] }) - 1
    );
  };
  const meshes = source.parts.flatMap((part) =>
    part.meshes
      .filter((mesh) => mesh.geometry.getAttribute("position"))
      .map((mesh) => ({
        geometry: geometryOf(mesh.geometry),
        matrixWorld: mesh.matrixWorld.toArray(),
        finishes: (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map((material) =>
          finishOf(material, part.metadata),
        ),
      })),
  );
  const { camera } = source;
  camera.updateMatrixWorld(true);
  const placed = { matrixWorld: camera.matrixWorld.toArray(), zoom: camera.zoom };
  const scene: CadSnapshotScene = {
    geometries,
    meshes,
    finishes,
    camera:
      camera instanceof THREE.PerspectiveCamera
        ? { ...placed, kind: "perspective", fov: camera.fov }
        : {
            ...placed,
            kind: "orthographic",
            left: camera.left,
            right: camera.right,
            top: camera.top,
            bottom: camera.bottom,
          },
    aspect: source.aspect,
  };
  return { scene, buffers };
};
