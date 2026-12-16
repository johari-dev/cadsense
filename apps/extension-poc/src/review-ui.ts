/**
 * PROTOTYPE. What the sidebar (`panel.ts`) and the pop-out tab (`app.ts`) share: the connection to
 * the background's session, and the pieces of the desktop app's chat they both draw, which are the
 * conversation, the comment card and the composer.
 *
 * Every page that uses `syncChrome` sets these on `document.body` for the end-to-end script:
 * `data-host` (connecting, ready, error), `data-run` (idle, running) and `data-subject`
 * (loading, ready: whether there is something to review).
 */
import {
  applyEvent,
  type BackgroundMessage,
  initialState,
  type SessionState,
  type ShownComment,
  type StreamEntry,
  type TabInfo,
  type ViewMessage,
} from "./session-state.ts";
import type { ModelChoice, SceneRequest } from "./protocol.ts";
import { h } from "./dom.ts";
import { type Activity, activityGlyph, activityOf } from "./activity-glyphs.ts";
import { icon, type IconName } from "./icons.ts";
import { mountModelPicker } from "./model-picker.ts";

export { h, icon };

export const byId = <T extends HTMLElement = HTMLElement>(id: string) => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing #${id}`);
  return found as T;
};

export const pngUrl = (base64: string) => `data:image/png;base64,${base64}`;

/** An Onshape page title is "Document | Tab". A file or other title has only a name. */
export function splitTitle(title: string) {
  const at = title.indexOf(" | ");
  return at < 0
    ? { document: "", name: title }
    : { document: title.slice(0, at), name: title.slice(at + 3) };
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

// --- Session -----------------------------------------------------------------------------------

/**
 * Connects this page to the background's session. `render` runs with the current state after
 * every change. `tab` is the Onshape page this view sits in, or null outside one.
 */
export function connectSession(render: (state: SessionState, tab: TabInfo | null) => void) {
  let state = initialState;
  let tab: TabInfo | null = null;
  /** Scene requests waiting for their bytes, by request id. */
  const pending = new Map<
    string,
    {
      readonly pieces: Uint8Array[];
      resolve(bytes: Uint8Array<ArrayBuffer>): void;
      reject(error: Error): void;
    }
  >();
  const port = chrome.runtime.connect({ name: "view" });
  port.onMessage.addListener((message: BackgroundMessage) => {
    if (message.type === "scene_bytes" || message.type === "scene_error") {
      const waiting = pending.get(message.request);
      if (!waiting) return;
      if (message.type === "scene_error") {
        pending.delete(message.request);
        return waiting.reject(new Error(message.message));
      }
      waiting.pieces.push(Uint8Array.from(atob(message.data), (char) => char.charCodeAt(0)));
      if (!message.last) return;
      pending.delete(message.request);
      const bytes = new Uint8Array(waiting.pieces.reduce((sum, piece) => sum + piece.length, 0));
      let offset = 0;
      for (const piece of waiting.pieces) {
        bytes.set(piece, offset);
        offset += piece.length;
      }
      return waiting.resolve(bytes);
    }
    if (message.type === "snapshot") ({ state, tab } = message);
    else if (message.type === "tab") tab = message.tab;
    else state = applyEvent(state, message.event);
    render(state, tab);
  });
  port.onDisconnect.addListener(() => {
    state = applyEvent(state, {
      type: "host_down",
      message: "The extension restarted. Reload this page.",
    });
    for (const waiting of pending.values()) waiting.reject(new Error("The extension restarted."));
    pending.clear();
    render(state, tab);
  });
  return {
    send: (message: ViewMessage) => port.postMessage(message),
    /** Draws again with the same state, after a change that only this page knows about. */
    redraw: () => render(state, tab),
    /** Asks the host for a review's scene or one of its model files, and resolves to the bytes. */
    scene: (ask: DistributiveOmit<SceneRequest, "request">) =>
      new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        const request = crypto.randomUUID();
        pending.set(request, { pieces: [], resolve, reject });
        port.postMessage({ ...ask, request } satisfies ViewMessage);
      }),
  };
}
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type Session = ReturnType<typeof connectSession>;

// --- Markdown ----------------------------------------------------------------------------------

/** Bold and inline code. Everything else stays text. */
const inline = (text: string) =>
  text
    .split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
    .filter(Boolean)
    .map((part) =>
      part.startsWith("**")
        ? h("strong", "", part.slice(2, -2))
        : part.startsWith("`")
          ? h("code", "", part.slice(1, -1))
          : part,
    );

/** The small part of Markdown the agent uses: paragraphs, lists, headings, bold and code. */
function markdown(text: string) {
  const root = h("div", "agent");
  // The list or paragraph that the next line may continue.
  let open: HTMLUListElement | HTMLOListElement | HTMLParagraphElement | undefined;
  for (const line of text.trim().split("\n")) {
    const bullet = /^\s*[-*] (.*)$/.exec(line);
    const numbered = /^\s*\d+[.)] (.*)$/.exec(line);
    const item = bullet?.[1] ?? numbered?.[1];
    const heading = /^#+ (.*)$/.exec(line)?.[1];
    if (item !== undefined) {
      const tag = bullet ? "ul" : "ol";
      if (open?.localName !== tag) {
        open = h(tag);
        root.append(open);
      }
      open.append(h("li", "", ...inline(item)));
    } else if (line.trim() === "") {
      open = undefined;
    } else if (heading !== undefined) {
      root.append(h("p", "", h("strong", "", ...inline(heading))));
      open = undefined;
    } else if (open?.localName === "p") {
      open.append(" ", ...inline(line));
    } else {
      open = h("p", "", ...inline(line));
      root.append(open);
    }
  }
  return root;
}

