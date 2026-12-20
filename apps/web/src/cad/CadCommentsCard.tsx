import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  type CadComment,
  type CadCommentsCatalog,
  type CadCommentSeverity,
  type CadSnapshotManifest,
  type ScopedThreadRef,
} from "@cadsense/contracts";
import { createPortal } from "react-dom";
import { newCommandId } from "../lib/utils";
import { cadCommentModelDescriptor } from "@cadsense/shared/cadCommentIdentity";
import {
  ChatIcon as MessageSquare,
  ChatCircleIcon,
  XIcon as X,
  CrosshairIcon as LocateFixed,
  CheckIcon as Check,
  ArrowCounterClockwiseIcon as RotateCcw,
  StackIcon,
  DotsThreeIcon,
  ClockCounterClockwiseIcon,
  EyeIcon,
  InfoIcon,
  ProhibitIcon,
  QuestionIcon,
  WarningCircleIcon,
  WarningIcon,
  WarningOctagonIcon,
  type Icon,
} from "~/lib/icons";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import {
  COMMENT_FOCUS_AGENT_VIEW,
  COMMENT_FOCUS_FAILURES,
  COMMENT_FOCUS_UNAVAILABLE,
} from "./cadCommentFocus";
import { cadPanelEnvironment } from "../state/cadPanel";
import { useAtomCommand } from "../state/use-atom-command";
import type { CadSceneRenderer } from "./CadSceneRenderer";
import type { CadCommentLocation } from "./cadCommentReviewStore";
import {
  CAD_COMMENT_CLUSTER_SIZE,
  CAD_COMMENT_PIN_SIZE,
  groupOverlappingCommentPins,
  type CadCommentScreenPin,
} from "./CadCommentGeometry";
import { CommentBadge, SEVERITY_FILL } from "./CadCommentBadge";
import { useDiscussCadComment } from "./useDiscussCadComment";
import { useSeedComposer } from "../hooks/useSeedComposer";
import {
  CadCommentFix,
  carriedOnto,
  defaultFixOption,
  fixChangeLabel,
  fixLinesUpWith,
  fixRecheckOutcome,
} from "./CadCommentFix";
import { CadFixPreview } from "./CadFixPreview";

/** How long the card animates when it opens or closes; matches the transitions in CadPanel.css. */
const CARD_ANIMATION_MS = 240;
/** Plain wording for why a newer model revision invalidated a comment's targets. */
const OUTDATED_REASONS: Record<NonNullable<CadComment["outdated"]>["reason"], string> = {
  removed: "part removed",
  moved: "part moved",
  "geometry-changed": "geometry changed",
};
/** The location of `comment` to focus: "all" means its only location when it has just one. */
const locationOf = (comment: CadComment, target: CadCommentLocation): CadCommentLocation =>
  target === "all" && comment.targets.length === 1 ? 0 : target;
/**
 * A collapsed row's part line: the location's part name without Onshape's instance suffix
 * ("Tube Plug <1>" reads "Tube Plug"), with how many parts or other names follow.
 */
const partSummary = (comment: CadComment) => {
  const labels = [
    ...new Set(comment.targets.map((target) => target.label.replace(/\s*<\d+>$/, ""))),
  ];
  const count = comment.targets.length;
  if (labels.length > 1) return `${labels[0]} +${labels.length - 1} more`;
  if (count > 1)
    return `${labels[0]} · ${count} ${comment.targets.every((t) => t.kind === "part") ? "parts" : "locations"}`;
  return labels[0] ?? "";
};
/** A pin's label: the comment number, plus a letter per location when it has several. */
const pinLabel = (comment: CadComment, target: number) =>
  `${comment.number}${comment.targets.length > 1 ? String.fromCharCode(97 + target) : ""}`;
/**
 * A pin's width before it has been measured: round up to two characters, a pill beyond that.
 * The draw loop measures each pin once and uses the real width from then on.
 */
const pinWidth = (label: string) =>
  label.length <= 2 ? CAD_COMMENT_PIN_SIZE : 12 + 7 * label.length;
/** Width of a group's "+N" count marker (12px semibold digits, 6px padding, 1.5px ring). */
const clusterWidth = (count: number) =>
  Math.max(CAD_COMMENT_CLUSTER_SIZE, 15 + 7.5 * (String(count).length + 1));
/** Measured pin widths. Labels never change for a pin element, so one read is enough. */
const measuredPinWidths = new WeakMap<HTMLElement, number>();
/** Placement and type shared by comment pins and group count markers. */
const PIN_SHAPE =
  "pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center leading-none font-semibold tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring";
/**
 * A single finding's round pin, filled with its severity color (see SEVERITY_FILL). A near
 * black rim (light for dark nit pins) and a faint dark halo keep every fill readable on both
 * light and dark parts. Sizes are in px to match CAD_COMMENT_PIN_SIZE, which grouping uses
 * (the app's 15px root font would make rem sizes drift from it).
 */
const PIN_CLASS = `${PIN_SHAPE} h-[22px] min-w-[22px] rounded-full border-[1.5px] border-[#0b0b0b] px-[6px] text-[11px] shadow-[0_0_0_1px_rgb(0_0_0/0.55),0_1px_3px_rgb(0_0_0/0.45)]`;
/**
 * A group's count marker: one rounded square, not a circle, on a neutral surface reading
 * "+3", never a bare numeral, so it can't be mistaken for comment #3. Its 1.5px ring takes the
 * color of the most severe comment inside (see clusterRing), so a hidden concern still shows.
 * "3 comments here: …" lives in its tooltip and accessible name. Expanded, it shows a stack
 * glyph at the centre of its pins. Sizes match clusterWidth and CAD_COMMENT_CLUSTER_SIZE.
 */
const PIN_GROUP_CLASS = `${PIN_SHAPE} group h-[24px] min-w-[24px] rounded-md border-[1.5px] bg-popover px-[6px] text-[12px] text-foreground shadow-[0_0_0_1px_rgb(0_0_0/0.55),0_1px_4px_rgb(0_0_0/0.6)] before:content-[attr(data-count)] aria-expanded:px-0 aria-expanded:before:content-none`;
/**
 * Width of the open comments card in CSS px, kept in step with CadPanel.css. The card sits
 * 12px from the viewport's right edge, so framing that avoids it reserves this plus 12px.
 */
