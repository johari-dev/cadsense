import type {
  AssetResource,
  CadCaptureCard,
  CadCommentSeverity,
  CadCommentsPublishedCard,
  CadPartDrawingCard,
  ScopedThreadRef,
} from "@cadsense/contracts";
import {
  ArrowRightIcon,
  WarningCircleIcon as CircleAlertIcon,
  ChatIcon as MessageSquareIcon,
  PartDrawingIcon,
} from "~/lib/icons";
import { useEffect, useMemo, type ReactNode } from "react";
import { useAssetUrls } from "../assets/assetUrls";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import type { ExpandedImagePreview } from "../components/chat/ExpandedImagePreview";
import { useRightPanelStore } from "../rightPanelStore";
import { useCadCommentReviewStore } from "./cadCommentReviewStore";
import { CommentBadge } from "./CadCommentBadge";

const MAX_THUMBNAILS = 6;
const MAX_LISTED_COMMENTS = 4;

/** Opens the CAD panel's comments, optionally focused on one comment with all its locations. */
function openCadComments(threadRef: ScopedThreadRef, commentId?: string) {
  useCadCommentReviewStore
    .getState()
    .request(threadRef, commentId ? { id: commentId, target: "all" } : undefined);
  useRightPanelStore.getState().open(threadRef, "cad");
}

