// The right panel's DXF section. Each plate's outline, holes, cutouts, and pockets are read
// from its mesh and drawn the way the DXF lays them out, coloured by layer. Export DXF downloads the
// file, or every plate's file in a zip for a group. The warning lists known geometry omissions.
// A group keeps only its plates.
import type { ProjectId, ScopedThreadRef } from "@cadsense/contracts";
import { CaretDownIcon, CaretLeftIcon, CaretRightIcon, WarningIcon } from "~/lib/icons";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { useRightPanelStore, type RightPanelDrawing } from "../../rightPanelStore";
import type { Vec2 } from "../drawing/analysis";
import { resolveDrawingSheets, type DrawingSheetEntry } from "../drawing/drawingModel";
import type { Prepared } from "../drawing/preparePart";
import {
  MAX_PREPARED_TRIANGLES,
  routeCounts,
  useCadSnapshotAssets,
  useShopRoutes,
} from "../useCadSnapshotAssets";
import { download, plateDxf } from "./dxf";
import { plateGeometry, type PlateGeometry } from "./plateGeometry";

// DXF layer colours as the preview draws them, close to their AutoCAD colour numbers so the
// layers read the same once imported.
const LAYER_COLOR = {
  outline: "#e8e8e8",
  hole: "#3fd0e0",
  cutout: "#6f8cff",
  pocket: "#5fd17a",
} as const;

type PlateState = PlateGeometry | "not-a-plate" | "too-detailed" | { readonly error: string };
/** A part's plate geometry, or why there is none. */
const readPlate = (
  part: DrawingSheetEntry,
  prepare: (sha256: string) => Promise<Prepared>,
): Promise<PlateState> =>
  part.triangles > MAX_PREPARED_TRIANGLES
    ? Promise.resolve("too-detailed")
    : prepare(part.sha256)
        .then((prepared) => plateGeometry(prepared.part) ?? ("not-a-plate" as const))
        .catch((cause: unknown) => ({ error: String(cause) }));
const isPlate = (state: PlateState | undefined): state is PlateGeometry =>
  typeof state === "object" && "outline" in state;

const fileName = (name: string) => name.replace(/[^\w.-]+/g, "_");

