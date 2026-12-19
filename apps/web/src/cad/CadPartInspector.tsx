import type {
  CadComment,
  CadSnapshotManifest,
  CadSnapshotNode,
  CadViewState,
} from "@cadsense/contracts";
import { indexCadSnapshot, revealCadOccurrences } from "@cadsense/shared/cadScene";
import type { ReactNode } from "react";
import {
  BoundingBoxIcon,
  CaretLeftIcon,
  CrosshairIcon,
  EyeIcon,
  EyeSlashIcon,
  IntersectIcon,
  PartDrawingIcon,
  XIcon,
} from "~/lib/icons";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { SeverityBadge } from "./CadCommentsCard";
import { partName } from "./drawing/drawingModel";

/** A snapshot's hierarchy plus each source part's placed copies, built once per manifest. */
export const cadPartCatalog = (manifest: CadSnapshotManifest) => {
  const index = indexCadSnapshot(manifest);
  const instances = new Map<string, CadSnapshotNode[]>();
  for (const node of manifest.nodes) {
    if (node.kind !== "part" || node.suppressed || node.sourcePartKey === null) continue;
    const copies = instances.get(node.sourcePartKey) ?? [];
    copies.push(node);
    instances.set(node.sourcePartKey, copies);
  }
  return { index, instances };
};
export type CadPartCatalog = ReturnType<typeof cadPartCatalog>;

/**
 * What the inspector and the hover readout show for a part occurrence, read from the snapshot.
 * `extents` is the part's size along its own frame's axes in meters, which only the loaded
 * geometry knows (CadSceneRenderer.partExtents). Null for anything but a part.
 */
export const cadPartDetails = (
  catalog: CadPartCatalog,
  id: string,
  extents: readonly [number, number, number] | null,
) => {
  const node = catalog.index.nodes.get(id);
  if (node?.kind !== "part") return null;
  const part =
    node.sourcePartKey === null ? undefined : catalog.index.parts.get(node.sourcePartKey);
  const path: string[] = [];
  for (let parent = node.parentId; parent !== null; ) {
    const ancestor = catalog.index.nodes.get(parent);
    if (!ancestor || path.length >= 128) break;
    path.unshift(ancestor.name);
    parent = ancestor.parentId;
  }
  const metadata = part?.metadata ?? null;
  const density = metadata?.material?.properties?.find((property) =>
    /density/i.test(property.name ?? property.displayName ?? ""),
  );
  return {
    id,
    name: partName(node),
    path,
    material: metadata?.material?.displayName ?? null,
    density: density?.value ? `${density.value} ${density.units ?? ""}`.trim() : null,
    massKg: metadata?.massKg ?? null,
    extents,
    partId: part?.source.partId ?? null,
    configuration: part?.source.configuration ?? null,
    bodyType: metadata?.bodyType ?? null,
    appearance: metadata?.appearance?.color ?? null,
    instances:
      node.sourcePartKey === null ? [node] : (catalog.instances.get(node.sourcePartKey) ?? [node]),
  };
};
export type CadPartDetails = NonNullable<ReturnType<typeof cadPartDetails>>;

const METERS_PER_INCH = 0.0254;
const POUNDS_PER_KG = 2.20462;
/** "24.50 × 0.58 × 0.50 in", largest first, so stock reads as length then section. */
const formatSize = (extents: readonly number[], unit: "in" | "mm") => {
  const sorted = extents.toSorted((a, b) => b - a);
  return `${sorted
    .map((meters) =>
      unit === "in" ? (meters / METERS_PER_INCH).toFixed(2) : (meters * 1000).toFixed(1),
    )
    .join(" × ")} ${unit}`;
};
/** Pounds first (ounces under a tenth of a pound), then grams or kilograms. */
const formatMass = (kg: number) => {
  const pounds = kg * POUNDS_PER_KG;
  return {
    imperial:
      pounds < 0.1 ? `${(pounds * 16).toFixed(2)} oz` : `${pounds.toFixed(pounds < 10 ? 2 : 1)} lb`,
    metric: kg < 1 ? `${(kg * 1000).toFixed(kg < 0.01 ? 1 : 0)} g` : `${kg.toFixed(2)} kg`,
  };
};
const instanceCount = (details: CadPartDetails) =>
  details.instances.length > 1 ? `${details.instances.length} instances` : null;

