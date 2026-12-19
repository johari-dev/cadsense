/**
 * PROTOTYPE. What moved on screen during an end-to-end run, for `e2e-desktop.ts` and
 * `e2e-attach.ts`. `recordLayoutShifts(context)` puts a recorder in every frame of the app (the
 * frames served by a Cadsense server on 127.0.0.1, so the app in a tab, in the toolbar page and in
 * the Onshape sidebar), before the app's own scripts run. Each frame reports to this process as
 * it goes, so nothing is lost when a page loads again:
 *
 * - every `layout-shift` entry (the Layout Instability API), with its score and its `sources`:
 *   which element moved, from where to where;
 * - a sample of the composer each time it changes: the sync drawer's state (`data-turn-sync` in
 *   `TurnSyncGate.tsx`) and height, the composer overlay's height, and where the chat's last row
 *   ends on screen. The Layout Instability API leaves out what moves by scrolling, and the chat
 *   moves by scrolling when the composer over it changes height, so `chatMoves` reads that from
 *   these samples.
 *
 * The run names its pages (`label`) and the moments it goes through (`phase`), and each record
 * takes the page's name and the phase it happened in. `write` keeps the raw records, as
 * `<name>.json`, and a table of the moved elements ranked by the shift they caused, as
 * `<name>.txt`.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import type { BrowserContext, Page } from "playwright-core";

/** A box in the frame's viewport, in CSS pixels. */
const Box = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

/** One element a layout shift moved: a name for it (see `describe` below), and its two boxes. */
const ShiftSource = Schema.Struct({
  /** The element's own name, and those of up to three named elements around it. */
  node: Schema.String,
  /** The text the element held, cut short, to tell rows of one kind apart. */
  text: Schema.String,
  previous: Box,
  current: Box,
});
type ShiftSource = typeof ShiftSource.Type;

/** What a frame reports: a layout shift, or a sample of the composer. */
const FrameRecord = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("shift"),
    /** Wall-clock time of the shift, in ms. */
    at: Schema.Number,
    value: Schema.Number,
    /** Whether input came within 500 ms before: such a shift does not count toward CLS. */
    hadRecentInput: Schema.Boolean,
    viewport: Schema.Struct({ width: Schema.Number, height: Schema.Number }),
    sources: Schema.Array(ShiftSource),
  }),
  Schema.Struct({
    kind: Schema.Literal("composer"),
    at: Schema.Number,
    /** The sync drawer's `data-turn-sync`, or null when it is closed. */
    drawer: Schema.NullOr(Schema.String),
    drawerHeight: Schema.Number,
    drawerWidth: Schema.Number,
    /** `[data-chat-composer-overlay]`'s height: the composer with everything attached to it. */
    overlayHeight: Schema.Number,
    viewportWidth: Schema.Number,
    /** Where the chat's last rendered row ends on screen, or null with no rows. */
    lastRowBottom: Schema.NullOr(Schema.Number),
    /** The chat's scroll position. */
    listScrollTop: Schema.Number,
  }),
]);
type FrameRecord = typeof FrameRecord.Type;
const decodeFrameRecord = Schema.decodeUnknownOption(FrameRecord);

/** A record with the page and phase it came from. */
export type LayoutRecord = FrameRecord & {
  readonly page: string;
  readonly frame: string;
  readonly phase: string;
};
export type ShiftRecord = Extract<LayoutRecord, { kind: "shift" }>;
export type ComposerSample = Extract<LayoutRecord, { kind: "composer" }>;

/** The name of the binding each frame reports through. */
const BINDING = "__cadsenseLayoutRecord";

/**
 * The recorder each app frame runs before its own scripts. Self-contained: Playwright sends it
 * to the page as source.
 */
