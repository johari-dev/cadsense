/**
 * PROTOTYPE. The pop-out tab's 3D view of a review: the desktop app's own renderer
 * (`packages/cad-viewer/src/CadSceneRenderer.ts`) on a canvas, fed from the host instead of the desktop
 * server. It shows the review's model to orbit, pan and zoom, pins each comment's locations on
 * it, and on a comment's selection replays the view the agent captured when it placed it, as the
 * desktop's comments card does.
 *
 * The host sends the scene's manifest, comments and captured views as one document, then each
 * model file on request, so a scene loads as the renderer asks for its parts.
 */
import {
  CadCommentTarget,
  CadSnapshotManifest,
  CadViewState,
  type CadCommentTarget as CommentTarget,
} from "@cadsense/contracts";
import * as Schema from "effect/Schema";

import { COMMENT_FOCUS_FAILURES } from "@cadsense/cad-viewer/cadCommentFocus";
import {
  type CadSceneRenderer,
  createCadSceneRenderer,
} from "@cadsense/cad-viewer/CadSceneRenderer";
import { overviewThumbnail } from "@cadsense/cad-viewer/modelThumbnailImage";
import { h } from "./dom.ts";
import { icon } from "./icons.ts";
import { SceneDocument } from "./protocol.ts";
import type { Session } from "./review-ui.ts";

const decodeDocument = Schema.decodeUnknownSync(Schema.fromJsonString(SceneDocument));
const decodeManifest = Schema.decodeUnknownSync(CadSnapshotManifest);
const decodeTargets = Schema.decodeUnknownOption(Schema.Array(CadCommentTarget));
const decodeView = Schema.decodeUnknownOption(CadViewState);

/** Room the overlays take along the viewport's edges, as the desktop viewer's frame insets. */
const FRAME_INSETS = { top: 52, bottom: 64, right: 0 };

interface Scene {
  readonly reviewId: string;
  readonly manifest: CadSnapshotManifest;
  readonly comments: ReadonlyArray<{
    readonly number: number;
    readonly targets: ReadonlyArray<CommentTarget>;
  }>;
  readonly captureViews: Readonly<Record<string, CadViewState>>;
}

/** The pin text for one location: "3", or "3a", "3b" when a comment has several. */
const pinLabel = (number: number, index: number, count: number) =>
  count > 1 ? `${number}${String.fromCharCode(97 + index)}` : String(number);

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Builds the 3D view. `show` loads a review's scene, or reloads its comments when `version`
 * changes. `focus` frames one comment, or one of its locations. `onPin` runs when a pin is
 * clicked, with the comment and the location it marks. `onThumbnail` gets a picture of each model
 * the view loads, framed on the whole model as the desktop's project thumbnails are. `onLeave`
 * runs when a click on empty space leaves the focused comment, as on the desktop.
 */
