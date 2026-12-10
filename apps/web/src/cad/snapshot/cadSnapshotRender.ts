import type { CadPartMetadata } from "@cadsense/contracts";
import * as THREE from "three/webgpu";
import { WebGPUPathTracer } from "three-gpu-pathtracer/webgpu";
import { GenerateMeshBVHWorker } from "three-mesh-bvh/worker";
import type { CadSnapshotSource } from "../CadSceneRenderer";
import { resolveCadFinish } from "./cadSnapshotFinish";
import {
  createStudioBackdrop,
  createStudioEnvironment,
  studioBackground,
} from "./cadSnapshotStudio";

/** Paths traced per dispatch before the tracer measures the GPU (its own default is 250,000). */
const CAD_SNAPSHOT_FIRST_BUDGET = 8192;

/** Cadsense CAD is Z up; three.js environments and the sweep are Y up. */
const Z_UP_TO_Y_UP = new THREE.Matrix4().makeRotationX(-Math.PI / 2);

export class CadSnapshotUnavailable extends Error {
  constructor() {
    super("Snapshots need WebGPU, which this device does not offer.");
  }
}

export interface CadSnapshotJob {
  /** Resolves once the image reaches its sample count, or when stopped. */
  readonly done: Promise<void>;
  /** Stops adding samples and keeps the image as it is. */
  readonly stop: () => void;
  /** The current image as a PNG, at the job's full size. */
  readonly toPng: () => Promise<Blob>;
  /** Frees the GPU device, the copied geometry, and the scene. Stops first if still running. */
  readonly dispose: () => void;
}

/** How much of the output frame the shown part of the model fills, across its longer side. */
const FILL = 0.85;
/** Vertices sampled per mesh to find the model's outline on screen. */
const OUTLINE_SAMPLES = 2000;

/**
 * The viewer's camera moved into the snapshot's Y-up space and cropped to the output. The camera
 * keeps its position, direction, and lens, so perspective matches the viewer. Its frame becomes
 * the part of the model the viewer showed (the model's outline, clipped to the viewer's edges),
 * centered and filling `FILL` of the output. A narrow CAD panel's empty space above and below the
 * model does not carry over, and a close-up stays a close-up.
 */
const snapshotCamera = (
  source: CadSnapshotSource,
  scene: THREE.Scene,
  aspect: number,
  bounds: THREE.Box3,
) => {
  const size = bounds.isEmpty() ? 1 : bounds.getSize(new THREE.Vector3()).length();
  const camera = source.camera.clone();
  camera.clearViewOffset();
  camera.updateMatrixWorld(true);
  new THREE.Matrix4()
    .multiplyMatrices(Z_UP_TO_Y_UP, camera.matrixWorld)
    .decompose(camera.position, camera.quaternion, camera.scale);
  camera.up.set(0, 1, 0);
  camera.updateMatrixWorld(true);
  const perspective = camera instanceof THREE.PerspectiveCamera;
  // The viewer's frame on the image plane: tangents of the view angle for a perspective camera,
  // camera-space units for an orthographic one.
  const frame = (() => {
    if (camera instanceof THREE.PerspectiveCamera) {
      const halfHeight = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.zoom;
      return { x: 0, y: 0, halfWidth: halfHeight * source.aspect, halfHeight };
    }
    return {
      x: (camera.left + camera.right) / 2,
      y: (camera.top + camera.bottom) / 2,
      halfWidth: (camera.right - camera.left) / (2 * camera.zoom),
      halfHeight: (camera.top - camera.bottom) / (2 * camera.zoom),
    };
  })();
  const shown = new THREE.Box2();
  const toCamera = camera.matrixWorldInverse;
  const point = new THREE.Vector3();
  scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const positions = object.geometry.getAttribute("position");
    if (!positions) return;
    const step = Math.max(1, Math.floor(positions.count / OUTLINE_SAMPLES));
    for (let index = 0; index < positions.count; index += step) {
      point
        .fromBufferAttribute(positions, index)
        .applyMatrix4(object.matrixWorld)
        .applyMatrix4(toCamera);
      if (perspective && point.z >= 0) continue;
      const x = perspective ? point.x / -point.z : point.x,
        y = perspective ? point.y / -point.z : point.y;
      shown.expandByPoint(
        new THREE.Vector2(
          THREE.MathUtils.clamp(x, frame.x - frame.halfWidth, frame.x + frame.halfWidth),
          THREE.MathUtils.clamp(y, frame.y - frame.halfHeight, frame.y + frame.halfHeight),
        ),
      );
    }
  });
  const center = shown.isEmpty()
    ? new THREE.Vector2(frame.x, frame.y)
    : shown.getCenter(new THREE.Vector2());
  const extent = shown.isEmpty()
    ? new THREE.Vector2(frame.halfWidth, frame.halfHeight)
    : shown.getSize(new THREE.Vector2()).multiplyScalar(0.5 / FILL);
  if (extent.x / extent.y < aspect) extent.x = extent.y * aspect;
  else extent.y = extent.x / aspect;
  if (camera instanceof THREE.PerspectiveCamera) {
    // A symmetric frustum around the crop, then the crop as a view offset inside it.
    const halfWidth = Math.max(Math.abs(center.x - extent.x), Math.abs(center.x + extent.x));
    const halfHeight = Math.max(Math.abs(center.y - extent.y), Math.abs(center.y + extent.y));
    camera.zoom = 1;
    camera.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(halfHeight));
    camera.aspect = halfWidth / halfHeight;
    const scale = 1000;
    camera.setViewOffset(
      2 * halfWidth * scale,
      2 * halfHeight * scale,
      (center.x - extent.x + halfWidth) * scale,
      (halfHeight - center.y - extent.y) * scale,
      2 * extent.x * scale,
      2 * extent.y * scale,
    );
  } else {
    camera.zoom = 1;
    camera.left = center.x - extent.x;
    camera.right = center.x + extent.x;
    camera.top = center.y + extent.y;
    camera.bottom = center.y - extent.y;
  }
  // The sweep reaches several model sizes past the model; the viewer's far plane does not.
  camera.near = size * 1e-3;
  camera.far = camera.position.distanceTo(bounds.getCenter(new THREE.Vector3())) + size * 40;
  camera.updateProjectionMatrix();
  return camera;
};

