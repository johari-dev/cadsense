import * as THREE from "three/webgpu";
import { WebGPUPathTracer } from "three-gpu-pathtracer/webgpu";
import { GenerateMeshBVHWorker } from "three-mesh-bvh/worker";
import type { CadSnapshotScene } from "./cadSnapshotScene";
import {
  createStudioBackdrop,
  createStudioEnvironment,
  studioBackground,
} from "./cadSnapshotStudio";

/**
 * The path tracer behind a snapshot. Runs in the snapshot worker (see CadSnapshot.worker.ts):
 * building the tracer's scene takes seconds of CPU on a full robot, which froze the app when it
 * ran on the main thread.
 */

/** Cadsense CAD is Z up; three.js environments and the sweep are Y up. */
const Z_UP_TO_Y_UP = new THREE.Matrix4().makeRotationX(-Math.PI / 2);

/** A snapshot failure with a message written for the person taking the snapshot. */
export class CadSnapshotError extends Error {}
const unavailable = () =>
  new CadSnapshotError("Snapshots need WebGPU, which this device does not offer.");
/** The GPU dropped the device: a driver reset, or a GPU too slow for its watchdog. */
const lost = () =>
  new CadSnapshotError("The GPU stopped this snapshot. Try Retake, or the smaller size.");
/**
 * The GPU refused part of the work, such as geometry larger than one buffer may be on this GPU.
 * The tracer would otherwise keep submitting work that never draws.
 */
const rejected = () =>
  new CadSnapshotError(
    "This GPU cannot render a snapshot of this model. The model may be too large for it.",
  );

export interface CadSnapshotRender {
  /** Resolves once the image reaches its sample count, or when stopped. */
  readonly done: Promise<void>;
  /** Stops adding samples and keeps the image as it is. */
  readonly stop: () => void;
  /** The current image as a PNG, at full size. */
  readonly toPng: () => Promise<Blob>;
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
  view: CadSnapshotScene,
  scene: THREE.Scene,
  aspect: number,
  bounds: THREE.Box3,
) => {
  const size = bounds.isEmpty() ? 1 : bounds.getSize(new THREE.Vector3()).length();
  const camera =
    view.camera.kind === "perspective"
      ? new THREE.PerspectiveCamera(view.camera.fov)
      : new THREE.OrthographicCamera(
          view.camera.left,
          view.camera.right,
          view.camera.top,
          view.camera.bottom,
        );
  camera.zoom = view.camera.zoom;
  new THREE.Matrix4()
    .multiplyMatrices(Z_UP_TO_Y_UP, new THREE.Matrix4().fromArray(view.camera.matrixWorld))
    .decompose(camera.position, camera.quaternion, camera.scale);
  camera.updateMatrixWorld(true);
  const perspective = camera instanceof THREE.PerspectiveCamera;
  // The viewer's frame on the image plane: tangents of the view angle for a perspective camera,
  // camera-space units for an orthographic one.
  const frame = (() => {
    if (camera instanceof THREE.PerspectiveCamera) {
      const halfHeight = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.zoom;
      return { x: 0, y: 0, halfWidth: halfHeight * view.aspect, halfHeight };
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

/** The scene's meshes in Y-up space with their snapshot materials. */
const buildScene = (view: CadSnapshotScene) => {
  const scene = new THREE.Scene();
  const geometries = view.geometries.map(({ position, normal, index, groups }) => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3));
    if (normal) geometry.setAttribute("normal", new THREE.BufferAttribute(normal, 3));
    if (index) geometry.setIndex(new THREE.BufferAttribute(index, 1));
    for (const group of groups) geometry.addGroup(group.start, group.count, group.materialIndex);
    return geometry;
  });
  const materials = view.finishes.map(
    (finish) =>
      new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(...finish.color),
        metalness: finish.metalness,
        roughness: finish.roughness,
        clearcoat: finish.clearcoat,
        clearcoatRoughness: 0.35,
        transmission: finish.transmission,
        ior: finish.kind === "clear" ? 1.58 : 1.5,
        side: THREE.DoubleSide,
      }),
  );
  for (const placed of view.meshes) {
    const slots = placed.finishes.map((finish) => materials[finish]!);
    const mesh = new THREE.Mesh(geometries[placed.geometry]!, slots.length > 1 ? slots : slots[0]!);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.multiplyMatrices(Z_UP_TO_Y_UP, new THREE.Matrix4().fromArray(placed.matrixWorld));
    scene.add(mesh);
  }
  scene.updateMatrixWorld(true);
  return scene;
};