/**
 * Each Cadsense tool as the desktop work log names it (`toolActionLabels` in
 * apps/web/src/components/chat/MessagesTimeline.logic.ts), plus `cad_open`, which it leaves out.
 */
const TOOL_LABELS: Readonly<Record<string, string>> = {
  cad_open: "Opening CAD",
  cad_context: "Reading CAD context",
  cad_hierarchy: "Exploring CAD structure",
  cad_checks: "Running CAD checks",
  cad_diff: "Comparing CAD versions",
  cad_measure: "Measuring CAD",
  cad_find_parts: "Finding CAD parts",
  cad_drive_options: "Finding drive options",
  cad_update_view: "Adjusting CAD view",
  cad_capture: "Looking at CAD",
  cad_comments_list: "Reading CAD comments",
  cad_comment_locate: "Placing comment markers",
  cad_comment_inspect: "Checking comment markers",
  cad_comments_publish: "Publishing comments",
};
const toolLabel = (name: string) =>
  TOOL_LABELS[name] ?? capitalize(name.replace(/^cad_/, "").replaceAll("_", " "));

/** The desktop's severity fill for a comment's number badge and pins. No severity is a concern. */
export const severityClass = (severity: string | null) =>
  `severity-${["blocker", "concern", "question", "nit"].includes(severity ?? "") ? severity : "concern"}`;

/** A comment's number on its severity's color, as the desktop's `CommentBadge`. */
export function commentBadge(comment: Pick<ShownComment, "number" | "severity">) {
  return h("span", `badge ${severityClass(comment.severity)}`, String(comment.number));
}

/** The desktop chat lists this many of a turn's comments, then "+N more". */
const MAX_LISTED_COMMENTS = 4;

/**
 * The desktop chat's "N review comments" card (`CadPublishedComments`): the comments a turn
 * published, each opening its place in the comments card, and a button that opens them all.
 */
function reviewCommentsCard(
  comments: ReadonlyArray<ShownComment>,
  onOpen: (number: number | null) => void,
) {
  const listed = comments.slice(0, MAX_LISTED_COMMENTS);
  const unlisted = comments.length - listed.length;
  const heading = plural(comments.length, "review comment");
  const open = h(
    "button",
    "review-card-open",
    unlisted > 0 ? `Show all ${comments.length} in CAD` : "Open comments in CAD",
    icon("arrow", "icon"),
  );
  open.type = "button";
  open.addEventListener("click", () => onOpen(null));
  const card = h(
    "section",
    "review-card",
    h("div", "review-card-head", h("span", "", icon("chat")), h("h3", "", heading)),
    h(
      "div",
      "review-card-rows",
      ...listed.map((comment) => {
        const row = h(
          "button",
          "review-card-row",
          h("span", "review-card-badge", commentBadge(comment)),
          h("span", "review-card-title", comment.title),
          comment.targets[0] && h("span", "review-card-detail", comment.targets[0].label),
        );
        row.type = "button";
        row.dataset.comment = String(comment.number);
        row.addEventListener("click", () => onOpen(comment.number));
        return row;
      }),
      unlisted > 0 && h("p", "review-card-more", `+${unlisted} more`),
    ),
    open,
  );
  card.setAttribute("aria-label", heading);
  return card;
}

/** The desktop app's one-click starts for a new conversation. The first is the suggested one. */
const STARTING_TASKS = [
  {
    label: "Review the design",
    detail: "Checks, pictures, and comments on problems",
    icon: "scan",
    prompt:
      "Review this design and identify details that need attention. Explain your findings and reference the relevant parts.",
  },
  {
    label: "Explore the assembly",
    detail: "How the main parts fit and move together",
    icon: "stack",
    prompt:
      "Walk me through this assembly and explain how its main components fit and work together.",
  },
  {
    label: "Plan a change",
    detail: "Agree on the change and its limits before any edit",
    icon: "edit",
    prompt:
      "Help me plan a design change. Start by asking what I want to change and what constraints matter.",
  },
] as const;

/** The desktop chat's start of a conversation: the model, one line, and the starting tasks. */
function hero(modelName: string, onTask: (prompt: string) => void) {
  return h(
    "div",
    "hero",
    h("div", "hero-preview", icon("model"), h("span", "", modelName)),
    h("h1", "", modelName),
    h("p", "", "Review the model, inspect parts, or plan a change."),
    h(
      "div",
      "hero-tasks",
      ...STARTING_TASKS.map((task, index) => {
        const button = h("button", index === 0 ? "primary" : "", icon(task.icon), task.label);
        button.type = "button";
        button.addEventListener("click", () => onTask(task.prompt));
        return button;
      }),
    ),
  );
}

/**
 * The sidebar's start of a conversation. The model is on screen in Onshape beside it, so it shows
 * no picture or name: just the starting tasks, as one list just above the composer.
 */
