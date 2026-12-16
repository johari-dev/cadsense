/**
 * PROTOTYPE. Runs in `sandbox.html`, a sandboxed extension page the viewer loads in a hidden
 * iframe. occt's Emscripten glue builds functions from strings, which Manifest V3 forbids on
 * normal extension pages and allows only in the sandbox. A sandboxed page has no extension APIs
 * and an opaque origin, so the viewer sends it the STEP bytes and the WASM binary, and it posts
 * the meshes back.
 */
import occtimportjs from "occt-import-js";

export interface TessellationRequest {
  readonly step: Uint8Array;
  readonly wasm: ArrayBuffer;
}
export interface TessellatedPart {
  readonly name: string;
  /** Linear RGB, 0..1. Null when the file gives the part no color. */
  readonly color: readonly [number, number, number] | null;
  /** World coordinates in millimeters. */
  readonly position: Float32Array;
  readonly normal: Float32Array | null;
  readonly index: Uint32Array;
}
export type TessellationResponse =
  | { readonly ok: true; readonly parts: ReadonlyArray<TessellatedPart> }
  | { readonly ok: false; readonly error: string };

const reply = (response: TessellationResponse, transfer: Transferable[] = []) =>
  // The viewer checks `event.source`. An extension page's origin cannot be named from here.
  window.parent.postMessage(response, "*", transfer);

window.addEventListener("message", async (event: MessageEvent<TessellationRequest>) => {
  if (event.source !== window.parent) return;
  try {
    const occt = await occtimportjs({ wasmBinary: event.data.wasm });
    const result = occt.ReadStepFile(event.data.step, { linearUnit: "millimeter" });
    if (!result.success) return reply({ ok: false, error: "occt could not read the file" });
    const parts = result.meshes.map((mesh) => ({
      name: mesh.name,
      color: mesh.color ?? null,
      position: Float32Array.from(mesh.attributes.position.array),
      normal: mesh.attributes.normal ? Float32Array.from(mesh.attributes.normal.array) : null,
      index: Uint32Array.from(mesh.index.array),
    }));
    reply(
      { ok: true, parts },
      parts.flatMap((part) => [
        part.position.buffer,
        part.index.buffer,
        ...(part.normal ? [part.normal.buffer] : []),
      ]),
    );
  } catch (cause) {
    reply({ ok: false, error: cause instanceof Error ? cause.message : String(cause) });
  }
});
// Tells the viewer the listener is attached.
window.parent.postMessage("ready", "*");