function frameRecorder(binding: string) {
  if (location.hostname !== "127.0.0.1" || !("PerformanceObserver" in window)) return;
  const queue: unknown[] = [];
  const flush = () => {
    const report: unknown = Reflect.get(window, binding);
    if (typeof report !== "function") {
      setTimeout(flush, 50);
      return;
    }
    for (const record of queue.splice(0)) report(record);
  };
  const send = (record: unknown) => {
    queue.push(record);
    if (queue.length === 1) flush();
  };
  const now = (at: number) => Math.round(performance.timeOrigin + at);
  const box = (rect: DOMRectReadOnly) => ({
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  });
  // Ids and counts vary from run to run, so they leave the names, which group by kind.
  const plain = (value: string) =>
    value
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "*")
      .replace(/[0-9a-z_-]*\d[0-9a-z_-]*/gi, "*")
      .slice(0, 40);
  /** An element's name: its first telling attribute, or nothing if it has none. */
  const named = (element: Element) => {
    for (const { name, value } of element.attributes)
      if (
        (name.startsWith("data-") &&
          !["data-state", "data-in-view", "data-variant"].includes(name)) ||
        name === "role" ||
        name === "aria-label"
      )
        return `${element.tagName.toLowerCase()}[${name}${value ? `=${plain(value)}` : ""}]`;
    return null;
  };
  /** The element and up to three named elements around it, innermost first. */
  const describe = (node: Node | null) => {
    const element = node instanceof Element ? node : (node?.parentElement ?? null);
    if (!element) return { node: "(removed)", text: "" };
    const own =
      named(element) ??
      `${element.tagName.toLowerCase()}${[...element.classList]
        .slice(0, 2)
        .map((name) => `.${plain(name)}`)
        .join("")}`;
    const around: string[] = [];
    for (
      let parent = element.parentElement;
      parent && around.length < 3;
      parent = parent.parentElement
    ) {
      const name = named(parent);
      if (name) around.push(name);
    }
    return {
      node: [own, ...around].join(" < "),
      text: (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60),
    };
  };
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const value: unknown = Reflect.get(entry, "value");
      const sources: unknown = Reflect.get(entry, "sources");
      send({
        kind: "shift",
        at: now(entry.startTime),
        value: typeof value === "number" ? value : 0,
        hadRecentInput: Reflect.get(entry, "hadRecentInput") === true,
        viewport: { width: innerWidth, height: innerHeight },
        sources: (Array.isArray(sources) ? sources : []).map((source: unknown) => {
          const node: unknown = Reflect.get(Object(source), "node");
          const previous: unknown = Reflect.get(Object(source), "previousRect");
          const current: unknown = Reflect.get(Object(source), "currentRect");
          return {
            ...describe(node instanceof Node ? node : null),
            previous: previous instanceof DOMRectReadOnly ? box(previous) : box(new DOMRect()),
            current: current instanceof DOMRectReadOnly ? box(current) : box(new DOMRect()),
          };
        }),
      });
    }
  }).observe({ type: "layout-shift", buffered: true });

  // The composer, sampled each frame something in the page changed, and kept when it differs.
  let last = "";
  let scheduled = false;
  // After the composer changes height, every frame is sampled for this many frames, so a chat
  // that moves a frame or two later is seen moving.
  const BURST_FRAMES = 45;
  let burst = 0;
  let lastOverlayHeight = -1;
  const sample = () => {
    scheduled = false;
    const drawer = document.querySelector("[data-turn-sync]");
    const overlay = document.querySelector("[data-chat-composer-overlay]");
    const drawerBox = drawer?.getBoundingClientRect();
    const overlayHeight = overlay
      ? Math.round(overlay.getBoundingClientRect().height * 10) / 10
      : 0;
    // The chat's last row on screen: where the end of the transcript sits.
    const rows = [...document.querySelectorAll("[data-timeline-row-id]")].map((row) =>
      row.getBoundingClientRect(),
    );
    const record = {
      kind: "composer",
      drawer: drawer?.getAttribute("data-turn-sync") ?? null,
      drawerHeight: drawerBox ? Math.round(drawerBox.height * 10) / 10 : 0,
      drawerWidth: drawerBox ? Math.round(drawerBox.width) : 0,
      overlayHeight,
      viewportWidth: innerWidth,
      lastRowBottom: rows.length ? Math.round(Math.max(...rows.map((row) => row.bottom))) : null,
      listScrollTop: Math.round(document.querySelector(".chat-timeline-scroller")?.scrollTop ?? 0),
    };
    if (overlayHeight !== lastOverlayHeight) burst = BURST_FRAMES;
    lastOverlayHeight = overlayHeight;
    if (burst > 0) {
      burst -= 1;
      schedule();
    }
    const key = JSON.stringify(record);
    if (key === last) return;
    last = key;
    send({ ...record, at: now(performance.now()) });
  };
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(sample);
  }
  const start = () => {
    new MutationObserver(schedule).observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    new ResizeObserver(schedule).observe(document.documentElement);
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    schedule();
  };
  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
}

/** How much of a layout shift's score one source carries: its share of the moved area. */
function shares(record: ShiftRecord) {
  const area = (source: ShiftSource) =>
    Math.max(source.previous.width * source.previous.height, 1) +
    Math.max(source.current.width * source.current.height, 1);
  const total = record.sources.reduce((sum, source) => sum + area(source), 0);
  return record.sources.map((source) => ({
    source,
    score: total > 0 ? (record.value * area(source)) / total : 0,
  }));
}

/** The sum of the shifts' scores, rounded to four places. */
export const totalShift = (records: ReadonlyArray<ShiftRecord>) =>
  Math.round(records.reduce((sum, record) => sum + record.value, 0) * 1e4) / 1e4;

