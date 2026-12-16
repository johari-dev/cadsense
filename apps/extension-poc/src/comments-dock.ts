/**
 * PROTOTYPE. The pop-out tab's comments card, docked beside the 3D view: the desktop's
 * `CadCommentsCard` (apps/web/src/cad/CadCommentsCard.tsx) with the same tabs, severity key, rows
 * and expanded comment. Selecting a comment or one of its locations frames it in the 3D view.
 *
 * The extension cannot change a comment's state, so Resolve shows but is disabled, and the
 * overflow menu with Dismiss is left out.
 */
import { commentBadge, h, icon, severityClass } from "./review-ui.ts";
import type { ShownComment } from "./session-state.ts";

/** Which comment is open, and which of its locations is framed: one, or "all". */
export interface CommentSelection {
  readonly number: number;
  readonly location: number | "all";
}

type Filter = "open" | "reviewed" | "history";
const FILTERS = [
  { id: "open", label: "Open", tooltip: "Open findings on this revision" },
  { id: "reviewed", label: "Reviewed", tooltip: "Resolved and dismissed findings" },
  { id: "history", label: "History", tooltip: "Findings on previous revisions" },
] as const;

const SEVERITIES = ["blocker", "concern", "question", "nit"] as const;
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A collapsed row's part line: the first location's name without Onshape's instance suffix, and
 * how many other names or locations follow. The desktop's `partSummary`.
 */
function partSummary(comment: ShownComment) {
  const labels = [
    ...new Set(comment.targets.map((target) => target.label.replace(/\s*<\d+>$/, ""))),
  ];
  if (labels.length > 1) return `${labels[0]} +${labels.length - 1} more`;
  if (comment.targets.length > 1) return `${labels[0]} · ${comment.targets.length} locations`;
  return labels[0] ?? "";
}

/** "Concern · Assembly · 3 locations", the expanded comment's line under its title. */
const metadata = (comment: ShownComment) =>
  [
    comment.severity &&
      [comment.severity, comment.category]
        .filter(Boolean)
        .map((part) => capitalize(part!))
        .join(" · "),
    comment.targets.length > 1 && `${comment.targets.length} locations`,
  ]
    .filter(Boolean)
    .join(" · ");

interface DockOptions {
  readonly selection: CommentSelection | null;
  readonly onSelect: (selection: CommentSelection) => void;
  readonly onClose: () => void;
  readonly onDiscuss: (comment: ShownComment) => void;
  /** Hides a severity's comments in the list and its pins in the 3D view. */
  readonly onSeverities: (hidden: ReadonlySet<string>) => void;
}

/** The tab and hidden severities, kept while the card redraws. */
let filter: Filter = "open";
const hiddenSeverities = new Set<string>();

