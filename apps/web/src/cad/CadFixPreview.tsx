import type { EnvironmentId } from "@cadsense/contracts";
import { useEffect, useRef, useState, type RefObject } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { useAssetUrl } from "../assets/assetUrls";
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

/** How far above the change its label sits, in CSS pixels, so it never covers what it names. */
const LABEL_LIFT = 44;

/**
 * Previews one fix option on the CAD panel's model while mounted: loads its model, has the renderer
 * draw it in place of the parts, and shows the model as it is again when it unmounts or the option
 * changes. Mounted by the comments card only for an option that lines up with the model on screen
 * (see `fixLinesUpWith`).
 *
 * It owns what the viewport says about the preview: the banner (which fix, and the `showing`
 * switch between the fix and the model as it is) follows what the renderer was actually given, and
 * `label` (the number the fix sets) follows the change around the viewport while the fix is drawn.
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
}) {
  const url = useAssetUrl(props.environmentId, {
    _tag: "attachment",
    attachmentId: props.model,
    fileName: "fix.glb",
    mimeType: "model/gltf-binary",
  });
  const { renderer } = props;
  const [state, setState] = useState<CadFixPreviewState>("loading");
  // The switch as it stands when the model finishes loading.
  const showing = useRef(props.showing);
  showing.current = props.showing;
  const label = useRef<HTMLDivElement>(null);
  useEffect(() => {
    try {
      renderer.current?.setFixPreviewShown(props.showing === "fix");
    } catch {
      // The renderer was lost; the panel replaces it and shows the model as it is.
    }
  }, [props.showing, renderer]);
  useEffect(() => {
    // The label keeps to the change as the camera moves: placed in the frame that drew it.
    const place = () => {
      const element = label.current;
      if (!element) return;
      const at = renderer.current?.fixPreviewAnchor();
      element.style.visibility = at?.visible ? "visible" : "hidden";
      // Above the change, clear of it, joined to it by the leader below.
      if (at)
        element.style.transform = `translate(${at.x}px, ${at.y - LABEL_LIFT}px) translate(-50%, -100%)`;
    };
    place();
    return renderer.current?.subscribeFrames(place);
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
      {/* Under the parts chip, clear of the comments card on the right. */}
      <div className="pointer-events-auto absolute top-[52px] left-3 max-w-[min(340px,calc(100%-24px))]">
        <CadFixPreviewBanner
          title={props.title}
          state={state}
          showing={props.showing}
          onShow={props.onShow}
        />
      </div>
      {props.label !== null && state === "shown" ? (
        <div
          ref={label}
          style={{ visibility: "hidden" }}
          className="pointer-events-none absolute top-0 left-0 rounded-[6px] border border-amber-200/60 bg-popover px-1.5 py-0.5 text-[12px] leading-4 font-semibold whitespace-nowrap text-foreground tabular-nums shadow-lg"
        >
          {props.label}
          <span
            aria-hidden
            style={{ height: LABEL_LIFT - 6 }}
            className="absolute top-full left-1/2 w-px bg-amber-200/70"
          />
        </div>
      ) : null}
    </>
  );
}
