import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { DesignBriefTitleButton } from "~/components/designBrief/DesignBriefEntry";
import {
  CadSnapshotManifest,
  isSolidWorksFile,
  projectSource,
  type CadComment,
  type CadViewState,
  type ProjectId,
  type ScopedThreadRef,
} from "@cadsense/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import * as Schema from "effect/Schema";
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { CadLoadingProgress, type CadLoadProgress } from "./CadLoadingProgress";
import { useEnvironmentHttpBaseUrl } from "../state/environments";
import { useThreadShells } from "../state/entities";
import { cadPanelEnvironment } from "../state/cadPanel";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";
import type { CadSceneRenderer } from "@cadsense/cad-viewer/CadSceneRenderer";
import { loadCadAssetDelivery } from "./CadAssetDelivery";
import { cadVisibleViewer } from "./CadVisibleViewer";
import { CadViewChanges } from "./CadViewChanges";
import { cadPanelLockStatus, findCadThreadRunBlocker } from "./CadProjectState";
import { CadLockStatusBar } from "./CadLockStatusBar";
import { observeCadAppearance } from "@cadsense/cad-viewer/CadAppearance";
import { CadCameraToolbar } from "./CadCameraToolbar";
import { saveModelThumbnail, useModelThumbnail } from "./modelThumbnails";
import { cadThumbnailEnvironment } from "../state/cadThumbnails";
import { createCadViewEdits } from "./CadViewEdits";
import { useCadDraftViewStore, usableCadDraftView } from "./cadDraftViewStore";
import { CadScenePicker } from "./CadScenePicker";
import { CadSyncButton } from "./CadSyncButton";
import { cadSyncPlan } from "./useCadSync";
import { CadFilePrompt } from "./CadFilePrompt";
import { scopedThreadKey } from "@cadsense/client-runtime/environment";
import { useCadActivityIndicator } from "./useCadActivityIndicator";
import { onshapeProjectUrl } from "../lib/onshapeProjects";
import { toastManager } from "../components/ui/toast";
import { resolvePathLinkTarget } from "../path-links";
import { platform } from "../platform";
import "./CadPanel.css";
import { useRightPanelStore } from "../rightPanelStore";
import { partName } from "./drawing/drawingModel";
import {
  EMPTY_CAD_PANEL_REVIEW,
  useCadCommentReviewStore,
  type CadPanelReviewSession,
  type CadCommentLocation,
} from "./cadCommentReviewStore";
import { cadCommentModelDescriptor } from "@cadsense/shared/cadCommentIdentity";
import {
  CAD_COMMENTS_CARD_WIDTH,
  CadCommentsCard,
  type CadCommentsCardProps,
} from "./CadCommentsCard";
import { holdInspection } from "../components/sidebarInspection";
import { useCadComments } from "./useCadComments";

const decodeManifest = Schema.decodeUnknownSync(CadSnapshotManifest);
// Threads with click-to-draw mode on, so the mode outlives the scene remounting.
const clickModeThreads = new Set<string>();
/**
 * Overlay chrome fits and comment focus keep the model clear of: the parts chip along the top,
 * the camera toolbar along the bottom, and a floating comments card (12px from the right edge)
 * plus 32px of clearance. A docked card sits beside the canvas, so it needs no inset. The
 * compact preview shows no chip or toolbar.
 */
const frameInsets = (compact: boolean, cardFloating: boolean) => ({
  top: compact ? 0 : 48,
  bottom: compact ? 0 : 64,
  right: cardFloating ? CAD_COMMENTS_CARD_WIDTH + 12 + 32 : 0,
});
/**
 * Whether a view change should travel to its new camera rather than jump: a new comment capture,
 * an explosion change, a different preset, or a different fitted pose (Fit, or a view cube edge or
 * corner). A pose without `fit` is an orbit the user already made, so it applies in place.
 */
export function animatesViewChange(
  previous: {
    readonly camera: CadViewState["camera"];
    readonly explosion: CadViewState["explosion"];
    readonly captureId: string | null;
  },
  next: {
    readonly camera: CadViewState["camera"];
    readonly explosion: CadViewState["explosion"];
    readonly captureId: string | null;
  },
) {
  if (next.captureId && next.captureId !== previous.captureId) return true;
  if (next.explosion !== previous.explosion) return true;
  const camera = next.camera;
  if (camera.kind === "preset")
    return previous.camera.kind !== "preset" || previous.camera.preset !== camera.preset;
  return camera.fit !== null && JSON.stringify(camera) !== JSON.stringify(previous.camera);
}
/** Width of the docked comments column, in CSS px. */
const DOCK_WIDTH = 320;
/**
 * Below this scene width the open comments card floats over the viewport; at or above it, the
 * card docks as a column beside a viewport that keeps at least 420px, so it never covers the
 * model. The default CAD panel in a 1440px window (about 760px) docks.
 */
