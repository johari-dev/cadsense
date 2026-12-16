/**
 * PROTOTYPE. The extension's viewer page. It tessellates a STEP file inside the extension with occt
 * (WASM, in the sandboxed iframe `sandbox.html`), shows it with three.js, and connects to the
 * native messaging host through `session.ts`. The host runs Claude Code, and Claude's viewer tool
 * calls arrive here. This page runs them against the scene and returns the result, including the
 * PNG for `viewer_capture`.
 *
 * The scene renders on demand (after a tool call, an orbit, or a resize), never in a loop.
 */
import * as Schema from "effect/Schema";
import occtWasmUrl from "occt-import-js/dist/occt-import-js.wasm?url";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import sampleStepUrl from "../../server/src/localCad/testFixtures/dm1-id-214.stp?url";
import type { TessellationRequest, TessellationResponse } from "./occt-sandbox.ts";
import {
  type ToolResult,
  type ViewerToolName,
  type VIEW_PRESETS,
  viewerTools,
} from "./protocol.ts";
import { connectHost, element } from "./session.ts";

const stage = element("stage");

// --- Scene --------------------------------------------------------------------------------------

interface Part {
  readonly id: string;
  readonly name: string;
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  readonly color: THREE.Color;
  readonly box: THREE.Box3;
}
type ViewPreset = (typeof VIEW_PRESETS)[number];

/** Camera directions from the model, in CAD axes: Z up, front looks along +Y. */
const VIEW_DIRECTIONS: Record<ViewPreset, readonly [number, number, number]> = {
  iso: [1, -1, 0.8],
  front: [0, -1, 0],
  back: [0, 1, 0],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  // Not exactly along Z, so the camera's up vector stays valid.
  top: [0, -0.001, 1],
  bottom: [0, -0.001, -1],
};
const HIGHLIGHT_COLOR = new THREE.Color("#ff7a00");

const renderer = new THREE.WebGLRenderer({ antialias: true });
const scene = new THREE.Scene();
scene.background = new THREE.Color("#000");
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10_000);
camera.up.set(0, 0, 1);
scene.add(new THREE.AmbientLight("#fff", 1.2));
const headlight = new THREE.DirectionalLight("#fff", 2.2);
camera.add(headlight);
scene.add(camera);
stage.append(renderer.domElement);
const controls = new OrbitControls(camera, renderer.domElement);

let parts: ReadonlyArray<Part> = [];
/** Everything the agent can change. Shown in full in the page after every change. */
const view = {
  view: "iso" as ViewPreset,
  focus: [] as ReadonlyArray<string>,
  highlight: [] as ReadonlyArray<string>,
  hide: [] as ReadonlyArray<string>,
  comments: [] as Array<{ partId: string; text: string }>,
};
const markers: HTMLElement[] = [];

const partById = (id: string) => {
  const part = parts.find((candidate) => candidate.id === id);
  if (!part) throw new Error(`No part has the id "${id}". Call viewer_parts for the ids.`);
  return part;
};

/** Draws one frame and moves each comment marker onto its part. */
function render() {
  renderer.render(scene, camera);
  view.comments.forEach((comment, index) => {
    const marker = markers[index];
    const part = partById(comment.partId);
    if (!marker) return;
    const point = part.box.getCenter(new THREE.Vector3()).project(camera);
    marker.hidden = !part.mesh.visible || point.z > 1;
    marker.style.left = `${((point.x + 1) / 2) * stage.clientWidth}px`;
    marker.style.top = `${((1 - point.y) / 2) * stage.clientHeight}px`;
  });
}

/** Applies `view` to the scene: visibility, highlight colors, and the camera. */
function applyView() {
  const highlighted = new Set(view.highlight);
  const hidden = new Set(view.hide);
  for (const { id, mesh, color } of parts) {
    const faded = highlighted.size > 0 && !highlighted.has(id);
    mesh.visible = !hidden.has(id);
    mesh.material.color.copy(highlighted.has(id) ? HIGHLIGHT_COLOR : color);
    mesh.material.transparent = faded;
    mesh.material.opacity = faded ? 0.18 : 1;
    mesh.material.depthWrite = !faded;
    // three.js only picks up a change to `transparent` when the material is rebuilt.
    mesh.material.needsUpdate = true;
  }
  const framed = view.focus.length > 0 ? view.focus.map(partById) : parts;
  const box = new THREE.Box3();
  for (const part of framed) box.union(part.box);
  if (!box.isEmpty()) {
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const radius = Math.max(sphere.radius, 1e-3);
    const distance = (radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2))) * 1.15;
    const direction = new THREE.Vector3(...VIEW_DIRECTIONS[view.view]).normalize();
    camera.position.copy(sphere.center).addScaledVector(direction, distance);
    camera.near = distance / 100;
    camera.far = distance * 100;
    camera.updateProjectionMatrix();
    controls.target.copy(sphere.center);
    controls.update();
  }
  render();
  element("state").textContent = JSON.stringify(view, null, 2);
}

function resize() {
  renderer.setSize(stage.clientWidth, stage.clientHeight, false);
  camera.aspect = stage.clientWidth / Math.max(stage.clientHeight, 1);
  camera.updateProjectionMatrix();
  render();
}
controls.addEventListener("change", render);
new ResizeObserver(resize).observe(stage);

