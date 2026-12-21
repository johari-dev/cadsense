import * as THREE from "three";

/**
 * The Studio lighting preset: a grey sky gradient with four rectangular softboxes, and a photo
 * sweep the model sits on. Softbox azimuths are relative to the camera, so the preset lights the
 * front of whatever the viewer is looking at. Everything here is Y up.
 */
const STUDIO = {
  sky: { top: [0.55, 0.56, 0.58], horizon: [0.32, 0.33, 0.35], bottom: [0.12, 0.12, 0.12] },
  /** Degrees from the camera's side of the model, degrees above the horizon, angular size. */
  softboxes: [
    { azimuth: 40, elevation: 38, width: 50, height: 34, power: 9 }, // key, upper right
    { azimuth: -75, elevation: 18, width: 30, height: 50, power: 2.4 }, // fill, left
    { azimuth: 175, elevation: 30, width: 60, height: 12, power: 6 }, // rim strip behind
    { azimuth: 0, elevation: 82, width: 70, height: 40, power: 2.2 }, // overhead
  ],
  backdrop: { color: 0x9fa1a6, roughness: 0.85 },
} as const;

const ENVIRONMENT_SIZE = { width: 1024, height: 512 } as const;
const DEG = Math.PI / 180;

/**
 * The preset's HDR environment as a float equirectangular texture, its softboxes turned to face
 * a camera at `cameraAzimuth` radians (measured from +Z toward +X).
 */
export const createStudioEnvironment = (cameraAzimuth: number) => {
  const { width, height } = ENVIRONMENT_SIZE;
  const data = new Float32Array(width * height * 4);
  const boxes = STUDIO.softboxes.map((box) => {
    const azimuth = cameraAzimuth + box.azimuth * DEG,
      elevation = box.elevation * DEG;
    const forward = new THREE.Vector3(
      Math.cos(elevation) * Math.sin(azimuth),
      Math.sin(elevation),
      Math.cos(elevation) * Math.cos(azimuth),
    );
    const right = new THREE.Vector3(0, 1, 0).cross(forward);
    if (right.lengthSq() < 1e-6) right.set(1, 0, 0);
    right.normalize();
    const up = forward.clone().cross(right).normalize();
    return {
      forward,
      right,
      up,
      halfWidth: (box.width / 2) * DEG,
      halfHeight: (box.height / 2) * DEG,
      power: box.power,
    };
  });
  const direction = new THREE.Vector3();
  const { top, horizon, bottom } = STUDIO.sky;
  for (let row = 0; row < height; row++) {
    const elevation = ((row + 0.5) / height) * Math.PI - Math.PI / 2;
    const [toward, t] =
      elevation > 0
        ? [top, Math.pow(elevation / (Math.PI / 2), 0.6)]
        : [bottom, Math.min(1, -elevation / (Math.PI / 8))];
    const sky = horizon.map((value, channel) => value + (toward[channel]! - value) * t);
    for (let column = 0; column < width; column++) {
      // three.js equirect lookup: u = atan(dir.z, dir.x) / 2π + 0.5, v from the bottom row up.
      const around = ((column + 0.5) / width - 0.5) * 2 * Math.PI;
      direction.set(
        Math.cos(elevation) * Math.cos(around),
        Math.sin(elevation),
        Math.cos(elevation) * Math.sin(around),
      );
      let light = 0;
      for (const box of boxes) {
        const facing = direction.dot(box.forward);
        if (facing <= 0) continue;
        const x = Math.abs(Math.atan2(direction.dot(box.right), facing));
        const y = Math.abs(Math.atan2(direction.dot(box.up), facing));
        // Soft edges over the outer 15%, so reflections read as diffusers instead of cutouts.
        light +=
          THREE.MathUtils.smoothstep(box.halfWidth - x, 0, box.halfWidth * 0.15) *
          THREE.MathUtils.smoothstep(box.halfHeight - y, 0, box.halfHeight * 0.15) *
          box.power;
      }
      const offset = (row * width + column) * 4;
      data[offset] = sky[0]! + light;
      data[offset + 1] = sky[1]! + light;
      data[offset + 2] = sky[2]! + light;
      data[offset + 3] = 1;
    }
  }
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
};

/** The background color behind the sweep, matching the sweep's own color. */
export const studioBackground = () => new THREE.Color(STUDIO.backdrop.color);

/**
 * A photo sweep: a floor under the model that curves up into a wall behind it, turned to face a
 * camera at `cameraAzimuth`. `size` is the model's bounding diagonal; `floor` its lowest point.
 */
export const createStudioBackdrop = (size: number, floor: THREE.Vector3, cameraAzimuth: number) => {
  const radius = size * 1.2,
    front = size * 6,
    back = size * 1.5,
    width = size * 14,
    height = size * 8;
  // The profile in (toward the camera, up): out to the front, then a quarter circle up the wall.
  const profile: Array<readonly [number, number]> = [[front, 0]];
  for (let step = 0; step <= 16; step++) {
    const angle = (step / 16) * (Math.PI / 2);
    profile.push([-back - Math.sin(angle) * radius, radius - Math.cos(angle) * radius]);
  }
  profile.push([-back - radius, height]);
  const positions: number[] = [],
    indices: number[] = [];
  for (const [z, y] of profile) positions.push(-width / 2, y, z, width / 2, y, z);
  for (let step = 0; step < profile.length - 1; step++) {
    const a = step * 2;
    indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const sweep = new THREE.Mesh(
    geometry,
    new THREE.MeshPhysicalMaterial({
      color: STUDIO.backdrop.color,
      roughness: STUDIO.backdrop.roughness,
      side: THREE.DoubleSide,
    }),
  );
  sweep.position.copy(floor);
  sweep.rotation.y = cameraAzimuth;
  return sweep;
};