export const CAD_COMMENTS_CARD_WIDTH = 328;
export interface CadCommentSelection {
  id: string;
  target: CadCommentLocation;
  request: number;
}
export interface CadCommentsCardProps {
  threadRef: ScopedThreadRef;
  comments: readonly CadComment[];
  /** Agent captures behind point targets, replayed when a point is selected. */
  captureViews: CadCommentsCatalog["captureViews"];
  manifest: CadSnapshotManifest | null;
  displayedSnapshotId: string;
  renderer: RefObject<CadSceneRenderer | null>;
  open: boolean;
  setOpen: (open: boolean) => void;
  selection: CadCommentSelection | null;
  clearSelection: (id?: string) => void;
  choose: (comment: CadComment, target: CadCommentLocation) => void;
  historical: boolean;
  back: () => void;
  /** True in the picture-in-picture preview, where the open card can cover the composer. */
  floating?: boolean;
  /**
   * A column beside the viewport (see CadPanel). When set, the open card renders into it as a
   * docked panel instead of floating over the model; the collapsed toggle stays in the corner.
   */
  dock?: HTMLElement | null;
}
export function CadCommentsCard({
  threadRef,
  comments,
  captureViews,
  manifest,
  displayedSnapshotId,
  renderer,
  open,
  setOpen,
  selection,
  clearSelection,
  choose,
  historical,
  back,
  floating = false,
  dock = null,
}: CadCommentsCardProps) {
  const [filter, setFilter] = useState<"open" | "reviewed" | "history">(
    historical ? "history" : "open",
  );
  // Entering a historical view jumps to the history tab.
  const [wasHistorical, setWasHistorical] = useState(historical);
  if (historical !== wasHistorical) {
    setWasHistorical(historical);
    if (historical) setFilter("history");
  }
  // How the selected location was framed (shown as an icon on its chip), and the outcome of
  // the last resolve/dismiss/reopen. Successes clear themselves; failures stay until closed.
  const [focusNotice, setFocusNotice] = useState("");
  const [reviewNotice, setReviewNotice] = useState<{ text: string; failed: boolean } | null>(null);
  const [pendingReviews, setPendingReviews] = useState<ReadonlySet<string>>(new Set());
  // The comment whose Dismiss control is showing its reason input, and the draft reason.
  const [dismissing, setDismissing] = useState<{ id: string; reason: string } | null>(null);
  const inFlightReviews = useRef(new Set<string>());
  const [layoutVersion, setLayoutVersion] = useState(0);
  // Whether the pointer has moved over the list since the card opened (see the list's hover).
  const [hoverReady, setHoverReady] = useState(false);
  // Severities the legend has turned off; their open findings leave the list and the scene.
  const [hiddenSeverities, setHiddenSeverities] = useState<ReadonlySet<CadCommentSeverity>>(
    () => new Set(),
  );
  // The fix option shown in a comment, whether it's drawn on the model, and while it is, whether
  // the viewport's switch shows the fix or the model as it is. Only the expanded comment's fix can
  // be previewed; leaving it, or closing the card, ends the preview.
  // The option is kept by its run, not its place in the list: the agent can replace a fix with
  // fewer options. A run that's gone takes the choice and its preview with it: the card falls back
  // to the option it opens on (see `shownFix`), and never draws a fix nobody asked to see.
  const [storedFixView, setFixView] = useState<{
    id: string;
    runId: string | null;
    previewing: boolean;
    showing: "fix" | "current";
  } | null>(null);
  const storedFix = storedFixView && comments.find((c) => c.id === storedFixView.id)?.fix;
  const runGone =
    !!storedFix && !storedFix.options.some((option) => option.runId === storedFixView.runId);
  if (runGone) setFixView(null);
  const fixView = runGone ? null : storedFixView;
  // What the view on screen does that a fix preview can't follow (see `fixPreviewView`).
  const [modelView, setModelView] = useState({ exploded: false, partial: false });
  useEffect(() => {
    if (!open) return;
    const read = () => {
      const next = renderer.current?.fixPreviewView();
      if (next)
        setModelView((current) =>
          current.exploded === next.exploded && current.partial === next.partial ? current : next,
        );
    };
    read();
    return renderer.current?.subscribeFrames(read);
  }, [open, renderer, manifest]);
  // Exploding the view ends the preview, so turning Explode off doesn't draw a fix by itself.
  useEffect(() => {
    if (modelView.exploded)
      setFixView((current) => (current?.previewing ? { ...current, previewing: false } : current));
  }, [modelView.exploded]);
  // Comments whose "fix is in your new revision" block the student closed with Keep open, by
  // comment and the revision that re-measured it (see `keptKey`): a later revision asks again.
  const [keptOpen, setKeptOpen] = useState<ReadonlySet<string>>(() => new Set());
  const keptKey = (comment: CadComment) => `${comment.id}:${comment.outdated?.snapshotId ?? ""}`;
  /**
   * The option of `comment`'s fix the card shows, its place among the options, and what a newer
   * revision says of the fix (see `fixRecheckOutcome`). Until the student picks one, it opens on
   * the option the new revision shows landed, else the recommended one.
   */
  const shownFix = (fix: NonNullable<CadComment["fix"]>, comment: CadComment) => {
    const found =
      fixView?.id === comment.id
        ? fix.options.findIndex((option) => option.runId === fixView.runId)
        : -1;
    const opening = defaultFixOption(fix);
    const landed = fixRecheckOutcome(fix, comment.outdated, opening, manifest);
    const index = found >= 0 ? found : landed?.kind === "landed" ? landed.index : opening;
    const outcome =
      comment.state !== "open"
        ? null
        : index === opening
          ? landed
          : fixRecheckOutcome(fix, comment.outdated, index, manifest);
    return {
      index,
      option: fix.options[index]!,
      outcome: outcome?.kind === "landed" && keptOpen.has(keptKey(comment)) ? null : outcome,
    };
  };
  // The pin group fanned out around its count marker, by the key of its first pin.
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const collapseTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The card animates whenever `open` changes. `settledOpen` is the state it last finished
  // animating to, so the open panel stays mounted until a close has played out.
  const [settledOpen, setSettledOpen] = useState(open);
  const settling = settledOpen !== open;
  const docked = dock !== null;
  useEffect(() => {
    if (!settling) return;
    const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setSettledOpen(open), reducedMotion ? 0 : CARD_ANIMATION_MS);
    return () => clearTimeout(timer);
  }, [open, settling]);
  const settlingRef = useRef(settling);
  useEffect(() => {
    settlingRef.current = settling;
  }, [settling]);
  const card = useRef<HTMLDivElement>(null),
    content = useRef<HTMLDivElement>(null),
    markers = useRef<HTMLDivElement>(null),
    host = useRef<HTMLDivElement>(null);
  // Selection and free area of the last focus, so re-renders never re-run an unchanged focus.
  const lastFocus = useRef("");
  /**
   * The part of the viewport the card leaves free, where a focused comment is framed. The
   * open card's content already has its final width and right edge while the card animates,
   * so this stays put through the opening animation instead of changing every frame. A docked
   * card sits beside the viewport, so the whole viewport is free.
   */
  const focusArea = () => {
    if (!host.current) return null;
    const bounds = host.current.getBoundingClientRect();
    if (docked)
      return {
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
        centerX: Math.round(bounds.width / 2),
        centerY: Math.round(bounds.height / 2),
      };
    // Layout sizes, not the content's box: its open animation scales it slightly, and the
    // card's right edge never moves.
    const cardBox = card.current?.getBoundingClientRect();
    const occupied = cardBox && {
      left: cardBox.right - (content.current?.offsetWidth ?? cardBox.width),
      bottom: cardBox.top + (content.current?.offsetHeight ?? cardBox.height),
    };
    const width = occupied ? Math.max(120, occupied.left - bounds.left - 16) : bounds.width;
    const below = occupied !== undefined && width < 240;
    const belowTop = occupied ? occupied.bottom - bounds.top + 16 : 0;
    const height = below ? Math.max(120, bounds.height - belowTop) : bounds.height;
    const areaWidth = below ? bounds.width : width;
    return {
      width: Math.round(areaWidth),
      height: Math.round(height),
      centerX: Math.round(areaWidth / 2),
      centerY: Math.round((below ? belowTop : 0) + height / 2),
    };
  };
  const review = useAtomCommand(cadPanelEnvironment.review, { reportFailure: false });
  const discussComment = useDiscussCadComment(threadRef);
  const seedComposer = useSeedComposer(threadRef);
  const descriptor = useMemo(
    () => (manifest ? cadCommentModelDescriptor(manifest) : null),
    [manifest],
  );
  const displayed = comments.filter((c) =>
    descriptor ? c.modelDescriptor === descriptor : c.snapshotId === displayedSnapshotId,
  );
  // Comments from an earlier revision that belong in Open here (see `carriedOnto`).
  const carried = comments.filter(
    (c) => carriedOnto(c, displayedSnapshotId) && !displayed.includes(c),
  );
  const isCarried = (c: CadComment) => carried.includes(c);
  const selected = comments.find((c) => c.id === selection?.id);
  const selectedCarried = selected !== undefined && isCarried(selected);
  const openComments = [...displayed.filter((c) => c.state === "open"), ...carried];
  const openCount = openComments.length;
  const blockerCount = openComments.filter((c) => c.severity === "blocker").length;
  // The tooltip spells out what the chip's count means.
  const toggleLabel = `Comments (${openCount} unresolved${blockerCount ? `, ${blockerCount} blocking` : ""})`;
  const lists = {
    // By number: numbers are the IDs the agent cites in chat ("#6"), so they read in order.
    // Severity shows as each number badge's color.
    open: openComments.sort((a, b) => a.number - b.number),
    reviewed: displayed.filter((c) => c.state !== "open"),
    // A carried comment shows in Open only; resolved, it's back here.
    history: comments.filter(
      (c) => (c.modelDescriptor !== descriptor || historical) && !isCarried(c),
    ),
  };
  /** Whether the legend filter shows `comment`: only open findings of a hidden severity drop. */
  const severityShown = (comment: CadComment) =>
    comment.state !== "open" || !comment.severity || !hiddenSeverities.has(comment.severity);
  const visible = lists[filter].filter(severityShown);
  const legend = SEVERITY_LEGEND.map((entry) => ({
    ...entry,
    count: lists.open.filter((c) => c.severity === entry.severity).length,
  })).filter((entry) => entry.count > 0);
  /**
   * Collapsed, the toggle is a chip like the view changes chip across the viewport: the icon
   * and "11 comments". The surface needs an explicit width to morph from, so it follows the
   * label: `ch` for the tabular digits and `em` for the word (in the surface's own font).
   */
  const toggleText = `${openCount} comment${openCount === 1 ? "" : "s"}`;
  const toggleWidth = openCount
    ? `calc(48px + ${String(openCount).length}ch + ${openCount === 1 ? 4.3 : 4.8}em)`
    : "var(--cad-overlay-control)";
  useEffect(() => {
    // Choosing a finding (from a pin or the chat) shows it even if its severity was filtered.
    const severity = selected?.severity;
    if (severity && hiddenSeverities.has(severity))
      setHiddenSeverities((hidden) => new Set([...hidden].filter((s) => s !== severity)));
    if (selected)
      setFilter(
        selectedCarried
          ? "open"
          : selected.modelDescriptor !== descriptor || historical
            ? "history"
            : selected.state === "open"
              ? "open"
              : "reviewed",
      );
  }, [selection?.id, descriptor, historical]);
  useEffect(() => {
    setFixView((current) => (current?.id === selection?.id ? current : null));
  }, [selection?.id]);
  useEffect(() => {
    if (!open) {
      setFixView(null);
      renderer.current?.endCommentReview();
      setHoverReady(false);
      lastFocus.current = "";
      setFocusNotice("");
      setReviewNotice(null);
      return;
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, renderer, setOpen]);
  useEffect(() => {
    // Leaving a focus (clicking empty space, resolving, or a carried comment, which has nothing
    // to frame here) eases back to the pre-focus camera.
    if (open && (!selection || selectedCarried))
      renderer.current?.endCommentReview({
        reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      });
  }, [open, selection, renderer, selectedCarried]);
  useEffect(() => {
    if (!open || !host.current) return;
    // Re-frame only when the free area really changes (a panel resize, a narrow layout's card
    // growing), never for every frame of the card's own animation.
    let area = JSON.stringify(focusArea());
    const observer = new ResizeObserver(() => {
      // A docked card leaves the whole viewport free at any size; the renderer keeps a focus
      // centered as the viewport animates, so there is nothing to re-frame.
      if (settlingRef.current || docked) return;
      const next = JSON.stringify(focusArea());
      if (next !== area) {
        area = next;
        setLayoutVersion((v) => v + 1);
      }
    });
    observer.observe(host.current);
    if (card.current) observer.observe(card.current);
    return () => observer.disconnect();
  }, [open, docked]);
  /**
   * Scrolls the expanded row into the list's view, then its fix's revision block: whether a fix
   * landed, when a newer revision measured it, is what the student opened it for.
   */
  const revealExpanded = () => {
    const row = content.current?.querySelector('[aria-expanded="true"]');
    row?.scrollIntoView({ block: "nearest" });
    row?.closest("article")?.querySelector("[data-cad-fix-revision]")?.scrollIntoView({
      block: "nearest",
    });
  };
  useEffect(() => {
    if (
      !open ||
      !selection ||
      !selected ||
      selected.modelDescriptor !== descriptor ||
      !host.current
    )
      return;
    const area = focusArea();
    const location = locationOf(selected, selection.target);
    const target = location === "all" ? null : selected.targets[location];
    if (!area || target === undefined) return;
    // Docked, the free area is the whole viewport whatever its size, so its size (which
    // animates as the dock opens) is no reason to focus again.
    const key = JSON.stringify([selection, descriptor, docked ? "docked" : area]);
    if (key === lastFocus.current) return;
    lastFocus.current = key;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // A comment with several locations opens on one view framing all of them.
    const notice =
      target === null
        ? renderer.current?.focusCommentTargets(selected.targets, area, reducedMotion)
        : renderer.current?.focusComment(
            target,
            area,
            reducedMotion,
            target.kind === "point" ? captureViews[target.captureId] : undefined,
          );
    setFocusNotice(notice ?? COMMENT_FOCUS_UNAVAILABLE);
    revealExpanded();
  }, [selection, descriptor, open, layoutVersion, settling, docked]);
  // A carried comment frames nothing on this revision, but its row and fix outcome still show.
  useEffect(() => {
    if (open && selectedCarried) revealExpanded();
  }, [open, selection, selectedCarried]);
  useEffect(() => {
    let frame = 0;
    const current = renderer.current;
    const byId = new Map(comments.map((comment) => [comment.id, comment]));
    // Reads layout once per pin, in the read pass before any marker moves this frame.
    const measurePin = (element: HTMLElement, label: string) => {
      const width = element.offsetWidth;
      if (!width) return pinWidth(label);
      measuredPinWidths.set(element, width);
      return width;
    };
    const place = (element: HTMLElement, x: number, y: number) => {
      element.style.visibility = "visible";
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;
    };
    const draw = () => {
      frame = 0;
      const root = markers.current;
      if (!root) return;
      // Read every projection first, then group pins that would pile up on screen.
      const pins: Array<
        CadCommentScreenPin & {
          element: HTMLElement;
          label: string;
          severity: CadCommentSeverity | null;
        }
      > = [];
      root.querySelectorAll<HTMLElement>("[data-comment]").forEach((element) => {
        const comment = byId.get(element.dataset.comment ?? "");
        const shown =
          manifest &&
          comment &&
          (comment.state === "open" ||
            (open && filter === "reviewed" && comment.id === selection?.id));
        const target = shown ? comment.targets[Number(element.dataset.target)] : null;
        const point = target ? current?.commentProjection(target) : null;
        if (!comment || !point?.visible) {
          element.style.visibility = "hidden";
          return;
        }
        const label = pinLabel(comment, Number(element.dataset.target));
        pins.push({
          element,
          label,
          severity: comment.severity,
          x: point.x,
          y: point.y,
          width: measuredPinWidths.get(element) ?? measurePin(element, label),
          pinned: open && comment.id === selection?.id,
        });
      });
      const counters = new Map<string, HTMLElement>();
      root.querySelectorAll<HTMLElement>("[data-pin-group]").forEach((element) => {
        counters.set(element.dataset.pinGroup ?? "", element);
        element.style.visibility = "hidden";
      });
      for (const indices of groupOverlappingCommentPins(pins, { clusterWidth })) {
        const group = indices.map((i) => pins[i]!);
        const head = group[0]!;
        if (group.length === 1) {
          place(head.element, head.x, head.y);
          head.element.style.zIndex = "";
          continue;
        }
        // A group shows one count marker at its centre, owned by its first pin. Expanded, its
        // pins fan out around that marker; collapsed, they hide behind it.
        const cx = group.reduce((sum, pin) => sum + pin.x, 0) / group.length;
        const cy = group.reduce((sum, pin) => sum + pin.y, 0) / group.length;
        const key = head.element.dataset.pinKey ?? "";
        const counter = counters.get(key);
        if (counter) {
          place(counter, cx, cy);
          const severities = group.map((pin) => pin.severity ?? "concern");
          const breakdown = SEVERITY_LEGEND.map(({ severity, label }) => {
            const count = severities.filter((s) => s === severity).length;
            return count ? `${count} ${label.toLowerCase()}${count === 1 ? "" : "s"}` : "";
          })
            .filter(Boolean)
            .join(", ");
          const name = `${group.length} comments here: ${group.map((pin) => pin.label).join(", ")} (${breakdown})`;
          counter.dataset.count = `+${group.length}`;
          counter.style.borderColor =
            CLUSTER_RING[
              SEVERITY_LEGEND.find(({ severity }) => severities.includes(severity))?.severity ??
                "concern"
            ];
          counter.setAttribute("aria-expanded", String(expandedGroup === key));
          counter.setAttribute("aria-label", name);
          counter.title = name;
        }
        if (expandedGroup !== key) {
          group.forEach((pin) => (pin.element.style.visibility = "hidden"));
          continue;
        }
        // Each pin gets a share of the ring as wide as itself plus a gap, starting at the top,
        // so wide pills never crowd their neighbours.
        const arcs = group.map((pin) => pin.width + 8);
        const circumference = arcs.reduce((sum, arc) => sum + arc, 0);
        // At least clear of the 28px hub the expanded marker shrinks to.
        const radius = Math.max(CAD_COMMENT_PIN_SIZE + 8, circumference / (2 * Math.PI));
        let along = -arcs[0]! / 2;
        group.forEach((pin, i) => {
          along += arcs[i]! / 2;
          const angle = -Math.PI / 2 + (2 * Math.PI * along) / circumference;
          along += arcs[i]! / 2;
          place(pin.element, cx + radius * Math.cos(angle), cy + radius * Math.sin(angle));
          pin.element.style.zIndex = "20";
        });
      }
    };
    // Project once after layout, then after renders in the same frame they were drawn:
    // deferring to the next animation frame paints markers one frame behind the model, which
    // shows as markers jumping away from their parts on a resize or orbit. A microtask still
    // runs before the browser paints and coalesces several renders into one update.
    // Projection runs on every pan/orbit frame, so it must stay cheap: no scene raycasts here.
    let queued = false;
    let active = true;
    frame = requestAnimationFrame(draw);
    const unsubscribe = current?.subscribeFrames(() => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!active) return;
        cancelAnimationFrame(frame);
        draw();
      });
    });
    return () => {
      active = false;
      unsubscribe?.();
      cancelAnimationFrame(frame);
    };
  }, [comments, manifest, renderer, open, filter, selection?.id, expandedGroup]);
  useEffect(() => () => clearTimeout(collapseTimer.current), []);
  // A group stays expanded while the pointer is over its marker or any of its pins; leaving
  // them all collapses it after a short grace period, so moving between them never flickers.
  const holdGroup = (key?: string) => {
    clearTimeout(collapseTimer.current);
    if (key !== undefined) setExpandedGroup(key);
  };
  const releaseGroup = () => {
    clearTimeout(collapseTimer.current);
    collapseTimer.current = setTimeout(() => setExpandedGroup(null), 300);
  };
  const change = async (c: CadComment, state: CadComment["state"], reason = "") => {
    // Guard synchronously as two clicks can arrive before React disables the controls.
    if (inFlightReviews.current.has(c.id)) return;
    inFlightReviews.current.add(c.id);
    setPendingReviews(new Set(inFlightReviews.current));
    setReviewNotice(null);
    const trimmed = reason.trim();
    try {
      const result = await review({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          commentId: c.id,
          expectedVersion: c.version,
          state,
          ...(trimmed ? { reason: trimmed } : {}),
          commandId: newCommandId(),
        },
      });
      if (result._tag !== "Failure") setDismissing((d) => (d?.id === c.id ? null : d));
      if (result._tag !== "Failure" && state !== "open") clearSelection(c.id);
      setReviewNotice(
        result._tag === "Failure"
          ? {
              text: "Could not update this finding. Reload its latest review state and try again.",
              failed: true,
            }
          : { text: `Comment ${c.number} ${state}.`, failed: false },
      );
    } finally {
      inFlightReviews.current.delete(c.id);
      setPendingReviews(new Set(inFlightReviews.current));
    }
  };
  useEffect(() => {
    if (!reviewNotice || reviewNotice.failed) return;
    const timer = setTimeout(() => setReviewNotice(null), 3000);
    return () => clearTimeout(timer);
  }, [reviewNotice]);
  /** Selects `c` from its row; `choose` keeps a carried comment on the revision on screen. */
  const select = (c: CadComment) => choose(c, "all");
  const discuss = (c: CadComment) => {
    discussComment(c);
    if (floating) setOpen(false);
  };
  /** Asks the agent, through the composer, whether `c`'s fix made it into the current model. */
  const askToRecheck = (c: CadComment) => {
    seedComposer(`Check whether the fix for comment #${c.number} worked on the current model.`);
    if (floating) setOpen(false);
  };
  // The open card's tabs and list, floating in the viewport's corner or docked beside it.
  const panel = (
    <div
      ref={content}
      aria-label="CAD comments"
      inert={!open}
      className={
        docked
          ? "cad-comments-dock flex min-h-0 flex-1 flex-col"
          : "cad-comments-content flex flex-col"
      }
    >
      {/* Labelled tabs and a close button, laid out like the view changes card. */}
      <div className="flex shrink-0 items-center gap-0.5 border-b ps-1.5 pe-1.5 pt-1.5 pb-[7px]">
        <div role="group" aria-label="Show comments" className="flex items-center gap-0.5">
          {COMMENT_FILTERS.map(({ id, label, tooltip }) => (
            <Tooltip key={id}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-pressed={filter === id}
                    onClick={() => setFilter(id)}
                    className={cn(
                      "relative flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:text-foreground",
                      filter === id &&
                        "text-foreground after:absolute after:inset-x-2 after:-bottom-[7px] after:h-0.5 after:rounded-full after:bg-foreground",
                    )}
                  />
                }
              >
                {label}
                <span
                  className={cn(
                    "tabular-nums text-muted-foreground",
                    lists[id].length === 0 && "text-muted-foreground/50",
                  )}
                >
                  {lists[id].length}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">{tooltip}</TooltipPopup>
            </Tooltip>
          ))}
        </div>
        <span className="flex-1" />
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Close comments"
          onClick={() => setOpen(false)}
        >
          <X className="size-4" />
        </Button>
      </div>
      {filter === "open" &&
        legend.length > 0 && (
          // The key for pin and badge colors, with how many open findings have each severity.
          // Each entry also toggles that severity in the list and the scene (all on at first).
          // Reviewed findings show muted badges, so the key only appears with the open list.
          <div
            role="group"
            aria-label="Filter by severity"
            className="flex shrink-0 flex-wrap items-center gap-x-1 border-b px-2.5 py-1 text-xs text-muted-foreground"
          >
            {legend.map(({ severity, label, count }) => {
              const shown = !hiddenSeverities.has(severity);
              return (
                <button
                  key={severity}
                  type="button"
                  aria-pressed={shown}
                  onClick={() =>
                    setHiddenSeverities((hidden) =>
                      shown
                        ? new Set([...hidden, severity])
                        : new Set([...hidden].filter((s) => s !== severity)),
                    )
                  }
                  className={cn(
                    "flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    !shown && "text-muted-foreground/50 line-through",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-2.5 rounded-full border border-transparent",
                      SEVERITY_FILL[severity],
                      !shown && "opacity-30",
                    )}
                  />
                  {label}
                  <span className={cn("tabular-nums", shown && "text-foreground/80")}>{count}</span>
                </button>
              );
            })}
          </div>
        )}
      {reviewNotice && (
        <div
          role="status"
          className={cn(
            "flex shrink-0 items-center gap-2 border-b ps-3 pe-1.5 py-1 text-xs",
            reviewNotice.failed ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        >
          <span className="min-w-0 flex-1">{reviewNotice.text}</span>
          {reviewNotice.failed && (
            <IconAction label="Close message" icon={<X />} onClick={() => setReviewNotice(null)} />
          )}
        </div>
      )}
      <div
        // The dock can open under a resting pointer (a pin click right where the dock appears);
        // row hover waits for real movement so that row never reads as a second selection.
        data-hover-ready={hoverReady || undefined}
        onPointerMove={() => {
          if (!hoverReady) setHoverReady(true);
        }}
        className="group/list min-h-0 flex-1 overflow-y-auto pt-1"
      >
        {visible.length ? (
          visible.map((c) => {
            const location = selection?.id === c.id ? locationOf(c, selection.target) : null;
            const expanded = location !== null;
            const previousRevision = c.modelDescriptor !== descriptor;
            const carriedHere = isCarried(c);
            // A carried row's locations are on the previous revision, not on the model shown.
            const partLine = carriedHere ? "From the previous revision" : partSummary(c);
            // A carried comment was outdated by the revision on screen.
            const outdated = c.outdated
              ? `Outdated: ${OUTDATED_REASONS[c.outdated.reason]} in ${carriedHere ? "this" : "a newer"} revision`
              : null;
            // The expanded finding's metadata line: "Concern · Interference · 2 parts".
            const metadata = [
              c.severity ? severityLabel(c.severity, c.category) : "",
              c.targets.length > 1
                ? `${c.targets.length} ${c.targets.every((t) => t.kind === "part") ? "parts" : "locations"}`
                : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <article
                key={c.id}
                className={cn(
                  // Collapsed rows: a 14px medium title over a 12px part line. The expanded
                  // row takes a blue-tinted background and a bar in the scene's selection blue
                  // (CadSceneModel's highlight), tying it to the highlighted part. Hover only
                  // lights a row once the pointer has moved over the list (see hoverReady).
                  "border-l-2 text-[14px] leading-[20px]",
                  expanded
                    ? "border-selection-accent bg-selection-accent/10"
                    : "border-transparent group-data-[hover-ready]/list:hover:bg-foreground/[0.04]",
                )}
              >
                {/* The padding lives on the button so the whole row is clickable. */}
                <button
                  className={cn(
                    "flex w-full cursor-pointer items-start gap-2.5 ps-[14px] pe-4 text-left",
                    expanded ? "pt-4 pb-3" : "py-[10px]",
                  )}
                  aria-expanded={expanded}
                  onClick={() => select(c)}
                >
                  {/* Fixed slot so one- and two-digit badges keep titles aligned. */}
                  <span className="flex w-5 shrink-0 pt-px">
                    <SeverityBadge comment={c} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "block",
                        expanded ? "font-semibold" : "line-clamp-2 font-medium",
                      )}
                    >
                      {c.title}
                    </span>
                    {(expanded ? metadata : partLine) && (
                      <span
                        className={cn(
                          "mt-0.5 block text-[12px] leading-[18px]",
                          expanded ? "text-foreground/70" : "truncate text-muted-foreground",
                        )}
                      >
                        {expanded ? metadata : partLine}
                      </span>
                    )}
                  </span>
                  {previousRevision && (
                    <RowStatusIcon icon={ClockCounterClockwiseIcon} label="Previous revision" />
                  )}
                  {outdated && (
                    <RowStatusIcon
                      icon={WarningCircleIcon}
                      label={outdated}
                      className="text-warning"
                    />
                  )}
                </button>
                {expanded && (
                  // 16px around the expanded finding; the body lines up under the title.
                  // 12px between the explanation, the part chip and the actions.
                  <div className="space-y-[12px] ps-[44px] pe-4 pb-4">
                    <p className="whitespace-pre-wrap text-[14px] leading-[21px] text-secondary-label">
                      {c.body}
                    </p>
                    {outdated && <p className="text-[12px] text-muted-foreground">{outdated}</p>}
                    {c.link && (
                      <button
                        className="cursor-pointer text-left underline"
                        onClick={() => {
                          const old = comments.find((x) => x.id === c.link?.commentId);
                          if (old) choose(old, 0);
                        }}
                      >
                        {c.link.kind}: {c.link.explanation}
                      </button>
                    )}
                    {comments
                      .filter((x) => x.link?.commentId === c.id)
                      .map((x) => (
                        <button
                          key={x.id}
                          className="block cursor-pointer text-left underline"
                          onClick={() => choose(x, 0)}
                        >
                          See {x.link?.kind}: {x.title}
                        </button>
                      ))}
                    {c.proposal && c.state === "open" && (
                      <p className="whitespace-pre-wrap">
                        Proposed resolution: {c.proposal.explanation}
                      </p>
                    )}
                    {c.fix &&
                      (() => {
                        const fix = c.fix;
                        const { index, option, outcome } = shownFix(fix, c);
                        return (
                          <CadCommentFix
                            fix={fix}
                            selected={index}
                            onSelect={(chosen) =>
                              // Choosing an option shows it, even from the model as it is.
                              setFixView((current) => ({
                                id: c.id,
                                runId: fix.options[chosen]?.runId ?? null,
                                previewing: current?.id === c.id && current.previewing,
                                showing: "fix",
                              }))
                            }
                            previewable={
                              (!previousRevision || carriedHere) && fixLinesUpWith(option, manifest)
                            }
                            previewing={
                              fixView?.id === c.id && fixView.previewing && !modelView.exploded
                            }
                            // The fix's model has its parts where the file puts them.
                            previewBlocked={
                              modelView.exploded
                                ? "Preview needs the parts in place. Turn off Explode to preview."
                                : null
                            }
                            onPreview={(on) =>
                              setFixView({
                                id: c.id,
                                runId: option.runId,
                                previewing: on,
                                showing: "fix",
                              })
                            }
                            revision={
                              outcome && {
                                outcome,
                                onResolve: () => void change(c, "resolved"),
                                resolving: pendingReviews.has(c.id),
                                onKeepOpen: () =>
                                  setKeptOpen((kept) => new Set(kept).add(keptKey(c))),
                                onCheck: () => askToRecheck(c),
                              }
                            }
                          />
                        );
                      })()}
                    {c.state === "dismissed" && c.reviewReason && (
                      <p className="text-[12px] text-muted-foreground">
                        Dismissed: {c.reviewReason}
                      </p>
                    )}
                    {/* Location chips wrap as whole chips; a long part name truncates inside its
                        chip (the tooltip holds the full name). Every location is one click away,
                        so there is no pager. */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {/* A carried comment's locations are on the previous revision: one chip
                          opens it there. */}
                      {carriedHere && (
                        <LocationChip
                          label="Show on the previous revision"
                          icon={ClockCounterClockwiseIcon}
                          selected={false}
                          notice=""
                          wholePartNote={undefined}
                          onClick={() => choose(c, "all")}
                        />
                      )}
                      {!carriedHere && c.targets.length > 1 && (
                        <LocationChip
                          label="All locations"
                          icon={StackIcon}
                          selected={location === "all"}
                          notice={location === "all" ? focusNotice : ""}
                          wholePartNote={undefined}
                          onClick={() => choose(c, "all")}
                        />
                      )}
                      {!carriedHere &&
                        c.targets.map((t, i) => (
                          <LocationChip
                            key={i}
                            label={t.label}
                            selected={location === i}
                            notice={location === i ? focusNotice : ""}
                            wholePartNote={
                              t.kind === "part" ? t.preciseLocationLimitation : undefined
                            }
                            onClick={() => choose(c, i)}
                          />
                        ))}
                    </div>
                    {/* Named review actions on their own row, below the locations. Dismiss
                        lives in the trailing overflow menu. */}
                    {dismissing?.id !== c.id && (
                      <div className="flex items-center gap-1">
                        {c.state === "open" ? (
                          <CardAction
                            label="Resolve"
                            tooltip="Mark resolved: the model now addresses this"
                            icon={<Check />}
                            emphasis
                            disabled={pendingReviews.has(c.id)}
                            onClick={() => void change(c, "resolved")}
                          />
                        ) : (
                          <CardAction
                            label="Reopen"
                            icon={<RotateCcw />}
                            emphasis
                            disabled={pendingReviews.has(c.id)}
                            onClick={() => void change(c, "open")}
                          />
                        )}
                        <CardAction
                          label="Discuss"
                          tooltip="Discuss this finding in chat"
                          icon={<ChatCircleIcon />}
                          onClick={() => discuss(c)}
                        />
                        {c.state === "open" && (
                          <Menu>
                            <MenuTrigger
                              render={
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label="More actions"
                                  className="ms-auto text-muted-foreground"
                                />
                              }
                            >
                              <DotsThreeIcon />
                            </MenuTrigger>
                            <MenuPopup align="end" className="w-64">
                              <MenuAction
                                label="Dismiss"
                                description="No change needed. A reason teaches later reviews."
                                icon={<ProhibitIcon />}
                                disabled={pendingReviews.has(c.id)}
                                onClick={() => setDismissing({ id: c.id, reason: "" })}
                              />
                            </MenuPopup>
                          </Menu>
                        )}
                      </div>
                    )}
                    {c.state === "open" && dismissing?.id === c.id && (
                      <form
                        className="flex min-w-0 gap-1"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void change(c, "dismissed", dismissing.reason);
                        }}
                      >
                        <input
                          autoFocus
                          aria-label="Dismiss reason"
                          className="h-7 min-w-0 flex-1 border-b bg-transparent px-1 text-xs outline-none placeholder:text-muted-foreground"
                          placeholder="Why? (optional, becomes a review learning)"
                          maxLength={500}
                          value={dismissing.reason}
                          disabled={pendingReviews.has(c.id)}
                          onChange={(event) =>
                            setDismissing({ id: c.id, reason: event.target.value })
                          }
                          onKeyDown={(event) => {
                            if (event.key !== "Escape") return;
                            event.preventDefault();
                            setDismissing(null);
                          }}
                        />
                        <Button
                          size="compact"
                          variant="ghost"
                          type="submit"
                          disabled={pendingReviews.has(c.id)}
                        >
                          Confirm
                        </Button>
                      </form>
                    )}
                  </div>
                )}
              </article>
            );
          })
        ) : (
          <p className="p-3 text-xs text-muted-foreground">
            {filter === "open"
              ? lists.open.length
                ? "Every severity is filtered out. Turn one back on above."
                : "No open comments. Reviewed findings remain in Reviewed."
              : "No findings in this group."}
          </p>
        )}
        {/* The list's last 24px: while more rows sit below, it sticks to the bottom edge and
            fades them out; scrolled to the end, it sits over this empty space instead. */}
        <div
          aria-hidden
          className="pointer-events-none sticky bottom-0 h-[24px] bg-linear-to-t from-popover to-transparent"
        />
      </div>
    </div>
  );
  return (
    <div
      ref={host}
      className="pointer-events-none absolute inset-0 z-20"
      style={{ containerType: "inline-size" }}
    >
      <div ref={markers} className="absolute inset-0 overflow-hidden">
        {displayed
          .filter(
            (c) =>
              manifest &&
              (c.state === "open" || (open && filter === "reviewed" && c.id === selection?.id)) &&
              severityShown(c),
          )
          // By number, so a group's count marker belongs to its lowest-numbered pin.
          .sort((a, b) => a.number - b.number)
          .flatMap((c) =>
            c.targets.map((t, i) => {
              const key = `${c.id}:${i}`;
              const focused = open && c.id === selection?.id;
              // While a comment is focused, the others step back but return on hover.
              const dimmed = open && selection !== null && !focused;
              return (
                <Fragment key={key}>
                  <button
                    type="button"
                    data-comment={c.id}
                    data-target={i}
                    data-pin-key={key}
                    style={{ visibility: "hidden" }}
                    aria-label={`Comment ${c.number}: ${t.label}`}
                    onClick={() => {
                      setExpandedGroup(null);
                      choose(c, i);
                    }}
                    onPointerEnter={() => holdGroup()}
                    onPointerLeave={releaseGroup}
                    className={cn(
                      PIN_CLASS,
                      SEVERITY_FILL[c.severity ?? "none"],
                      "transition-[opacity,scale] duration-150",
                      // A white ring, then a dark one that separates it from light geometry.
                      focused &&
                        "z-10 scale-[1.18] shadow-[0_0_0_2px_var(--color-white),0_0_0_3.5px_rgb(10_10_10/0.85)]",
                      dimmed && "opacity-70 hover:opacity-100",
                    )}
                  >
                    {pinLabel(c, i)}
                  </button>
                  <button
                    type="button"
                    data-pin-group={key}
                    style={{ visibility: "hidden" }}
                    onClick={() => setExpandedGroup((g) => (g === key ? null : key))}
                    onPointerEnter={() => holdGroup(key)}
                    onPointerLeave={releaseGroup}
                    className={cn(PIN_GROUP_CLASS, dimmed && "opacity-70 hover:opacity-100")}
                  >
                    <StackIcon
                      aria-hidden
                      className="hidden size-3 text-muted-foreground group-aria-expanded:block"
                    />
                  </button>
                </Fragment>
              );
            }),
          )}
      </div>
      {historical && (
        <div className="pointer-events-auto absolute left-3 top-3 flex max-w-[calc(100%-72px)] items-center gap-2 rounded-md border bg-popover px-2 py-1 text-xs">
          <span className="min-w-0 truncate">Previous CAD revision</span>
          <Button size="compact" variant="outline" className="shrink-0" onClick={back}>
            Back to current
          </Button>
        </div>
      )}
      {(() => {
        // The expanded comment's previewed option, when it lines up with the model shown.
        const previewed = fixView?.previewing
          ? [...displayed, ...carried].find((c) => c.id === fixView.id)
          : null;
        const option = previewed?.fix ? shownFix(previewed.fix, previewed).option : null;
        if (
          !open ||
          !fixView ||
          modelView.exploded ||
          !option?.model ||
          !fixLinesUpWith(option, manifest)
        )
          return null;
        return (
          <CadFixPreview
            key={option.model}
            renderer={renderer}
            environmentId={threadRef.environmentId}
            model={option.model}
            title={option.title}
            showing={fixView.showing}
            onShow={(showing) => setFixView({ ...fixView, showing })}
            label={fixChangeLabel(option)}
            onHide={() => {
              setFixView({ ...fixView, previewing: false });
              // The banner's button goes with the preview: keep focus on the card's toggle.
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLElement>("[data-cad-fix-preview-toggle]")
                  ?.focus({ preventScroll: true }),
              );
            }}
            everyPart={modelView.partial}
          />
        );
      })()}
      {/* Docked, the card stays in its column while the column closes, then unmounts. */}
      {docked && (open || settling) && createPortal(panel, dock)}
      {/* Docked, the surface is only ever the chip; it fades out while the column is open. */}
      <div
        ref={card}
        data-comments-surface
        data-open={open && !docked}
        data-closing={!open && settling && !docked}
        data-historical={historical}
        inert={docked && open}
        // Collapsed, the surface is as wide as the toggle chip; open, CadPanel.css sizes it.
        style={open && !docked ? undefined : { width: toggleWidth }}
        // 13px, so the collapsed chip's `ch`/`em` width matches its label (the card's own text
        // sets its sizes explicitly).
        className={cn(
          "cad-comments-surface pointer-events-auto absolute right-3 top-3 rounded-[8px] border bg-popover text-[13px] text-popover-foreground shadow-lg",
          docked && open && "opacity-0",
        )}
      >
        {(!open || docked) && (
          // Collapsed, the surface itself is the toggle: this button fills its inside edge to
          // edge with the same rounding, so hover lights up the one shape that then grows into
          // the card. It stays pinned to the corner while the card shrinks back into it.
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  // The accessible name is the visible label ("11 comments").
                  aria-label={openCount ? toggleText : "Comments"}
                  aria-expanded={false}
                  onClick={() => setOpen(true)}
                  style={{ width: `calc(${toggleWidth} - 2px)` }}
                  className="absolute inset-y-0 right-0 flex cursor-pointer items-center justify-center gap-1.5 rounded-[7px] font-medium outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
            >
              <MessageSquare aria-hidden className="size-[16px] shrink-0" />
              {openCount > 0 && <span className="tabular-nums">{toggleText}</span>}
            </TooltipTrigger>
            <TooltipPopup side="left">{toggleLabel}</TooltipPopup>
          </Tooltip>
        )}
        {!docked && (open || settling) && panel}
      </div>
    </div>
  );
}