/** Resolves with the sandboxed occt iframe once its message listener is attached. */
const sandbox = new Promise<Window>((resolve) => {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.src = "sandbox.html";
  window.addEventListener("message", function onReady(event) {
    if (event.source !== frame.contentWindow || event.data !== "ready") return;
    window.removeEventListener("message", onReady);
    resolve(event.source as Window);
  });
  document.body.append(frame);
});

/** Sends a STEP file to the sandbox and waits for its meshes. One request runs at a time. */
async function tessellate(step: Uint8Array) {
  const target = await sandbox;
  const wasm = await (await fetch(occtWasmUrl)).arrayBuffer();
  const response = await new Promise<TessellationResponse>((resolve) => {
    window.addEventListener("message", function onResponse(event) {
      if (event.source !== target) return;
      window.removeEventListener("message", onResponse);
      resolve(event.data as TessellationResponse);
    });
    target.postMessage({ step, wasm } satisfies TessellationRequest, "*", [wasm]);
  });
  if (!response.ok) throw new Error(response.error);
  return response.parts;
}

/** Tessellates a STEP file and replaces the scene's parts with its meshes. */
async function loadStep(bytes: Uint8Array, label: string) {
  document.body.dataset.subject = "loading";
  const tessellated = await tessellate(bytes);
  for (const part of parts) scene.remove(part.mesh);
  for (const marker of markers.splice(0)) marker.remove();
  parts = tessellated.map((source, index) => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(source.position, 3));
    geometry.setIndex(new THREE.BufferAttribute(source.index, 1));
    if (source.normal) geometry.setAttribute("normal", new THREE.BufferAttribute(source.normal, 3));
    else geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    const color = new THREE.Color(...(source.color ?? [0.6, 0.62, 0.66]));
    const mesh = new THREE.Mesh(
      geometry,
      new THREE.MeshStandardMaterial({ color, metalness: 0.1, roughness: 0.6 }),
    );
    scene.add(mesh);
    return {
      id: `p${index + 1}`,
      name: source.name || `Part ${index + 1}`,
      mesh,
      color,
      box: geometry.boundingBox ?? new THREE.Box3(),
    };
  });
  Object.assign(view, { view: "iso", focus: [], highlight: [], hide: [], comments: [] });
  element("comments").replaceChildren();
  applyView();
  document.body.dataset.subject = "ready";
  element("model-status").textContent = `${label}: ${parts.length} parts`;
}

// --- Viewer tools -------------------------------------------------------------------------------

const viewState = () => `Viewer state: ${JSON.stringify(view)}`;

/** Pairs a tool's input schema with its handler, so the handler gets the decoded input type. */
const tool =
  <Input>(input: Schema.Codec<Input>, run: (input: Input) => Omit<ToolResult, "isError">) =>
  (raw: unknown): ToolResult => ({ isError: false, ...run(Schema.decodeUnknownSync(input)(raw)) });

const round = (vector: THREE.Vector3) =>
  vector.toArray().map((value) => Math.round(value * 10) / 10);

const tools: Record<ViewerToolName, (raw: unknown) => ToolResult> = {
  viewer_parts: tool(viewerTools.viewer_parts.input, () => ({
    text: JSON.stringify(
      parts.map((part) => ({
        id: part.id,
        name: part.name,
        sizeMm: round(part.box.getSize(new THREE.Vector3())),
        centerMm: round(part.box.getCenter(new THREE.Vector3())),
        hidden: view.hide.includes(part.id),
      })),
    ),
  })),
  viewer_set_view: tool(viewerTools.viewer_set_view.input, (input) => {
    for (const id of [...(input.focus ?? []), ...(input.highlight ?? []), ...(input.hide ?? [])])
      partById(id);
    Object.assign(view, input);
    applyView();
    return { text: viewState() };
  }),
  viewer_capture: tool(viewerTools.viewer_capture.input, () => {
    // Read the pixels in the same task as the draw, before the browser clears the buffer.
    render();
    const image = renderer.domElement
      .toDataURL("image/png")
      .replace(/^data:image\/png;base64,/, "");
    return { text: viewState(), image };
  }),
  viewer_comment: tool(viewerTools.viewer_comment.input, ({ partId, text }) => {
    const part = partById(partId);
    view.comments.push({ partId, text });
    const marker = document.createElement("div");
    marker.className = "marker";
    marker.textContent = String(view.comments.length);
    stage.append(marker);
    markers.push(marker);
    const item = document.createElement("li");
    item.textContent = `${part.name} (${partId}): ${text}`;
    element("comments").append(item);
    applyView();
    return { text: `Pinned comment ${view.comments.length} on ${part.name}. ${viewState()}` };
  }),
};

function runTool(name: string, input: unknown): ToolResult {
  if (!Object.hasOwn(tools, name)) return { isError: true, text: `Unknown tool ${name}` };
  try {
    return tools[name as ViewerToolName](input);
  } catch (cause) {
    return { isError: true, text: cause instanceof Error ? cause.message : String(cause) };
  }
}

connectHost(runTool);
element<HTMLInputElement>("file").addEventListener("change", async (event) => {
  const file = (event.currentTarget as HTMLInputElement).files?.[0];
  if (file) await loadStep(new Uint8Array(await file.arrayBuffer()), file.name);
});

const sample = await fetch(sampleStepUrl);
await loadStep(new Uint8Array(await sample.arrayBuffer()), "dm1-id-214.stp (sample)");
