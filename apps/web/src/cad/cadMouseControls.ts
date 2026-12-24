import type { CadMouseControls } from "@cadsense/contracts";
import { MOUSE, type Camera } from "three";
import type { OrbitControls } from "three/addons/controls/OrbitControls.js";

/**
 * Makes `controls` follow the mouse controls chosen in settings; returns `set`, to change them
 * live, and `dispose`. `default` is what OrbitControls does by itself. `solidworks` changes only
 * the middle button and the wheel, as SolidWorks has them out of the box: middle-drag orbits,
 * Ctrl+middle pans, Shift+middle zooms, and rolling the wheel toward you zooms in. Left-drag
 * still orbits and right-drag still pans, for a trackpad or a mouse without a middle button.
 */
export function attachCadMouseControls(controls: OrbitControls<Camera>, canvas: HTMLElement) {
  let mode: CadMouseControls = "default";
  // A drag or a touch pinch is in progress. It owns the zoom speed, and OrbitControls ignores the
  // wheel until it ends.
  let dragging = false;
  const onStart = () => {
    dragging = true;
  };
  const onEnd = () => {
    dragging = false;
  };
  // The two canvas listeners capture, so they set up each gesture before OrbitControls reads it.
  const onPointerDown = (event: PointerEvent) => {
    controls.zoomSpeed = 1;
    // OrbitControls already turns an orbit into a pan while Ctrl is held.
    controls.mouseButtons.MIDDLE =
      mode === "solidworks" && (event.ctrlKey || !event.shiftKey) ? MOUSE.ROTATE : MOUSE.DOLLY;
  };
  const onWheel = (event: WheelEvent) => {
    if (dragging) return;
    // A negative speed reverses the zoom. Browsers report a trackpad pinch as a Ctrl+wheel, and
    // spreading two fingers should always zoom in.
    controls.zoomSpeed = mode === "solidworks" && !event.ctrlKey ? -1 : 1;
  };
  controls.addEventListener("start", onStart);
  controls.addEventListener("end", onEnd);
  canvas.addEventListener("pointerdown", onPointerDown, { capture: true });
  canvas.addEventListener("wheel", onWheel, { capture: true, passive: true });
  return {
    set: (next: CadMouseControls) => {
      mode = next;
    },
    dispose: () => {
      controls.removeEventListener("start", onStart);
      controls.removeEventListener("end", onEnd);
      canvas.removeEventListener("pointerdown", onPointerDown, { capture: true });
      canvas.removeEventListener("wheel", onWheel, { capture: true });
    },
  };
}
