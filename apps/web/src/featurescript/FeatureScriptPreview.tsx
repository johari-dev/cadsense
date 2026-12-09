import type {
  CadFeatureScriptPreviewStep,
  EnvironmentId,
  FeatureScriptDialogInput,
  FeatureScriptDialogItemInput,
  FeatureScriptFailure,
  FeatureScriptManipulatorChange,
  FeatureScriptNotice,
  FeatureScriptPanelPreview,
  FeatureScriptPreviewStatus,
} from "@cadsense/contracts";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CaretDownIcon as ChevronDownIcon,
  WarningCircleIcon as CircleAlertIcon,
  CodeIcon as Code2Icon,
  BoundingBoxIcon,
  CrosshairIcon,
  CubeIcon,
  EyeIcon,
  FileCodeIcon,
  FrameCornersIcon as FocusIcon,
  InfoIcon,
  ChatIcon as MessageSquareIcon,
  PlusIcon,
  ArrowCounterClockwiseIcon as RotateCcwIcon,
  WarningIcon as TriangleAlertIcon,
  XIcon,
} from "~/lib/icons";
import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ChunkLoadBoundary, lazyChunk } from "../components/ChunkLoadBoundary";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { cn } from "../lib/utils";
import {
  inputExpression,
  faceAt,
  newPickId,
  pickKind,
  pickQuery,
  pointExpression,
  unionQuery,
  type PickHit,
  type PickKind,
} from "./featureScriptDialog";
import {
  inputsChanged,
  withBase,
  withDefaultInputs,
  withoutInputs,
  withTouched,
  withValue,
  type FeatureScriptFileSettings,
  type FeatureScriptListItem,
} from "./featureScriptPanelStore";
import {
  featureList,
  rollbackAt,
  rollbackFromGap,
  rollbackGap,
  type FeatureList,
  type FeatureListRow,
  type Rollback,
} from "./featureScriptFeatureList";
import { manipulatorRow, readManipulator } from "./featureScriptManipulators";
import type { ManipulatorDrag, ViewManipulator } from "./FeatureScriptViewport";
import type {
  FeatureScriptPanelRun,
  FeatureScriptPreviewState,
  FeatureScriptRollbackState,
} from "./useFeatureScriptPreview";

// Loaded on demand: the viewport pulls in three.js, and the chat timeline imports this file's
// helpers, so a static import would put three.js on the app's startup path.
const FeatureScriptViewport = lazyChunk(() =>
  import("./FeatureScriptViewport").then((module) => module.FeatureScriptViewport),
);

/** Shown in place of the 3D preview when its code failed to load. */
function FeatureScriptViewportLoadFailed({ retry }: { readonly retry: () => void }) {
  return (
    <div
      role="alert"
      className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground"
    >
      The 3D preview didn't load.
      <Button size="sm" variant="outline" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

const NO_BASE = "";
const FAILED: ReadonlySet<FeatureScriptPreviewStatus> = new Set(["ERROR", "INVALID", "STOPPED"]);

/**
 * How an INFO or WARNING notice looks: the failure banner's and strip's shapes, in blue or amber.
 * `banner` sits over the model in preview mode, `strip` above the code.
 */
export const NOTICE_TONES = {
  INFO: {
    Icon: InfoIcon,
    icon: "text-info",
    text: "text-info-foreground",
    banner: "border-info/35 bg-[rgba(22,32,46,0.96)]",
    strip: "border-info/25 bg-info/8",
    dot: "bg-info",
  },
  WARNING: {
    Icon: TriangleAlertIcon,
    icon: "text-warning",
    text: "text-warning-foreground",
    banner: "border-warning/35 bg-[rgba(44,36,20,0.96)]",
    strip: "border-warning/25 bg-warning/8",
    dot: "bg-warning",
  },
} as const satisfies Record<FeatureScriptNotice["status"], unknown>;

/**
 * How a row the feature's status blames (its faulty parameters) is outlined: red for an error, as
 * Onshape does, and the notice's tone for INFO and WARNING.
 */
const FAULTY_ROW = {
  ERROR: "rounded-md bg-destructive/8 ring-1 ring-destructive/50 ring-inset",
  WARNING: "rounded-md bg-warning/8 ring-1 ring-warning/50 ring-inset",
  INFO: "rounded-md bg-info/8 ring-1 ring-info/50 ring-inset",
} as const;

/** The dialog row a dragged manipulator drives: the faulty-row outline in the pick color. */
const DRIVEN_ROW = FAULTY_ROW.INFO;

/** The dialog row a manipulator drives, if the dialog shows it; see `manipulatorRow`. */
type DrivenRow = ReturnType<typeof manipulatorRow>;

/** What a dialog row needs to show that the feature's status blames it. */
interface Fault {
  /** The row's outline, from {@link FAULTY_ROW}. */
  readonly row: string;
  /** Errors mark the control invalid too, which the design system draws with a red border. */
  readonly invalid: boolean;
}

/** What to click for each kind of pick; a click elsewhere picks nothing. */
const PICK_HINTS = {
  face: "Click a face",
  faceOrEdge: "Click a face, or on an edge",
  edge: "Click on an edge",
  vertex: "Click on a corner",
  body: "Click a part",
} as const satisfies Record<PickKind, string>;

/** `−1,425.5 mm³`, with a real minus sign. */
export function formatVolumeChange(mm3: number): string {
  const rounded = Math.round(mm3 * 10) / 10;
  const magnitude = Math.abs(rounded).toLocaleString(undefined, { maximumFractionDigits: 1 });
  return `${rounded < 0 ? "−" : rounded > 0 ? "+" : ""}${magnitude} mm³`;
}

/** `61,125 mm³`. */
const formatVolume = (mm3: number) =>
  `${(Math.round(mm3 * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 })} mm³`;

/** `bolt-circle.fs:41`, or just the message's file when it has no line. */
export function failureLocationLabel(failure: FeatureScriptFailure): string | null {
  const location = failure.location;
  return location ? `${location.path.split("/").at(-1)}:${location.line}` : null;
}

/** A status chip: a colored dot, the status, and how long the run took. */
export function FeatureScriptStatusPill(props: {
  readonly run: FeatureScriptPreviewState;
  readonly className?: string;
}) {
  const { latest, running, error } = props.run;
  const status = error ? "ERROR" : latest?.status;
  if (!status && !running) return null;
  const failed = status !== undefined && FAILED.has(status);
  return (
    <span
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] font-medium",
        failed ? "bg-destructive/12 text-destructive-foreground" : "bg-muted text-foreground",
        props.className,
      )}
      data-testid="featurescript-status"
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          running
            ? "bg-muted-foreground/60"
            : failed
              ? "bg-destructive"
              : status === "WARNING" || status === "INFO"
                ? NOTICE_TONES[status].dot
                : "bg-success",
        )}
      />
      {running ? "Running" : status}
      {!running && latest && !failed && latest.elapsedMs > 0 ? (
        <span className="font-normal text-muted-foreground">
          {(latest.elapsedMs / 1000).toFixed(2)} s
        </span>
      ) : null}
    </span>
  );
}

