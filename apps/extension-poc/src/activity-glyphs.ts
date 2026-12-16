/**
 * PROTOTYPE. Small animated marks for what the agent is doing right now, shown in the live
 * status row. Each one is drawn from the CAD work it stands for: a viewfinder focusing while it
 * looks at the model, a cube building while it opens it, a scan line during checks, a dimension
 * stretching while it measures, a pin dropping while it places a comment, and so on.
 *
 * Each mark is an 18px SVG in the text color with one part in the selection blue. The motion
 * lives in `cadsense.css` under `.glyph-*`, and only moves or fades SVG parts, so it stays cheap.
 */
import { h } from "./dom.ts";

/** What kind of work a mark shows. */
export type Activity =
  | "think"
  | "open"
  | "look"
  | "check"
  | "explore"
  | "find"
  | "measure"
  | "pin"
  | "publish"
  | "compare"
  | "drive";

/** The mark for each Cadsense tool. Anything else is thinking. */
const TOOL_ACTIVITY: Readonly<Record<string, Activity>> = {
  cad_open: "open",
  cad_context: "open",
  cad_capture: "look",
  cad_update_view: "look",
  cad_checks: "check",
  cad_hierarchy: "explore",
  cad_find_parts: "find",
  cad_measure: "measure",
  cad_comment_locate: "pin",
  cad_comment_inspect: "pin",
  cad_comments_list: "publish",
  cad_comments_publish: "publish",
  cad_diff: "compare",
  cad_drive_options: "drive",
};

export const activityOf = (tool: string | undefined): Activity =>
  tool === undefined ? "think" : (TOOL_ACTIVITY[tool] ?? "think");

/** The marks' SVG bodies, on a 24 x 24 grid. `accent` parts take the selection blue. */
const GLYPHS: Readonly<Record<Activity, string>> = {
  // A small orbit around a cube outline, as the camera circles a model while it thinks.
  think: `<path class="frame" d="M12 6.5l5 2.75v5.5L12 17.5l-5-2.75v-5.5z M7 9.25l5 2.75 5-2.75 M12 12v5.5"/>
    <circle class="accent orbit" cx="12" cy="3.5" r="1.6"/>`,
  // A cube whose three faces light up in turn, as the model loads.
  open: `<path class="face face-top" d="M12 4l7 4-7 4-7-4z"/>
    <path class="face face-left" d="M5 8l7 4v8l-7-4z"/>
    <path class="face face-right" d="M19 8l-7 4v8l7-4z"/>
    <path class="frame" d="M12 4l7 4v8l-7 4-7-4V8z M5 8l7 4 7-4 M12 12v8"/>`,
  // A viewfinder whose corners close in on the model, with a shutter blink.
  look: `<g class="corners"><path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8"/><path d="M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8"/>
    <path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16"/><path d="M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/></g>
    <circle class="accent shutter" cx="12" cy="12" r="2.6"/>`,
  // A part outline with a scan line passing over it.
  check: `<rect class="frame" x="5" y="5" width="14" height="14" rx="2"/>
    <path class="accent scan" d="M3.5 12h17"/>`,
  // A part tree whose nodes light up one after another.
  explore: `<path class="frame" d="M6 6.5v11 M6 12h6 M6 17.5h6"/>
    <circle class="node n1" cx="6" cy="5" r="2"/><circle class="node n2" cx="14" cy="12" r="2"/>
    <circle class="node n3" cx="14" cy="17.5" r="2"/>`,
  // A magnifier searching over the parts.
  find: `<g class="lens"><circle class="frame" cx="10.5" cy="10.5" r="4.5"/><path class="frame" d="M14 14l4.5 4.5"/></g>
    <circle class="accent spark" cx="10.5" cy="10.5" r="1.3"/>`,
  // A dimension line between two extension lines, stretching as it is measured.
  measure: `<path class="frame" d="M5 6v12 M19 6v12"/>
    <g class="accent dimension"><path d="M7 12h10"/><path d="M9 10l-2 2 2 2 M15 10l2 2-2 2"/></g>`,
  // A comment pin dropping onto the part, with a ripple where it lands.
  pin: `<ellipse class="accent ripple" cx="12" cy="19" rx="5" ry="1.6"/>
    <g class="drop"><path class="frame" d="M12 17s-5-4.6-5-8.5a5 5 0 0 1 10 0c0 3.9-5 8.5-5 8.5z"/>
    <circle class="accent" cx="12" cy="8.5" r="1.6"/></g>`,
  // A comment bubble with dots appearing as it is written.
  publish: `<path class="frame" d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v6a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V15h0.5A2.5 2.5 0 0 1 5 12.5z"/>
    <circle class="accent dot d1" cx="9" cy="9.5" r="1.1"/><circle class="accent dot d2" cx="12" cy="9.5" r="1.1"/>
    <circle class="accent dot d3" cx="15" cy="9.5" r="1.1"/>`,
  // Two revisions of a part sliding into register.
  compare: `<rect class="frame back" x="4" y="7" width="11" height="11" rx="1.5"/>
    <rect class="accent front" x="9" y="4" width="11" height="11" rx="1.5"/>`,
  // A gear turning.
  drive: `<g class="gear"><circle class="frame" cx="12" cy="12" r="4"/>
    <path class="frame" d="M12 3.5v3 M12 17.5v3 M3.5 12h3 M17.5 12h3 M6 6l2.1 2.1 M15.9 15.9L18 18 M6 18l2.1-2.1 M15.9 8.1L18 6"/></g>
    <circle class="accent" cx="12" cy="12" r="1.4"/>`,
};

const parser = new DOMParser();

/** One activity's animated mark. */
export function activityGlyph(activity: Activity) {
  const svg = parser
    .parseFromString(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${GLYPHS[activity]}</svg>`,
      "image/svg+xml",
    )
    .querySelector("svg");
  if (!svg) throw new Error(`No mark for ${activity}.`);
  svg.setAttribute("class", `glyph glyph-${activity}`);
  svg.setAttribute("aria-hidden", "true");
  return h("span", "glyph-slot", document.importNode(svg, true));
}