const SEVERITY_CLASS: Record<CadCommentSeverity, string> = {
  blocker: "text-foreground",
  concern: "text-muted-foreground",
  question: "text-muted-foreground",
  nit: "text-muted-foreground/60",
};
/** The severity word ahead of a finding's title. Comments published without one show nothing. */
export function CadSeverityLabel({ severity }: { severity: CadCommentSeverity | null }) {
  return severity === null ? null : (
    <span data-severity={severity} className={`mr-1.5 shrink-0 ${SEVERITY_CLASS[severity]}`}>
      {severity}
    </span>
  );
}

const COMMENT_FILTERS = [
  { id: "open", label: "Open", tooltip: "Open findings on this revision" },
  { id: "reviewed", label: "Reviewed", tooltip: "Resolved and dismissed findings" },
  { id: "history", label: "History", tooltip: "Findings on previous revisions" },
] as const;

/**
 * A group marker's ring color: the most severe comment inside, so a concern hidden in a group
 * still shows. The same colors as SEVERITY_FILL (red-300, amber-200, violet-300, the nit rim),
 * as literal values for the draw loop to set.
 */
const CLUSTER_RING: Record<CadCommentSeverity, string> = {
  blocker: "#fca5a5",
  concern: "#fde68a",
  question: "#c4b5fd",
  nit: "#d4d4d4",
};
/** Legend entries for the severities a review uses, most consequential first. */
const SEVERITY_LEGEND: ReadonlyArray<{ severity: CadCommentSeverity; label: string }> = [
  { severity: "blocker", label: "Blocker" },
  { severity: "concern", label: "Concern" },
  { severity: "question", label: "Question" },
  { severity: "nit", label: "Nit" },
];