export function mountSceneView(
  session: Session,
  onPin: (number: number, location: number) => void,
  onThumbnail: (reviewId: string, image: string) => void,
  onLeave: () => void,
) {
  const canvas = h("canvas");
  canvas.setAttribute("aria-label", "3D view of the model");
  const pins = h("div", "scene-pins");
  const parts = h("span", "pill scene-parts");
  const status = h("span", "pill scene-status");
  const fit = h("button", "", icon("fit", "icon small"), "Fit");
  fit.type = "button";
  const element = h("div", "scene", canvas, pins, parts, status, h("div", "scene-toolbar", fit));
  element.dataset.scene = "idle";

  let renderer: CadSceneRenderer | null = null;
  /** Each comment's pin color, and whether its pins are hidden. Set by `stylePins`. */
  let pinLook: (number: number) => {
    readonly className: string;
    readonly hidden: boolean;
  } = () => ({
    className: "",
    hidden: false,
  });
  const lookPin = (pin: HTMLElement) => {
    const look = pinLook(Number(pin.dataset.comment));
    pin.className = `scene-pin ${look.className}`;
    pin.hidden = look.hidden;
  };
  let scene: Scene | null = null;
  /** Clears a focus notice after a while. */
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** A comment to frame once the scene has loaded, asked for before it had. */
  let pendingFocus: { readonly number: number; readonly location?: number } | null = null;
  /** The review and comment version last asked for, so a repeated `show` does nothing. */
  let wanted = "";
  /** Model files by hash. A scene that comes back shares most of them. */
  const assets = new Map<string, Promise<ArrayBuffer>>();

  const setStatus = (text: string | null, kind: "idle" | "loading" | "ready" | "error") => {
    status.textContent = text ?? "";
    status.hidden = text === null;
    element.dataset.scene = kind;
  };
  setStatus(null, "idle");
  parts.hidden = true;

  /** Created on first use: a WebGL context is only worth having once there is a scene. */
  const ensureRenderer = () => {
    if (renderer) return renderer;
    renderer = createCadSceneRenderer({
      canvas,
      cacheScenes: true,
      onUnavailable: () => setStatus("The 3D view stopped. Reload this tab.", "error"),
      onContextLost: () => setStatus("The graphics context was lost. Reload this tab.", "error"),
    });
    renderer.setFrameInsets(FRAME_INSETS, { reducedMotion: true });
    renderer.subscribeFrames(() => queueMicrotask(placePins));
    const resize = () => {
      const box = element.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return;
      renderer?.resize(box.width, box.height, Math.min(devicePixelRatio, 2));
    };
    new ResizeObserver(resize).observe(element);
    resize();
    return renderer;
  };

  /** Moves every pin to its location on screen, and hides the ones out of view. */
  function placePins() {
    if (!renderer || !scene) return;
    for (const pin of pins.children) {
      if (!(pin instanceof HTMLElement)) continue;
      const comment = scene.comments.find((each) => each.number === Number(pin.dataset.comment));
      const target = comment?.targets[Number(pin.dataset.target)];
      const point = target ? renderer.commentProjection(target) : null;
      pin.style.visibility = point?.visible ? "visible" : "hidden";
      if (point) pin.style.transform = `translate(${point.x}px, ${point.y}px)`;
    }
  }

  function drawPins() {
    pins.replaceChildren(
      ...(scene?.comments ?? []).flatMap((comment) =>
        comment.targets.map((_, index) => {
          const pin = h(
            "button",
            "scene-pin",
            pinLabel(comment.number, index, comment.targets.length),
          );
          pin.type = "button";
          pin.dataset.comment = String(comment.number);
          pin.dataset.target = String(index);
          pin.addEventListener("click", () => onPin(comment.number, index));
          lookPin(pin);
          return pin;
        }),
      ),
    );
    placePins();
  }

  const readAsset = (sha256: string): Promise<ArrayBuffer> => {
    const kept = assets.get(sha256);
    if (kept) return kept;
    // The bytes arrive in a buffer of their own, so it can go to the renderer as it is.
    const asset = session.scene({ type: "scene_asset", sha256 }).then((bytes) => {
      loadedAssets += 1;
      if (element.dataset.scene === "loading")
        setStatus(`Loading the model, ${loadedAssets} of ${totalAssets} parts`, "loading");
      return bytes.buffer;
    });
    // A failed read is not kept, so the next load asks again.
    asset.catch(() => assets.delete(sha256));
    assets.set(sha256, asset);
    return asset;
  };
  let loadedAssets = 0;
  let totalAssets = 0;

  async function load(reviewId: string, version: string) {
    const bytes = await session.scene({ type: "scene_open", reviewId });
    if (wanted !== version) return;
    const document = decodeDocument(new TextDecoder().decode(bytes));
    const manifest = decodeManifest(document.manifest);
    const next: Scene = {
      reviewId,
      manifest,
      comments: document.comments.flatMap((comment) => {
        const targets = decodeTargets(comment.targets);
        return targets._tag === "Some" ? [{ number: comment.number, targets: targets.value }] : [];
      }),
      captureViews: Object.fromEntries(
        Object.entries(document.captureViews).flatMap(([captureId, view]) => {
          const decoded = decodeView(view);
          return decoded._tag === "Some" ? [[captureId, decoded.value]] : [];
        }),
      ),
    };
    const current = ensureRenderer();
    if (current.displayedManifest()?.snapshotId !== manifest.snapshotId) {
      loadedAssets = 0;
      totalAssets = new Set(manifest.assets.map((asset) => asset.sha256)).size;
      // The previous model stays on screen until this one is ready, but its count would mislead.
      parts.hidden = true;
      setStatus(`Loading the model, 0 of ${totalAssets} parts`, "loading");
      await current.load(manifest, readAsset);
      if (wanted !== version) return;
      current.setInteractive(true);
      current.apply({
        rootId: manifest.rootId,
        snapshotId: manifest.snapshotId,
        revision: 0,
        camera: { kind: "preset", preset: "isometric", fit: [] },
        visibility: {},
        isolatedOccurrenceIds: [],
        explosion: 0,
      });
      // After two frames, as the desktop does, so the first layout has settled. A failed capture
      // only leaves the model's old thumbnail, or its icon.
      requestAnimationFrame(() =>
        requestAnimationFrame(
          () =>
            void current
              .captureOverview()
              .then(overviewThumbnail)
              .then((image) => image && onThumbnail(reviewId, image))
              .catch(() => undefined),
        ),
      );
    }
    scene = next;
    const count = manifest.nodes.filter((node) => node.kind === "part").length;
    parts.textContent = `${count.toLocaleString()} part${count === 1 ? "" : "s"}`;
    parts.prepend(icon("parts", "icon small"));
    parts.hidden = false;
    setStatus(null, "ready");
    drawPins();
    if (pendingFocus) {
      const { number, location } = pendingFocus;
      pendingFocus = null;
      focus(number, location);
    }
  }

  /**
   * Frames one comment, as the desktop's comments card does. A comment with several locations
   * frames them all, unless `location` picks one. A single point location replays the view the
   * agent captured it in. Says why when a location cannot be shown. Records the framed comment
   * in `data-focused`. Asked before the scene has loaded, it waits for it.
   */
  function focus(number: number, location?: number) {
    const comment = scene?.comments.find((each) => each.number === number);
    if (!renderer || !comment) {
      pendingFocus = location === undefined ? { number } : { number, location };
      return;
    }
    if (comment.targets.length === 0) return;
    const box = element.getBoundingClientRect();
    const area = {
      width: box.width,
      height: box.height,
      centerX: box.width / 2,
      centerY: box.height / 2,
    };
    const one =
      location === undefined
        ? comment.targets.length === 1
          ? comment.targets[0]
          : undefined
        : comment.targets[location];
    const notice = one
      ? renderer.focusComment(
          one,
          area,
          reducedMotion(),
          one.kind === "point" ? scene?.captureViews[one.captureId] : undefined,
        )
      : renderer.focusCommentTargets(comment.targets, area, reducedMotion());
    const failed = COMMENT_FOCUS_FAILURES.has(notice);
    if (failed) delete element.dataset.focused;
    else element.dataset.focused = String(number);
    // An empty notice means the location is framed with nothing more to say.
    setStatus(notice || null, failed ? "error" : "ready");
    // A newer notice gets its own time on screen, even when it says the same thing.
    clearTimeout(noticeTimer);
    if (notice && !failed)
      noticeTimer = setTimeout(() => {
        if (status.textContent === notice) setStatus(null, "ready");
      }, 2500);
  }

  // A click, not a drag, on empty space leaves the focused comment and eases the camera back to
  // where it was before, as the desktop's 3D view does.
  let press: { readonly id: number; readonly x: number; readonly y: number } | null = null;
  canvas.addEventListener("pointerdown", (event) => {
    press =
      event.isPrimary && event.button === 0
        ? { id: event.pointerId, x: event.clientX, y: event.clientY }
        : null;
  });
  canvas.addEventListener("pointerup", (event) => {
    const start = press;
    press = null;
    if (!renderer || !start || start.id !== event.pointerId) return;
    if (element.dataset.focused === undefined) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
    const box = canvas.getBoundingClientRect();
    if (!renderer.isEmptyAt(event.clientX - box.left, event.clientY - box.top)) return;
    renderer.endCommentReview({ reducedMotion: reducedMotion() });
    delete element.dataset.focused;
    setStatus(null, "ready");
    onLeave();
  });

  fit.addEventListener("click", () => {
    if (!renderer || !scene) return;
    renderer.endCommentReview();
    renderer.fit({ reducedMotion: reducedMotion() });
    delete element.dataset.focused;
    setStatus(null, "ready");
  });

  return {
    element,
    /** Colors each comment's pins by severity, and hides the ones `look` says to. */
    stylePins(look: typeof pinLook) {
      pinLook = look;
      for (const pin of pins.children) if (pin instanceof HTMLElement) lookPin(pin);
    },
    /** Shows a review's scene. A new `version`, such as a new comment count, reloads its comments. */
    show(reviewId: string, version: string) {
      const key = `${reviewId}\n${version}`;
      if (key === wanted) return;
      wanted = key;
      load(reviewId, key).catch((cause: unknown) => {
        if (wanted !== key) return;
        setStatus(
          `The 3D view could not open: ${cause instanceof Error ? cause.message : String(cause)}`,
          "error",
        );
      });
    },
    focus,
  };
}
