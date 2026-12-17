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
/** How far a pick's badge sits from the face or edge it names: closer, it's small. */
const BADGE_LIFT = 22;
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
 * Where the change's label (or a pick's badge) goes in the viewport (CSS pixels, its top left
 * corner), for a change at `at`: `lift` pixels above it, centered, or below it when there's no room
 * above or `avoid` (the open comments card) covers that spot, and pushed sideways to stay inside.
 * `leaderX` is where its leader meets it, from the label's left edge. Null when the change itself
 * is outside the viewport, or the card covers both spots: a label held elsewhere would point at
 * nothing.
 */
export function placeFixLabel(
  at: { readonly x: number; readonly y: number },
  label: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  avoid: ViewportRect | null = null,
  lift = LABEL_LIFT,
): { left: number; top: number; below: boolean; leaderX: number } | null {
  if (at.x < 0 || at.y < 0 || at.x > viewport.width || at.y > viewport.height) return null;
  const left = Math.max(
    LABEL_MARGIN,
    Math.min(at.x - label.width / 2, viewport.width - label.width - LABEL_MARGIN),
  );
  const above = at.y - lift - label.height;
  const spots =
    above >= LABEL_MARGIN
      ? [
          { below: false, top: above },
          { below: true, top: at.y + lift },
        ]
      : [{ below: true, top: at.y + lift }];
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
 * switch between the fix and the model as it is) follows what the renderer was actually given,
 * `label` (the number the fix sets) follows the change around the viewport while the fix is drawn,
 * and while the model as it is is drawn, a lettered teal badge follows each face or edge the
 * student selects in Onshape (the same letter the card shows beside the step's input).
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
  // The fix's picks, by letter and dialog input, once the renderer has its model.
  const [picks, setPicks] = useState<readonly { readonly letter: string }[]>([]);
  const label = useRef<HTMLDivElement>(null);
  const leader = useRef<HTMLSpanElement>(null);
  // Each pick's badge and its leader, in the order of `picks`.
  const badges = useRef<{ element: HTMLDivElement | null; leader: HTMLSpanElement | null }[]>([]);
  useEffect(() => {
    try {
      renderer.current?.setFixPreviewShown(props.showing === "fix");
    } catch {
      // The renderer was lost; the panel replaces it and shows the model as it is.
    }
  }, [props.showing, renderer]);
  useEffect(() => {
    // The label keeps to the change, and each badge to its pick, as the camera moves: placed in
    // the frame that drew them. `pick` is the badge's index in the renderer's pick anchors.
    const marks = [
      { element: label.current, leader: leader.current, lift: LABEL_LIFT, pick: null },
      ...badges.current
        .slice(0, picks.length)
        .map((badge, pick) => ({ ...badge, lift: BADGE_LIFT, pick })),
    ].flatMap(({ element, ...mark }) =>
      element
        ? [
            {
              ...mark,
              element,
              // Sizes are read here and when the viewport resizes, never in a frame: a frame that
              // writes styles and then reads a size makes the browser lay the page out again.
              size: { width: element.offsetWidth, height: element.offsetHeight },
              // Where its point was when it was last placed; null while it's hidden.
              last: null as { x: number; y: number } | null,
              hidden: true,
            },
          ]
        : [],
    );
    const viewport = marks[0]?.element.offsetParent;
    if (!viewport) return;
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
    const place = () => {
      const target = renderer.current;
      // Empty unless the model as it is is drawn, so badges hide while the fix is.
      const anchors = picks.length ? (target?.fixPreviewPickAnchors() ?? []) : [];
      for (const mark of marks) {
        const at = mark.pick === null ? target?.fixPreviewAnchor() : anchors[mark.pick];
        // A frame that didn't move its point leaves the mark alone.
        if (at?.visible && mark.last && at.x === mark.last.x && at.y === mark.last.y) continue;
        const placed = at?.visible ? placeFixLabel(at, mark.size, room, avoid, mark.lift) : null;
        mark.last = placed && at ? { x: at.x, y: at.y } : null;
        if (mark.hidden !== !placed) {
          mark.hidden = !placed;
          mark.element.style.visibility = placed ? "visible" : "hidden";
        }
        if (!placed) continue;
        // Clear of its point, joined to it by the leader.
        mark.element.style.transform = `translate(${placed.left}px, ${placed.top}px)`;
        if (!mark.leader) continue;
        mark.leader.style.left = `${placed.leaderX}px`;
        mark.leader.style.top = placed.below ? "auto" : "100%";
        mark.leader.style.bottom = placed.below ? "100%" : "auto";
      }
    };
    const resized = new ResizeObserver(() => {
      room.width = viewport.clientWidth;
      room.height = viewport.clientHeight;
      measureCard();
      for (const mark of marks) mark.last = null;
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
  }, [renderer, url, props.label, state, picks]);
  useEffect(() => {
    if (!url) return;
    let current = true;
    setState("loading");
    setPicks([]);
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
        setPicks(target.showFixPreview(object));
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
          picks={picks.length > 0}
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
      {state === "shown"
        ? picks.map(({ letter }, index) => (
            // The card shows the same letter beside the step's input; this one points at what
            // goes in it. Hidden while the fix is drawn: picks are made on the model as it is.
            <div
              key={letter}
              ref={(element) => {
                (badges.current[index] ??= { element: null, leader: null }).element = element;
              }}
              aria-hidden
              data-cad-fix-pick={letter}
              style={{ visibility: "hidden" }}
              className="pointer-events-none absolute top-0 left-0 flex size-4 items-center justify-center rounded-[4px] bg-[#5eead4] text-[11px] leading-none font-bold text-[#0b0b0b] shadow-lg"
            >
              {letter}
              <span
                ref={(element) => {
                  (badges.current[index] ??= { element: null, leader: null }).leader = element;
                }}
                style={{ height: BADGE_LIFT - 4 }}
                className="absolute top-full left-1/2 w-px bg-[#5eead4]/80"
              />
            </div>
          ))
        : null}
    </>
  );
}