const DOCK_MIN_WIDTH = DOCK_WIDTH + 420;
const prefersReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function PendingCadScene({ environmentId }: { environmentId: string }) {
  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!container.current) return;
    try {
      const attachment = cadVisibleViewer.acquire(container.current, environmentId, {});
      attachment.renderer.setInteractive(false);
      return () => attachment.release();
    } catch {
      // The resolved scene owns graphics error reporting; a pending view has no scene yet.
      return;
    }
  }, [environmentId]);
  return (
    <div
      ref={container}
      aria-label="Updating CAD view"
      aria-busy="true"
      className="min-h-48 flex-1 overflow-hidden pointer-events-none"
    />
  );
}

export function CadScene({
  threadRef,
  projectId,
  view,
  disabled,
  fadeModel,
  onChange,
  captureId,
  fullscreen,
  compact,
  commentsCard,
  framing,
  lockStatus = null,
  localView = false,
  stacked = false,
}: {
  threadRef: ScopedThreadRef;
  projectId: ProjectId;
  view: CadViewState;
  disabled: boolean;
  /** Fades the model while a CAD operation is about to replace it. */
  fadeModel: boolean;
  onChange: (view: CadViewState) => void;
  captureId: string | null;
  fullscreen: boolean;
  compact: boolean;
  framing: { x: number; y: number } | null;
  commentsCard: Omit<CadCommentsCardProps, "manifest" | "displayedSnapshotId">;
  /** The lock status bar, shown in the camera toolbar's place while the viewer is locked. */
  lockStatus?: ReactNode;
  /** The viewer moves locally while the saved view is locked; see CadCameraToolbar. */
  localView?: boolean;
  /** The comments column sits below the viewport at any width; see CadPanel's `stacked`. */
  stacked?: boolean;
}) {
  const sceneAtom = cadPanelEnvironment.scene({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, projectId, snapshotId: view.snapshotId },
  });
  const lease = useAtomValue(sceneAtom);
  const registry = useContext(RegistryContext);
  const baseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const ticket = AsyncResult.isSuccess(lease) ? lease.value : null;
  const canvas = useRef<HTMLDivElement>(null);
  const renderer = commentsCard.renderer;
  // Where the primary pointer went down on the viewer, to tell a click from an orbit drag.
  const press = useRef<{ id: number; x: number; y: number } | null>(null);
  const attachmentRef = useRef<ReturnType<typeof cadVisibleViewer.acquire> | null>(null);
  // The docked comments column, mounted while the scene is wide enough to dock (hidden while the
  // card is closed), so the card can portal into it from the moment it opens.
  const [dock, setDock] = useState<HTMLElement | null>(null);
  const [wideEnough, setWideEnough] = useState(false);
  const dockable = stacked || wideEnough;
  const sceneRow = useRef<HTMLDivElement>(null);
  const cardFloating = commentsCard.open && !dock;
  const latest = useRef({ view, disabled, onChange, compact, cardFloating });
  const [manifest, setManifest] = useState<CadSnapshotManifest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadProgress, setLoadProgress] = useState<CadLoadProgress | null>(null);
  const previousCapture = useRef(captureId);
  const previousCamera = useRef(view.camera);
  const previousExplosion = useRef(view.explosion);
  const applied = useRef<{ manifest: CadSnapshotManifest | null; state: string } | null>(null);
  // Part drawings. Click mode stays on until its button or Esc turns it off; each
  // part click opens that part's drawing. It survives the trip to the drawing and back.
  const threadKey = scopedThreadKey(threadRef);
  const [picking, setPickingState] = useState(() => clickModeThreads.has(threadKey));
  const setPicking = useCallback(
    (next: boolean) => {
      if (next) clickModeThreads.add(threadKey);
      else clickModeThreads.delete(threadKey);
      setPickingState(next);
    },
    [threadKey],
  );
  const [pickMiss, setPickMiss] = useState(false);
  const [pickHover, setPickHover] = useState<string | null>(null);
  const pickFrame = useRef(0);
  const hoveredId = useRef<string | null>(null);
  const pickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const nodeById = useMemo(
    () => new Map(manifest?.nodes.map((node) => [node.id, node]) ?? []),
    [manifest],
  );
  const openDrawing = useCallback(
    (occurrenceIds: string[], title: string) =>
      useRightPanelStore
        .getState()
        .openDrawing(threadRef, { snapshotId: view.snapshotId, occurrenceIds, title }),
    [threadRef, view.snapshotId],
  );
  const openDxf = useCallback(
    (occurrenceIds: string[], title: string) =>
      useRightPanelStore
        .getState()
        .openDxf(threadRef, { snapshotId: view.snapshotId, occurrenceIds, title }),
    [threadRef, view.snapshotId],
  );
  const partAt = (event: { clientX: number; clientY: number; currentTarget: HTMLElement }) => {
    const box = event.currentTarget.getBoundingClientRect();
    const id =
      renderer.current?.occurrenceAt(event.clientX - box.left, event.clientY - box.top) ?? null;
    const node = id ? nodeById.get(id) : undefined;
    return node?.kind === "part" ? node : null;
  };
  useEffect(() => {
    if (!picking) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPicking(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      clearTimeout(pickTimer.current);
      cancelAnimationFrame(pickFrame.current);
      hoveredId.current = null;
      setPickHover(null);
      renderer.current?.previewHighlight(null);
    };
  }, [picking, setPicking, renderer]);
  useLayoutEffect(() => {
    latest.current = { view, disabled, onChange, compact, cardFloating };
  }, [cardFloating, compact, disabled, onChange, view]);
  useLayoutEffect(() => {
    const row = sceneRow.current;
    if (compact || stacked || !row) return;
    const measure = () => setWideEnough(row.getBoundingClientRect().width >= DOCK_MIN_WIDTH);
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    measure();
    return () => observer.disconnect();
  }, [compact, stacked]);
  const docked = commentsCard.open && dock !== null;
  // Docked comments are an inspection: the app sidebar hides. The hold re-renders the app
  // layout synchronously, so the slide (and the width this panel takes back from it) starts
  // animating in the same frame as the dock column. The canvas follows every
  // frame of that animation through its ResizeObserver below. A stacked list always shows, so
  // it is the panel's layout, not an inspection.
  useLayoutEffect(
    () => (docked && !stacked ? holdInspection("cad-comments-docked") : undefined),
    [docked, stacked],
  );
  // A layout effect, so the card's focus (a passive effect) already frames clear of the card it
  // just opened. Closing the card ends its review afterwards, which recenters the model.
  useLayoutEffect(() => {
    renderer.current?.setFrameInsets(frameInsets(compact, cardFloating), {
      reducedMotion: prefersReducedMotion(),
    });
  }, [cardFloating, compact]);
  useLayoutEffect(() => {
    try {
      renderer.current?.setInteractive(!disabled);
    } catch {
      setError("The CAD viewer is unavailable. Close and reopen the CAD panel to retry locally.");
    }
  }, [disabled]);
  useLayoutEffect(() => {
    try {
      // Save acknowledgements must not interrupt an unchanged visual transition.
      const serialized = JSON.stringify({ ...view, revision: 0 });
      if (applied.current?.manifest === manifest && applied.current.state === serialized) return;
      applied.current = { manifest, state: serialized };
      if (manifest) {
        if (
          animatesViewChange(
            {
              camera: previousCamera.current,
              explosion: previousExplosion.current,
              captureId: previousCapture.current,
            },
            { camera: view.camera, explosion: view.explosion, captureId },
          ) &&
          !matchMedia("(prefers-reduced-motion: reduce)").matches
        )
          renderer.current?.transition(view);
        else renderer.current?.apply(view);
      }
      previousCapture.current = captureId;
      previousCamera.current = view.camera;
      previousExplosion.current = view.explosion;
    } catch {
      setError("The CAD viewer is unavailable. Close and reopen the CAD panel to retry locally.");
    }
  }, [captureId, manifest, view]);
  // The server keeps one thumbnail per snapshot. Capture it only when the server has none.
  const environmentId = threadRef.environmentId;
  const thumbnailMissing = useModelThumbnail(environmentId, view.snapshotId).missing;
  const saveThumbnail = useAtomCommand(cadThumbnailEnvironment.save, { reportFailure: false });
  useLayoutEffect(() => {
    const current = renderer.current;
    const snapshotId = view.snapshotId;
    if (!thumbnailMissing || !current || manifest?.snapshotId !== snapshotId) return;
    void saveModelThumbnail(environmentId, snapshotId, current, async (image) => {
      const result = await saveThumbnail({ environmentId, input: { snapshotId, image } });
      return result._tag === "Success";
    });
  }, [environmentId, manifest, saveThumbnail, thumbnailMissing, view.snapshotId]);
  // OrbitControls disconnects from canvas.getRootNode(); dispose before React detaches that root.
  useLayoutEffect(() => {
    if (!baseUrl || !canvas.current) return;
    setError(null);
    setLoadProgress(null);
    const controller = new AbortController();
    let attachment: ReturnType<typeof cadVisibleViewer.acquire>;
    try {
      attachment = cadVisibleViewer.acquire(canvas.current, threadRef.environmentId, {
        onInteractionEnd: (pose) => {
          const state = latest.current;
          if (!state.disabled)
            state.onChange({ ...state.view, camera: { kind: "pose", pose, fit: null } });
        },
        onUnavailable: () =>
          setError(
            "The CAD renderer lost its graphics context. Close and reopen the CAD panel to retry locally.",
          ),
      });
    } catch {
      setError("A graphics renderer is not available on this device.");
      return;
    }
    const { renderer: current, canvas: node, diagnostics } = attachment;
    attachmentRef.current = attachment;
    renderer.current = current;
    current.setFrameInsets(frameInsets(latest.current.compact, latest.current.cardFloating), {
      reducedMotion: true,
    });
    const stopLoad = attachment.watchLoad(view.snapshotId, (state) => {
      try {
        if (state.status === "idle") {
          setManifest(null);
          setLoadProgress(null);
          return;
        }
        if (state.status === "loading") {
          setError(null);
          setManifest(null);
          setLoadProgress(
            state.total === null ? null : { received: state.received, total: state.total },
          );
          return;
        }
        if (state.status === "failure") {
          setManifest(null);
          setError(
            "Downloaded CAD could not be opened. Existing CAD is unchanged; no Onshape request was made.",
          );
          return;
        }
        current.setInteractive(!latest.current.disabled);
        const readyView = latest.current.view;
        current.apply(readyView);
        if (framing) current.restoreCommentFraming(framing);
        applied.current = {
          manifest: state.manifest,
          state: JSON.stringify({ ...readyView, revision: 0 }),
        };
        diagnostics.record({
          type: "worker-count",
          workers: 1,
          snapshotIds: [state.manifest.snapshotId],
        });
        setLoadProgress(null);
        setError(null);
        setManifest(state.manifest);
      } catch {
        setError("The CAD viewer is unavailable. Close and reopen the CAD panel to retry locally.");
      }
    });
    const stopAppearance = observeCadAppearance((appearance) => {
      try {
        if (!controller.signal.aborted) current.setAppearance(appearance);
      } catch {
        setError("The CAD viewer is unavailable. Close and reopen the CAD panel to retry locally.");
      }
    });
    diagnostics.record({ type: "worker-count", workers: 1 });
    const resize = () => {
      try {
        const bounds = node.getBoundingClientRect();
        current.resize(
          Math.max(1, bounds.width),
          Math.max(1, bounds.height),
          Math.min(devicePixelRatio, 2),
        );
      } catch {
        if (!controller.signal.aborted) setError("The CAD viewer is unavailable.");
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    resize();
    return () => {
      controller.abort();
      stopAppearance();
      stopLoad();
      observer.disconnect();
      renderer.current = null;
      attachmentRef.current = null;
      attachment.release();
    };
  }, [baseUrl, threadRef.environmentId, view.snapshotId]);
  useLayoutEffect(() => {
    const attachment = attachmentRef.current;
    if (!baseUrl || !attachment) return;
    const cached = attachment.renderer.cachedManifest(view.snapshotId);
    if (!ticket && !cached) return;
    attachment.ensureLoad(
      view.snapshotId,
      ticket ? `${ticket.sceneId}:${ticket.token}` : `cached:${view.snapshotId}`,
      () => (ticket ? registry.mount(sceneAtom) : () => {}),
      async (current, signal, onProgress) => {
        const request = async (hash?: string, requestSignal: AbortSignal = signal) => {
          if (!ticket) throw new Error("CAD scene lease unavailable");
          const response = await fetch(
            new URL(
              `api/cad-panel/${ticket.sceneId}${hash ? `/${hash}` : "?delivery=meshopt-bin-v1"}`,
              baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
            ),
            {
              signal: requestSignal,
              credentials: "omit",
              headers: { "x-cad-panel-token": ticket.token },
            },
          );
          if (!response.ok) throw new Error("CAD scene unavailable");
          return response;
        };
        const snapshot =
          current.cachedManifest(view.snapshotId) ?? decodeManifest(await (await request()).json());
        if (signal.aborted) throw new Error("CAD scene load cancelled");
        if (current.cachedManifest(snapshot.snapshotId)) {
          await current.load(snapshot, async () => {
            throw new Error("Cached CAD unexpectedly requested geometry");
          });
        } else {
          await loadCadAssetDelivery({
            assets: snapshot.assets,
            namespace: {
              baseUrl,
              environmentId: threadRef.environmentId,
              snapshotId: snapshot.snapshotId,
            },
            signal,
            request,
            load: async (readAsset) => {
              await current.load(snapshot, readAsset);
            },
            onProgress,
          });
        }
        if (signal.aborted) throw new Error("CAD scene load cancelled");
        return snapshot;
      },
    );
  }, [baseUrl, registry, sceneAtom, ticket, view.snapshotId]);
  const unavailable =
    error ?? (AsyncResult.isFailure(lease) ? "The local CAD scene is unavailable." : null);
  return (
    <div className={`flex min-h-0 flex-1 ${fullscreen ? "flex-row" : "flex-col"}`}>
      {/* The wrapper holds the viewer's minimum height so the strip never pushes it over the tree. */}
      <div className={`flex ${compact ? "min-h-0" : "min-h-48"} min-w-0 flex-1 flex-col`}>
        {/* The viewport and, when docked, the comments column beside it (below it when stacked).
            Viewport overlays stay inside the viewport, so they follow its smaller size. */}
        <div
          ref={sceneRow}
          className={`flex min-h-0 min-w-0 flex-1 ${stacked ? "flex-col" : ""}`}
          data-cad-stacked={stacked || undefined}
        >
          <div
            className={`relative min-w-0 overflow-hidden bg-background ${stacked ? "min-h-40 shrink-0 basis-2/5" : "min-h-0 flex-1"} ${disabled ? "cursor-not-allowed" : ""}`}
          >
            <div
              ref={canvas}
              className={`h-full w-full ${fadeModel ? "opacity-70" : ""} ${picking ? "cursor-crosshair" : ""}`}
              style={{ pointerEvents: disabled ? "none" : "auto" }}
              onPointerMove={(event) => {
                if (!picking) return;
                // Highlight the part under the cursor, at most once a frame.
                const target = {
                  clientX: event.clientX,
                  clientY: event.clientY,
                  currentTarget: event.currentTarget,
                };
                cancelAnimationFrame(pickFrame.current);
                pickFrame.current = requestAnimationFrame(() => {
                  const node = partAt(target);
                  // Redraw only when the hovered part changes; a scene redraw is the costly part.
                  if ((node?.id ?? null) === hoveredId.current) return;
                  hoveredId.current = node?.id ?? null;
                  setPickHover(node ? partName(node) : null);
                  renderer.current?.previewHighlight(node ? [node.id] : null);
                });
              }}
              onPointerLeave={() => {
                if (!picking) return;
                cancelAnimationFrame(pickFrame.current);
                hoveredId.current = null;
                setPickHover(null);
                renderer.current?.previewHighlight(null);
              }}
              onPointerDown={(event) => {
                press.current =
                  event.isPrimary && event.button === 0
                    ? { id: event.pointerId, x: event.clientX, y: event.clientY }
                    : null;
              }}
              onPointerUp={(event) => {
                // A click (not a drag) on empty space leaves the focused comment.
                const start = press.current;
                press.current = null;
                if (
                  picking &&
                  start &&
                  Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 4
                ) {
                  const node = partAt(event);
                  clearTimeout(pickTimer.current);
                  if (!node) {
                    setPickMiss(true);
                    pickTimer.current = setTimeout(() => setPickMiss(false), 1500);
                    return;
                  }
                  // Flash the clicked part so the user sees what they picked, then open its drawing.
                  setPickMiss(false);
                  renderer.current?.previewHighlight([node.id]);
                  pickTimer.current = setTimeout(() => {
                    renderer.current?.previewHighlight(null);
                    // Forget the hover so the next move over this part highlights it again.
                    hoveredId.current = null;
                    openDrawing([node.id], partName(node));
                  }, 450);
                  return;
                }
                if (!start || start.id !== event.pointerId || !commentsCard.selection) return;
                if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
                const box = event.currentTarget.getBoundingClientRect();
                if (renderer.current?.isEmptyAt(event.clientX - box.left, event.clientY - box.top))
                  commentsCard.clearSelection();
              }}
            />
            {/* The panel's title bar fades into the scene. After the canvas, so it draws over it;
                before the overlays, so the toolbar and pills stay crisp on top. */}
            <div
              aria-hidden
              className="titlebar-fade [--titlebar-fade-color:var(--cad-viewport-background)]"
            />
            {(!manifest || unavailable) && (
              <div
                className="absolute inset-0 flex items-center justify-center bg-background/90 p-8 text-center text-sm text-muted-foreground"
                role="status"
              >
                {unavailable ?? <CadLoadingProgress progress={loadProgress} />}
              </div>
            )}
            <CadCommentsCard
              {...commentsCard}
              manifest={manifest}
              displayedSnapshotId={view.snapshotId}
              dock={dock}
            />
            {manifest && !unavailable && !compact && (
              <CadCameraToolbar
                renderer={renderer}
                view={view}
                disabled={disabled}
                onChange={onChange}
                picking={picking}
                onTogglePicking={() => {
                  setPicking(!picking);
                  setPickMiss(false);
                }}
                status={lockStatus}
                localView={localView}
              />
            )}
            {manifest && !unavailable && !compact && (
              <CadViewChanges
                manifest={manifest}
                view={view}
                disabled={disabled}
                onChange={onChange}
                belowRevisionNotice={commentsCard.historical}
                onOpenDrawing={openDrawing}
                onOpenDxf={openDxf}
              />
            )}
            {picking && (
              <div className="pointer-events-none absolute inset-x-0 top-3 z-30 flex justify-center">
                <div
                  className="rounded-full border border-border bg-background px-3 py-1.5 text-xs shadow-lg"
                  role="status"
                >
                  {pickMiss ? (
                    "No part there. Click a part to draw it."
                  ) : pickHover ? (
                    <>
                      Click to draw <span className="font-medium">{pickHover}</span>
                    </>
                  ) : (
                    <>
                      <span className="font-medium">Click mode is on.</span> Click a part to make
                      its drawing.
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
          {stacked && !compact ? (
            // Below the viewport, the list always shows and takes the height the model leaves.
            <aside
              aria-label="Comments panel"
              data-open
              className="flex min-h-0 flex-1 flex-col border-t"
            >
              <div
                ref={setDock}
                className="flex min-h-0 flex-1 flex-col bg-popover text-popover-foreground"
              />
            </aside>
          ) : (
            dockable &&
            !compact && (
              // The column animates its width (CadPanel.css); its content keeps the full width
              // from the first frame, rides the column's moving left edge, and is clipped, so it
              // slides in without reflowing. The card portals into the inner surface.
              <aside
                aria-label="Comments panel"
                data-open={commentsCard.open}
                style={{ width: commentsCard.open ? DOCK_WIDTH : 0 }}
                className="cad-comments-dock-column shrink-0 overflow-hidden"
              >
                <div
                  ref={setDock}
                  style={{ width: DOCK_WIDTH }}
                  className="flex h-full flex-col border-l bg-popover text-popover-foreground"
                />
              </aside>
            )
          )}
        </div>
      </div>
    </div>
  );
}

export function CadPanel({
  project,
  threadRef,
  draft = false,
  fullscreen = false,
  compact = false,
  titleSlot = null,
  onOpenComments,
  stacked = false,
  onDiscussed,
}: {
  project: Project;
  threadRef: ScopedThreadRef;
  /** A draft thread has no server row, so its view lives in `useCadDraftViewStore` until it is sent. */
  draft?: boolean;
  fullscreen?: boolean;
  compact?: boolean;
  /** The right panel's title row. The scene picker renders there when given, else in its own row. */
  titleSlot?: HTMLElement | null;
  onOpenComments?: (target?: { id: string; target: CadCommentLocation }) => void;
  /**
   * The model on top and the comments list always open below it, for a narrow, tall panel (the
   * Onshape sidebar). Tapping a row moves the camera to that comment, as a pin does.
   */
  stacked?: boolean;
  /** Runs after Discuss has put a comment in the composer, such as to show the chat. */
  onDiscussed?: () => void;
}) {
  const state = useAtomValue(
    cadPanelEnvironment.watch({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, projectId: project.id },
    }),
  );
  const { comments, captureViews } = useCadComments(threadRef);
  const renderer = useRef<CadSceneRenderer | null>(null);
  const reviewKey = scopedThreadKey(threadRef);
  const { commentsOpen, selection, historicalView, savedCurrent, localFraming, localView } =
    useCadCommentReviewStore((state) => state.sessions[reviewKey] ?? EMPTY_CAD_PANEL_REVIEW);
  const updateReview = useCallback(
    (update: (current: CadPanelReviewSession) => CadPanelReviewSession) =>
      useCadCommentReviewStore.getState().updateSession(threadRef, update),
    [threadRef.environmentId, threadRef.threadId],
  );
  const clearSelection = useCallback(
    (id?: string) => {
      updateReview((current) => ({
        ...current,
        selection: !id || current.selection?.id === id ? null : current.selection,
      }));
    },
    [updateReview],
  );
  const setCommentsOpen = useCallback(
    (open: boolean) => {
      if (open && onOpenComments) {
        onOpenComments();
        return;
      }
      updateReview((current) => ({
        ...current,
        commentsOpen: open,
        selection: open ? current.selection : null,
      }));
    },
    [onOpenComments, updateReview],
  );
  const pendingReview = useCadCommentReviewStore((s) => s.pending[scopedThreadKey(threadRef)]);
  useLayoutEffect(() => {
    if (compact || pendingReview === undefined) return;
    updateReview((current) => ({
      ...current,
      commentsOpen: true,
      selection: pendingReview ? { ...pendingReview, request: 1 } : null,
    }));
    useCadCommentReviewStore.getState().consume(threadRef);
  }, [compact, pendingReview, threadRef, updateReview]);
  const threads = useThreadShells();
  const runBlocker = findCadThreadRunBlocker(project, threads, threadRef.threadId);
  const save = useAtomCommand(cadPanelEnvironment.save, { reportFailure: false });
  const [error, setError] = useState<string | null>(null);
  const data = AsyncResult.isSuccess(state) ? state.value : null;
  const showActivity = useCadActivityIndicator(
    scopedThreadKey(threadRef),
    !!data?.agentControlling,
  );
  const locked = !!runBlocker || data?.agentControlling || !!project.cad?.operation || !data;
  const lockStatus = cadPanelLockStatus({
    blocker: runBlocker,
    panel: data,
    operation: project.cad?.operation?.kind ?? null,
  });
  // Comments and history keep the viewer usable locally, so only a real lock gets the status bar.
  const viewerLocked = locked && !commentsOpen && !historicalView;
  // Keep the outline for a live tool call or a locked viewer the agent is using. The agent's
  // captured view is a still picture, so it gets the status bar without the outline.
  const agentControl = showActivity || (viewerLocked && lockStatus?.kind === "agent");
  const lockBar =
    viewerLocked && lockStatus ? <CadLockStatusBar status={lockStatus} project={project} /> : null;
  const [edits] = useState(() =>
    createCadViewEdits(
      async (view, expectedRevision) => {
        const result = await save({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, expectedRevision, view },
        });
        if (result._tag === "Failure") throw new Error("CAD view save failed");
        return result.value;
      },
      () =>
        setError(
          "The view could not be saved. CAD may be busy or the view changed; your latest saved view is preserved.",
        ),
    ),
  );
  const optimistic = useSyncExternalStore(edits.subscribe, edits.getSnapshot, edits.getSnapshot);
  const draftView = useCadDraftViewStore((s) => (draft ? s.views[reviewKey] : undefined));
  const usableDraftView = usableCadDraftView(project, draftView);
  const currentView = draft
    ? (usableDraftView ?? data?.view ?? null)
    : (!locked && optimistic) || data?.view || null;
  const view =
    historicalView ||
    (localView?.snapshotId === currentView?.snapshotId ? localView : null) ||
    currentView;
  useLayoutEffect(() => {
    edits.observe(data?.userRevision ?? null, locked);
  }, [edits, data, locked]);
  const change = (next: CadViewState) => {
    if (historicalView) {
      updateReview((current) => ({ ...current, historicalView: next }));
      return;
    }
    if (locked) {
      if (commentsOpen) updateReview((current) => ({ ...current, localView: next }));
      return;
    }
    updateReview((current) => ({ ...current, localView: null }));
    setError(null);
    if (draft) useCadDraftViewStore.getState().set(threadRef, next);
    else edits.select(next);
  };
  const choose = (comment: CadComment, target: CadCommentLocation) => {
    if (onOpenComments) {
      onOpenComments({ id: comment.id, target });
      return;
    }
    updateReview((current) => ({
      ...current,
      commentsOpen: true,
      selection: { id: comment.id, target, request: (current.selection?.request ?? 0) + 1 },
    }));
    const manifest = view ? cadVisibleViewer.peek(threadRef.environmentId, view.snapshotId) : null;
    if (
      (manifest && cadCommentModelDescriptor(manifest) === comment.modelDescriptor) ||
      (!manifest && comment.snapshotId === view?.snapshotId)
    )
      return;
    if (!savedCurrent && currentView) {
      const currentManifest = cadVisibleViewer.peek(
        threadRef.environmentId,
        currentView.snapshotId,
      );
      const pose = renderer.current?.cameraPose();
      const saved = {
        view: pose
          ? { ...(view ?? currentView), camera: { kind: "pose" as const, pose, fit: null } }
          : (view ?? currentView),
        descriptor: currentManifest ? cadCommentModelDescriptor(currentManifest) : null,
        framing: renderer.current?.commentFraming() ?? { x: 0, y: 0 },
      };
      updateReview((current) => ({ ...current, savedCurrent: current.savedCurrent ?? saved }));
    }
    updateReview((current) => ({
      ...current,
      historicalView: {
        rootId: comment.rootId,
        snapshotId: comment.snapshotId,
        revision: 0,
        camera: { kind: "preset", preset: "isometric", fit: [] },
        visibility: {},
        isolatedOccurrenceIds: [],
        explosion: 0,
      },
    }));
  };
  const back = () => {
    renderer.current?.endCommentReview();
    const saved = savedCurrent;
    const manifest = currentView
      ? cadVisibleViewer.peek(threadRef.environmentId, currentView.snapshotId)
      : null;
    const equivalent =
      currentView &&
      saved &&
      (currentView.snapshotId === saved.view.snapshotId ||
        (manifest && cadCommentModelDescriptor(manifest) === saved.descriptor));
    const restoredView = equivalent
      ? { ...saved.view, snapshotId: currentView.snapshotId, rootId: currentView.rootId }
      : null;
    if (saved && !equivalent)
      setError("CAD changed during review. Showing the newest current model with its saved view.");
    updateReview((current) => ({
      ...current,
      localView: restoredView,
      localFraming: equivalent ? saved.framing : null,
      savedCurrent: null,
      historicalView: null,
      selection: null,
    }));
  };
  const roots = project.cad?.roots.filter((root) => root.current) ?? [];
  const shownRootId = view?.rootId ?? data?.unavailableRootId ?? null;
  const shownElementId = project.cad?.roots.find((root) => root.rootId === shownRootId)?.elementId;
  const source = projectSource(project);
  // A local CAD project's catalog names each root by its file's path in the project folder.
  const shownFile =
    source.kind === "local-cad"
      ? project.cad?.catalog?.roots.find((entry) => entry.elementId === shownElementId)?.name
      : undefined;
  // The empty state tells the user to press the header's Sync button, which can download the
  // linked CAD before the catalog was ever refreshed too. A local project shows its file prompt.
  const syncPrompted =
    !view &&
    !!data &&
    !data.unavailableRootId &&
    !roots.length &&
    source.kind !== "local-cad" &&
    !compact &&
    cadSyncPlan(project, shownRootId) !== null;
  // The header row: the scene picker, the Sync button for the shown root, and the design
  // brief button once the brief is filled in.
  const scenePicker = !compact && (
    <>
      <CadScenePicker
        documentUrl={source.kind === "onshape" ? onshapeProjectUrl(source.source) : undefined}
        openFile={
          shownFile && platform.shell.canOpenPaths
            ? {
                // Its default app is SolidWorks wherever Cadsense can convert the file.
                action: isSolidWorksFile(shownFile) ? "Open in SolidWorks" : "Open file",
                onOpen: () =>
                  void platform.shell
                    .openPath({
                      environmentId: project.environmentId,
                      path: resolvePathLinkTarget(shownFile, project.workspaceRoot),
                    })
                    .then((opened) => {
                      if (!opened)
                        toastManager.add({
                          type: "error",
                          title: `Could not open ${shownFile}`,
                          description: "Check that the file is still in the project folder.",
                        });
                    }),
              }
            : undefined
        }
        scenes={roots.map((root) => {
          const name =
            project.cad?.catalog?.roots.find((entry) => entry.elementId === root.elementId)?.name ??
            (root.kind === "assembly" ? "Assembly" : "Part Studio");
          return {
            id: root.rootId,
            label: roots.some(
              (other) => other.rootId !== root.rootId && other.elementId === root.elementId,
            )
              ? `${name} · ${root.configuration}`
              : name,
          };
        })}
        selectedId={shownRootId}
        disabled={locked || !!historicalView}
        onSelect={(id) => {
          const root = roots.find((root) => root.rootId === id);
          if (root?.current)
            void change({
              rootId: root.rootId,
              snapshotId: root.current.snapshotId,
              revision: 0,
              camera: { kind: "preset", preset: "isometric", fit: [] },
              visibility: {},
              isolatedOccurrenceIds: [],
              explosion: 0,
            });
        }}
        trailing={
          <CadSyncButton
            project={project}
            rootId={shownRootId}
            disabled={!!data?.agentControlling || !!historicalView}
            prompted={syncPrompted}
          />
        }
      />
      <DesignBriefTitleButton project={project} threadRef={threadRef} />
    </>
  );
  return (
    <section
      aria-label="CAD panel"
      data-cad-agent-controlling={agentControl}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      {scenePicker &&
        (titleSlot ? (
          createPortal(scenePicker, titleSlot)
        ) : (
          <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">{scenePicker}</div>
        ))}
      {error && (
        <p role="alert" className="border-b px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}
      {view ? (
        <>
          <CadScene
            framing={historicalView ? null : localFraming}
            captureId={data?.captureId ?? null}
            key={`${threadRef.threadId}:${view.snapshotId}`}
            threadRef={threadRef}
            projectId={project.id}
            view={view}
            disabled={viewerLocked}
            fadeModel={viewerLocked && lockStatus?.kind === "operation"}
            lockStatus={lockBar}
            localView={locked && !!data && commentsOpen && !historicalView}
            commentsCard={{
              threadRef,
              comments,
              captureViews,
              renderer,
              open: stacked || commentsOpen,
              setOpen: setCommentsOpen,
              selection,
              clearSelection,
              choose,
              historical: !!historicalView,
              back,
              floating: compact,
              closable: !stacked,
              onDiscussed,
            }}
            fullscreen={fullscreen}
            compact={compact}
            stacked={stacked}
            onChange={(next) => void change(next)}
          />
        </>
      ) : !data &&
        !AsyncResult.isFailure(state) &&
        cadVisibleViewer.hasResident(threadRef.environmentId) ? (
        <PendingCadScene environmentId={threadRef.environmentId} />
      ) : data && !data.unavailableRootId && !roots.length && source.kind === "local-cad" ? (
        <CadFilePrompt project={project} />
      ) : (
        <div
          role="status"
          className="flex flex-1 items-center justify-center p-8 text-center text-sm text-muted-foreground"
        >
          {AsyncResult.isFailure(state) ? (
            "CAD is unavailable for this thread."
          ) : !data ? (
            <CadLoadingProgress />
          ) : data.unavailableRootId ? (
            "This downloaded CAD is unavailable. You can select another cached scene."
          ) : roots.length ? (
            "Select a CAD scene above."
          ) : syncPrompted ? (
            "No CAD has been downloaded. Press Sync to download it from Onshape."
          ) : (
            "No CAD has been downloaded. Choose an Assembly or Part Studio in project settings, then sync it."
          )}
        </div>
      )}
      {!view && lockBar && !compact && (
        <div className="pointer-events-none absolute inset-x-2 bottom-4 z-30 flex justify-center">
          {lockBar}
        </div>
      )}
      {!view && comments.length > 0 && (
        <CadCommentsCard
          threadRef={threadRef}
          comments={comments}
          captureViews={captureViews}
          renderer={renderer}
          manifest={null}
          displayedSnapshotId=""
          open={commentsOpen}
          setOpen={setCommentsOpen}
          selection={selection}
          clearSelection={clearSelection}
          choose={choose}
          historical={false}
          back={back}
          floating={compact}
          onDiscussed={onDiscussed}
        />
      )}
    </section>
  );
}
