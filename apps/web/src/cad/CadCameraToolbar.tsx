import type { CadViewState } from "@cadsense/contracts";
import { type ReactNode, type RefObject, useState } from "react";
import {
  ArrowUUpLeftIcon,
  CameraIcon,
  ComponentsIcon,
  CursorClickIcon,
  SquareHalfIcon,
  ZoomScanIcon,
} from "~/lib/icons";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useClientSettings } from "../hooks/useSettings";
import type { CadSceneRenderer } from "./CadSceneRenderer";
import { CadViewCube } from "./CadViewCube";
import { CadSnapshotPanel } from "./snapshot/CadSnapshotPanel";

/** One 32px toolbar button with a 16px icon. Pressed (an applied section, exploded) is
    white; an open popover gets the hover background. In a narrow viewport (under 608px; the
    bar's container is 16px narrower) buttons drop their labels to 32px squares, so the bar keeps
    clear of the view cube. */
/** The toolbar's floating shell, shared with the lock status bar that takes its place. */
export const toolbarShell =
  "pointer-events-auto relative flex max-w-full items-center gap-0.5 rounded-lg border border-input bg-popover p-0.5 shadow-md";
const toolbarControl =
  "flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-[13px] text-foreground/75 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 @max-[592px]:w-8 @max-[592px]:px-0 aria-expanded:bg-accent aria-expanded:text-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:hover:bg-primary/90 data-active:bg-primary data-active:text-primary-foreground data-active:hover:bg-primary/90 [&_svg]:size-4 [&_svg]:shrink-0";
const sectionField =
  "h-7 w-full rounded-md border border-input bg-background px-2 text-[13px] text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24 disabled:opacity-60";

/** The camera refit to frame every shown part, keeping its direction. */
const fitCamera = (camera: CadViewState["camera"]): CadViewState["camera"] =>
  camera.kind === "preset" ? { ...camera, fit: [] } : { kind: "pose", pose: camera.pose, fit: [] };

function ToolbarDivider() {
  return <div aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />;
}

/**
 * The viewport's bottom toolbar (fit, section, explode, click to draw, and Snapshot when the
 * cadSnapshots setting is on) and its bottom-right view
 * cube. While the viewer is locked, `status` (the lock status bar) takes the toolbar's place.
 * `localView` marks a viewer the user can move while the saved view is locked (comments open
 * during a run), so its changes stay on this screen.
 */