/** Draws the card into `dock` for `comments`. */
export function renderCommentsDock(
  dock: HTMLElement,
  comments: ReadonlyArray<ShownComment>,
  options: DockOptions,
) {
  const lists: Record<Filter, ReadonlyArray<ShownComment>> = {
    open: comments.filter((comment) => comment.state === "open"),
    reviewed: comments.filter((comment) => comment.state !== "open"),
    // The extension shows one revision of a review, so nothing is from an earlier one.
    history: [],
  };
  const redraw = () => renderCommentsDock(dock, comments, options);

  const close = h("button", "dock-close", icon("close"));
  close.type = "button";
  close.title = "Close comments";
  close.setAttribute("aria-label", "Close comments");
  close.addEventListener("click", options.onClose);
  const tabs = h(
    "div",
    "dock-tabs",
    h(
      "div",
      "dock-tab-group",
      ...FILTERS.map(({ id, label, tooltip }) => {
        const tab = h(
          "button",
          "dock-tab",
          label,
          h("span", lists[id].length === 0 ? "count none" : "count", String(lists[id].length)),
        );
        tab.type = "button";
        tab.title = tooltip;
        tab.setAttribute("aria-pressed", String(filter === id));
        tab.addEventListener("click", () => {
          filter = id;
          redraw();
        });
        return tab;
      }),
    ),
    h("span", "spacer"),
    close,
  );

  // The key for pin and badge colors, with how many open comments have each severity.
  const legend = SEVERITIES.flatMap((severity) => {
    const count = lists.open.filter(
      (comment) => (comment.severity ?? "concern") === severity,
    ).length;
    return count > 0 ? [{ severity, count }] : [];
  });
  const key =
    filter === "open" && legend.length > 0
      ? h(
          "div",
          "dock-legend",
          ...legend.map(({ severity, count }) => {
            const shown = !hiddenSeverities.has(severity);
            const button = h(
              "button",
              shown ? "legend-item" : "legend-item off",
              h("span", `legend-dot ${severityClass(severity)}`),
              capitalize(severity),
              h("span", "count", String(count)),
            );
            button.type = "button";
            button.setAttribute("aria-pressed", String(shown));
            button.addEventListener("click", () => {
              if (!hiddenSeverities.delete(severity)) hiddenSeverities.add(severity);
              options.onSeverities(new Set(hiddenSeverities));
              redraw();
            });
            return button;
          }),
        )
      : null;

  const visible = lists[filter].filter(
    (comment) => filter !== "open" || !hiddenSeverities.has(comment.severity ?? "concern"),
  );
  const rows = visible.map((comment) => {
    const selected = options.selection?.number === comment.number ? options.selection : null;
    // One location is the same as all of them.
    const location =
      selected && selected.location === "all" && comment.targets.length === 1
        ? 0
        : (selected?.location ?? null);
    const expanded = location !== null;
    const sub = expanded ? metadata(comment) : partSummary(comment);
    const head = h(
      "button",
      "dock-row-head",
      h("span", "dock-badge", commentBadge(comment)),
      h(
        "span",
        "dock-row-text",
        h("span", "dock-row-title", comment.title),
        sub && h("span", "dock-row-sub", sub),
      ),
    );
    head.type = "button";
    head.setAttribute("aria-expanded", String(expanded));
    head.addEventListener("click", () =>
      options.onSelect({ number: comment.number, location: "all" }),
    );
    const article = h("article", expanded ? "dock-row expanded" : "dock-row", head);
    article.dataset.comment = String(comment.number);
    if (!expanded) return article;

    const chip = (label: string, name: "stack" | "location", which: number | "all") => {
      const button = h(
        "button",
        location === which ? "location-chip selected" : "location-chip",
        icon(name),
        h("span", "", label),
      );
      button.type = "button";
      button.title = label;
      button.addEventListener("click", () =>
        options.onSelect({ number: comment.number, location: which }),
      );
      return button;
    };
    const resolve = h("button", "dock-action emphasis", icon("check"), "Resolve");
    resolve.type = "button";
    resolve.disabled = true;
    resolve.title = "Resolve from the desktop app. The extension cannot change comments yet.";
    const discuss = h("button", "dock-action", icon("comment"), "Discuss");
    discuss.type = "button";
    discuss.title = "Discuss this finding in chat";
    discuss.addEventListener("click", () => options.onDiscuss(comment));
    article.append(
      h(
        "div",
        "dock-row-body",
        h("p", "dock-row-explanation", comment.body),
        h(
          "div",
          "location-chips",
          comment.targets.length > 1 && chip("All locations", "stack", "all"),
          ...comment.targets.map((target, index) => chip(target.label, "location", index)),
        ),
        h("div", "dock-actions", comment.state === "open" && resolve, discuss),
      ),
    );
    return article;
  });

  dock.replaceChildren(
    tabs,
    ...(key ? [key] : []),
    h(
      "div",
      "dock-list",
      ...(rows.length > 0
        ? rows
        : [
            h(
              "p",
              "dock-empty",
              filter === "open"
                ? "No open comments."
                : filter === "reviewed"
                  ? "No reviewed comments."
                  : "No comments on earlier revisions.",
            ),
          ]),
    ),
  );
}