export function CadDxfPanel({
  threadRef,
  projectId,
  dxf,
}: {
  threadRef: ScopedThreadRef;
  /** Lets a draft thread, which has no server row yet, load its project's scene. */
  projectId: ProjectId;
  dxf: RightPanelDrawing;
}) {
  const { manifest, error, setError, unavailable, fetchAsset, prepare } = useCadSnapshotAssets(
    threadRef,
    projectId,
    dxf.snapshotId,
  );
  const [index, setIndex] = useState(0);
  // Per plate: its geometry, or why there is none. One bad mesh must not hide the other plates.
  const [plates, setPlates] = useState<Record<string, PlateState>>({});
  const [zipping, setZipping] = useState(false);

  const candidates = useMemo(
    () => (manifest ? resolveDrawingSheets(manifest, dxf.occurrenceIds) : []),
    [manifest, dxf.occurrenceIds],
  );
  const isGroup = useMemo(
    () =>
      !!manifest &&
      dxf.occurrenceIds.some(
        (id) => manifest.nodes.find((node) => node.id === id)?.kind !== "part",
      ),
    [manifest, dxf.occurrenceIds],
  );
  const routes = useShopRoutes(candidates, fetchAsset, isGroup, setError);
  const parts = useMemo(
    () =>
      isGroup
        ? candidates.filter(
            (candidate) => candidate.named || routes?.[candidate.geometryKey] === "cnc",
          )
        : candidates,
    [isGroup, candidates, routes],
  );
  const entry = parts[Math.min(index, Math.max(0, parts.length - 1))] ?? null;
  const plate = entry ? plates[entry.sha256] : undefined;
  const ready = isPlate(plate) ? plate : null;
  useEffect(() => {
    if (!entry || !prepare || plates[entry.sha256]) return;
    const sha256 = entry.sha256;
    let live = true;
    void readPlate(entry, prepare).then(
      (result) => live && setPlates((current) => ({ ...current, [sha256]: result })),
    );
    return () => {
      live = false;
    };
  }, [entry, prepare, plates]);

  /** Every plate's geometry, read in turn, with the parts that turned out not to be plates. */
  const readAll = async (targets: readonly DrawingSheetEntry[]) => {
    const read: { part: DrawingSheetEntry; state: PlateState }[] = [];
    for (const part of targets) {
      const state =
        plates[part.sha256] ??
        (prepare ? await readPlate(part, prepare) : { error: "The model is still loading." });
      setPlates((current) => ({ ...current, [part.sha256]: state }));
      read.push({ part, state });
    }
    return read;
  };

  const exportAll = async () => {
    if (!parts.length) return;
    setZipping(true);
    try {
      const [{ zipSync, strToU8 }, read] = await Promise.all([import("fflate"), readAll(parts)]);
      const files: Record<string, Uint8Array> = {};
      const failed: DrawingSheetEntry[] = [];
      const warnings: string[] = [];
      for (const { part, state } of read) {
        if (!isPlate(state)) {
          failed.push(part);
          continue;
        }
        let name = `${fileName(part.name)}.dxf`;
        for (let n = 2; files[name]; n++) name = `${fileName(part.name)}-${n}.dxf`;
        files[name] = strToU8(plateDxf(state));
        if (state.warnings.length) warnings.push(`${name}: ${state.warnings.join(" ")}`);
      }
      if (failed[0]) {
        setIndex(parts.indexOf(failed[0]));
        toastManager.add({
          type: "error",
          title: "ZIP export stopped",
          description: `Could not export ${failed.map((part) => part.name).join(", ")}. Export the other plates individually.`,
        });
        return;
      }
      if (warnings.length) {
        toastManager.add({
          type: "warning",
          title: "Check these DXFs before cutting",
          description: warnings.join(" "),
        });
      }
      download(
        `${fileName(dxf.title)}.zip`,
        new Blob([zipSync(files)], { type: "application/zip" }),
      );
    } finally {
      setZipping(false);
    }
  };

  const openDrawing = () =>
    useRightPanelStore.getState().openDrawing(threadRef, {
      snapshotId: dxf.snapshotId,
      occurrenceIds: dxf.occurrenceIds,
      title: dxf.title,
    });

  // One layout for every state, so nothing moves while plates load: a header, the preview filling
  // the rest, the plate chips for a group, and the warning.
  const showChips = isGroup || parts.length > 1;
  const loading = !manifest || (isGroup && !routes) || (!!entry && !plate);
  const emptyNote = unavailable ? (
    <PreviewNote tone="muted">The CAD scene is unavailable.</PreviewNote>
  ) : error ? (
    <PreviewNote tone="error">{error}</PreviewNote>
  ) : loading ? null : parts.length === 0 ? (
    <PreviewNote tone="muted">
      No plates here.
      {routes && routeCounts(candidates, routes).drawing > 0 && (
        <Button size="xs" variant="outline" onClick={openDrawing}>
          Make shop drawings
        </Button>
      )}
    </PreviewNote>
  ) : plate === "not-a-plate" ? (
    <PreviewNote tone="muted">
      Not a flat plate.
      <Button size="xs" variant="outline" onClick={openDrawing}>
        Make part drawing
      </Button>
    </PreviewNote>
  ) : plate === "too-detailed" ? (
    <PreviewNote tone="muted">Too detailed to read.</PreviewNote>
  ) : plate && "error" in plate ? (
    <PreviewNote tone="error">{plate.error}</PreviewNote>
  ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="cad-dxf-panel">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <div className="min-w-0 flex-1 truncate text-sm font-medium">
          {entry?.name ?? dxf.title}
        </div>
        {showChips && (
          <div className="flex items-center text-xs text-muted-foreground tabular-nums">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Previous plate"
              disabled={index === 0}
              onClick={() => setIndex(index - 1)}
            >
              <CaretLeftIcon />
            </Button>
            <span className="min-w-[3.5ch] text-center">
              {parts.length ? `${index + 1}/${parts.length}` : ""}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Next plate"
              disabled={index >= parts.length - 1}
              onClick={() => setIndex(index + 1)}
            >
              <CaretRightIcon />
            </Button>
          </div>
        )}
        {showChips ? (
          <Menu>
            <MenuTrigger
              render={
                <Button size="sm" disabled={zipping || !parts.length || (isGroup && !routes)} />
              }
            >
              Export DXF
              <CaretDownIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                disabled={!ready}
                onClick={() =>
                  ready && entry && download(`${fileName(entry.name)}.dxf`, plateDxf(ready))
                }
              >
                This plate
              </MenuItem>
              <MenuItem onClick={() => void exportAll()}>All {parts.length} plates (zip)</MenuItem>
            </MenuPopup>
          </Menu>
        ) : (
          <Button
            size="sm"
            disabled={!ready}
            onClick={() =>
              ready && entry && download(`${fileName(entry.name)}.dxf`, plateDxf(ready))
            }
          >
            Export DXF
          </Button>
        )}
      </div>

      <div className="relative min-h-0 flex-1 bg-[var(--cad-viewport-background)]">
        {ready && <PlatePreview plate={ready} />}
        {emptyNote}
      </div>

      {showChips && (
        <div className="flex h-10 shrink-0 items-center gap-1.5 overflow-x-auto border-t border-border px-3">
          {parts.map((part, i) => (
            <button
              key={part.geometryKey}
              type="button"
              onClick={() => setIndex(i)}
              className={cn(
                "flex shrink-0 items-center rounded-md border px-2 py-1 text-xs",
                i === index
                  ? "border-ring bg-accent"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {part.qty}× {part.name}
            </button>
          ))}
        </div>
      )}
      <p
        className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2 text-xs text-warning"
        data-testid="cad-dxf-warning"
      >
        <WarningIcon className="size-3.5 shrink-0" aria-hidden />
        <span>
          {ready?.warnings.map((message) => (
            <span key={message} className="block">
              {message}
            </span>
          ))}
          Check the generated file before running it on any machine.
        </span>
      </p>
    </div>
  );
}

/** A centred state message inside the preview, with an optional action after it. */
const PreviewNote = ({ tone, children }: { tone: "muted" | "error"; children: ReactNode }) => (
  <div
    className={cn(
      "absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-sm",
      tone === "error" ? "text-destructive" : "text-muted-foreground",
    )}
  >
    {children}
  </div>
);

/** The plate as the DXF lays it out, each feature in its layer's colour, fitted to the box. */
const PlatePreview = ({ plate }: { plate: PlateGeometry }) => {
  const margin = 0.35;
  return (
    <svg
      className="absolute inset-0 h-full w-full p-4"
      viewBox={`${-margin} ${-plate.height - margin} ${plate.width + 2 * margin} ${plate.height + 2 * margin}`}
      data-testid="cad-dxf-preview"
    >
      <path
        d={svgPath(plate.outline)}
        fill="#1f2326"
        stroke={LAYER_COLOR.outline}
        strokeWidth={0.015}
      />
      {plate.features.map((feature, i) =>
        feature.kind === "hole" ? (
          <circle
            key={i}
            cx={feature.center[0]}
            cy={-feature.center[1]}
            r={feature.diameter / 2}
            fill="#111111"
            stroke={LAYER_COLOR.hole}
            strokeWidth={0.015}
          />
        ) : feature.kind === "cutout" ? (
          <path
            key={i}
            d={svgPath(feature.polygon)}
            fill="#111111"
            stroke={LAYER_COLOR.cutout}
            strokeWidth={0.015}
          />
        ) : (
          <path
            key={i}
            d={[feature.polygon, ...feature.islands].map(svgPath).join("")}
            fillRule="evenodd"
            fill={LAYER_COLOR.pocket}
            fillOpacity={0.12}
            stroke={LAYER_COLOR.pocket}
            strokeWidth={0.015}
          />
        ),
      )}
    </svg>
  );
};

/** A closed SVG path in plate inches, y flipped so the plate reads upright. */
const svgPath = (path: readonly Vec2[]) =>
  `M${path.map(([x, y]) => `${x.toFixed(4)} ${(-y).toFixed(4)}`).join("L")}Z`;