/** One line about the part under the pointer, shown above the camera toolbar. */
export function CadPartReadout({
  details,
  compact,
}: {
  details: CadPartDetails;
  compact: boolean;
}) {
  const facts = [
    details.material,
    details.massKg === null ? null : formatMass(details.massKg).imperial,
    details.extents ? formatSize(details.extents, "in") : null,
    instanceCount(details),
  ].filter((fact): fact is string => fact !== null);
  return (
    <div
      role="status"
      aria-label="Part under the pointer"
      className={cn(
        "pointer-events-none absolute left-3 z-20 flex max-w-[calc(100%-24px)] items-center gap-2 overflow-hidden rounded-md border bg-popover/90 px-2.5 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md backdrop-blur-sm",
        compact ? "bottom-3" : "bottom-16",
      )}
    >
      <span className="font-medium">{details.name}</span>
      {facts.map((fact) => (
        <span key={fact} className="flex items-center gap-2 text-muted-foreground">
          <span aria-hidden className="h-3 w-px bg-border" />
          {fact}
        </span>
      ))}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="border-b px-3.5 py-3 last:border-b-0">
      <h3 className="mb-2 text-[11px] font-semibold tracking-wide text-muted-foreground/80 uppercase">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** A label and value row. A missing value says why in muted text, so an empty row never hides. */
function Fact({ label, value, missing }: { label: string; value: ReactNode; missing?: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 tabular-nums">
        {value ?? <span className="text-muted-foreground">{missing ?? "—"}</span>}
      </dd>
    </>
  );
}

/**
 * The part inspector: the selected part's properties, its other instances, its open comments,
 * and the view actions the component tree offers. It fills the viewer's side column (docked) or
 * a card over the viewport (narrow), taking turns there with the comments list.
 */
export function CadPartInspector({
  catalog,
  details,
  view,
  disabled,
  comments,
  openCommentCount,
  onChange,
  onSelect,
  onClose,
  onShowComments,
  onChooseComment,
  onOpenDrawing,
}: {
  catalog: CadPartCatalog;
  /** Null while nothing is selected. */
  details: CadPartDetails | null;
  view: CadViewState;
  disabled: boolean;
  /** Open comments on this revision that point at the selected part. */
  comments: readonly CadComment[];
  openCommentCount: number;
  onChange: (view: CadViewState) => void;
  onSelect: (occurrenceId: string) => void;
  onClose: () => void;
  onShowComments: () => void;
  onChooseComment: (comment: CadComment) => void;
  onOpenDrawing: (occurrenceIds: string[], title: string) => void;
}) {
  const id = details?.id;
  const visible = id ? catalog.index.visible(view).get(id) !== false : true;
  const ghosted = id ? (view.ghost?.occurrenceIds ?? []).includes(id) : false;
  const mass = details?.massKg == null ? null : formatMass(details.massKg);
  const actions = id
    ? [
        {
          label: "Isolate",
          icon: <BoundingBoxIcon />,
          pressed: undefined,
          run: () =>
            onChange({
              ...view,
              visibility: revealCadOccurrences(catalog.index, view, [id]),
              isolatedOccurrenceIds: [id],
              camera: { kind: "preset", preset: "isometric", fit: [id] },
            }),
        },
        {
          label: visible ? "Hide" : "Show",
          icon: visible ? <EyeSlashIcon /> : <EyeIcon />,
          pressed: undefined,
          run: () =>
            onChange({
              ...view,
              visibility: visible
                ? { ...view.visibility, [id]: false }
                : revealCadOccurrences(catalog.index, view, [id]),
              isolatedOccurrenceIds: [],
            }),
        },
        {
          label: "Ghost",
          icon: <IntersectIcon />,
          pressed: ghosted,
          run: () =>
            onChange({
              ...view,
              ghost: ghosted ? null : { occurrenceIds: [id], opacity: 0.2 },
            }),
        },
      ]
    : [];
  return (
    <div
      aria-label="Part details"
      className="flex min-h-0 flex-1 flex-col text-[13px] text-popover-foreground"
    >
      <div className="flex shrink-0 items-center gap-1 border-b ps-1.5 pe-1.5 py-1.5">
        <Button size="compact" variant="ghost" onClick={onShowComments}>
          <CaretLeftIcon />
          Comments
          {openCommentCount > 0 && (
            <span className="tabular-nums text-muted-foreground">{openCommentCount}</span>
          )}
        </Button>
        <span className="flex-1" />
        <Button size="icon-sm" variant="ghost" aria-label="Close part details" onClick={onClose}>
          <XIcon className="size-4" />
        </Button>
      </div>
      {details && id ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <header className="border-b px-3.5 pt-3 pb-3">
            <h2 className="text-[15px] font-semibold break-words">{details.name}</h2>
            {details.path.length > 0 && (
              <p className="text-xs break-words text-muted-foreground">
                {details.path.join(" › ")}
              </p>
            )}
            <div className="mt-2.5 flex flex-wrap gap-1">
              {actions.map((action) => (
                <Button
                  key={action.label}
                  size="compact"
                  variant="outline"
                  aria-pressed={action.pressed}
                  disabled={disabled}
                  className="aria-pressed:bg-accent"
                  onClick={action.run}
                >
                  {action.icon}
                  {action.label}
                </Button>
              ))}
              <Button
                size="compact"
                variant="outline"
                onClick={() => onOpenDrawing([id], details.name)}
              >
                <PartDrawingIcon />
                Drawing
              </Button>
            </div>
          </header>
          <Section title="Physical">
            <dl className="grid grid-cols-[96px_1fr] gap-x-2.5 gap-y-1">
              <Fact label="Material" value={details.material} missing="None set" />
              {details.density && <Fact label="Density" value={details.density} />}
              <Fact
                label="Mass"
                value={
                  mass && (
                    <>
                      {mass.imperial} <span className="text-muted-foreground">{mass.metric}</span>
                    </>
                  )
                }
                missing="Not in this model's data"
              />
              <Fact
                label="Size"
                value={
                  details.extents && (
                    <>
                      {formatSize(details.extents, "in")}
                      <span className="block text-xs text-muted-foreground">
                        {formatSize(details.extents, "mm")}
                      </span>
                    </>
                  )
                }
                missing="No geometry"
              />
            </dl>
          </Section>
          <Section title="Source">
            <dl className="grid grid-cols-[96px_1fr] gap-x-2.5 gap-y-1">
              <Fact
                label="Part ID"
                value={
                  details.partId && <span className="font-mono text-xs">{details.partId}</span>
                }
              />
              <Fact label="Configuration" value={details.configuration || "Default"} />
              {details.bodyType && details.bodyType !== "solid" && (
                <Fact label="Body" value={details.bodyType} />
              )}
              {details.appearance && (
                <Fact
                  label="Appearance"
                  value={
                    <span className="flex items-center gap-1.5">
                      <span
                        aria-hidden
                        className="size-3 rounded-[3px] border"
                        style={{
                          background: `rgb(${details.appearance.red} ${details.appearance.green} ${details.appearance.blue})`,
                        }}
                      />
                      {details.appearance.red}, {details.appearance.green},{" "}
                      {details.appearance.blue}
                    </span>
                  }
                />
              )}
            </dl>
          </Section>
          {details.instances.length > 1 && (
            <Section title={instanceCount(details) ?? ""}>
              <ul className="-mx-1.5">
                {details.instances.map((instance, ordinal) => (
                  <li key={instance.id}>
                    <button
                      type="button"
                      aria-current={instance.id === id || undefined}
                      onClick={() => onSelect(instance.id)}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-accent aria-current:bg-accent"
                    >
                      {/* Instances can share a name exactly (STEP files), so each gets a number. */}
                      <span className="w-4 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                        {ordinal + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{instance.name}</span>
                      {instance.id === id ? (
                        <span className="text-xs text-muted-foreground">this one</span>
                      ) : (
                        <CrosshairIcon className="size-3.5 text-muted-foreground" />
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {comments.length > 0 && (
            <Section title="Comments on this part">
              <ul className="-mx-1.5 space-y-1">
                {comments.map((comment) => (
                  <li key={comment.id}>
                    <button
                      type="button"
                      onClick={() => onChooseComment(comment)}
                      className="flex w-full cursor-pointer items-start gap-2 rounded-md px-1.5 py-1.5 text-left hover:bg-accent"
                    >
                      <span className="flex w-5 shrink-0 pt-px">
                        <SeverityBadge comment={comment} />
                      </span>
                      <span className="min-w-0 flex-1 line-clamp-2">{comment.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>
      ) : (
        <p className="p-3.5 text-[13px] text-muted-foreground">
          Click a part in the model to see its details. Esc closes this panel.
        </p>
      )}
    </div>
  );
}