export function CadCameraToolbar({
  renderer,
  view,
  disabled,
  onChange,
  picking = false,
  onTogglePicking,
  status = null,
  localView = false,
}: {
  /** The live renderer the view cube turns with. Without it the cube shows the saved camera. */
  renderer?: RefObject<CadSceneRenderer | null>;
  view: CadViewState;
  disabled: boolean;
  onChange: (view: CadViewState) => void;
  /** The viewer is waiting for a part click to open its drawing. */
  picking?: boolean;
  onTogglePicking?: () => void;
  status?: ReactNode;
  localView?: boolean;
}) {
  const [sectionOpen, setSectionOpen] = useState(false);
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const snapshots =
    useClientSettings((settings) => settings.cadSnapshots) && renderer !== undefined;
  const sectionKey = JSON.stringify(view.sectionPlanes ?? []);
  const plane = view.sectionPlanes?.length === 1 ? view.sectionPlanes[0] : undefined;
  const axisIndex =
    plane?.normal.findIndex(
      (value, index, normal) => value === 1 && normal.every((v, i) => i === index || v === 0),
    ) ?? -1;
  const initialSection = {
    key: sectionKey,
    axis: axisIndex >= 0 ? ["x", "y", "z"][axisIndex]! : "z",
    offset: axisIndex >= 0 ? String(-plane!.constant) : "0",
  };
  const [draft, setDraft] = useState(initialSection);
  const section = draft.key === sectionKey ? draft : initialSection;
  if (draft.key !== sectionKey) setDraft(initialSection);
  const sectionAxis = section.axis;
  const sectionOffset = section.offset;
  const offset = Number(sectionOffset);
  const validOffset =
    sectionOffset.trim() !== "" && Number.isFinite(offset) && Math.abs(offset) <= 1e9;
  const sectionApplied = (view.sectionPlanes?.length ?? 0) > 0;
  const inspecting =
    sectionApplied ||
    (view.highlightedOccurrenceIds?.length ?? 0) > 0 ||
    (view.ghost?.occurrenceIds.length ?? 0) > 0;
  return (
    // Equal space on either side centers the toolbar until the cube needs more room.
    // Keep both in the same row so the cube also clears a wider toolbar with Reset or Local.
    <div className="@container/cad-overlay pointer-events-none absolute inset-x-2 bottom-4 z-30 flex items-end gap-2 before:flex-1">
      <div className="order-last flex flex-1 justify-end">
        <div className="me-2">
          <CadViewCube renderer={renderer} view={view} disabled={disabled} onChange={onChange} />
        </div>
      </div>
      <div className="min-w-0">
        {status ?? (
          <div role="toolbar" aria-label="CAD camera views" className={toolbarShell}>
            {localView && (
              <>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span className="flex h-8 shrink-0 cursor-default items-center px-2 text-xs text-muted-foreground" />
                    }
                  >
                    Local
                  </TooltipTrigger>
                  <TooltipPopup>
                    The chat's saved view is locked. Moves here stay on this screen.
                  </TooltipPopup>
                </Tooltip>
                <ToolbarDivider />
              </>
            )}
            {sectionOpen && (
              <form
                aria-label="Section view"
                className="absolute bottom-full left-1/2 mb-2 flex w-72 -translate-x-1/2 flex-col gap-3 rounded-lg border bg-popover p-3 text-[13px] text-popover-foreground shadow-lg"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (disabled || !validOffset) return;
                  const normal: [number, number, number] =
                    sectionAxis === "x" ? [1, 0, 0] : sectionAxis === "y" ? [0, 1, 0] : [0, 0, 1];
                  onChange({ ...view, sectionPlanes: [{ normal, constant: -offset }] });
                }}
              >
                <div className="flex flex-col gap-1">
                  <p className="font-medium">Section view</p>
                  <p className="text-xs text-muted-foreground">
                    Keeps the geometry where the axis is at or above the offset.
                  </p>
                </div>
                <div className="grid grid-cols-[5rem_1fr] gap-2">
                  <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    Axis
                    <select
                      aria-label="Section axis"
                      className={sectionField}
                      value={sectionAxis}
                      disabled={disabled}
                      onChange={(event) => setDraft({ ...section, axis: event.target.value })}
                    >
                      <option value="x">X</option>
                      <option value="y">Y</option>
                      <option value="z">Z</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    Offset (m)
                    <input
                      aria-label="Section offset in meters"
                      className={cn(sectionField, "tabular-nums")}
                      type="number"
                      step="any"
                      min={-1e9}
                      max={1e9}
                      value={sectionOffset}
                      disabled={disabled}
                      onChange={(event) => setDraft({ ...section, offset: event.target.value })}
                    />
                  </label>
                </div>
                <p className="text-xs text-muted-foreground">
                  {view.sectionPlanes?.length && axisIndex < 0
                    ? "Apply section replaces the current planes with the selected axis and offset."
                    : "Uncapped section in displayed world coordinates."}
                </p>
                <Button size="sm" type="submit" disabled={disabled || !validOffset}>
                  Apply section
                </Button>
              </form>
            )}
            <Tooltip>
              <TooltipTrigger
                aria-label="Fit to view"
                disabled={disabled}
                className={toolbarControl}
                onClick={() => onChange({ ...view, camera: fitCamera(view.camera) })}
              >
                <ZoomScanIcon aria-hidden="true" />
                <span className="@max-[592px]:sr-only">Fit</span>
              </TooltipTrigger>
              <TooltipPopup>Fit the whole model in view</TooltipPopup>
            </Tooltip>
            <ToolbarDivider />
            <Tooltip>
              <TooltipTrigger
                aria-label="Section"
                aria-expanded={sectionOpen}
                data-active={sectionApplied || undefined}
                disabled={disabled}
                className={toolbarControl}
                onClick={() => {
                  setSectionOpen(!sectionOpen);
                  setSnapshotOpen(false);
                }}
              >
                <SquareHalfIcon aria-hidden="true" />
                <span className="@max-[592px]:sr-only">Section</span>
              </TooltipTrigger>
              <TooltipPopup>
                {sectionApplied
                  ? "Section applied: edit the cut plane"
                  : "Cut the model with a plane"}
              </TooltipPopup>
            </Tooltip>
            <ToolbarDivider />
            <Tooltip>
              <TooltipTrigger
                aria-label="Exploded view"
                aria-pressed={view.explosion > 0}
                disabled={disabled}
                className={toolbarControl}
                onClick={() =>
                  // Spreading moves each part by almost half the model's size, so a close-up
                  // (an agent's or a comment's) would end up on empty space. The camera refits
                  // to the shown parts both ways, as Fit does.
                  onChange({
                    ...view,
                    explosion: view.explosion > 0 ? 0 : 1,
                    camera: fitCamera(view.camera),
                  })
                }
              >
                <ComponentsIcon aria-hidden="true" />
                <span className="@max-[592px]:sr-only">Explode</span>
              </TooltipTrigger>
              <TooltipPopup>
                {view.explosion > 0 ? "Put the parts back together" : "Spread the parts apart"}
              </TooltipPopup>
            </Tooltip>
            {onTogglePicking && (
              <>
                <ToolbarDivider />
                <Tooltip>
                  <TooltipTrigger
                    aria-label="Click to draw"
                    aria-pressed={picking}
                    disabled={disabled}
                    className={toolbarControl}
                    onClick={onTogglePicking}
                  >
                    <CursorClickIcon aria-hidden="true" />
                    <span className="@max-[592px]:sr-only">Click to draw</span>
                  </TooltipTrigger>
                  <TooltipPopup>
                    {picking
                      ? "Stop picking parts"
                      : "Click a part in the model to make its drawing"}
                  </TooltipPopup>
                </Tooltip>
              </>
            )}
            {snapshots && snapshotOpen && <CadSnapshotPanel renderer={renderer} />}
            {snapshots && (
              <>
                <ToolbarDivider />
                <Tooltip>
                  <TooltipTrigger
                    aria-label="Snapshot"
                    aria-expanded={snapshotOpen}
                    disabled={disabled}
                    className={toolbarControl}
                    onClick={() => {
                      setSnapshotOpen(!snapshotOpen);
                      setSectionOpen(false);
                    }}
                  >
                    <CameraIcon aria-hidden="true" />
                    <span className="@max-[592px]:sr-only">Snapshot</span>
                  </TooltipTrigger>
                  <TooltipPopup>Render this view with studio lighting</TooltipPopup>
                </Tooltip>
              </>
            )}
            {inspecting && (
              <>
                <ToolbarDivider />
                <Tooltip>
                  <TooltipTrigger
                    aria-label="Reset inspection"
                    disabled={disabled}
                    className={toolbarControl}
                    onClick={() =>
                      onChange({
                        ...view,
                        highlightedOccurrenceIds: [],
                        ghost: null,
                        sectionPlanes: [],
                      })
                    }
                  >
                    <ArrowUUpLeftIcon aria-hidden="true" />
                    <span className="@max-[592px]:sr-only">Reset</span>
                  </TooltipTrigger>
                  <TooltipPopup>Clear highlights, ghosting, and section planes</TooltipPopup>
                </Tooltip>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