/**
 * The elements the shifts moved, by name, with the score each carried (a shift's score is split
 * between its sources by the area each moved), how often, in which phases, and the first text
 * and move seen. Largest first.
 */
export function rankShiftSources(records: ReadonlyArray<ShiftRecord>) {
  const ranked = new Map<
    string,
    {
      node: string;
      score: number;
      shifts: number;
      phases: Set<string>;
      text: string;
      move: string;
    }
  >();
  for (const record of records)
    for (const { source, score } of shares(record)) {
      const row = ranked.get(source.node) ?? {
        node: source.node,
        score: 0,
        shifts: 0,
        phases: new Set<string>(),
        text: source.text,
        move: `${source.previous.x},${source.previous.y} ${source.previous.width}x${source.previous.height} -> ${source.current.x},${source.current.y} ${source.current.width}x${source.current.height}`,
      };
      row.score += score;
      row.shifts += 1;
      row.phases.add(record.phase);
      ranked.set(source.node, row);
    }
  return [...ranked.values()]
    .map((row) => ({ ...row, score: Math.round(row.score * 1e4) / 1e4, phases: [...row.phases] }))
    .toSorted((left, right) => right.score - left.score);
}

/** A drawer that opens again this soon after it closed bounced: it closed in the middle of a flow. */
const BOUNCE_MS = 1_000;

/**
 * The drawer's heights in each flow, from the composer samples of one page. A flow runs from the
 * drawer opening to its closing, at one width. Each flow lists the drawer's states in order, each
 * with the heights it showed, and `heights` lists every height in the flow outside its glide shut
 * (`closing`) and the note that stays after one (`synced`). One height is a drawer that kept its
 * size. `reopenedAfterMs` is set when the drawer opened within `BOUNCE_MS` of closing. A sample
 * of a drawer with no width is skipped: its tab is hidden, and it lays out nothing.
 */
export function drawerFlows(samples: ReadonlyArray<ComposerSample>) {
  const flows: Array<{
    viewportWidth: number;
    states: Array<{ state: string; heights: number[] }>;
    heights: number[];
    overlayHeights: number[];
    reopenedAfterMs?: number;
  }> = [];
  let open: (typeof flows)[number] | null = null;
  let closedAt: number | null = null;
  for (const sample of samples) {
    if (sample.drawer !== null && sample.drawerWidth === 0) continue;
    if (sample.drawer === null) {
      if (open !== null) closedAt = sample.at;
      open = null;
      continue;
    }
    if (open === null || open.viewportWidth !== sample.viewportWidth) {
      open = { viewportWidth: sample.viewportWidth, states: [], heights: [], overlayHeights: [] };
      if (closedAt !== null && sample.at - closedAt < BOUNCE_MS)
        open.reopenedAfterMs = sample.at - closedAt;
      closedAt = null;
      flows.push(open);
    }
    const last = open.states.at(-1);
    const state = last?.state === sample.drawer ? last : { state: sample.drawer, heights: [] };
    if (state !== last) open.states.push(state);
    if (!state.heights.includes(sample.drawerHeight)) state.heights.push(sample.drawerHeight);
    if (
      sample.drawer !== "synced" &&
      sample.drawer !== "closing" &&
      !open.heights.includes(sample.drawerHeight)
    )
      open.heights.push(sample.drawerHeight);
    if (!open.overlayHeights.includes(sample.overlayHeight))
      open.overlayHeights.push(sample.overlayHeight);
  }
  return flows;
}

/** How long after the composer changes height the chat's moves are counted as its answer. */
const CHAT_MOVE_WINDOW_MS = 1_000;

/**
 * What the chat did each time the composer changed height, from the composer samples of one
 * page: the composer's height before and after, the drawer's state before and after, and the
 * path of the chat's last row on screen over the next second, or until the composer changed
 * again (each position it stopped at, from where it was). `travel` is how far the row went in
 * all, and `net` where it ended up: a chat that went one way and back has a travel larger than
 * its net. `largestStep` is its longest move between two frames: a jump, when large.
 */