/**
 * Path traces `view` with Studio lighting into `canvas` at `width` x `height` device pixels.
 * The image refines in place; `onSamples` reports the average samples per pixel as it does.
 * Resolves once the scene is built and the first samples are on their way, and rejects with a
 * `CadSnapshotError` when setup fails. Nothing here frees GPU resources: the worker this runs in
 * is terminated instead, which also ends a scene build that cannot be cancelled.
 */
export const renderCadSnapshot = async ({
  view,
  canvas,
  width,
  height,
  samples,
  onSamples,
  onFailed,
}: {
  view: CadSnapshotScene;
  canvas: OffscreenCanvas;
  width: number;
  height: number;
  /** Samples per pixel at which the image is final. */
  samples: number;
  onSamples: (samples: number) => void;
  /** The GPU dropped the device or refused work after rendering started. The image is gone. */
  onFailed: (error: CadSnapshotError) => void;
}): Promise<CadSnapshotRender> => {
  // Read first, so the device three.js creates can ask for this GPU's real buffer limits.
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw unavailable();
  const scene = buildScene(view);
  const bounds = new THREE.Box3().setFromObject(scene);
  const size = bounds.isEmpty() ? 1 : bounds.getSize(new THREE.Vector3()).length();
  const camera = snapshotCamera(view, scene, width / height, bounds);
  // Lights and the sweep turn with the camera, so the preset lights whatever side is in view.
  const back = new THREE.Vector3(0, 0, 1).applyQuaternion(camera.quaternion);
  const azimuth = Math.atan2(back.x, back.z);
  scene.environment = createStudioEnvironment(azimuth);
  scene.background = studioBackground();
  const center = bounds.getCenter(new THREE.Vector3());
  scene.add(
    createStudioBackdrop(size, new THREE.Vector3(center.x, bounds.min.y, center.z), azimuth),
  );

  const renderer = new THREE.WebGPURenderer({
    canvas,
    antialias: false,
    trackTimestamp: true,
    // The tracer keeps all geometry in a few storage buffers. A full robot's are about 200 MB
    // each, past WebGPU's default limits of 128 MB per binding and 256 MB per buffer.
    requiredLimits: {
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
    },
  });
  try {
    await renderer.init();
  } catch {
    throw unavailable();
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
  tracer.synchronizeRenderSize = false;
  tracer.setSize(width, height);
  // Each mesh's BVH builds in its own worker, several at a time.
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
  tracer.addEventListener("complete", () => {
    onSamples(samples);
    finish();
  });
  let fail: (error: CadSnapshotError) => void = () => {};
  const reportLoss = renderer.onDeviceLost;
  renderer.onDeviceLost = (info) => {
    reportLoss.call(renderer, info);
    fail(lost());
  };
  // A validation error leaves the device alive but the work undrawn, every frame.
  const reportError = renderer.onError;
  renderer.onError = (info) => {
    reportError.call(renderer, info);
    fail(rejected());
  };
  // A scene build on a lost device may never settle, so a failure ends the wait.
  await new Promise<void>((resolve, reject) => {
    fail = reject;
    tracer.setScene(scene, camera).then(resolve, reject);
  });
  fail = (error) => {
    tracer.pause = true;
    finish();
    onFailed(error);
  };
  const step = () => {
    if (finished) return;
    tracer.renderSample();
    frame = requestAnimationFrame(step);
  };
  step();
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
      return canvas.convertToBlob({ type: "image/png" });
    },
  };
};
