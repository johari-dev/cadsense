import * as THREE from "three";

// RGBA8 normals + 32-bit depth: at most 16 MiB per renderer. Color stays in the
// original antialiased framebuffer; only the transparent edge overlay is composited.
const MAX_OUTLINE_PIXELS = 2 * 1024 * 1024;
/** Translucent parts (clear polycarb, Onshape opacity below 100%) sit out of the edge pass. */
const isSeeThrough = (material: THREE.Material) => material.transparent || material.opacity < 1;
const materialsOf = (mesh: THREE.Mesh) =>
  Array.isArray(mesh.material) ? mesh.material : [mesh.material];
/**
 * The normal override is only faithful for opaque surface geometry. Double-sided surfaces are
 * fine: the override is double-sided too and flips back-face normals the way shading does.
 * See-through parts don't block the outline: the edge pass skips them, so the rest of the
 * model keeps its edges and the parts behind them show theirs, the way Onshape draws them.
 */
export const supportsCadOutline = (root: THREE.Object3D) => {
  let supported = true;
  root.traverse((object) => {
    if (object instanceof THREE.Line || object instanceof THREE.Points) supported = false;
    if (!(object instanceof THREE.Mesh)) return;
    if (!object.geometry.getAttribute("normal")) supported = false;
    for (const material of materialsOf(object)) {
      if (isSeeThrough(material)) continue;
      if (
        !(
          material instanceof THREE.MeshStandardMaterial ||
          material instanceof THREE.MeshBasicMaterial
        ) ||
        material.alphaTest > 0 ||
        material.alphaHash ||
        (material instanceof THREE.MeshPhysicalMaterial && material.transmission > 0) ||
        material.side === THREE.BackSide ||
        !material.depthTest ||
        !material.depthWrite
      )
        supported = false;
    }
  });
  return supported;
};
export const cadOutlineSize = (width: number, height: number) => {
  const scale = Math.min(1, Math.sqrt(MAX_OUTLINE_PIXELS / (width * height)));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
};