/** The markdown-style switch between the script and its preview. */
export function FeatureScriptModeToggle(props: {
  readonly mode: FeatureScriptFileSettings["mode"];
  readonly onChange: (mode: FeatureScriptFileSettings["mode"]) => void;
}) {
  return (
    <ToggleGroup
      variant="segmented"
      value={[props.mode]}
      onValueChange={(value) => {
        const next = value[0];
        if (next === "code" || next === "preview") props.onChange(next);
      }}
      aria-label="Show the script or its preview"
    >
      <Toggle value="code" aria-label="Show code">
        <Code2Icon className="size-3.5" />
        Code
      </Toggle>
      <Toggle value="preview" aria-label="Show preview">
        <EyeIcon className="size-3.5" />
        Preview
      </Toggle>
    </ToggleGroup>
  );
}

export interface FeatureScriptPreviewProps {
  readonly environmentId: EnvironmentId;
  readonly path: string;
  readonly run: FeatureScriptPreviewState;
  readonly settings: FeatureScriptFileSettings;
  readonly updateSettings: (
    change: (current: FeatureScriptFileSettings) => FeatureScriptFileSettings,
  ) => void;
  /** STEP files in the workspace, for the base picker. */
  readonly stepFiles: readonly string[];
  /** The base the run used: the setting, or the workspace's only STEP. */
  readonly base: string | null;
  readonly onShowLine: (path: string, line: number) => void;
  readonly onAskAgent: (failure: FeatureScriptFailure) => void;
  /** A manipulator was dragged and released: run its change. */
  readonly onManipulate: (change: FeatureScriptManipulatorChange) => void;
  /** Where the rail's rollback bar is, and the run of the model there. */
  readonly rollback: Rollback;
  readonly rolledBack: FeatureScriptRollbackState;
  readonly onRollback: (rollback: Rollback) => void;
  /** An earlier step was clicked in the rail: open its file. */
  readonly onOpenStep: (index: number) => void;
}

/** Where an input's value lives: a top-level input, or an input inside one item of a list. */
type InputSlot =
  | { readonly input: string }
  | { readonly input: string; readonly list: string; readonly item: string };

/** The input being picked for, and what a click gives it. */
type PickTarget = { readonly slot: InputSlot } & NonNullable<ReturnType<typeof pickKind>>;

const sameSlot = (a: InputSlot, b: InputSlot) =>
  a.input === b.input &&
  ("list" in a ? a.list : null) === ("list" in b ? b.list : null) &&
  ("item" in a ? a.item : null) === ("item" in b ? b.item : null);

/**
 * `settings` with `change` applied to the values that hold `slot`, and the input (or its list)
 * marked as set by the person, so the run takes it even if its text didn't change.
 */
function updateSlot(
  settings: FeatureScriptFileSettings,
  slot: InputSlot,
  change: <Values extends FeatureScriptListItem | FeatureScriptFileSettings>(
    values: Values,
  ) => Values,
): FeatureScriptFileSettings {
  if (!("list" in slot)) return withTouched(change(settings), slot.input);
  const items = settings.lists?.[slot.list] ?? [];
  // The item may have gone since (removed, or the list reset); nothing to change then.
  if (!items.some((item) => item.key === slot.item)) return settings;
  return withTouched(
    {
      ...settings,
      lists: {
        ...settings.lists,
        [slot.list]: items.map((item) => (item.key === slot.item ? change(item) : item)),
      },
    },
    slot.list,
  );
}

/** The values that hold `slot`, if its list item still exists. */
function slotValues(settings: FeatureScriptFileSettings, slot: InputSlot) {
  if (!("list" in slot)) return settings;
  return settings.lists?.[slot.list]?.find((item) => item.key === slot.item) ?? null;
}

/**
 * Preview mode for a `.fs` file: the model after the feature (its faces in amber, entities it marked
 * as errors in red) with an Onshape-style dialog over it. Changing an input runs the preview again.
 * A failure keeps the last good model on screen, greyed out, under the cause and a link to its
 * line, unless it marked error entities, which show on its own model.
 *
 * A rail of features sits left of the dialog, as Onshape's feature list: std's default geometry,
 * the base, the agent's earlier steps and the feature. Its rollback bar shows the model before a
 * step; setting an input (or picking) rolls forward to the end again, as editing a feature does.
 */
