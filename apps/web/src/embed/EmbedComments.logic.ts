/**
 * The sidebar Comments tab's decisions that need no React or CAD scene, tested in
 * `EmbedComments.logic.test.ts`.
 */

/** A view the agent captured, from the thread's `cad.captured` activities. */
export interface AgentCapture {
  readonly captureId: string;
  readonly snapshotId: string;
  readonly turnId: string | null;
  readonly createdAt: string;
}

/**
 * The agent's capture a comment's picture shows. A point location carries its own. A comment on
 * whole parts has none, so it gets the last view the agent captured of the same model revision
 * in the turn that wrote it, before the comment, or else any from that turn. Null when the agent
 * captured nothing there.
 */
export function commentCaptureId(
  comment: {
    readonly targets: ReadonlyArray<
      { readonly kind: "point"; readonly captureId: string } | { readonly kind: "part" }
    >;
    readonly turnId: string;
    readonly snapshotId: string;
    readonly createdAt: string;
  },
  captures: ReadonlyArray<AgentCapture>,
): string | null {
  for (const target of comment.targets) if (target.kind === "point") return target.captureId;
  const ofTurn = captures
    .filter(
      (capture) => capture.turnId === comment.turnId && capture.snapshotId === comment.snapshotId,
    )
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const before = ofTurn.filter((capture) => capture.createdAt <= comment.createdAt);
  return (before.at(-1) ?? ofTurn.at(-1))?.captureId ?? null;
}

interface ListedComment {
  readonly number: number;
  readonly snapshotId: string;
  readonly modelDescriptor: string;
  readonly state: string;
}

/**
 * The Comments tab's lists, as the CAD panel's comments card splits them, without the loaded
 * model the card reads its revision from. The current model is the one `descriptor` names, else
 * the one a comment on the current snapshot is on. While neither is known every comment counts
 * as current: hiding every open finding in History would be worse than listing an older
 * revision's.
 */
export function commentTabLists<Comment extends ListedComment>(
  comments: ReadonlyArray<Comment>,
  current: { readonly snapshotId: string | null; readonly descriptor?: string | null },
) {
  const descriptor =
    current.descriptor ??
    comments.find((comment) => comment.snapshotId === current.snapshotId)?.modelDescriptor ??
    null;
  const previousRevision = (comment: ListedComment) =>
    descriptor !== null && comment.modelDescriptor !== descriptor;
  const shown = comments.filter((comment) => !previousRevision(comment));
  return {
    lists: {
      open: shown
        .filter((comment) => comment.state === "open")
        .toSorted((a, b) => a.number - b.number),
      reviewed: shown.filter((comment) => comment.state !== "open"),
      history: comments.filter(previousRevision),
    },
    previousRevision,
  };
}