/** The views an agent captured during one group of CAD tool calls. Thumbnails open the image viewer. */
export function CadFilmstrip({
  captures,
  threadRef,
  onImageExpand,
}: {
  captures: readonly CadCaptureCard[];
  threadRef: ScopedThreadRef;
  onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const captureKey = captures.map((capture) => capture.captureId).join(",");
  const resources = useMemo(
    (): AssetResource[] =>
      captureKey.split(",").map((captureId) => ({
        _tag: "attachment",
        attachmentId: `cad-${captureId}`,
        fileName: "CAD capture.png",
        mimeType: "image/png",
      })),
    [captureKey],
  );
  const urls = useAssetUrls(threadRef.environmentId, resources);
  const overflow = captures.length > MAX_THUMBNAILS;
  const shown = overflow ? captures.slice(0, MAX_THUMBNAILS - 1) : captures;
  const open = (index: number) => {
    // The viewer adds its own "(2/3)" position to the name.
    const images = urls.flatMap((src) => (src ? [{ src, name: "CAD view" }] : []));
    const src = urls[index];
    if (src) onImageExpand({ images, index: images.findIndex((image) => image.src === src) });
  };
  return (
    <div className="flex flex-wrap gap-1 pl-[30px]" aria-label="CAD views captured by the agent">
      {shown.map((capture, index) => {
        const src = urls[index];
        return (
          <button
            key={capture.captureId}
            type="button"
            disabled={!src}
            aria-label={`Open CAD view ${index + 1} of ${captures.length}`}
            className="h-12 w-16 cursor-zoom-in overflow-hidden rounded bg-muted disabled:cursor-default"
            onClick={() => open(index)}
          >
            {src ? (
              <img
                src={src}
                alt=""
                width={64}
                height={48}
                loading="lazy"
                className="h-full w-full object-cover"
              />
            ) : null}
          </button>
        );
      })}
      {overflow ? (
        <button
          type="button"
          className="flex h-12 w-16 items-center justify-center rounded bg-muted text-xs text-muted-foreground"
          aria-label={`Open the remaining ${captures.length - shown.length} CAD views`}
          onClick={() => open(shown.length)}
        >
          +{captures.length - shown.length}
        </button>
      ) : null}
    </div>
  );
}

/** Why the server rejected a new finding. */
const FINDING_REJECTIONS: Readonly<Record<string, string>> = {
  "invalid-input": "the finding was incomplete",
  "candidate-expired": "its marker expired before publishing",
  "inspection-required": "its marker was never checked",
  "mixed-revision": "its marker came from another model revision",
  "occurrence-unavailable": "the part is hidden or has no geometry",
  "catalog-changed": "other comments changed while it was publishing",
  "model-equivalence-unverified": "the model changed since the original comment",
  "invalid-comment-link": "it links to a comment that does not exist",
  "idempotency-conflict": "it reused the key of a different finding",
};

/** Why the server refused a suggested fix (`propose-fix`); the finding itself is untouched. */
const FIX_REFUSALS: Readonly<Record<string, string>> = {
  "question-required": "it offered several options without saying what to choose",
  "tradeoff-required": "it offered several options without saying what each costs",
  "recommendation-required": "it offered several options without saying which it would choose",
  "duplicate-option": "it offered the same option twice",
  "preview-unavailable": "its preview is not from this chat or is gone",
  "preview-failed": "its preview did not run",
  "checks-required": "it has no checks",
  "checks-failing": "it failed one of its checks",
  "checks-prove-nothing": "its checks already passed before the fix, so they do not show it works",
  "script-imports-workspace": "its script imports other files, and a fix keeps only its own",
  "script-too-large": "its script is too large to keep",
  "fix-too-large": "its steps and readings are too large to keep",
  "snapshot-other-root": "it was made on another model",
};

/** Why the server refused a change to an existing comment: a fix or a resolution proposal. */
const COMMENT_REFUSALS: Readonly<Record<string, string>> = {
  "comment-unavailable": "the comment is not in this chat",
  "comment-not-open": "the comment is already reviewed",
  "snapshot-not-newer": "its evidence is not from a newer model revision",
};

/** Reasons any item can be refused for, worded for a change to a comment. */
const ITEM_REFUSALS: Readonly<Record<string, string>> = {
  "invalid-input": "it was incomplete",
  "catalog-changed": "other comments changed while it was publishing",
  "idempotency-conflict": "it reused the key of a different item",
};

export interface CadCommentRejectionNote {
  /**
   * What was turned away: a new finding, which is lost unless the agent retries it, or a fix or
   * other change to a comment that stays as it was.
   */
  readonly kind: "finding" | "fix" | "comment";
  readonly text: string;
}

/**
 * Plain wording for an item the server turned away, and which kind of item it was. Cards record
 * the item's kind; on older cards without it, a reason only fixes or comment changes have decides.
 */
export function describeCadCommentRejection(
  rejection: Pick<CadCommentsPublishedCard["rejected"][number], "kind" | "title" | "reason">,
): CadCommentRejectionNote {
  const { kind, reason } = rejection;
  const change = (outcome: string, wording: string | undefined) =>
    `${outcome}: ${wording ?? ITEM_REFUSALS[reason] ?? "the server rejected it"}.`;
  if (kind === "propose-fix" || (kind === null && FIX_REFUSALS[reason] !== undefined))
    return {
      kind: "fix",
      text: change("A fix was not attached", FIX_REFUSALS[reason] ?? COMMENT_REFUSALS[reason]),
    };
  if (kind === "propose-resolve")
    return {
      kind: "comment",
      text: change("A resolution proposal was not saved", COMMENT_REFUSALS[reason]),
    };
  if (kind === null && COMMENT_REFUSALS[reason] !== undefined)
    return {
      kind: "comment",
      text: change("A change to a comment was not saved", COMMENT_REFUSALS[reason]),
    };
  const why =
    FINDING_REJECTIONS[reason] ??
    (reason.startsWith("render-")
      ? "the CAD view could not be rendered"
      : "the server rejected it");
  return {
    kind: "finding",
    text: rejection.title
      ? `"${rejection.title}" was not published: ${why}.`
      : `A finding was not published: ${why}.`,
  };
}

/** "Wrote 2 comments, proposed 1 resolution", or the fallback when nothing was published. */
export function describeCadCommentsPublished(card: CadCommentsPublishedCard): string {
  const count = (n: number, noun: string, plural = `${noun}s`) => `${n} ${n === 1 ? noun : plural}`;
  const summary = [
    card.published.length ? `wrote ${count(card.published.length, "comment")}` : "",
    card.proposed.length ? `proposed ${count(card.proposed.length, "resolution")}` : "",
    card.fixes.length ? `suggested ${count(card.fixes.length, "fix", "fixes")}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return summary ? summary.charAt(0).toUpperCase() + summary.slice(1) : "No comments published";
}

/**
 * The card's heading: "11 review comments" when the turn only wrote comments, otherwise the
 * full summary so resolution proposals and fixes stay named.
 */
export function describeCadCommentsHeading(card: CadCommentsPublishedCard): string {
  const count = card.published.length;
  return count > 0 && card.proposed.length === 0 && card.fixes.length === 0
    ? `${count} review comment${count === 1 ? "" : "s"}`
    : describeCadCommentsPublished(card);
}

/**
 * Comments one turn published, proposed to resolve, or suggested a fix for, each opening its
 * location in the CAD panel.
 */
export function CadPublishedComments({
  card,
  threadRef,
}: {
  card: CadCommentsPublishedCard;
  threadRef: ScopedThreadRef;
}) {
  const count = card.published.length;
  const listed = card.published.slice(0, MAX_LISTED_COMMENTS);
  const unlisted = count - listed.length;
  const heading = describeCadCommentsHeading(card);
  // A card of its own, so the review's result reads as the main outcome of the turn rather
  // than more narration. Its action is outlined: the composer's send keeps the only fill.
  return (
    <section
      aria-label={heading}
      className="rounded-xl border border-border bg-muted p-3 pt-2 text-[0.9333rem]"
    >
      <div className="flex min-h-8 items-center gap-1.5 px-1">
        <span className="flex size-6 shrink-0 items-center justify-center text-foreground/70">
          <MessageSquareIcon className="size-4 shrink-0 stroke-[1.8]" aria-hidden />
        </span>
        <h3 className="min-w-0 flex-1 truncate text-[1.0667rem] font-semibold text-foreground">
          {heading}
        </h3>
      </div>
      <div className="mt-0.5 flex flex-col gap-0.5">
        {listed.map((comment) =>
          commentRow({
            key: comment.commentId,
            number: comment.number,
            title: comment.title,
            severity: comment.severity,
            onOpen: () => openCadComments(threadRef, comment.commentId),
            detail: comment.location ? (
              <span className="min-w-0 truncate">{comment.location}</span>
            ) : null,
          }),
        )}
        {unlisted > 0 ? (
          // Lines up with the titles: row inset, badge column, and gap.
          <p className="ps-8.5 pt-0.5 text-[0.8rem] text-muted-foreground">+{unlisted} more</p>
        ) : null}
        {card.proposed.map((proposal) =>
          commentRow({
            key: proposal.commentId,
            number: proposal.number,
            title: proposal.title,
            severity: null,
            onOpen: () => openCadComments(threadRef, proposal.commentId),
            detail: "Resolution proposed",
          }),
        )}
        {card.fixes.map((fix) =>
          commentRow({
            key: `fix-${fix.commentId}`,
            number: fix.number,
            title: fix.title,
            severity: null,
            onOpen: () => openCadComments(threadRef, fix.commentId),
            detail: "Fix suggested",
          }),
        )}
      </div>
      {count > 0 || card.proposed.length > 0 || card.fixes.length > 0 ? (
        <Button
          variant="outline"
          className="mt-3 h-8.5 w-full bg-transparent text-[0.8667rem] dark:bg-transparent sm:h-8.5 sm:text-[0.8667rem]"
          onClick={() => openCadComments(threadRef)}
        >
          {unlisted > 0 ? `Show all ${count} in CAD` : "Open comments in CAD"}
          <ArrowRightIcon aria-hidden />
        </Button>
      ) : null}
      {card.rejected.map((rejection) => {
        const note = describeCadCommentRejection(rejection);
        // Only a lost finding is an error. A refused fix or change leaves its comment as it was,
        // and the agent often attaches a corrected one in the same turn, so it reads as a note.
        const lost = note.kind === "finding";
        return (
          <p
            key={rejection.publicationKey}
            data-rejection={note.kind}
            className={cn(
              "flex items-baseline gap-2 px-1 pt-1.5 pb-0.5",
              lost ? "text-destructive" : "text-[0.8rem] text-muted-foreground",
            )}
          >
            {lost ? (
              <CircleAlertIcon className="size-3.5 shrink-0 translate-y-0.5" aria-hidden />
            ) : null}
            <span className="min-w-0 flex-1">{note.text}</span>
          </p>
        );
      })}
    </section>
  );
}

/**
 * One comment in the chat list: its severity-colored number and full title on the first line,
 * then the secondary detail (the part, or the proposal state) on a second, quieter line.
 * The badge sits in the header icon's column so titles line up with the header text.
 * A plain function, not a component, so each row stays a `<button>` in the element tree.
 */
function commentRow({
  key,
  number,
  title,
  severity,
  onOpen,
  detail,
}: {
  key: string;
  number: number;
  title: string;
  severity: CadCommentSeverity | null;
  onOpen: () => void;
  detail: ReactNode;
}) {
  return (
    <button
      key={key}
      type="button"
      className="grid w-full grid-cols-[1.5rem_minmax(0,1fr)] gap-x-1.5 rounded-lg px-1 py-1.5 text-left transition-colors hover:bg-foreground/[0.04]"
      onClick={onOpen}
    >
      <span className="flex h-5 items-center justify-center">
        <CommentBadge number={number} severity={severity} />
      </span>
      <span className="line-clamp-2 leading-5 text-foreground">
        {severity ? <span className="sr-only">{`${severity}: `}</span> : null}
        {title}
      </span>
      {detail ? (
        <span className="col-start-2 flex min-w-0 items-center gap-1.5 text-[0.8rem] leading-5 text-muted-foreground">
          {detail}
        </span>
      ) : null}
    </button>
  );
}

// Cards already opened on arrival, so remounting a row never reopens the panel.
const autoOpenedDrawings = new Set<string>();
const AUTO_OPEN_WINDOW_MS = 20_000;

/**
 * The part drawings an agent opened. Each sheet opens the Part drawing panel, and a
 * card that just arrived opens it once by itself.
 */
export function CadPartDrawings({
  id,
  createdAt,
  card,
  threadRef,
}: {
  id: string;
  createdAt: string;
  card: CadPartDrawingCard;
  threadRef: ScopedThreadRef;
}) {
  const open = () =>
    useRightPanelStore.getState().openDrawing(threadRef, {
      snapshotId: card.snapshotId,
      occurrenceIds: [...card.occurrenceIds],
      title: card.title,
    });
  useEffect(() => {
    if (autoOpenedDrawings.has(id)) return;
    autoOpenedDrawings.add(id);
    if (Date.now() - Date.parse(createdAt) < AUTO_OPEN_WINDOW_MS) open();
    // Opens once per card on arrival; later renders must not reopen a closed panel.
  }, [id]);
  const listed = card.sheets.slice(0, MAX_LISTED_COMMENTS);
  return (
    <div className="text-sm leading-relaxed" data-testid="cad-part-drawing-card">
      <div className="flex min-h-6 items-center gap-1.5 px-0.5">
        <span className="flex size-6 shrink-0 items-center justify-center text-icon-muted">
          <PartDrawingIcon className="size-4 shrink-0 stroke-[1.8] opacity-70" aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {card.sheets.length === 1
            ? `Part drawing: ${card.title}`
            : `${card.sheets.length} part drawings: ${card.title}`}
        </span>
        <button
          type="button"
          className="shrink-0 text-xs text-secondary-label underline-offset-2 hover:text-foreground hover:underline"
          onClick={open}
        >
          Open drawing
        </button>
      </div>
      {/* Mirrored or reworked parts can share a name, so a row's place is its key. */}
      {listed.map((sheet, index) => (
        <button
          key={index}
          type="button"
          className="flex w-full items-baseline gap-2 rounded-md py-0.5 pr-0.5 pl-[30px] text-left hover:bg-accent/20"
          onClick={open}
        >
          <span className="shrink-0 tabular-nums text-secondary-label">{sheet.qty}×</span>
          <span className="min-w-0 flex-1 truncate text-foreground">{sheet.name}</span>
          {sheet.material && (
            <span className="shrink-0 text-xs text-secondary-label">{sheet.material}</span>
          )}
        </button>
      ))}
      {card.sheets.length > listed.length && (
        <p className="pl-[30px] text-xs text-secondary-label">
          +{card.sheets.length - listed.length} more
        </p>
      )}
      {card.skipped && (
        <p className="pl-[30px] text-xs text-secondary-label">
          Not drawn:{" "}
          {[
            card.skipped.cnc
              ? `${card.skipped.cnc} plate${card.skipped.cnc === 1 ? "" : "s"} for the router`
              : null,
            card.skipped.print
              ? `${card.skipped.print} printed part${card.skipped.print === 1 ? "" : "s"}`
              : null,
          ]
            .filter(Boolean)
            .join(", ")}
        </p>
      )}
    </div>
  );
}