export function chatMoves(samples: ReadonlyArray<ComposerSample>) {
  return samples.flatMap((sample, index) => {
    const before = samples[index - 1];
    if (!before || before.overlayHeight === sample.overlayHeight) return [];
    if (before.lastRowBottom === null || before.viewportWidth !== sample.viewportWidth) return [];
    const from = before.lastRowBottom;
    const path = [from];
    for (const next of samples.slice(index)) {
      // Until the composer changes again, which is the next answer's to count.
      if (next.at - sample.at > CHAT_MOVE_WINDOW_MS || next.overlayHeight !== sample.overlayHeight)
        break;
      if (next.lastRowBottom !== null && next.lastRowBottom !== path.at(-1))
        path.push(next.lastRowBottom);
    }
    const { travel, largestStep } = path.reduce(
      (walked, at) => ({
        travel: walked.travel + Math.abs(at - walked.at),
        largestStep: Math.max(walked.largestStep, Math.abs(at - walked.at)),
        at,
      }),
      { travel: 0, largestStep: 0, at: from },
    );
    return [
      {
        at: sample.at,
        phase: sample.phase,
        drawer: `${before.drawer ?? "closed"} -> ${sample.drawer ?? "closed"}`,
        overlay: `${before.overlayHeight} -> ${sample.overlayHeight}`,
        shrank: sample.overlayHeight < before.overlayHeight,
        path,
        travel,
        net: (path.at(-1) ?? from) - from,
        largestStep,
      },
    ];
  });
}

/**
 * Starts recording in every app frame of `context` (see the top of this file). Returns the
 * recording: `label` names a page, `phase` starts a phase, `shifts` and `composer` read what was
 * recorded, and `write` saves it under `out`.
 */
export async function recordLayoutShifts(context: BrowserContext, out: string) {
  const records: LayoutRecord[] = [];
  const phases: Array<{ readonly at: number; readonly label: string }> = [
    { at: 0, label: "start" },
  ];
  const names = new Map<Page, string>();
  const phaseAt = (at: number) => phases.findLast((phase) => phase.at <= at)?.label ?? "start";
  await context.exposeBinding(BINDING, (source, sent: unknown) => {
    const decoded = decodeFrameRecord(sent);
    if (decoded._tag === "None") return;
    const record = decoded.value;
    records.push({
      ...record,
      page: names.get(source.page) ?? new URL(source.page.url()).pathname,
      frame: new URL(source.frame.url()).pathname,
      phase: phaseAt(record.at),
    });
  });
  await context.addInitScript(frameRecorder, BINDING);
  const shifts = (page?: string) =>
    records.filter(
      (record): record is ShiftRecord =>
        record.kind === "shift" && (page === undefined || record.page === page),
    );
  const composer = (page?: string) =>
    records.filter(
      (record): record is ComposerSample =>
        record.kind === "composer" && (page === undefined || record.page === page),
    );
  return {
    label: (page: Page, name: string) => names.set(page, name),
    phase: (label: string) => phases.push({ at: Date.now(), label }),
    shifts,
    composer,
    /**
     * Saves every record as `<name>.json`, and as `<name>.txt` each page's total shift (all
     * shifts, and those with no input just before, which CLS counts), its moved elements ranked
     * by the score they carried, and what its chat did each time the composer changed height.
     */
    write: (name: string) => {
      NodeFS.writeFileSync(
        NodePath.join(out, `${name}.json`),
        JSON.stringify({ phases, records }, null, 2),
      );
      const pages = [...new Set(records.map((record) => record.page))];
      const lines: string[] = [];
      for (const page of pages) {
        const all = shifts(page);
        const counted = all.filter((record) => !record.hadRecentInput);
        lines.push(
          `## ${page}: total ${totalShift(all)} in ${all.length} shifts; without recent input ${totalShift(counted)} in ${counted.length}`,
          "",
          "score   shifts  element (< named elements around it) | phases | first text | first move",
        );
        for (const row of rankShiftSources(all))
          lines.push(
            `${row.score.toFixed(4)}  ${String(row.shifts).padStart(6)}  ${row.node} | ${row.phases.join(", ")} | ${JSON.stringify(row.text)} | ${row.move}`,
          );
        const moves = chatMoves(composer(page));
        if (moves.length > 0)
          lines.push(
            "",
            "the chat's last row when the composer changed height: travel  net  path | composer | drawer | phase",
            ...moves.map(
              (move) =>
                `${String(move.travel).padStart(4)}  ${String(move.net).padStart(4)}  ${move.path.join(" > ")} | ${move.overlay} | ${move.drawer} | ${move.phase}`,
            ),
          );
        lines.push("");
      }
      NodeFS.writeFileSync(NodePath.join(out, `${name}.txt`), `${lines.join("\n")}\n`);
    },
  };
}
export type LayoutShiftRecording = Awaited<ReturnType<typeof recordLayoutShifts>>;

/** Drags an open sidebar's left edge until the sidebar is `width` px wide, in a 1440 px tab. */
export async function dragSidebar(tab: Page, width: number) {
  const handle = await tab.locator("#cadsense-poc-panel .cadsense-handle").boundingBox();
  if (!handle) throw new Error("The sidebar has no resize handle.");
  await tab.mouse.move(handle.x + handle.width / 2, 450);
  await tab.mouse.down();
  await tab.mouse.move(1440 - width, 450, { steps: 12 });
  await tab.mouse.up();
  await tab.waitForTimeout(300);
}