/** A small filled dot on the same 24px grid as the other severity icons. */
const NitIcon: Icon = ({ size: _size, weight: _weight, ...props }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" {...props}>
    <circle cx="12" cy="12" r="4" />
  </svg>
);

const SEVERITY_ICON: Record<CadCommentSeverity, { icon: Icon; className: string }> = {
  blocker: { icon: WarningOctagonIcon, className: "text-destructive-foreground" },
  concern: { icon: WarningIcon, className: "text-warning" },
  question: { icon: QuestionIcon, className: "text-info-foreground" },
  nit: { icon: NitIcon, className: "text-muted-foreground" },
};
const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
/** "Concern · Interference": a finding's severity and category for tooltips and metadata. */
const severityLabel = (severity: CadCommentSeverity, category: string | null) =>
  [severity, category]
    .filter((part): part is string => Boolean(part))
    .map(capitalize)
    .join(" · ");

/** A finding's severity as a colored icon; the tooltip names the severity and category. */
export function CadSeverityIcon({
  severity,
  category,
}: {
  severity: CadCommentSeverity | null;
  category: string | null;
}) {
  if (severity === null) return null;
  const { icon: SeverityIcon, className } = SEVERITY_ICON[severity];
  const label = severityLabel(severity, category);
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span role="img" aria-label={label} className="mt-[3px] inline-flex shrink-0" />}
      >
        <SeverityIcon className={cn("size-3.5", className)} />
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/** A small status mark at the end of a comment row, explained by its tooltip. */
function RowStatusIcon({
  icon: StatusIcon,
  label,
  className,
}: {
  icon: Icon;
  label: string;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span role="img" aria-label={label} className="mt-[3px] inline-flex shrink-0" />}
      >
        <StatusIcon className={cn("size-3.5 text-muted-foreground", className)} />
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * A named review action under an expanded finding: an icon and its label, with an optional
 * tooltip explaining the outcome. `emphasis` marks the primary action of the row.
 */
function CardAction(props: {
  label: string;
  tooltip?: string;
  icon: ReactNode;
  emphasis?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const buttonProps = {
    size: "compact",
    variant: props.emphasis ? "outline" : "ghost",
    disabled: props.disabled,
    onClick: props.onClick,
    className: cn("gap-1.5 [&_svg]:mx-0", !props.emphasis && "text-muted-foreground"),
  } as const;
  const content = (
    <>
      {props.icon}
      {props.label}
    </>
  );
  if (!props.tooltip) return <Button {...buttonProps}>{content}</Button>;
  return (
    <Tooltip>
      <TooltipTrigger render={<Button {...buttonProps} />}>{content}</TooltipTrigger>
      <TooltipPopup side="top" className="max-w-64">
        {props.tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

/** An overflow menu entry: an icon, its label, and one line on what it does. */
function MenuAction(props: {
  label: string;
  description: string;
  icon: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <MenuItem disabled={props.disabled} onClick={props.onClick} className="items-start py-1.5">
      {props.icon}
      <span className="flex flex-col gap-0.5">
        <span>{props.label}</span>
        <span className="text-xs text-muted-foreground">{props.description}</span>
      </span>
    </MenuItem>
  );
}

/** Icon-only card control. The label is its accessible name and default tooltip. */
function IconAction(props: {
  label: string;
  tooltip?: string;
  icon: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={props.label}
            disabled={props.disabled}
            onClick={props.onClick}
          />
        }
      >
        {props.icon}
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-64">
        {props.tooltip ?? props.label}
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * One location of a finding. The selected chip shows how the viewer framed it (the agent's
 * view, a ghosted or revealed part, or a failure) as an icon. The tooltip holds the full label
 * and those details.
 */
function LocationChip(props: {
  label: string;
  /** Defaults to the crosshair used for a single location. */
  icon?: Icon;
  selected: boolean;
  notice: string;
  wholePartNote: string | undefined;
  onClick: () => void;
}) {
  const NoticeIcon = !props.notice
    ? null
    : props.notice === COMMENT_FOCUS_AGENT_VIEW
      ? EyeIcon
      : COMMENT_FOCUS_FAILURES.has(props.notice)
        ? WarningCircleIcon
        : InfoIcon;
  // The full label first, since a long part name truncates in the chip.
  const details = [
    props.label,
    props.notice,
    props.wholePartNote ? `Whole part: ${props.wholePartNote}` : "",
  ]
    .filter(Boolean)
    .join(". ");
  // A bordered chip; the selected one takes the neutral active treatment. The button's negative
  // icon margins are reset so the label never runs into the notice icon.
  const chipProps = {
    size: "compact",
    variant: "outline",
    className: cn(
      "max-w-full min-w-0 gap-1.5 font-normal [&_svg]:mx-0",
      props.selected && "border-foreground/30 bg-accent dark:bg-accent",
    ),
    onClick: props.onClick,
  } as const;
  const ChipIcon = props.icon ?? LocateFixed;
  const content = (
    <>
      <ChipIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{props.label}</span>
      {NoticeIcon && (
        <NoticeIcon
          className={cn(
            "size-3.5 shrink-0",
            COMMENT_FOCUS_FAILURES.has(props.notice) ? "text-warning" : "text-muted-foreground",
          )}
        />
      )}
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger render={<Button {...chipProps} />}>{content}</TooltipTrigger>
      <TooltipPopup side="top" className="max-w-64">
        {details}
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * A list row's number badge. Its color carries the severity, so the tooltip and the accessible
 * name spell it out ("2, Concern · Interference").
 */
export function SeverityBadge({ comment }: { comment: CadComment }) {
  const badge = (
    <CommentBadge
      number={comment.number}
      severity={comment.severity}
      reviewed={comment.state !== "open"}
    />
  );
  if (!comment.severity) return badge;
  const label = severityLabel(comment.severity, comment.category);
  return (
    <Tooltip>
      <TooltipTrigger render={<span data-severity={comment.severity} className="inline-flex" />}>
        {badge}
        <span className="sr-only">, {label}</span>
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}