function suggestions(onTask: (prompt: string) => void) {
  return h(
    "div",
    "suggestions",
    h("div", "suggestions-label", "Start with"),
    h(
      "div",
      "suggestions-list",
      ...STARTING_TASKS.map((task) => {
        const row = h(
          "button",
          "suggestion",
          h("span", "suggestion-icon", icon(task.icon, "icon small")),
          h("span", "suggestion-text", h("b", "", task.label), h("small", "", task.detail)),
          icon("arrow", "icon small suggestion-go"),
        );
        row.type = "button";
        row.addEventListener("click", () => onTask(task.prompt));
        return row;
      }),
    ),
  );
}

interface StreamOptions {
  /** Shown when there is no conversation yet. */
  readonly emptyText: string;
  /**
   * With a model to review, an empty conversation shows the starting tasks instead: centered under
   * the model's name in the pop-out (`hero`), or as a list above the composer in the sidebar.
   */
  readonly start?: {
    readonly layout: "hero" | "suggestions";
    readonly modelName: string;
    readonly onTask: (prompt: string) => void;
  };
  /** How this page refers to the tab whose session reads Onshape: "this tab" in the sidebar. */
  readonly relayName: string;
  /** Opens the comments card beside the 3D view, at one comment when given its number. */
  readonly onOpenComments: (number: number | null) => void;
  /** Sends a prompt as if typed, for Redo with feedback. Without it the answer has no Redo. */
  readonly onSend?: (text: string) => void;
}

// --- Message times and actions, as the desktop chat's ---------------------------------------------

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const shortDate = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

/** "2:01 PM", "yesterday at 2:01 PM" or "11/3 2:01 PM": the desktop's `formatDayAwareTimestamp`. */
function messageTime(iso: string) {
  const date = new Date(iso);
  const day = (of: Date) => new Date(of.getFullYear(), of.getMonth(), of.getDate()).getTime();
  const daysAgo = Math.round((day(new Date()) - day(date)) / 86_400_000);
  const time = clock.format(date);
  if (daysAgo <= 0) return time;
  return daysAgo === 1 ? `yesterday at ${time}` : `${shortDate.format(date)} ${time}`;
}

/** "40s", "4.2s", "1m 35s": the desktop's `formatDuration` for a turn's "Worked for" fold. */
function formatDuration(ms: number) {
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 10_000) {
    const tenths = Math.round(ms / 100) / 10;
    return tenths >= 10 ? "10s" : `${tenths.toFixed(1)}s`;
  }
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  if (seconds === 0) return `${minutes}m`;
  return seconds === 60 ? `${minutes + 1}m` : `${minutes}m ${seconds}s`;
}

/** A message's time, with the full date as its tooltip. Nothing for a message with no time. */
function timeLabel(at: string | null) {
  if (at === null) return null;
  const label = h("p", "message-time", messageTime(at));
  label.title = `${clock.format(new Date(at))}, ${longDate.format(new Date(at))}`;
  return label;
}

/** A ghost icon button of the hover rows under a message. */
function metaButton(name: IconName, label: string, onClick: (button: HTMLButtonElement) => void) {
  const button = h("button", "meta-button", icon(name));
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", () => onClick(button));
  return button;
}

/** Copies `text`, and shows a check in place of the copy icon for a second, as the desktop does. */
const copyButton = (text: string) =>
  metaButton("copy", "Copy to clipboard", (button) => {
    void navigator.clipboard.writeText(text).then(() => {
      button.replaceChildren(icon("check", "icon copied"));
      button.disabled = true;
      setTimeout(() => {
        button.replaceChildren(icon("copy"));
        button.disabled = false;
      }, 1000);
    });
  });

/**
 * Thumbs up and down on an answer. The desktop saves a rating with the thread. The extension has
 * no thread store, so a rating is kept in this browser, under the answer's time.
 */
function ratingButtons(at: string) {
  const key = `cadsense:rating:${at}`;
  const read = () => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const write = (value: string | null) => {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // A page without storage keeps no rating.
    }
  };
  const thumb = (value: "up" | "down", label: string) => {
    const draw = (button: HTMLButtonElement) => {
      const active = read() === value;
      button.replaceChildren(
        icon(active ? `thumb-${value}-fill` : `thumb-${value}`, active ? "icon active" : "icon"),
      );
      button.title = active ? "Remove rating" : label;
      button.setAttribute("aria-pressed", String(active));
    };
    const button = metaButton(`thumb-${value}`, label, (pressed) => {
      write(read() === value ? null : value);
      for (const each of [up, down]) draw(each);
      draw(pressed);
    });
    button.setAttribute("aria-label", label);
    draw(button);
    return button;
  };
  const up = thumb("up", "Good response");
  const down = thumb("down", "Bad response");
  return [up, down];
}

const REDO_CHIPS = ["Too long", "Wrong approach", "Missed something", "More detail"] as const;

/** The answer whose Redo box is open, by its time, and what is typed there. Kept across redraws. */
let redo: { readonly at: string; text: string } | null = null;

