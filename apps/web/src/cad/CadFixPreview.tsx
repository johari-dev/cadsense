import type { EnvironmentId } from "@cadsense/contracts";
import { useEffect, useRef, useState, type RefObject } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { useAssetUrlState } from "../assets/assetUrls";
import { CadFixPreviewBanner, type CadFixPreviewState } from "./CadCommentFix";
import { disposeCadObjects } from "./CadSceneModel";
import type { CadSceneRenderer } from "./CadSceneRenderer";

/** A fix option's model (meters, Z up, the fix's faces in their own material) as one object. */
async function loadFixModel(url: string): Promise<THREE.Object3D | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const gltf = await new GLTFLoader().parseAsync(await response.arrayBuffer(), "");
    // The preview mesher's faces aren't consistently wound, as in the file panel's view.
    gltf.scene.traverse((child) => {
      if (child instanceof THREE.Mesh)
        for (const material of [child.material].flat()) material.side = THREE.DoubleSide;
    });
    return gltf.scene;
  } catch {
    return null;
  }
}

/** How far from the change its label sits, in CSS pixels, so it never covers what it names. */
const LABEL_LIFT = 44;
/** The least gap between the label and the viewport's edge. */
const LABEL_MARGIN = 4;

/** A box in the viewport, in CSS pixels. */
export interface ViewportRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/**
 * Where the change's label goes in the viewport (CSS pixels, its top left corner), for a change at
 * `at`: centered above it, or below it when there's no room above or `avoid` (the open comments
 * card) covers that spot, and pushed sideways to stay inside. `leaderX` is where its leader meets
 * it, from the label's left edge. Null when the change itself is outside the viewport, or the card
 * covers both spots: a label held elsewhere would point at nothing.
 */
export function placeFixLabel(
  at: { readonly x: number; readonly y: number },
  label: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  avoid: ViewportRect | null = null,
): { left: number; top: number; below: boolean; leaderX: number } | null {
  if (at.x < 0 || at.y < 0 || at.x > viewport.width || at.y > viewport.height) return null;
  const left = Math.max(
    LABEL_MARGIN,
    Math.min(at.x - label.width / 2, viewport.width - label.width - LABEL_MARGIN),
  );
  const above = at.y - LABEL_LIFT - label.height;
  const spots =
    above >= LABEL_MARGIN
      ? [
          { below: false, top: above },
          { below: true, top: at.y + LABEL_LIFT },
        ]
      : [{ below: true, top: at.y + LABEL_LIFT }];
  const clear = spots.find(
    ({ top }) =>
      avoid === null ||
      left + label.width <= avoid.left ||
      left >= avoid.right ||
      top + label.height <= avoid.top ||
      top >= avoid.bottom,
  );
  if (!clear) return null;
  return { left, ...clear, leaderX: Math.max(0, Math.min(at.x - left, label.width)) };
}

/**
 * Previews one fix option on the CAD panel's model while mounted: loads its model, has the renderer
 * draw it in place of the parts, and shows the model as it is again when it unmounts or the option
 * changes. Mounted by the comments card only for an option that lines up with the model on screen
 * (see `fixLinesUpWith`).
 *
 * It owns what the viewport says about the preview: the banner (which fix, and the `showing`
 * switch between the fix and the model as it is) follows what the renderer was actually given, and
 * `label` (the number the fix sets) follows the change around the viewport while the fix is drawn.
 * The banner sits at the viewport's bottom left, above the toolbar: the open comments card covers
 * the top of a narrow viewport from the right edge, and never reaches down there. The parts list
 * makes room for it.
 */