export function FeatureScriptPreview(props: FeatureScriptPreviewProps) {
  const { run, settings, updateSettings, onRollback } = props;
  const { latest, lastGood } = run;
  const rolled = props.rollback !== null;
  const rolledRun = rolled ? props.rolledBack.latest : null;
  // Greyed out until the model at the bar's place is in.
  const rollingBack = rolled && (rolledRun === null || rolledRun.rollback !== props.rollback);
  const runFailure: FeatureScriptFailure | null = run.error
    ? { message: run.error, location: null, unsupported: false }
    : (latest?.failure ?? null);
  // Rolled back, the feature didn't run: only an earlier step can fail.
  const failure: FeatureScriptFailure | null = !rolled
    ? runFailure
    : props.rolledBack.error
      ? { message: props.rolledBack.error, location: null, unsupported: false }
      : (rolledRun?.failure ?? null);
  const failed = run.error !== null || (latest !== null && FAILED.has(latest.status));
  // A failure that marked entities in red shows them on its own (rolled-back) model, as Onshape
  // does; any other failure shows the last good model.
  const marksErrors = latest !== null && latest.errorEntities > 0 && latest.model !== null;
  const shown = failed && lastGood && !marksErrors ? lastGood : (latest ?? lastGood);
  const stale = shown !== null && shown !== latest;
  // The newest run's dialog, or the last good one while the script doesn't load.
  const dialog = latest && latest.features.length > 0 ? latest : lastGood;
  const [view, setView] = useState<"after" | "before">("after");
  const [picking, setPicking] = useState<PickTarget | null>(null);
  const [fitRequest, setFitRequest] = useState(0);
  const [missingModel, setMissingModel] = useState<string | null>(null);
  const before = rolled ? null : (shown?.model?.before ?? null);
  const showing =
    (picking !== null && before) || (view === "before" && before) ? "before" : "after";
  // Rolled back, the model at the bar, or the preview's (greyed) until the first one is in.
  const model = rolledRun ? rolledRun.model : (shown?.model ?? null);
  const dialogShown = dialog !== null && (dialog.inputs.length > 0 || dialog.features.length > 1);
  const earlier = settings.before ?? [];
  const typeName = dialog
    ? (dialog.features.find((feature) => feature.name === dialog.feature)?.typeName ??
      dialog.feature)
    : null;
  const list = featureList({
    before: earlier,
    path: props.path,
    featureName: typeName ?? props.path.split("/").at(-1) ?? props.path,
    run: latest,
    rollback: props.rollback,
  });
  // The latest run's manipulators, drawn while its dialog is open on its own model, as Onshape
  // draws them; not over a greyed last good run, the model before, a rollback, or while picking.
  const isPicking = picking !== null;
  const manipulators = useMemo(
    (): readonly (ViewManipulator & { readonly row: DrivenRow })[] =>
      latest && shown === latest && dialogShown && !isPicking && showing === "after" && !rolled
        ? latest.manipulators.flatMap((fields) => {
            const manipulator = readManipulator(fields);
            if (!manipulator) return [];
            const row = manipulatorRow(manipulator, latest.inputs, latest.listKeys);
            return [{ manipulator, row, name: row && "input" in row ? row.name : null }];
          })
        : [],
    [latest, shown, dialogShown, isPicking, showing, rolled],
  );
  const [dragging, setDragging] = useState<(ManipulatorDrag & { readonly row: DrivenRow }) | null>(
    null,
  );

  useEffect(() => {
    if (picking === null) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPicking(null);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [picking]);

  /** Changes the dialog's inputs, which rolls the bar forward to the feature they're for. */
  const editInputs = (
    change: (current: FeatureScriptFileSettings) => FeatureScriptFileSettings,
  ) => {
    onRollback(null);
    updateSettings(change);
  };
  const setParameter = (slot: InputSlot, expression: string | null) =>
    editInputs((current) =>
      updateSlot(current, slot, (values) => withValue(values, slot.input, expression)),
    );
  const pick = (hit: PickHit, add: boolean) => {
    if (picking === null) return;
    const target = picking;
    const { input } = target.slot;
    const picked = target.kind === "point" ? null : pickQuery(target.kind, hit);
    // Not on what the input takes (off an edge for an edge input): nothing is picked.
    if (target.kind !== "point" && picked === null) return;
    editInputs((current) =>
      updateSlot(current, target.slot, (values) => {
        if (picked) {
          const earlier = values.queries?.[input] ?? (values.picks[input] ?? []).map(faceAt);
          const queries = add ? [...earlier, picked.query] : [picked.query];
          const points = add ? [...(values.picks[input] ?? []), picked.at] : [picked.at];
          return withValue(values, input, unionQuery(queries), { picks: points, queries });
        }
        const connector = { id: newPickId(), origin: hit.point, zAxis: hit.normal };
        const connectors = add ? [...(values.points?.[input] ?? []), connector] : [connector];
        return withValue(values, input, pointExpression(connectors.map((point) => point.id)), {
          picks: connectors.map((point) => point.origin),
          points: connectors,
        });
      }),
    );
    if (!add) setPicking(null);
  };
  const updateList = (
    list: string,
    change: (items: readonly FeatureScriptListItem[]) => readonly FeatureScriptListItem[],
  ) =>
    editInputs((current) => {
      // A list set as one expression (by the agent) starts over as items.
      const { [list]: _expression, ...parameters } = current.parameters;
      return withTouched(
        {
          ...current,
          parameters,
          lists: { ...current.lists, [list]: change(current.lists?.[list] ?? []) },
        },
        list,
      );
    });
  const resetInputs = () => {
    setPicking(null);
    editInputs(withoutInputs);
  };
  const allPicks = [
    ...Object.values(settings.picks),
    ...Object.values(settings.lists ?? {}).flatMap((items) =>
      items.flatMap((item) => Object.values(item.picks)),
    ),
  ].flat();
  const emptyMessage =
    missingModel !== null && missingModel === model?.[showing]
      ? "This run's model isn't available anymore. Save or change an input to run it again."
      : rolledRun && !rollingBack && !rolledRun.model?.after
        ? `There's nothing to show before ${list.rolledBackBefore}.`
        : !model
          ? run.running
            ? "Running the feature…"
            : latest && !failed
              ? "The feature ran but made no geometry. Pick a base STEP below, or set its inputs."
              : null
          : showing === "after" && model.after === null && !rolled
            ? "Nothing is left after the feature. Before shows what it started from."
            : null;

  return (
    <div className="@container/fspanel relative min-h-0 flex-1 overflow-hidden bg-[#141414]">
      {/* The rail is a column of its own, as Onshape's feature list, so the model centers in the
          room right of it and the dialog sits over the model as before. */}
      <div className="absolute inset-0 flex">
        <FeatureRail
          list={list}
          base={props.base}
          rollback={props.rollback}
          onRollback={onRollback}
          onOpenStep={props.onOpenStep}
          onDropEarlier={() => {
            onRollback(null);
            updateSettings(({ before: _before, ...current }) => current);
          }}
        />
        <div className="relative min-w-0 flex-1">
          {/* A viewport chunk that fails to load must not take down the app. Other errors still
              reach the app's error view. */}
          <ChunkLoadBoundary fallback={FeatureScriptViewportLoadFailed}>
            <Suspense fallback={null}>
              <FeatureScriptViewport
                environmentId={props.environmentId}
                after={model?.after ?? null}
                before={before}
                show={showing}
                stale={rolled ? rollingBack : stale}
                picking={picking !== null}
                onPick={pick}
                picks={allPicks}
                fitRequest={fitRequest}
                onLoadFailed={setMissingModel}
                manipulators={manipulators}
                onDrag={(drag) =>
                  setDragging(
                    drag && {
                      ...drag,
                      row:
                        manipulators.find((drawn) => drawn.manipulator.key === drag.key)?.row ??
                        null,
                    },
                  )
                }
                onRelease={(manipulator, changes) =>
                  props.onManipulate({
                    key: manipulator.key,
                    manipulator: manipulator.expression,
                    changes,
                  })
                }
              />
            </Suspense>
          </ChunkLoadBoundary>
          {dragging ? (
            <span
              className="pointer-events-none absolute rounded-md border border-border bg-background/92 px-1.5 py-0.5 text-[11px] whitespace-nowrap text-foreground"
              style={{ left: dragging.at[0] + 14, top: dragging.at[1] - 30 }}
              data-testid="featurescript-manipulator-value"
            >
              {dragging.label}
            </span>
          ) : null}
          {emptyMessage ? (
            <div className="absolute inset-0 flex items-center justify-center px-8 text-center text-xs text-muted-foreground">
              {emptyMessage}
            </div>
          ) : null}
          {dialog && dialogShown ? (
            <FeatureDialog
              preview={dialog}
              typeName={typeName}
              settings={settings}
              picking={picking}
              driven={dragging?.row ?? null}
              onPick={(target) => {
                // Picks land on the model before the feature, so roll forward to it.
                onRollback(null);
                setPicking((current) =>
                  current !== null && sameSlot(current.slot, target.slot) ? null : target,
                );
              }}
              onSetParameter={setParameter}
              onList={(list, change) => {
                // Picking for an item that's removed would land nowhere; stop.
                setPicking((current) =>
                  current && "list" in current.slot && current.slot.list === list ? null : current,
                );
                updateList(list, change);
              }}
              onFeature={(feature) => {
                setPicking(null);
                editInputs((current) => ({ ...withDefaultInputs(current), feature }));
              }}
              onReset={() => {
                setPicking(null);
                editInputs(withDefaultInputs);
              }}
            />
          ) : null}
          {stale && !rolled ? (
            <span className="absolute top-2.5 right-2.5 inline-flex h-6 items-center rounded-md border border-border bg-background/90 px-2 text-[11px] text-muted-foreground">
              Last good run
            </span>
          ) : null}
          {picking !== null ? (
            <div className="absolute top-2.5 right-2.5 max-w-56 rounded-md border border-info/40 bg-background/90 px-2 py-1 text-[11px] text-foreground">
              {picking.kind === "point"
                ? "Click where the point goes. Its Z axis points out of the face you click."
                : `${PICK_HINTS[picking.kind]}${showing === "before" ? " on the model before the feature" : ""}.`}{" "}
              Shift adds more. Esc stops.
            </div>
          ) : null}
        </div>
      </div>
      <div className="absolute inset-x-2.5 bottom-2.5 flex flex-col gap-2">
        {failure ? (
          <FailureBanner
            failure={failure}
            path={props.path}
            onShowLine={props.onShowLine}
            onAskAgent={props.onAskAgent}
            // A bad input or a renamed feature can fail before there's a dialog to fix it in.
            {...(inputsChanged(settings) ? { onResetInputs: resetInputs } : {})}
          />
        ) : null}
        {/* A notice can come with a failure: error entities it couldn't draw, say. */}
        {latest?.notice && !rolled ? <NoticeBanner notice={latest.notice} /> : null}
        <Footer
          preview={latest}
          failed={failed}
          rolledBack={
            rolled
              ? {
                  before: list.rolledBackBefore ?? "",
                  volumeMm3:
                    rolledRun && !rollingBack
                      ? rolledRun.solids.reduce((sum, solid) => sum + solid.volumeMm3, 0)
                      : null,
                }
              : null
          }
          onRollForward={() => onRollback(null)}
          base={props.base}
          stepFiles={props.stepFiles}
          // Picked faces and points belong to the old base; nearest-face queries would quietly
          // land on the new one's, so the picks go with it.
          onBase={(base) => {
            setPicking(null);
            updateSettings((current) => withBase(current, base));
          }}
          earlier={earlier}
          onDropEarlier={() => {
            onRollback(null);
            updateSettings(({ before: _before, ...current }) => current);
          }}
          view={before ? showing : null}
          onView={setView}
          onFit={() => setFitRequest((count) => count + 1)}
          dragging={dragging ? (dragging.row?.name ?? dragging.key) : null}
        />
      </div>
    </div>
  );
}

/** A step's status dot in the rail, in the status pill's colors; NOT_RUN is hollow. */
const STEP_DOT = {
  OK: "bg-success",
  INFO: NOTICE_TONES.INFO.dot,
  WARNING: NOTICE_TONES.WARNING.dot,
  ERROR: "bg-destructive",
  NOT_RUN: "border border-muted-foreground/70",
} as const satisfies Record<NonNullable<FeatureListRow["status"]>, string>;

/** std's default geometry, which every Part Studio starts with. */
const DEFAULT_GEOMETRY = [
  { name: "Origin", Icon: CrosshairIcon },
  { name: "Top", Icon: BoundingBoxIcon },
  { name: "Front", Icon: BoundingBoxIcon },
  { name: "Right", Icon: BoundingBoxIcon },
] as const;

/**
 * The feature list, as Onshape's: default geometry (dimmed), the base, the agent's earlier steps
 * (each opens its file) and the previewed feature, selected. The rollback bar under them drags
 * (or steps with the arrow keys) to show the model before a step, and drops back at the end to
 * preview again. Hidden when the panel is too narrow to keep the model its room.
 */
function FeatureRail(props: {
  readonly list: FeatureList;
  readonly base: string | null;
  readonly rollback: Rollback;
  readonly onRollback: (rollback: Rollback) => void;
  readonly onOpenStep: (index: number) => void;
  readonly onDropEarlier: () => void;
}) {
  const { list } = props;
  const count = list.steps.length;
  const rowsRef = useRef<HTMLDivElement>(null);
  /** The bar's gap while it's dragged; it's committed on release. */
  const [dragGap, setDragGap] = useState<number | null>(null);
  const dragging = dragGap !== null;
  const gap = dragGap ?? rollbackGap(props.rollback, count);
  const onRollbackRef = useRef(props.onRollback);
  onRollbackRef.current = props.onRollback;
  // The bar renders where it sits, so a key that moves it would drop its focus.
  const keepFocus = useRef(false);
  useEffect(() => {
    if (!dragging) return;
    /** The gap under the pointer: below every row whose middle is above it. */
    const gapAt = (event: PointerEvent) => {
      const rows = rowsRef.current?.querySelectorAll<HTMLElement>("[data-rollback-row]") ?? [];
      const middles = [...rows].map((row) => {
        const box = row.getBoundingClientRect();
        return box.top + box.height / 2;
      });
      return rollbackGap(rollbackAt(event.clientY, middles), count);
    };
    const move = (event: PointerEvent) => setDragGap(gapAt(event));
    const up = (event: PointerEvent) => {
      setDragGap(null);
      onRollbackRef.current(rollbackFromGap(gapAt(event), count));
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDragGap(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("keydown", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("keydown", cancel);
    };
  }, [dragging, count]);
  // The rows as the bar shows them, dimmed below it while it's dragged too.
  const shown = rollbackFromGap(gap, count);
  const dimmed = (index: number) => shown !== null && index >= shown;
  const bar = (
    <div
      ref={(element) => {
        if (!element || !keepFocus.current) return;
        keepFocus.current = false;
        element.focus();
      }}
      role="slider"
      tabIndex={0}
      aria-label="Rollback bar"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={count + 1}
      aria-valuenow={gap}
      aria-valuetext={
        shown === null
          ? "At the end"
          : `Before ${shown < count ? list.steps[shown]!.name : list.feature.name}`
      }
      className="group cursor-row-resize touch-none px-2.5 py-1 outline-none"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        setDragGap(gap);
      }}
      onKeyDown={(event) => {
        const by =
          event.key === "ArrowUp"
            ? -1
            : event.key === "ArrowDown"
              ? 1
              : event.key === "Home"
                ? -gap
                : event.key === "End"
                  ? count + 1 - gap
                  : 0;
        if (by === 0) return;
        event.preventDefault();
        keepFocus.current = true;
        props.onRollback(rollbackFromGap(gap + by, count));
      }}
      data-testid="featurescript-rollback-bar"
    >
      <div className="h-1 rounded-full bg-info group-focus-visible:ring-2 group-focus-visible:ring-info/50 group-focus-visible:ring-offset-1 group-focus-visible:ring-offset-popover" />
    </div>
  );
  const row = "flex h-6.5 w-full min-w-0 items-center gap-1.5 px-2.5 text-left";
  const dot = (status: FeatureListRow["status"]) =>
    status === null ? null : (
      <span
        role="img"
        aria-label={status}
        className={cn("size-1.5 shrink-0 rounded-full", STEP_DOT[status])}
        data-status={status}
      />
    );
  return (
    <div
      className={cn(
        "mt-2.5 ml-2.5 hidden max-h-[calc(100%-7rem)] w-44 shrink-0 flex-col self-start overflow-hidden rounded-xl border border-border bg-popover/95 text-xs shadow-lg @min-[36rem]/fspanel:flex",
        // The app theme no longer defines --info and --success, which bg-info and bg-success
        // read; the rail's selection, bar and dots need them, so it sets its own.
        "[--info:#60a5fa] [--success:#4ade80]",
      )}
      role="group"
      aria-label="Features"
    >
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border pr-1.5 pl-2.5">
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">Features</span>
        {count > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label="Run without the agent's earlier features"
                  onClick={props.onDropEarlier}
                />
              }
            >
              <XIcon />
            </TooltipTrigger>
            <TooltipPopup side="top">Run without the agent's earlier features</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      <div ref={rowsRef} className="min-h-0 overflow-y-auto py-1">
        {DEFAULT_GEOMETRY.map(({ name, Icon }) => (
          <div key={name} className={cn(row, "text-muted-foreground/70")}>
            <Icon className="size-3.5 shrink-0" />
            <span className="truncate">{name}</span>
          </div>
        ))}
        <div className="my-1 h-px bg-border" />
        {props.base ? (
          <Tooltip>
            <TooltipTrigger render={<div className={cn(row, "text-foreground")} />}>
              <CubeIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{props.base.split("/").at(-1)}</span>
            </TooltipTrigger>
            <TooltipPopup side="right">{props.base}</TooltipPopup>
          </Tooltip>
        ) : null}
        {gap === 0 ? bar : null}
        {list.steps.map((step) => (
          <div key={step.index}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className={cn(
                      row,
                      "text-foreground hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none",
                      dimmed(step.index) && "text-muted-foreground/60",
                    )}
                    aria-label={`Open ${step.name}`}
                    onClick={() => props.onOpenStep(step.index)}
                    data-rollback-row
                  />
                }
              >
                <FileCodeIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate">{step.name}</span>
                {dot(step.status)}
              </TooltipTrigger>
              <TooltipPopup side="right" className="max-w-72">
                {step.message ? `${step.status}: ${step.message}` : `Open ${step.step.path}`}
              </TooltipPopup>
            </Tooltip>
            {gap === step.index + 1 ? bar : null}
          </div>
        ))}
        <div
          className={cn(
            row,
            "border-l-2 border-info bg-info/12 pl-2 text-foreground",
            dimmed(count) && "text-muted-foreground/60",
          )}
          aria-current="true"
          data-rollback-row
        >
          <FileCodeIcon className="size-3.5 shrink-0 text-info" />
          <span className="min-w-0 truncate">{list.feature.name}</span>
          {dot(list.feature.status)}
        </div>
        {gap === count + 1 ? bar : null}
      </div>
      <p className="shrink-0 border-t border-border px-2.5 py-1.5 text-[11px] text-muted-foreground">
        Drag the bar to see the model before a step.
      </p>
    </div>
  );
}