/** Copies the source into a Y-up scene with snapshot materials. Returns what to dispose. */
const buildScene = (source: CadSnapshotSource) => {
  const scene = new THREE.Scene();
  const geometries = new Map<THREE.BufferGeometry, THREE.BufferGeometry>();
  const materials = new Map<
    THREE.Material,
    Map<CadPartMetadata | null, THREE.MeshPhysicalMaterial>
  >();
  const finish = (material: THREE.Material, metadata: CadPartMetadata | null) => {
    const variants =
      materials.get(material) ?? new Map<CadPartMetadata | null, THREE.MeshPhysicalMaterial>();
    materials.set(material, variants);
    const existing = variants.get(metadata);
    if (existing) return existing;
    const color =
      "color" in material && material.color instanceof THREE.Color
        ? material.color
        : new THREE.Color(0xb0b0b0);
    const resolved = resolveCadFinish(metadata, color);
    const physical = new THREE.MeshPhysicalMaterial({
      color: resolved.color,
      metalness: resolved.metalness,
      roughness: resolved.roughness,
      clearcoat: resolved.clearcoat,
      clearcoatRoughness: 0.35,
      transmission: resolved.transmission,
      ior: resolved.kind === "clear" ? 1.58 : 1.5,
      side: THREE.DoubleSide,
    });
    variants.set(metadata, physical);
    return physical;
  };
  for (const part of source.parts)
    for (const mesh of part.meshes) {
      // The path tracer adds an index, tangents, and a BVH to what it renders, so it gets copies.
      const geometry = geometries.get(mesh.geometry) ?? mesh.geometry.clone();
      geometries.set(mesh.geometry, geometry);
      const copy = new THREE.Mesh(
        geometry,
        Array.isArray(mesh.material)
          ? mesh.material.map((material) => finish(material, part.metadata))
          : finish(mesh.material, part.metadata),
      );
      copy.matrixAutoUpdate = false;
      copy.matrix.multiplyMatrices(Z_UP_TO_Y_UP, mesh.matrixWorld);
      scene.add(copy);
    }
  scene.updateMatrixWorld(true);
  const dispose = () => {
    for (const geometry of geometries.values()) geometry.dispose();
    for (const variants of materials.values())
      for (const material of variants.values()) material.dispose();
  };
  return { scene, dispose };
};