/** Screen-space silhouettes and creases. Owns no topology cache or animation loop. */
export const createCadOutline = (renderer: THREE.WebGLRenderer) => {
  const target = new THREE.WebGLRenderTarget(1, 1, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
  });
  const normals = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide });
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      normalTexture: { value: target.texture },
      depthTexture: { value: target.depthTexture },
      pixel: { value: new THREE.Vector2(1, 1) },
      inverseProjection: { value: new THREE.Matrix4() },
      tolerance: { value: 0.0002 },
    },
    vertexShader: `
      varying vec2 sampleUv;
      void main() {
        sampleUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      varying vec2 sampleUv;
      uniform sampler2D normalTexture, depthTexture;
      uniform vec2 pixel;
      uniform mat4 inverseProjection;
      uniform float tolerance;
      // The view-space point the normal pass drew at uv, for perspective and orthographic alike.
      vec3 viewPosition(vec2 uv) {
        vec4 p = inverseProjection
          * vec4(vec3(uv, texture2D(depthTexture, uv).r) * 2.0 - 1.0, 1.0);
        return p.xyz / p.w;
      }
      void main() {
        vec3 p = viewPosition(sampleUv);
        bool solid = texture2D(depthTexture, sampleUv).r < 1.0;
        vec3 n = normalize(texture2D(normalTexture, sampleUv).rgb * 2.0 - 1.0);
        float threshold = max(tolerance, abs(p.z) * 0.002);
        // Like Onshape, every edge draws at full strength: part boundaries, hole rims, steps
        // and creases. Only the model's outer silhouette against the backdrop differs.
        // A step is a neighbor that leaves this pixel's tangent plane, not a raw depth gap: a flat
        // face seen nearly edge-on has large depth gaps between neighbors but no edge. Where the
        // near side of a step is that edge-on face, the far side still sees the step and draws it.
        float edge = 0.0;
        float rim = 0.0;
        for (int i = 0; i < 4; i++) {
          vec2 offset = i == 0 ? vec2(pixel.x, 0.0) : i == 1 ? vec2(-pixel.x, 0.0)
            : i == 2 ? vec2(0.0, pixel.y) : vec2(0.0, -pixel.y);
          vec2 uv = sampleUv + offset * 0.65;
          bool neighborSolid = texture2D(depthTexture, uv).r < 1.0;
          if (solid != neighborSolid) {
            rim = 1.0;
            continue;
          }
          if (!solid) continue;
          vec3 neighbor = normalize(texture2D(normalTexture, uv).rgb * 2.0 - 1.0);
          float offPlane = abs(dot(n, viewPosition(uv) - p));
          edge = max(edge, smoothstep(threshold, threshold * 2.0, offPlane));
          edge = max(edge, 1.0 - smoothstep(0.55, 0.8, dot(n, neighbor)));
        }
        // Edges inside the model are near-black, as dark as Onshape's. The silhouette is light
        // grey instead: a dark line would vanish into the dark backdrop, where Onshape's lighter
        // #333 background keeps its dark silhouette visible.
        gl_FragColor = rim * 0.55 > edge * 0.9 ? vec4(vec3(0.62), rim * 0.55)
          : vec4(vec3(0.1), edge * 0.9);
      }
    `,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  const overlay = new THREE.Scene();
  overlay.add(quad);
  const overlayCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const drawingSize = new THREE.Vector2();
  const clearColor = new THREE.Color();
  const backgroundNormal = new THREE.Color(0.5, 0.5, 1);
  // The highlight rim: the highlighted meshes' depth alone, compared against the full scene's
  // depth from the normal pass, marks where a highlighted part is the visible surface. A light
  // blue line traces the boundary of that region, so a selected part stands apart from the
  // flat-colored pins on it and from parts of a similar tone around it.
  const mask = new THREE.WebGLRenderTarget(1, 1, {
    depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
  });
  const maskDepth = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, colorWrite: false });
  const rim = new THREE.ShaderMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      sceneDepth: { value: target.depthTexture },
      maskDepth: { value: mask.depthTexture },
      pixel: material.uniforms.pixel!,
      near: { value: 0.001 },
      far: { value: 1 },
      orthographic: { value: false },
      tolerance: material.uniforms.tolerance!,
    },
    vertexShader: material.vertexShader,
    fragmentShader: `
      varying vec2 sampleUv;
      uniform sampler2D sceneDepth, maskDepth;
      uniform vec2 pixel;
      uniform float near, far, tolerance;
      uniform bool orthographic;
      float viewDepth(float d) {
        return orthographic ? d * (near - far) - near : near * far / ((far - near) * d - far);
      }
      // Whether the highlighted part is the visible surface at uv.
      float shown(vec2 uv) {
        float m = texture2D(maskDepth, uv).r;
        if (m >= 1.0) return 0.0;
        float z = viewDepth(texture2D(sceneDepth, uv).r);
        return abs(viewDepth(m) - z) <= max(tolerance, abs(z) * 0.003) ? 1.0 : 0.0;
      }
      void main() {
        float center = shown(sampleUv);
        float edge = 0.0;
        for (int i = 0; i < 8; i++) {
          float angle = float(i) * 0.7853982;
          edge = max(edge, abs(center - shown(sampleUv + vec2(cos(angle), sin(angle)) * pixel * 1.5)));
        }
        gl_FragColor = vec4(0.74, 0.87, 1.0, edge * 0.95);
      }
    `,
  });
  const rimScene = new THREE.Scene();
  rimScene.add(new THREE.Mesh(quad.geometry, rim));
  return {
    /**
     * Draws edges over the frame `camera` just rendered. With `highlightLayer`, also rims the
     * meshes on that layer where they are visible.
     */
    render: (
      scene: THREE.Scene,
      camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
      sceneSize: number,
      highlightLayer?: number,
    ) => {
      renderer.getDrawingBufferSize(drawingSize);
      const size = cadOutlineSize(drawingSize.x, drawingSize.y);
      if (target.width !== size.width || target.height !== size.height)
        target.setSize(size.width, size.height);
      if (
        highlightLayer !== undefined &&
        (mask.width !== size.width || mask.height !== size.height)
      )
        mask.setSize(size.width, size.height);
      material.uniforms.pixel!.value.set(1 / size.width, 1 / size.height);
      material.uniforms.inverseProjection!.value.copy(camera.projectionMatrixInverse);
      rim.uniforms.near!.value = camera.near;
      rim.uniforms.far!.value = camera.far;
      rim.uniforms.orthographic!.value = camera instanceof THREE.OrthographicCamera;
      material.uniforms.tolerance!.value = Math.max(sceneSize * 0.001, 1e-9);
      const previousTarget = renderer.getRenderTarget();
      const previousOverride = scene.overrideMaterial;
      const previousBackground = scene.background;
      const autoClear = renderer.autoClear;
      const clearAlpha = renderer.getClearAlpha();
      renderer.getClearColor(clearColor);
      const seeThrough: THREE.Mesh[] = [];
      try {
        // See-through parts sit out of the normal pass (see supportsCadOutline).
        scene.traverseVisible((object) => {
          if (object instanceof THREE.Mesh && materialsOf(object).some(isSeeThrough))
            seeThrough.push(object);
        });
        for (const mesh of seeThrough) mesh.visible = false;
        scene.background = null;
        scene.overrideMaterial = normals;
        renderer.autoClear = true;
        // A background normal of +Z avoids theme-dependent false edges in empty space.
        renderer.setClearColor(backgroundNormal, 1);
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
        for (const mesh of seeThrough) mesh.visible = true;
        scene.overrideMaterial = previousOverride;
        scene.background = previousBackground;
        renderer.setRenderTarget(previousTarget);
        renderer.autoClear = false;
        renderer.render(overlay, overlayCamera);
        if (highlightLayer !== undefined) {
          const layers = camera.layers.mask;
          try {
            scene.background = null;
            scene.overrideMaterial = maskDepth;
            camera.layers.set(highlightLayer);
            renderer.autoClear = true;
            renderer.setRenderTarget(mask);
            renderer.render(scene, camera);
          } finally {
            camera.layers.mask = layers;
            scene.overrideMaterial = previousOverride;
            scene.background = previousBackground;
            renderer.setRenderTarget(previousTarget);
            renderer.autoClear = false;
          }
          renderer.render(rimScene, overlayCamera);
        }
      } finally {
        for (const mesh of seeThrough) mesh.visible = true;
        scene.overrideMaterial = previousOverride;
        scene.background = previousBackground;
        renderer.setRenderTarget(previousTarget);
        renderer.autoClear = autoClear;
        renderer.setClearColor(clearColor, clearAlpha);
      }
    },
    dispose: () => {
      target.dispose();
      mask.dispose();
      maskDepth.dispose();
      rim.dispose();
      normals.dispose();
      quad.geometry.dispose();
      material.dispose();
    },
  };
};
