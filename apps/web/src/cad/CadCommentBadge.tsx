// The comment number badge and its severity colors, apart from CadCommentsCard so the chat
// timeline can draw a badge without loading the card, whose pin layout imports three.js.
import type { CadCommentSeverity } from "@cadsense/contracts";
import { cn } from "@cadsense/ui/cn";

/**
 * Pin, badge and legend dot fill per severity, so the list and the scene match: concern
 * yellow, question violet (blue is the scene's selection color), blocker red, all with dark
 * numerals, and nit a dark fill with light numerals and a light rim, so it holds up on bare
 * aluminum. The rim color applies wherever the element draws a border. A comment without a
 * severity keeps the concern yellow.
 */
export const SEVERITY_FILL: Record<CadCommentSeverity | "none", string> = {
  blocker: "bg-red-300 text-neutral-950",
  concern: "bg-amber-200 text-neutral-950",
  question: "bg-violet-300 text-neutral-950",
  nit: "bg-[#262626] text-[#ededed] border-[#d4d4d4]",
  none: "bg-amber-200 text-neutral-950",
};

/** A finding's number, filled with its severity color; reviewed findings turn muted. */
export function CommentBadge({
  number,
  severity = null,
  reviewed = false,
}: {
  number: number;
  severity?: CadCommentSeverity | null;
  reviewed?: boolean;
}) {
  return (
    <span
      data-comment-badge
      className={cn(
        "inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full border border-transparent px-1 text-[10.5px] leading-none font-semibold tabular-nums",
        reviewed ? "bg-muted text-muted-foreground" : SEVERITY_FILL[severity ?? "none"],
      )}
    >
      {number}
    </span>
  );
}