/**
 * Path traces `source` with Studio lighting into `canvas` at `width` x `height` device pixels.
 * The image refines in place; `onSamples` reports the average samples per pixel as it does.
 */
export const startCadSnapshot = async ({
  source,
  canvas,
  width,
  height,
  samples,
  onSamples,
  onLost,
}: {
  source: CadSnapshotSource;
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  /** Samples per pixel at which the image is final. */
  samples: number;
  onSamples: (samples: number) => void;
  /** The GPU dropped the device mid-render (a driver reset, or a GPU too slow for its watchdog). */
  onLost: () => void;
}): Promise<CadSnapshotJob> => {
  if (!("gpu" in navigator) || !navigator.gpu) throw new CadSnapshotUnavailable();
  const { scene, dispose: disposeScene } = buildScene(source);
  const bounds = new THREE.Box3().setFromObject(scene);
  const size = bounds.isEmpty() ? 1 : bounds.getSize(new THREE.Vector3()).length();
  const camera = snapshotCamera(source, scene, width / height, bounds);
  // Lights and the sweep turn with the camera, so the preset lights whatever side is in view.
  const back = new THREE.Vector3(0, 0, 1).applyQuaternion(camera.quaternion);
  const azimuth = Math.atan2(back.x, back.z);
  const environment = createStudioEnvironment(azimuth);
  scene.environment = environment;
  scene.background = studioBackground();
  const center = bounds.getCenter(new THREE.Vector3());
  const backdrop = createStudioBackdrop(
    size,
    new THREE.Vector3(center.x, bounds.min.y, center.z),
    azimuth,
  );
  scene.add(backdrop);

  const renderer = new THREE.WebGPURenderer({ canvas, antialias: false, trackTimestamp: true });
  try {
    await renderer.init();
  } catch {
    renderer.dispose();
    disposeScene();
    throw new CadSnapshotUnavailable();
  }
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.toneMapping = THREE.NeutralToneMapping;
  const tracer = new WebGPUPathTracer(renderer);
  tracer.maxSamples = samples;
  tracer.maxBounces = 8;
  tracer.filterGlossyFactor = 0.5;
  tracer.renderDelay = 0;
  tracer.fadeDuration = 0;
  tracer.dynamicLowRes = false;
  // Start with small dispatches. The tracer grows the budget toward 16 ms of GPU time where it
  // can measure; one huge first dispatch on a slow GPU can trip the driver's watchdog, which
  // resets the device and takes the viewer's WebGL context down with it.
  tracer.frameBudget = CAD_SNAPSHOT_FIRST_BUDGET;
  tracer.synchronizeRenderSize = false;
  tracer.setSize(width, height);
  // Builds each mesh's BVH in workers. On the main thread a 440-part assembly froze the app for
  // about 2 s before the first sample.
  tracer.setBVHWorker(GenerateMeshBVHWorker);

  let frame = 0;
  let finished = false;
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = () => {
      finished = true;
      cancelAnimationFrame(frame);
      resolve();
    };
  });
  tracer.addEventListener("progress", (event) => {
    if (event.stage === "rendering" && event.samples) onSamples(event.samples.avg);
  });
  renderer.onDeviceLost = () => {
    if (finished) return;
    finish();
    onLost();
  };
  tracer.addEventListener("complete", () => {
    onSamples(samples);
    finish();
  });
  await tracer.setScene(scene, camera);
  const step = () => {
    if (finished) return;
    tracer.renderSample();
    frame = requestAnimationFrame(step);
  };
  step();

  let disposed = false;
  return {
    done,
    stop: () => {
      tracer.pause = true;
      finish();
    },
    toPng: () => {
      // A WebGPU canvas keeps its image only until it is presented, so draw the accumulated
      // image again and read it in the same task.
      tracer.renderSample();
      return new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (blob) =>
            blob ? resolve(blob) : reject(new Error("The snapshot could not be encoded.")),
          "image/png",
        ),
      );
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      tracer.pause = true;
      finish();
      tracer.dispose();
      renderer.dispose();
      environment.dispose();
      backdrop.geometry.dispose();
      backdrop.material.dispose();
      disposeScene();
    },
  };
};