function FeatureDialog(props: {
  readonly preview: FeatureScriptPanelRun;
  /** The previewed feature's "Feature Type Name". */
  readonly typeName: string | null;
  readonly settings: FeatureScriptFileSettings;
  readonly picking: PickTarget | null;
  /** The row a dragged manipulator drives, lit up while it's dragged. */
  readonly driven: DrivenRow;
  readonly onPick: (target: PickTarget) => void;
  readonly onSetParameter: (slot: InputSlot, expression: string | null) => void;
  readonly onList: (
    list: string,
    change: (items: readonly FeatureScriptListItem[]) => readonly FeatureScriptListItem[],
  ) => void;
  readonly onFeature: (feature: string) => void;
  readonly onReset: () => void;
}) {
  const [open, setOpen] = useState(true);
  const { preview, settings, typeName } = props;
  const changed =
    Object.keys(settings.parameters).length > 0 || Object.keys(settings.lists ?? {}).length > 0;
  const rows = preview.inputs.filter((input) => input.visible);
  // The rows are the previewed feature's, so they take its own status, not an earlier step's.
  const fault: Fault =
    preview.featureStatus === "WARNING" || preview.featureStatus === "INFO"
      ? { row: FAULTY_ROW[preview.featureStatus], invalid: false }
      : { row: FAULTY_ROW.ERROR, invalid: true };
  const slotPicking = (slot: InputSlot) =>
    props.picking !== null && sameSlot(props.picking.slot, slot);
  const row = (input: FeatureScriptDialogItemInput, slot: InputSlot) => {
    const values = slotValues(settings, slot);
    return (
      <InputRow
        key={input.id}
        input={input}
        fault={fault}
        parameter={values?.parameters[input.id]}
        picks={values?.picks[input.id]?.length ?? 0}
        picking={slotPicking(slot)}
        driven={
          !("list" in slot) &&
          props.driven !== null &&
          "input" in props.driven &&
          props.driven.input === input.id
        }
        onPick={(target) => props.onPick({ slot, ...target })}
        onSet={(expression) => props.onSetParameter(slot, expression)}
      />
    );
  };
  return (
    <div
      className="absolute top-2.5 left-2.5 flex max-h-[calc(100%-7rem)] w-72 max-w-[calc(100%-1.25rem)] flex-col overflow-hidden rounded-xl border border-border bg-popover/95 text-xs shadow-lg"
      aria-label="Feature inputs"
      role="group"
    >
      <div
        className={cn(
          "flex h-9 shrink-0 items-center gap-1.5 px-2.5",
          rows.length > 0 && open && "border-b border-border",
        )}
      >
        {preview.features.length > 1 ? (
          <Select
            value={preview.feature ?? ""}
            onValueChange={(value) => {
              if (typeof value === "string" && value) props.onFeature(value);
            }}
          >
            <SelectTrigger
              variant="ghost"
              size="xs"
              className="-ml-1.5 min-w-0 font-medium"
              aria-label="Feature"
            >
              <SelectValue>{typeName}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {preview.features.map((feature) => (
                <SelectItem key={feature.name} value={feature.name}>
                  {feature.typeName}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : (
          <span className="truncate font-medium text-foreground">{typeName}</span>
        )}
        <span className="flex-1" />
        {rows.length === 0 ? (
          <span className="shrink-0 text-muted-foreground">No inputs</span>
        ) : (
          <>
            {changed && open ? (
              <Button variant="ghost-muted" size="xs" onClick={props.onReset}>
                Reset
              </Button>
            ) : null}
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={open ? "Hide the inputs" : "Show the inputs"}
              aria-expanded={open}
              onClick={() => setOpen((current) => !current)}
            >
              <ChevronDownIcon className={cn("transition-transform", !open && "-rotate-90")} />
            </Button>
          </>
        )}
      </div>
      {open && rows.length > 0 ? (
        <div className="min-h-0 overflow-y-auto py-1">
          {rows.map((input) =>
            input.kind === "array" ? (
              <ListInput
                key={input.id}
                input={input}
                fault={fault}
                runKeys={preview.listKeys[input.id] ?? null}
                items={settings.lists?.[input.id] ?? null}
                expression={settings.parameters[input.id] ?? null}
                driven={
                  props.driven && "list" in props.driven && props.driven.list === input.id
                    ? props.driven
                    : null
                }
                onList={(change) => props.onList(input.id, change)}
                onClearExpression={() => props.onSetParameter({ input: input.id }, null)}
                row={(inner, item) => row(inner, { input: inner.id, list: input.id, item })}
              />
            ) : (
              row(input, { input: input.id })
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A list input, such as a wire's waypoints: items to add, reorder and remove, each with its own
 * inputs. The inputs come from the last run, so a new item fills in once it has run.
 */
function ListInput(props: {
  readonly input: FeatureScriptDialogInput;
  readonly fault: Fault;
  /** The keys of the items the run had, in its order; null when it ran the list as one expression. */
  readonly runKeys: readonly string[] | null;
  /** The items edited here, or null before the first edit. */
  readonly items: readonly FeatureScriptListItem[] | null;
  /** The list set as one expression (by the agent), when it hasn't been edited here. */
  readonly expression: string | null;
  /** The item a dragged manipulator drives, by its key; null for the whole list. */
  readonly driven: { readonly item: string | null } | null;
  readonly onList: (
    change: (items: readonly FeatureScriptListItem[]) => readonly FeatureScriptListItem[],
  ) => void;
  readonly onClearExpression: () => void;
  readonly row: (input: FeatureScriptDialogItemInput, item: string) => ReactNode;
}) {
  const { input } = props;
  const name = input.itemName ?? "Item";
  const add = () =>
    props.onList((items) => [...items, { key: newPickId(), parameters: {}, picks: {} }]);
  const move = (key: string, by: -1 | 1) =>
    props.onList((items) => {
      const from = items.findIndex((item) => item.key === key);
      const to = from + by;
      if (from < 0 || to < 0 || to >= items.length) return items;
      const next = [...items];
      [next[from], next[to]] = [next[to]!, next[from]!];
      return next;
    });
  const remove = (key: string) => props.onList((items) => items.filter((item) => item.key !== key));
  const fromExpression = props.items === null && props.expression !== null;
  return (
    <div
      className={cn(
        "px-2.5 py-1",
        input.faulty && props.fault.row,
        props.driven?.item === null && DRIVEN_ROW,
      )}
      role="group"
      aria-label={input.label}
      aria-invalid={(input.faulty && props.fault.invalid) || undefined}
      data-faulty={input.faulty || undefined}
      data-manipulated={props.driven?.item === null || undefined}
    >
      <div className="flex min-h-8 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{input.label}</span>
        <Button variant="outline" size="xs" onClick={add}>
          <PlusIcon />
          Add {name.toLowerCase()}
        </Button>
      </div>
      {fromExpression ? (
        <div className="flex items-center gap-2 rounded-lg border border-border/70 px-2 py-1.5 text-muted-foreground">
          <span className="min-w-0 flex-1">
            {input.items.length} {input.items.length === 1 ? name.toLowerCase() : "items"} set by
            the agent. Adding one starts the list over.
          </span>
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={`Clear ${input.label}`}
            onClick={props.onClearExpression}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}
      {(props.items ?? []).map((item, index, items) => {
        // The run's values for this item, matched by key: after a move or removal the run's
        // order is the old one until the next run.
        const ran = props.runKeys?.indexOf(item.key) ?? -1;
        const inner = ran >= 0 ? input.items[ran] : undefined;
        const driven = props.driven?.item === item.key;
        return (
          <div
            key={item.key}
            className={cn(
              "mt-1 rounded-lg border border-border/70 bg-background/40",
              driven && "bg-info/8 ring-1 ring-info/50 ring-inset",
            )}
            role="group"
            aria-label={`${name} ${index + 1}`}
            data-manipulated={driven || undefined}
          >
            <div className="flex h-7 items-center gap-0.5 pr-1 pl-2">
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                {name} {index + 1}
              </span>
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={`Move ${name.toLowerCase()} ${index + 1} up`}
                disabled={index === 0}
                onClick={() => move(item.key, -1)}
              >
                <ArrowUpIcon />
              </Button>
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={`Move ${name.toLowerCase()} ${index + 1} down`}
                disabled={index === items.length - 1}
                onClick={() => move(item.key, 1)}
              >
                <ArrowDownIcon />
              </Button>
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={`Remove ${name.toLowerCase()} ${index + 1}`}
                onClick={() => remove(item.key)}
              >
                <XIcon />
              </Button>
            </div>
            {inner ? (
              inner.map((field) => props.row(field, item.key))
            ) : (
              <p className="px-2 pb-1.5 text-muted-foreground">Not run yet</p>
            )}
          </div>
        );
      })}
    </div>
  );
}

function InputRow(props: {
  readonly input: FeatureScriptDialogItemInput;
  readonly fault: Fault;
  /** The expression the person set, if any. */
  readonly parameter: string | undefined;
  readonly picks: number;
  readonly picking: boolean;
  /** A dragged manipulator drives this input. */
  readonly driven: boolean;
  readonly onPick: (target: NonNullable<ReturnType<typeof pickKind>>) => void;
  readonly onSet: (expression: string | null) => void;
}) {
  const { input } = props;
  const label = (
    <span className="min-w-0 flex-1 truncate text-muted-foreground">{input.label}</span>
  );
  const row = cn(
    "flex min-h-8 items-center gap-2 px-2.5",
    input.faulty && props.fault.row,
    props.driven && DRIVEN_ROW,
  );
  const invalid = (input.faulty && props.fault.invalid) || undefined;
  const faulty = input.faulty || undefined;
  const manipulated = props.driven || undefined;
  if (input.kind === "boolean")
    return (
      <label
        className={cn(row, "cursor-pointer")}
        data-faulty={faulty}
        data-manipulated={manipulated}
      >
        {label}
        <Checkbox
          checked={input.value === "true"}
          onCheckedChange={(checked) => props.onSet(checked ? "true" : "false")}
          aria-label={input.label}
          aria-invalid={invalid}
        />
      </label>
    );
  if (input.kind === "enum" && input.options.length > 0)
    return (
      <div className={row} data-faulty={faulty} data-manipulated={manipulated}>
        {label}
        <Select
          value={input.value}
          onValueChange={(value) => {
            if (typeof value === "string") props.onSet(value);
          }}
        >
          <SelectTrigger
            size="xs"
            className="w-32 min-w-0"
            aria-label={input.label}
            aria-invalid={invalid}
          >
            <SelectValue>{enumLabel(input.value)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {input.options.map((option) => (
              <SelectItem key={option} value={option}>
                {enumLabel(option)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    );
  const target = input.kind === "query" ? pickKind(input.filter) : null;
  if (target)
    return (
      <div className={row} data-faulty={faulty} data-manipulated={manipulated}>
        {label}
        <Button
          variant={props.picking ? "secondary" : "outline"}
          size="xs"
          className={cn("max-w-32 min-w-0", props.picking && "ring-2 ring-info/60")}
          aria-pressed={props.picking}
          aria-label={`Pick ${input.label}`}
          aria-invalid={invalid}
          onClick={() => props.onPick(target)}
        >
          <CrosshairIcon />
          <span className="truncate">
            {props.picking
              ? "Click the model"
              : props.picks > 0
                ? `${props.picks} ${target.kind === "point" ? (props.picks === 1 ? "point" : "points") : "picked"}`
                : props.parameter
                  ? "Set"
                  : "Pick"}
          </span>
        </Button>
        {props.parameter ? (
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={`Clear ${input.label}`}
            onClick={() => props.onSet(null)}
          >
            <XIcon />
          </Button>
        ) : null}
      </div>
    );
  return (
    <div className={row} data-faulty={faulty} data-manipulated={manipulated}>
      {label}
      <ValueField input={input} invalid={invalid} parameter={props.parameter} onSet={props.onSet} />
    </div>
  );
}

/** `BoundingType.BLIND` as `Blind`. */
const enumLabel = (option: string) => {
  const member = option.split(".").at(-1) ?? option;
  return member.charAt(0) + member.slice(1).toLowerCase().replaceAll("_", " ");
};

/** A typed value: a number with a unit, or any FeatureScript expression. Enter or blur applies it. */
function ValueField(props: {
  readonly input: FeatureScriptDialogItemInput;
  readonly invalid: true | undefined;
  readonly parameter: string | undefined;
  readonly onSet: (expression: string | null) => void;
}) {
  const { input } = props;
  const [text, setText] = useState(input.value);
  const [editing, setEditing] = useState(false);
  // Escape blurs the field; the blur must not apply the text Escape just threw away.
  const cancelled = useRef(false);
  useEffect(() => {
    if (!editing) setText(input.value);
  }, [editing, input.value]);
  const commit = () => {
    setEditing(false);
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    if (text.trim() === input.value) return;
    props.onSet(inputExpression(input.kind, text));
  };
  return (
    <Input
      size="compact"
      className="w-32"
      aria-label={input.label}
      aria-invalid={props.invalid}
      value={text}
      onFocus={() => setEditing(true)}
      onChange={(event) => setText(event.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          cancelled.current = true;
          setText(input.value);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function FailureBanner(props: {
  readonly failure: FeatureScriptFailure;
  readonly path: string;
  readonly onShowLine: (path: string, line: number) => void;
  readonly onAskAgent: (failure: FeatureScriptFailure) => void;
  /** Present when the person changed inputs or picked a feature, which may be the cause. Clears both. */
  readonly onResetInputs?: () => void;
}) {
  const { failure } = props;
  const location = failure.location;
  const where = failureLocationLabel(failure);
  return (
    <div
      role="alert"
      className="flex gap-2.5 rounded-xl border border-destructive/35 bg-[rgba(44,25,25,0.96)] px-3 py-2.5 text-xs"
    >
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 flex-1">
        <p className="mb-2 font-mono text-[11.5px] break-words text-red-200">
          {where ? <span className="mr-1.5 whitespace-nowrap text-foreground">{where}</span> : null}
          {failure.message}
        </p>
        {failure.unsupported ? (
          <p className="mb-2 text-muted-foreground">
            The local preview can't run this yet. The script may still work in Onshape.
          </p>
        ) : null}
        <div className="flex flex-wrap gap-1.5">
          {location ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => props.onShowLine(location.path, location.line)}
            >
              <Code2Icon />
              Show line {location.line}
            </Button>
          ) : null}
          <Button variant="ghost" size="xs" onClick={() => props.onAskAgent(failure)}>
            <MessageSquareIcon />
            {failure.unsupported ? "Ask the agent for a workaround" : "Ask the agent to fix it"}
          </Button>
          {props.onResetInputs ? (
            <Button variant="ghost" size="xs" onClick={props.onResetInputs}>
              <RotateCcwIcon />
              Reset to defaults
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** A feature's INFO or WARNING message over the model, which stays as it ran. */
function NoticeBanner(props: { readonly notice: FeatureScriptNotice }) {
  const tone = NOTICE_TONES[props.notice.status];
  return (
    <div
      role="status"
      className={cn("flex gap-2.5 rounded-xl border px-3 py-2.5 text-xs", tone.banner)}
      data-testid="featurescript-notice"
    >
      <tone.Icon className={cn("mt-0.5 size-4 shrink-0", tone.icon)} />
      <p className={cn("min-w-0 flex-1 font-mono text-[11.5px] break-words", tone.text)}>
        {props.notice.message}
      </p>
    </div>
  );
}

/** The outcome in the footer: a check for OK, the notice's icon and color for INFO and WARNING. */
function FooterStatus(props: { readonly status: FeatureScriptPreviewStatus }) {
  const { status } = props;
  const tone = status === "INFO" || status === "WARNING" ? NOTICE_TONES[status] : null;
  const Icon = tone?.Icon ?? CheckIcon;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 font-medium",
        tone ? tone.text : "text-success",
      )}
    >
      <Icon className={cn("size-3.5", tone?.icon)} />
      {status}
    </span>
  );
}

/** View controls, what the feature did, and the base it ran on. */
function Footer(props: {
  readonly preview: FeatureScriptPanelPreview | null;
  readonly failed: boolean;
  /**
   * Where the rail's bar is: the row right below it, and the model's total volume there (null
   * while it runs); null at the end. Rolled back, it takes the outcome's place.
   */
  readonly rolledBack: { readonly before: string; readonly volumeMm3: number | null } | null;
  readonly onRollForward: () => void;
  readonly base: string | null;
  readonly stepFiles: readonly string[];
  readonly onBase: (base: string | null) => void;
  /** Features the agent ran before this one, from its chat card; the rail lists them when wide. */
  readonly earlier: readonly CadFeatureScriptPreviewStep[];
  readonly onDropEarlier: () => void;
  /** Which model is showing, or null when there's no "before" to switch to. */
  readonly view: "after" | "before" | null;
  readonly onView: (view: "after" | "before") => void;
  readonly onFit: () => void;
  /** What's being dragged (the row a manipulator drives), which the outcome gives way to. */
  readonly dragging: string | null;
}) {
  const { preview, rolledBack } = props;
  const changes = !props.failed && !rolledBack ? preview?.changes : null;
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border bg-background/90 px-2 py-1.5 text-xs"
      data-testid="featurescript-footer"
    >
      <span className="flex items-center gap-1">
        {props.view ? (
          <ToggleGroup
            variant="segmented"
            value={[props.view]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "after" || next === "before") props.onView(next);
            }}
            aria-label="Show the model before or after the feature"
          >
            <Toggle value="before">Before</Toggle>
            <Toggle value="after">After</Toggle>
          </ToggleGroup>
        ) : null}
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label="Fit the model in view"
          onClick={props.onFit}
        >
          <FocusIcon />
        </Button>
      </span>
      {props.dragging !== null ? (
        <>
          <span className="text-info-foreground">Dragging {props.dragging}</span>
          <span className="text-muted-foreground">Esc cancels</span>
        </>
      ) : null}
      {rolledBack ? (
        <>
          <span className="text-info-foreground" data-testid="featurescript-rolled-back">
            Rolled back before {rolledBack.before}
          </span>
          <span className="text-muted-foreground">
            {rolledBack.volumeMm3 === null ? (
              "Rolling back…"
            ) : (
              <>
                Total volume{" "}
                <span className="text-foreground">{formatVolume(rolledBack.volumeMm3)}</span>
              </>
            )}
          </span>
          <Button variant="ghost-muted" size="xs" onClick={props.onRollForward}>
            Roll to end
          </Button>
        </>
      ) : null}
      {preview && !props.failed && props.dragging === null && !rolledBack ? (
        <FooterStatus status={preview.status} />
      ) : null}
      {changes && props.dragging === null ? (
        <>
          <span className="text-muted-foreground">
            Volume <span className="text-foreground">{formatVolumeChange(changes.volumeMm3)}</span>
          </span>
          <span className="text-muted-foreground">
            <span className="text-foreground">{changes.createdFaces}</span> new{" "}
            {changes.createdFaces === 1 ? "face" : "faces"}
          </span>
        </>
      ) : null}
      <span className="ml-auto flex min-w-0 items-center gap-1 text-muted-foreground">
        {props.earlier.length > 0 ? (
          <span className="inline-flex items-center gap-0.5 @min-[36rem]/fspanel:hidden">
            <Tooltip>
              <TooltipTrigger render={<span />}>
                after {props.earlier.length} agent{" "}
                {props.earlier.length === 1 ? "feature" : "features"}
              </TooltipTrigger>
              <TooltipPopup side="top">
                The agent's preview ran{" "}
                {props.earlier.map((step) => step.feature ?? step.path).join(", ")} first.
              </TooltipPopup>
            </Tooltip>
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label="Run without the agent's earlier features"
              onClick={props.onDropEarlier}
            >
              <XIcon />
            </Button>
          </span>
        ) : null}
        on
        <Select
          value={props.base ?? NO_BASE}
          onValueChange={(value) => props.onBase(typeof value === "string" && value ? value : null)}
        >
          <SelectTrigger
            variant="ghost"
            size="xs"
            className="max-w-44 min-w-0"
            aria-label="Base model"
          >
            <SelectValue>
              {props.base ? props.base.split("/").at(-1) : "an empty Part Studio"}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={NO_BASE}>An empty Part Studio</SelectItem>
            {props.stepFiles.map((file) => (
              <SelectItem key={file} value={file}>
                {file}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </span>
    </div>
  );
}