export function CadFixPreview(props: {
  readonly renderer: RefObject<CadSceneRenderer | null>;
  readonly environmentId: EnvironmentId;
  /** The option's GLB attachment. */
  readonly model: string;
  /** The option's title, for the banner. */
  readonly title: string;
  readonly showing: "fix" | "current";
  readonly onShow: (showing: "fix" | "current") => void;
  readonly label: string | null;
  /** Ends the preview, from the banner. */
  readonly onHide: () => void;
  /** Whether the view hides or fades parts; the fix's model shows them all, and the banner says so. */
  readonly everyPart: boolean;
}) {
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "attachment",
    attachmentId: props.model,
    fileName: "fix.glb",
    mimeType: "model/gltf-binary",
  });
  const url = asset._tag === "Success" ? asset.url : null;
  const { renderer } = props;
  const [state, setState] = useState<CadFixPreviewState>("loading");
  // The switch as it stands when the model finishes loading.
  const showing = useRef(props.showing);
  showing.current = props.showing;
  const label = useRef<HTMLDivElement>(null);
  const leader = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    try {
      renderer.current?.setFixPreviewShown(props.showing === "fix");
    } catch {
      // The renderer was lost; the panel replaces it and shows the model as it is.
    }
  }, [props.showing, renderer]);
  useEffect(() => {
    // The label keeps to the change as the camera moves: placed in the frame that drew it.
    const element = label.current;
    const viewport = element?.offsetParent;
    if (!element || !viewport) return;
    // Sizes are read here and when the viewport resizes, never in a frame: a frame that writes
    // styles and then reads a size makes the browser lay the page out again.
    const size = { width: element.offsetWidth, height: element.offsetHeight };
    const room = { width: viewport.clientWidth, height: viewport.clientHeight };
    // The open comments card, which the label keeps clear of; read when it or the viewport resizes.
    const card = viewport.querySelector("[data-comments-surface][data-open=true]");
    let avoid: ViewportRect | null = null;
    const measureCard = () => {
      if (!card) return;
      const box = card.getBoundingClientRect();
      const origin = viewport.getBoundingClientRect();
      avoid = {
        left: box.left - origin.left,
        top: box.top - origin.top,
        right: box.right - origin.left,
        bottom: box.bottom - origin.top,
      };
    };
    measureCard();
    // Where the change was when the label was last placed; null while the label is hidden.
    let last: { x: number; y: number } | null = null;
    let hidden = true;
    const place = () => {
      const at = renderer.current?.fixPreviewAnchor();
      // A frame that didn't move the change leaves the label alone.
      if (at?.visible && last && at.x === last.x && at.y === last.y) return;
      const placed = at?.visible ? placeFixLabel(at, size, room, avoid) : null;
      last = placed && at ? { x: at.x, y: at.y } : null;
      if (hidden !== !placed) {
        hidden = !placed;
        element.style.visibility = placed ? "visible" : "hidden";
      }
      if (!placed) return;
      // Clear of the change, joined to it by the leader.
      element.style.transform = `translate(${placed.left}px, ${placed.top}px)`;
      if (!leader.current) return;
      leader.current.style.left = `${placed.leaderX}px`;
      leader.current.style.top = placed.below ? "auto" : "100%";
      leader.current.style.bottom = placed.below ? "100%" : "auto";
    };
    const resized = new ResizeObserver(() => {
      room.width = viewport.clientWidth;
      room.height = viewport.clientHeight;
      measureCard();
      last = null;
      place();
    });
    resized.observe(viewport);
    if (card) resized.observe(card);
    place();
    const unsubscribe = renderer.current?.subscribeFrames(place);
    return () => {
      resized.disconnect();
      unsubscribe?.();
    };
  }, [renderer, url, props.label, state]);
  useEffect(() => {
    if (!url) return;
    let current = true;
    setState("loading");
    void loadFixModel(url).then((object) => {
      if (!current) {
        if (object) disposeCadObjects([object]);
        return;
      }
      const target = renderer.current;
      if (!object || !target) {
        if (object) disposeCadObjects([object]);
        setState("failed");
        return;
      }
      try {
        target.showFixPreview(object);
        target.setFixPreviewShown(showing.current === "fix");
        setState("shown");
      } catch {
        // The renderer was lost; the panel replaces it and shows the model as it is.
        disposeCadObjects([object]);
        setState("failed");
      }
    });
    return () => {
      current = false;
      try {
        renderer.current?.showFixPreview(null);
      } catch {
        // A lost renderer has nothing left to clear.
      }
    };
  }, [url, renderer]);
  return (
    <>
      {/* Bottom left, above the toolbar: below the comments card however narrow the viewport.
          It's inside the comments layer, so the toolbar and its Section popover draw over it.
          An open parts list reaches down to here; it ends above the banner while this is
          mounted (see `data-cad-fix-banner` in CadViewChanges). */}
      <div
        data-cad-fix-banner
        className="pointer-events-auto absolute bottom-[70px] left-3 z-30 max-w-[min(340px,calc(100%-24px))]"
      >
        <CadFixPreviewBanner
          title={props.title}
          // A model that can't be fetched has failed, the same as one that can't be read.
          state={asset._tag === "Failure" ? "failed" : state}
          showing={props.showing}
          onShow={props.onShow}
          onHide={props.onHide}
          everyPart={props.everyPart}
        />
      </div>
      {props.label !== null && state === "shown" ? (
        // The banner names the fix; the label only points at the change on screen.
        <div
          ref={label}
          aria-hidden
          style={{ visibility: "hidden" }}
          className="pointer-events-none absolute top-0 left-0 rounded-[6px] border border-amber-200/60 bg-popover px-1.5 py-0.5 text-[12px] leading-4 font-semibold whitespace-nowrap text-foreground tabular-nums shadow-lg"
        >
          {props.label}
          <span
            ref={leader}
            aria-hidden
            style={{ height: LABEL_LIFT - 6 }}
            className="absolute top-full left-1/2 w-px bg-amber-200/70"
          />
        </div>
      ) : null}
    </>
  );
}