/** The desktop's `RedoFeedbackForm`: feedback that goes back to the agent as a new prompt. */
function redoForm(at: string, onSend: (text: string) => void, onClose: () => void) {
  const open = redo?.at === at ? redo : (redo = { at, text: "" });
  const box = h("textarea");
  box.rows = 1;
  box.placeholder = "What should change?";
  box.setAttribute("aria-label", "Feedback on this response");
  box.value = open.text;
  const submit = h("button", "redo-submit", "Redo");
  submit.type = "submit";
  const sync = () => {
    open.text = box.value;
    submit.disabled = box.value.trim() === "";
  };
  sync();
  box.addEventListener("input", sync);
  const cancel = h("button", "redo-cancel", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", onClose);
  const chips = REDO_CHIPS.map((chip) => {
    const button = h("button", "redo-chip", chip);
    button.type = "button";
    button.addEventListener("click", () => {
      const current = box.value.trimEnd();
      box.value =
        current === "" ? `${chip}. ` : `${current}${/[.!?]$/.test(current) ? "" : "."} ${chip}. `;
      sync();
      box.focus();
    });
    return button;
  });
  const form = h(
    "form",
    "redo-form",
    box,
    h(
      "div",
      "redo-row",
      h("div", "redo-chips", ...chips),
      h("div", "redo-actions", cancel, submit),
    ),
  );
  const send = () => {
    const feedback = box.value.trim();
    if (feedback === "") return;
    redo = null;
    onSend(
      `Feedback on your last response: ${/[.!?]$/.test(feedback) ? feedback : `${feedback}.`} Please redo it.`,
    );
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    send();
  });
  box.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
  queueMicrotask(() => {
    if (box.isConnected && document.activeElement?.localName !== "textarea") box.focus();
  });
  return form;
}

/**
 * The desktop's expanded image preview: one of the agent's pictures over the page, with the
 * others a key press away. Escape or a click outside the picture closes it.
 */
function openPictures(images: ReadonlyArray<string>, start: number) {
  let index = start;
  const picture = h("img");
  picture.alt = "A picture the agent took of the model";
  const count = h("span", "lightbox-count");
  const step = (by: number) => {
    index = (index + by + images.length) % images.length;
    picture.src = pngUrl(images[index]!);
    count.textContent = `${index + 1} / ${images.length}`;
  };
  const button = (name: IconName, label: string, className: string, onClick: () => void) => {
    const each = h("button", `lightbox-button ${className}`, icon(name));
    each.type = "button";
    each.title = label;
    each.setAttribute("aria-label", label);
    each.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return each;
  };
  const close = () => {
    overlay.remove();
    removeEventListener("keydown", onKey);
  };
  const several = images.length > 1;
  const overlay = h(
    "div",
    "lightbox",
    picture,
    button("close", "Close", "lightbox-close", close),
    several && button("chevron-left", "Previous picture", "lightbox-previous", () => step(-1)),
    several && button("chevron-right", "Next picture", "lightbox-next", () => step(1)),
    several && count,
  );
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", "Picture preview");
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") close();
    else if (several && event.key === "ArrowLeft") step(-1);
    else if (several && event.key === "ArrowRight") step(1);
  };
  addEventListener("keydown", onKey);
  step(0);
  document.body.append(overlay);
}

// --- Conversation ------------------------------------------------------------------------------

/** The user's message: the bubble, then its time and Copy, shown on hover. */
function userMessage(entry: Extract<StreamEntry, { kind: "user" }>) {
  return h(
    "div",
    "user-row",
    h("div", "user", entry.text),
    h("div", "message-meta user-meta", timeLabel(entry.at), copyButton(entry.text)),
  );
}

/**
 * An answer. The last one of a finished turn has the desktop's row under it, shown on hover:
 * Copy, thumbs up and down, Redo with feedback on the newest answer only, and its time.
 */
function agentMessage(
  entry: Extract<StreamEntry, { kind: "agent" }>,
  meta: { readonly redoable: boolean } | null,
  options: StreamOptions,
  redraw: () => void,
  key: string,
  live: boolean,
) {
  const row = h("div", "agent-row", revealedText(key, entry.text, live));
  if (!meta) return row;
  const at = entry.at;
  const canRedo = meta.redoable && options.onSend !== undefined && at !== null;
  const feedbackOpen = canRedo && redo?.at === at;
  const redoButton =
    canRedo &&
    metaButton("redo", "Redo with feedback", () => {
      redo = feedbackOpen ? null : { at, text: "" };
      redraw();
    });
  if (redoButton) redoButton.setAttribute("aria-expanded", String(feedbackOpen));
  row.append(
    h(
      "div",
      feedbackOpen ? "message-meta agent-meta held" : "message-meta agent-meta",
      copyButton(entry.text),
      ...(at === null ? [] : ratingButtons(at)),
      redoButton,
      timeLabel(at),
    ),
  );
  if (feedbackOpen && options.onSend)
    row.append(
      redoForm(at, options.onSend, () => {
        redo = null;
        redraw();
      }),
    );
  return row;
}

/**
 * Answers that arrive while the page is open play out at a steady pace. After it thinks, the API
 * often sends a whole answer within a few milliseconds, which would otherwise appear in one jump.
 * Each answer, by row key, keeps how much of it shows, and one animation frame loop redraws only
 * the answers still catching up, never the whole conversation.
 */
const reveals = new Map<string, { shown: number; text: string; body: HTMLElement }>();
let revealFrame = 0;

/** An answer's text, as much as has played out. `live` is false for a conversation drawn whole. */
function revealedText(key: string, text: string, live: boolean) {
  const body = h("div", "agent-reveal");
  const known = reveals.get(key);
  if (!known && !live) {
    reveals.set(key, { shown: text.length, text, body });
    body.append(markdown(text));
    return body;
  }
  const shown = Math.min(known?.shown ?? 0, text.length);
  reveals.set(key, { shown, text, body });
  body.append(markdown(text.slice(0, shown)));
  if (shown < text.length && !revealFrame) revealFrame = requestAnimationFrame(playReveals);
  return body;
}

