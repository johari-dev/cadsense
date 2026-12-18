// The right panel's Plate export section. Each plate's outline, holes, cutouts, and pockets are read
// from its mesh and shown the way the DXF lays them out, layer by layer. Export DXF downloads the
// file; Open in Fusion builds the plate there with an empty milling setup. Cadsense makes no
// toolpaths: tools, feeds, tabs, and cut order are set and checked in the user's CAM program.
// A group keeps only its plates.
import type { ProjectId, ScopedThreadRef } from "@cadsense/contracts";
import { CaretDownIcon, CaretLeftIcon, CaretRightIcon } from "~/lib/icons";
import { useEffect, useMemo, useState } from "react";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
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
import { download, plateDxf, pocketLayer } from "./dxf";
import { bridgeAddinZip, checkBridge, openPlateInFusion, type BridgeStatus } from "./fusion";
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

type FusionState =
  | { readonly status: "sending" }
  | { readonly status: "sent"; readonly replaced: boolean }
  | { readonly status: "failed"; readonly error: string };

export function CadCamPanel({
  threadRef,
  projectId,
  cam,
}: {
  threadRef: ScopedThreadRef;
  /** Lets a draft thread, which has no server row yet, load its project's scene. */
  projectId: ProjectId;
  cam: RightPanelDrawing;
}) {
  const { manifest, error, setError, unavailable, fetchAsset, prepare } = useCadSnapshotAssets(
    threadRef,
    projectId,
    cam.snapshotId,
  );
  const [index, setIndex] = useState(0);
  // Per plate: its geometry, or why there is none. One bad mesh must not hide the other plates.
  const [plates, setPlates] = useState<Record<string, PlateState>>({});
  // Per plate: its last send to Fusion. Sending again replaces it.
  const [fusion, setFusion] = useState<Record<string, FusionState>>({});
  // Why the last send could not reach Fusion, and what it was sending, for Try again. Null once a
  // send gets through or the note is dismissed.
  const [bridge, setBridge] = useState<{
    readonly status: Exclude<BridgeStatus, "ready">;
    readonly targets: readonly DrawingSheetEntry[];
  } | null>(null);
  const [zipping, setZipping] = useState(false);

  const candidates = useMemo(
    () => (manifest ? resolveDrawingSheets(manifest, cam.occurrenceIds) : []),
    [manifest, cam.occurrenceIds],
  );
  const isGroup = useMemo(
    () =>
      !!manifest &&
      cam.occurrenceIds.some(
        (id) => manifest.nodes.find((node) => node.id === id)?.kind !== "part",
      ),
    [manifest, cam.occurrenceIds],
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
  const sent = entry ? fusion[entry.sha256] : undefined;
  const sending = Object.values(fusion).some((state) => state.status === "sending");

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
    setZipping(true);
    try {
      const [{ zipSync, strToU8 }, read] = await Promise.all([import("fflate"), readAll(parts)]);
      const files: Record<string, Uint8Array> = {};
      for (const { part, state } of read) {
        if (!isPlate(state)) continue;
        let name = `${fileName(part.name)}.dxf`;
        for (let n = 2; files[name]; n++) name = `${fileName(part.name)}-${n}.dxf`;
        files[name] = strToU8(plateDxf(state));
      }
      download(
        `${fileName(cam.title)}.zip`,
        new Blob([zipSync(files)], { type: "application/zip" }),
      );
    } finally {
      setZipping(false);
    }
  };

  // Checks for the add-in first, so a computer without Fusion gets setup steps, not an error per
  // plate. Then sends plates one at a time, so Fusion builds one document before the next. A part
  // that is not a plate fails on its own; the rest still go.
  const sendToFusion = async (targets: readonly DrawingSheetEntry[]) => {
    const status = await checkBridge();
    if (status !== "ready") {
      setBridge({ status, targets });
      return;
    }
    setBridge(null);
    for (const { part, state } of await readAll(targets)) {
      if (!isPlate(state)) {
        setFusion((current) => ({
          ...current,
          [part.sha256]: { status: "failed", error: "Not a flat plate." },
        }));
        continue;
      }
      setFusion((current) => ({ ...current, [part.sha256]: { status: "sending" } }));
      const next: FusionState = await openPlateInFusion({
        key: part.sha256,
        name: part.name,
        plate: state,
      })
        .then(({ replaced }) => ({ status: "sent" as const, replaced }))
        .catch((cause: unknown) => ({
          status: "failed" as const,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
      setFusion((current) => ({ ...current, [part.sha256]: next }));
    }
  };

  const downloadAddin = async () => {
    setZipping(true);
    try {
      download("CadsenseBridge.zip", await bridgeAddinZip());
    } finally {
      setZipping(false);
    }
  };

  const openDrawing = () =>
    useRightPanelStore.getState().openDrawing(threadRef, {
      snapshotId: cam.snapshotId,
      occurrenceIds: cam.occurrenceIds,
      title: cam.title,
    });

  if (unavailable)
    return (
      <div className="p-4 text-sm text-muted-foreground">The local CAD scene is unavailable.</div>
    );
  if (error)
    return <div className="p-4 text-sm text-destructive">Could not read this part: {error}</div>;
  if (!manifest || (isGroup && !routes))
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {manifest ? "Sorting the parts…" : "Loading the model…"}
      </div>
    );
  if (parts.length === 0) {
    const counts = routes ? routeCounts(candidates, routes) : null;
    return (
      <div className="space-y-3 p-4 text-sm text-muted-foreground">
        <p>No plates in {cam.title}.</p>
        {counts?.drawing ? (
          <Button size="sm" variant="outline" onClick={openDrawing}>
            Make shop drawings for its {counts.drawing} parts
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="cad-cam-panel">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{entry?.name}</div>
          <div className="truncate font-mono text-xs text-muted-foreground tabular-nums">
            {ready
              ? `${entry?.material ? `${entry.material} · ` : ""}${ready.thickness.toFixed(3)} × ${ready.width.toFixed(2)} × ${ready.height.toFixed(2)} in · qty ${entry?.qty}`
              : `qty ${entry?.qty}`}
          </div>
        </div>
        {parts.length > 1 && (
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
            {index + 1}/{parts.length}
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
        {parts.length > 1 ? (
          <Menu>
            <MenuTrigger render={<Button size="sm" disabled={zipping} />}>
              {zipping ? "Exporting…" : "Export DXF"}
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
        {parts.length > 1 ? (
          <Menu>
            <MenuTrigger render={<Button size="sm" variant="outline" disabled={sending} />}>
              {sending ? "Opening…" : "Open in Fusion"}
              <CaretDownIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={!ready} onClick={() => entry && void sendToFusion([entry])}>
                This plate
              </MenuItem>
              <MenuItem onClick={() => void sendToFusion(parts)}>
                All {parts.length} plates
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || sending}
            onClick={() => entry && void sendToFusion([entry])}
          >
            {sending ? "Opening…" : "Open in Fusion"}
          </Button>
        )}
      </div>
      {bridge ? (
        <BridgeSetup
          status={bridge.status}
          zipping={zipping}
          onDownload={() => void downloadAddin()}
          onRetry={() => void sendToFusion(bridge.targets)}
          onDismiss={() => setBridge(null)}
        />
      ) : (
        sent && <FusionStatus state={sent} />
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {plate === "not-a-plate" ? (
          <div className="space-y-3 p-4 text-sm text-muted-foreground">
            <p>Not a flat plate, so there is no DXF for it.</p>
            <Button size="sm" variant="outline" onClick={openDrawing}>
              Make part drawing
            </Button>
          </div>
        ) : plate === "too-detailed" ? (
          <p className="p-4 text-sm text-muted-foreground">
            This plate is too detailed to read yet.
          </p>
        ) : plate && "error" in plate ? (
          <p className="p-4 text-sm text-destructive">Could not read this plate: {plate.error}</p>
        ) : ready ? (
          <>
            <PlatePreview plate={ready} />
            <LayerTable plate={ready} />
            {ready.warnings.length > 0 && (
              <ul className="space-y-1 px-3 pb-3 text-xs text-warning" data-testid="cad-cam-notes">
                {ready.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <div className="flex aspect-[4/3] items-center justify-center text-sm text-muted-foreground">
            Reading the plate…
          </div>
        )}
        {parts.length > 1 && (
          <div className="flex gap-1.5 overflow-x-auto border-t border-border px-3 py-2">
            {parts.map((part, i) => (
              <button
                key={part.geometryKey}
                type="button"
                onClick={() => setIndex(i)}
                className={cn(
                  "flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs",
                  i === index
                    ? "border-ring bg-accent"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {fusion[part.sha256] && <FusionDot state={fusion[part.sha256]!} />}
                {part.qty}× {part.name}
              </button>
            ))}
          </div>
        )}
        <p className="border-t border-border px-3 py-2.5 text-xs text-muted-foreground">
          Cadsense draws the plate and makes no toolpaths. Pick tools, feeds, tabs, and cut order in
          your CAM program, and check the part there before you cut.
        </p>
      </div>
    </div>
  );
}

/**
 * Shown when Open in Fusion finds no add-in to talk to. Fusion is optional, so this explains the
 * DXF route first, then how to install or update the add-in.
 */
const BridgeSetup = ({
  status,
  zipping,
  onDownload,
  onRetry,
  onDismiss,
}: {
  status: Exclude<BridgeStatus, "ready">;
  zipping: boolean;
  onDownload: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}) => (
  <div
    role="status"
    className="shrink-0 space-y-2 border-b border-border bg-muted/40 px-3 py-2.5 text-xs"
    data-testid="cad-cam-fusion-setup"
  >
    <p className="font-medium text-foreground">
      {status === "outdated"
        ? "The Cadsense Bridge add-in in Fusion is out of date."
        : "Cadsense can't reach Fusion on this computer."}
    </p>
    {status === "missing" && (
      <p className="text-muted-foreground">
        You don't need Fusion: Export DXF works with any CAM, laser, or waterjet program. To open
        plates in Fusion, it has to run on this computer with the Cadsense Bridge add-in.
      </p>
    )}
    <ol className="list-decimal space-y-0.5 pl-4 text-muted-foreground">
      <li>
        Download the add-in and unzip it.
        {status === "outdated" && " Replace the old CadsenseBridge folder with the new one."}
      </li>
      <li>
        In Fusion, open Utilities &gt; Add-Ins &gt; Scripts and Add-Ins, click + next to My Add-Ins,
        and pick the CadsenseBridge folder.
      </li>
      <li>Select CadsenseBridge, click Run, and tick Run on Startup.</li>
    </ol>
    <div className="flex flex-wrap gap-2 pt-0.5">
      <Button size="xs" variant="outline" disabled={zipping} onClick={onDownload}>
        Download add-in
      </Button>
      <Button size="xs" variant="outline" onClick={onRetry}>
        Try again
      </Button>
      <Button size="xs" variant="ghost" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  </div>
);

/** What happened to the plate's last send to Fusion. */
const FusionStatus = ({ state }: { state: FusionState }) =>
  state.status === "failed" ? (
    <p role="alert" className="shrink-0 border-b border-border px-3 py-2 text-xs text-destructive">
      {state.error}
    </p>
  ) : (
    <p
      className="shrink-0 border-b border-border px-3 py-2 text-xs text-muted-foreground"
      data-testid="cad-cam-fusion"
    >
      {state.status === "sending"
        ? "Building the plate in Fusion…"
        : `${state.replaced ? "Rebuilt" : "Opened"} in Fusion with an empty setup. Add operations there.`}
    </p>
  );

/** A plate chip's Fusion state: sending, opened, or failed. */
const FusionDot = ({ state }: { state: FusionState }) => (
  <span
    aria-hidden
    className={cn(
      "size-1.5 rounded-full",
      state.status === "sending"
        ? "bg-muted-foreground"
        : state.status === "failed"
          ? "bg-destructive"
          : "bg-success",
    )}
  />
);

/** The plate as the DXF lays it out, each feature in its layer's colour. */
const PlatePreview = ({ plate }: { plate: PlateGeometry }) => {
  const margin = 0.35;
  return (
    <div className="bg-[var(--cad-viewport-background)] p-3">
      <svg
        className="w-full"
        viewBox={`${-margin} ${-plate.height - margin} ${plate.width + 2 * margin} ${plate.height + 2 * margin}`}
        style={{
          aspectRatio: `${plate.width + 2 * margin} / ${plate.height + 2 * margin}`,
          maxHeight: 440,
        }}
        data-testid="cad-cam-preview"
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
    </div>
  );
};

/** What each DXF layer holds, so the user knows what to assign in CAM. */
const LayerTable = ({ plate }: { plate: PlateGeometry }) => {
  const holes = plate.features.flatMap((f) => (f.kind === "hole" ? [f.diameter] : []));
  const sizes = [...new Set(holes.map((d) => d.toFixed(3)))]
    .sort()
    .map((d) => `${holes.filter((h) => h.toFixed(3) === d).length}× Ø${inches(Number(d))}`);
  const cutouts = plate.features.filter((f) => f.kind === "cutout").length;
  const pockets = new Map<string, { depth: number; count: number }>();
  for (const f of plate.features) {
    if (f.kind !== "pocket") continue;
    const depth = plate.thickness - f.floor;
    const layer = pocketLayer(depth);
    pockets.set(layer, { depth, count: (pockets.get(layer)?.count ?? 0) + 1 });
  }
  const rows: { layer: string; color: string; contents: string }[] = [
    {
      layer: "OUTLINE",
      color: LAYER_COLOR.outline,
      contents: `Outside profile, ${inches(plate.thickness)} thick`,
    },
    ...(holes.length
      ? [{ layer: "HOLES", color: LAYER_COLOR.hole, contents: sizes.join(", ") }]
      : []),
    ...(cutouts
      ? [
          {
            layer: "CUTOUTS",
            color: LAYER_COLOR.cutout,
            contents: `${cutouts} through opening${cutouts === 1 ? "" : "s"}`,
          },
        ]
      : []),
    ...[...pockets].map(([layer, { depth, count }]) => ({
      layer,
      color: LAYER_COLOR.pocket,
      contents: `${count} pocket${count === 1 ? "" : "s"}, floor ${inches(depth)} below the top`,
    })),
  ];
  return (
    <div className="px-3 py-2.5" data-testid="cad-cam-layers">
      <div className="mb-1.5 text-xs text-muted-foreground">DXF layers · R12, inches</div>
      <table className="w-full border-collapse text-xs">
        <tbody>
          {rows.map((row) => (
            <tr key={row.layer} className="border-t border-border/60">
              <td className="py-1.5 pr-3 font-mono whitespace-nowrap">
                <span
                  aria-hidden
                  className="mr-1.5 inline-block size-2 rounded-full"
                  style={{ background: row.color }}
                />
                {row.layer}
              </td>
              <td className="py-1.5 text-muted-foreground">{row.contents}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

/** A closed SVG path in plate inches, y flipped so the plate reads upright. */
const svgPath = (path: readonly Vec2[]) =>
  `M${path.map(([x, y]) => `${x.toFixed(4)} ${(-y).toFixed(4)}`).join("L")}Z`;

/** Inches the way a shop writes them: .250", 1.500". */
const inches = (value: number) => `${value.toFixed(3).replace(/^0\./, ".")}"`;