/** Shows more of every answer that is behind: a share of what is left, so a long burst plays out in about two seconds and a trickle keeps up. */
function playReveals() {
  revealFrame = 0;
  let behind = false;
  for (const reveal of reveals.values()) {
    if (reveal.shown >= reveal.text.length) continue;
    const left = reveal.text.length - reveal.shown;
    reveal.shown += Math.max(4, Math.ceil(left / 24));
    // The conversation stays scrolled to its end while the answer grows, unless scrolled up.
    const stream = reveal.body.closest<HTMLElement>(".stream");
    const atEnd = stream && stream.scrollHeight - stream.scrollTop - stream.clientHeight < 60;
    reveal.body.replaceChildren(markdown(reveal.text.slice(0, reveal.shown)));
    if (stream && atEnd) stream.scrollTop = stream.scrollHeight;
    behind ||= reveal.shown < reveal.text.length;
  }
  if (behind) revealFrame = requestAnimationFrame(playReveals);
}

// --- Work log and live status, as the desktop's -----------------------------------------------------

/**
 * Keys of the rows this page has drawn, so only a row that is new gets the entrance animation:
 * the conversation is drawn again on every event, and a replayed animation would flicker.
 */
const drawnRows = new Set<string>();
/** Marks `element` as entering when `key` has not been drawn before. Returns `element`. */
function entering<T extends Element>(element: T, key: string, animate: boolean) {
  if (!drawnRows.has(key)) {
    drawnRows.add(key);
    if (animate) element.classList.add("enter");
  }
  return element;
}

/** One row of the desktop work log: a 24px icon slot, then its label. */
function workRow(name: IconName, text: string, tone: "tool" | "info" | "error" = "tool") {
  return h(
    "div",
    `work-row ${tone}`,
    h("span", "work-icon", icon(name)),
    h("span", "work-label", text),
  );
}

/** Tool-call stacks the user opened, by block key. */
const openWorkBlocks = new Set<string>();

/** How long the stack's row takes to change to a new tool, in milliseconds. T3 Code's timing. */
const MORPH_MS = 650;
/**
 * The tool each stack last showed, the one it changed from, and when. The conversation is drawn
 * again on every event, so a change in progress resumes with a negative delay rather than
 * starting over.
 */
const stackTops = new Map<
  string,
  { readonly run: number; readonly tool: string; readonly from: string | null; readonly at: number }
>();

/** Plays `element`'s animation as if it had started at `since`. */
function resume(element: HTMLElement, since: number) {
  element.style.animationDelay = `${-(Date.now() - since)}ms`;
  return element;
}

/** Where each run of one tool, called several times in a row, starts in `steps`. */
const runStarts = (steps: ReadonlyArray<string>) =>
  steps.flatMap((tool, index) => (index === 0 || steps[index - 1] !== tool ? [index] : []));

/**
 * A block's tool calls as T3 Code's tool stack: one row with the latest tool. Further calls of the
 * same tool keep the row as it is. A different tool morphs in: the old row lifts out with a blur
 * as the new one rises in. A chevron over the icon, shown on hover, unfolds every earlier call.
 */
function toolStack(
  steps: ReadonlyArray<string>,
  key: string,
  animate: boolean,
  redraw: () => void,
) {
  const tool = steps.at(-1);
  if (tool === undefined) return null;
  const run = runStarts(steps).length - 1;
  const open = openWorkBlocks.has(key) && steps.length > 1;
  const now = Date.now();
  const seen = stackTops.get(key);
  const shown =
    seen && seen.run === run
      ? seen
      : { run, tool, from: seen && animate ? seen.tool : null, at: now };
  stackTops.set(key, shown);
  const morphing = shown.from !== null && now - shown.at < MORPH_MS && !open;

  const plain = (name: string) => workRow("model", toolLabel(name));
  const current = plain(tool);
  const viewport = h("div", "tool-viewport");
  if (morphing && shown.from) {
    const leaving = resume(h("div", "tool-exit", plain(shown.from)), shown.at);
    leaving.setAttribute("aria-hidden", "true");
    viewport.append(leaving, resume(h("div", "tool-enter", current), shown.at));
  } else viewport.append(current);

  const toggle =
    steps.length > 1
      ? h("button", open ? "tool-toggle open" : "tool-toggle", icon("chevron"))
      : null;
  if (toggle) {
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute(
      "aria-label",
      open ? "Collapse tool call history" : `Show all ${steps.length} tool calls`,
    );
    toggle.addEventListener("click", () => {
      if (!openWorkBlocks.delete(key)) openWorkBlocks.add(key);
      redraw();
    });
  }
  const stack = h(
    "section",
    "tool-stack",
    viewport,
    open && h("div", "tool-history", ...steps.slice(0, -1).map((step) => plain(step))),
    toggle,
  );
  stack.setAttribute(
    "aria-label",
    steps.length === 1 ? "1 tool call" : `${steps.length} tool calls`,
  );
  return entering(stack, `${key}:stack`, animate);
}

/**
 * What the agent did between messages: its tool calls as a stack, refused Onshape calls, and the
 * pictures it took. `running` while its turn runs.
 */
function workBlock(
  entry: Extract<StreamEntry, { kind: "work" }>,
  key: string,
  animate: boolean,
  state: SessionState,
  options: StreamOptions,
  redraw: () => void,
  running: boolean,
) {
  const images = entry.captures.flatMap((index) => state.captures[index]?.image ?? []);
  const pictures = images.map((image, index) => {
    const picture = h("img");
    picture.src = pngUrl(image);
    picture.alt = "A picture the agent took of the model";
    picture.dataset.capture = "";
    const tile = h("button", "film-tile", picture);
    tile.type = "button";
    tile.setAttribute("aria-label", `Open picture ${index + 1} of ${images.length}`);
    tile.addEventListener("click", () => openPictures(images, index));
    return entering(tile, `${key}:picture:${index}`, animate);
  });
  const lines = [
    // While the turn runs, the live header names the call in progress, so the stack lists only
    // the calls that have returned. A call joins it when it returns.
    toolStack(running ? entry.steps.slice(0, entry.done) : entry.steps, key, animate, redraw),
    entry.refusedOnshapeCalls > 0 &&
      workRow(
        "close",
        `Onshape refused ${plural(entry.refusedOnshapeCalls, "call")} through ${options.relayName}`,
        "error",
      ),
    pictures.length > 0 && h("div", "filmstrip", ...pictures),
  ].filter(Boolean);
  return lines.length > 0 ? h("section", "work", ...lines) : null;
}

/** "12s" or "1m 5s" since an ISO time, for the live "Working for" row. */
function workingFor(since: string) {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
// One clock for every live timer on the page, writing only their text.
setInterval(() => {
  for (const timer of document.querySelectorAll<HTMLElement>("[data-since]"))
    timer.textContent = workingFor(timer.dataset.since ?? "");
}, 1000);

/**
 * The live header of a running turn, under its prompt, where the "Worked for" fold goes once it
 * ends: what the agent is doing now, with a highlight sweeping across it and an animated mark for
 * that kind of CAD work (`activity-glyphs.ts`), and how long the turn has run. It is one element
 * kept across redraws, which `reconcile` leaves in place, so its animations run on rather than
 * restarting at every event.
 */
const liveStatus = (() => {
  const timer = h("span", "working-timer");
  const slot = h("span", "work-icon");
  const echo = h("span", "work-icon");
  const label = h("span", "live-label");
  const highlighted = h("span", "live-label");
  const activity = h(
    "div",
    "live-row",
    h("div", "live-content", slot, label),
    h(
      "div",
      "live-focus",
      h(
        "div",
        "live-focus-counter",
        h("div", "live-focus-aligned", h("div", "live-content highlighted", echo, highlighted)),
      ),
    ),
  );
  activity.lastElementChild?.setAttribute("aria-hidden", "true");
  const header = h("div", "working-row", activity, timer);
  header.setAttribute("role", "status");
  let shown: Activity | null = null;
  return {
    /** What the header last said, which the fold turns from when the turn ends. */
    get label() {
      return label.textContent ?? "";
    },
    /**
     * The header for a turn that started at `since`: the tool the agent is in, or writing while
     * its text streams, or thinking.
     */
    header(since: string | null, tool: string | undefined, writing: boolean) {
      if (since === null) {
        timer.removeAttribute("data-since");
        timer.textContent = "";
      } else {
        timer.dataset.since = since;
        timer.textContent = workingFor(since);
      }
      const kind = activityOf(tool);
      // A new kind of work swaps the mark, which fades in. The same kind keeps it running.
      if (kind !== shown) {
        shown = kind;
        slot.replaceChildren(activityGlyph(kind));
        echo.replaceChildren(activityGlyph(kind));
      }
      const text = tool !== undefined ? toolLabel(tool) : writing ? "Writing" : "Thinking";
      // A different label rises in, as the tool stack's row does. The same label stays still.
      if (label.textContent !== "" && label.textContent !== text) {
        activity.classList.remove("swap");
        void activity.offsetWidth;
        activity.classList.add("swap");
      }
      label.textContent = text;
      highlighted.textContent = text;
      return header;
    },
  };
})();

/** Turns whose folded steps are open, by the index of the turn's first entry. */
const expandedTurns = new Set<string>();

/**
 * Splits the stream into turns: a prompt and everything up to the next one. A steer, sent while
 * the agent ran, stays in the turn it joined.
 */
function turnsOf(stream: ReadonlyArray<StreamEntry>) {
  const turns: Array<Array<{ readonly entry: StreamEntry; readonly index: number }>> = [];
  stream.forEach((entry, index) => {
    if ((entry.kind === "user" && !entry.steer) || turns.length === 0) turns.push([]);
    turns.at(-1)!.push({ entry, index });
  });
  return turns;
}

/**
 * Draws the conversation as the desktop chat does. A finished turn keeps its prompt, its first
 * and last answers, and its comments. Its other answers and steps fold behind "Worked for 40s".
 * Stays scrolled to the end unless the user has scrolled up.
 */
export function renderStream(container: HTMLElement, state: SessionState, options: StreamOptions) {
  const atEnd = container.scrollHeight - container.scrollTop - container.clientHeight < 60;
  const draw = () => renderStream(container, state, options);
  const turns = turnsOf(state.stream);
  const nodes: Node[] = [];
  // Rows are keyed by the conversation and their place in it. A conversation drawn for the first
  // time on this page appears at once; only what arrives after that animates in.
  const first = state.stream[0];
  const conversation = first
    ? `${first.kind}:${"at" in first ? first.at : ""}:${"text" in first ? first.text.slice(0, 40) : ""}`
    : "";
  const animate = drawnRows.has(conversation);
  drawnRows.add(conversation);
  turns.forEach((turn, turnIndex) => {
    const newest = turnIndex === turns.length - 1;
    const settled = !(newest && state.running);
    const answers = turn.flatMap(({ entry }) => (entry.kind === "agent" ? [entry] : []));
    const result = turn.find(({ entry }) => entry.kind === "result")?.entry;
    const folded = new Set(
      settled
        ? turn
            .filter(
              ({ entry }) =>
                entry.kind === "work" ||
                (entry.kind === "agent" && entry !== answers[0] && entry !== answers.at(-1)),
            )
            .map(({ index }) => index)
        : [],
    );
    const key = `${turn[0]!.index}:${turn[0]!.entry.kind === "user" ? turn[0]!.entry.at : ""}`;
    const expanded = expandedTurns.has(key);
    // A turn seen running folds its steps away once, smoothly, when it ends.
    if (!settled) liveTurns.add(key);
    else if (liveTurns.has(key) && !settledAt.has(key)) settledAt.set(key, Date.now());
    const foldingSince = settledAt.get(key) ?? 0;
    const folding = !expanded && Date.now() - foldingSince < FOLD_MS;
    for (const { entry, index } of turn) {
      if (index === Math.min(...folded)) {
        const worked =
          result?.kind === "result" ? `Worked for ${formatDuration(result.durationMs)}` : "Worked";
        // As a turn ends, its "Working for" header turns into this fold in the same place.
        const start = turn[0]?.entry;
        const morph =
          Date.now() - foldingSince < MORPH_MS && start?.kind === "user" && start.at !== null;
        const label = h("span", "fold-label", worked);
        const labels = h("span", "fold-labels", label);
        if (morph && start?.kind === "user" && start.at !== null) {
          const was = h("span", "fold-label fold-out", liveStatus.label);
          was.setAttribute("aria-hidden", "true");
          labels.append(resume(was, foldingSince));
          resume(label, foldingSince).classList.add("fold-in");
        }
        const fold = h("button", "turn-fold", labels, icon(expanded ? "chevron" : "chevron-right"));
        fold.type = "button";
        fold.setAttribute("aria-expanded", String(expanded));
        fold.addEventListener("click", () => {
          if (!expandedTurns.delete(key)) expandedTurns.add(key);
          draw();
        });
        nodes.push(h("div", "turn-fold-row", fold));
      }
      const foldingAway = folded.has(index) && folding;
      if (folded.has(index) && !expanded && !foldingAway) continue;
      const rowKey = `${conversation}:${index}`;
      const node =
        entry.kind === "user"
          ? userMessage(entry)
          : entry.kind === "agent"
            ? agentMessage(
                entry,
                settled && entry === answers.at(-1) ? { redoable: newest && !state.running } : null,
                options,
                draw,
                rowKey,
                animate,
              )
            : entry.kind === "work"
              ? workBlock(entry, rowKey, animate, state, options, draw, !settled)
              : entry.kind === "comments"
                ? // While the turn runs its comments are one line in the work log. The card comes
                  // when the turn ends, or when the user stops it.
                  settled
                  ? reviewCommentsCard(
                      state.comments.filter((comment) => entry.numbers.includes(comment.number)),
                      options.onOpenComments,
                    )
                  : entry.numbers.length > 0
                    ? h(
                        "section",
                        "work",
                        workRow(
                          "comment",
                          `Published ${plural(entry.numbers.length, "comment")}`,
                          "info",
                        ),
                      )
                    : null
                : entry.kind === "error"
                  ? h("div", "stream-error", entry.text)
                  : entry.kind === "note"
                    ? h("section", "work", workRow("check", entry.text, "info"))
                    : entry.ok
                      ? null
                      : h("div", "stream-error", "The agent stopped with an error.");
      // A work block is a container: its own rows animate as they arrive.
      if (node && foldingAway) nodes.push(resume(h("div", "folding-away", node), foldingSince));
      else if (node)
        nodes.push(
          node instanceof Element && entry.kind !== "work" ? entering(node, rowKey, animate) : node,
        );
      // A running turn's header sits under its prompt, where its fold goes when it ends.
      if (!settled && entry === turn[0]?.entry) {
        const last = state.stream.at(-1);
        nodes.push(
          liveStatus.header(
            entry.kind === "user" ? entry.at : null,
            currentTool(state.stream),
            last?.kind === "agent" && last.streaming === true,
          ),
        );
      }
    }
  });
  reconcile(
    container,
    state.stream.length === 0
      ? [
          options.start
            ? options.start.layout === "hero"
              ? hero(options.start.modelName, options.start.onTask)
              : suggestions(options.start.onTask)
            : h("div", "empty", options.emptyText),
        ]
      : nodes,
  );
  if (atEnd) container.scrollTop = container.scrollHeight;
}

/**
 * Makes `nodes` the children of `parent`, leaving each one that is already there where it is. A
 * node taken out and put back would restart its animations, so the live header, kept across
 * redraws, must never move. Every other node is new on each redraw.
 */
function reconcile(parent: HTMLElement, nodes: ReadonlyArray<Node>) {
  const wanted = new Set(nodes);
  let at = parent.firstChild;
  const dropStale = () => {
    while (at && !wanted.has(at)) {
      const next: ChildNode | null = at.nextSibling;
      at.remove();
      at = next;
    }
  };
  for (const node of nodes) {
    dropStale();
    if (at === node) at = at.nextSibling;
    else parent.insertBefore(node, at);
  }
  dropStale();
}

/** How long the end of a turn takes to fold its steps and live row away, in milliseconds. */
const FOLD_MS = 320;
/** Turns this page saw running, and when each one ended. */
const liveTurns = new Set<string>();
const settledAt = new Map<string, number>();

/**
 * The tool the agent is in: the last call of the latest work block since it last spoke, while
 * that call has not returned. Comments and notes in between do not end the block.
 */
function currentTool(stream: ReadonlyArray<StreamEntry>) {
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const entry = stream[index]!;
    if (entry.kind === "work")
      return entry.done < entry.steps.length ? entry.steps.at(-1) : undefined;
    if (entry.kind === "agent" || entry.kind === "user") return undefined;
  }
  return undefined;
}

// --- Composer and page chrome ------------------------------------------------------------------

interface ComposerOptions {
  readonly placeholder: string;
  /** A prompt, with the model the picker shows. While the agent runs, it steers that run. */
  readonly onSend: (text: string, model: ModelChoice) => void;
  readonly onStop: () => void;
}

/** What the composer's one action button does now. */
type ComposerAction = "send" | "stop" | "steer";

const ACTION_LABELS: Readonly<Record<ComposerAction, string>> = {
  send: "Send message",
  stop: "Stop generation",
  steer: "Steer: send this to the agent now, while it works",
};

/**
 * Builds the desktop chat's composer inside `form`: the text box, the model picker, and one action
 * button. Idle, it sends what is typed and stays disabled while the box is empty. While the agent
 * runs it is Stop, and turns into Steer as soon as something is typed: Steer sends the text into
 * the running turn, which reads it at its next step. Clearing the text turns it back into Stop.
 * It has no attach button, because the extension cannot send files to the agent.
 */
export function mountComposer(form: HTMLFormElement, options: ComposerOptions) {
  const prompt = h("textarea");
  prompt.id = "prompt";
  prompt.placeholder = options.placeholder;
  prompt.rows = 2;
  const picker = mountModelPicker();
  const action = h(
    "button",
    "composer-action",
    icon("send", "icon action-send"),
    icon("stop", "icon action-stop"),
    icon("steer", "icon action-steer"),
  );
  action.id = "send";
  action.type = "submit";
  form.classList.add("composer");
  form.replaceChildren(prompt, h("div", "row", picker.element, action));

  let running = false;
  let ready = false;
  const current = (): ComposerAction =>
    !running ? "send" : prompt.value.trim() === "" ? "stop" : "steer";
  const refresh = () => {
    const mode = current();
    action.dataset.action = mode;
    action.setAttribute("aria-label", ACTION_LABELS[mode]);
    action.title = ACTION_LABELS[mode];
    action.disabled = mode !== "stop" && (!ready || prompt.value.trim() === "");
    form.dataset.action = mode;
  };
  const submit = () => {
    const mode = current();
    if (mode === "stop") return options.onStop();
    const text = prompt.value.trim();
    if (action.disabled || text === "") return;
    options.onSend(text, picker.current());
    prompt.value = "";
    refresh();
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
  });
  prompt.addEventListener("input", refresh);
  prompt.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    // Enter sends or steers. It never stops: an empty Enter while the agent runs does nothing.
    if (prompt.value.trim() !== "") submit();
  });
  refresh();
  return {
    /** Puts text in the box and the cursor after it. */
    prefill(text: string) {
      prompt.value = text;
      prompt.focus();
      refresh();
    },
    /** Sends `text` as if typed, with the picked model. For the starting tasks. */
    send(text: string) {
      if (ready && !running) options.onSend(text, picker.current());
    },
    sync(state: SessionState, canSend: boolean) {
      running = state.running;
      ready = state.host === "ready" && canSend;
      prompt.disabled = !canSend;
      refresh();
    },
  };
}

/** Makes `#log-toggle` show and hide the activity log, `#log-panel`. The log starts hidden. */
export function mountLogToggle() {
  const toggle = byId("log-toggle");
  toggle.append(icon("log"));
  toggle.addEventListener("click", () => {
    const panel = byId("log-panel");
    panel.hidden = !panel.hidden;
  });
}

/**
 * Updates what every page has around the conversation: the body's state attributes, the host
 * notice (`#host-notice`, shown only while the host is not ready) and the activity log (`#log`).
 */
export function syncChrome(state: SessionState, subjectReady: boolean) {
  document.body.dataset.host = state.host;
  document.body.dataset.run = state.running ? "running" : "idle";
  document.body.dataset.subject = subjectReady ? "ready" : "loading";
  const notice = byId("host-notice");
  notice.hidden = state.host === "ready";
  notice.textContent = state.hostStatus;
  notice.classList.toggle("error", state.host === "error");
  const log = byId("log");
  for (const { kind, text } of state.log.slice(log.childElementCount)) {
    const line = h("div", "", text);
    line.dataset.entry = kind;
    log.append(line);
  }
}
