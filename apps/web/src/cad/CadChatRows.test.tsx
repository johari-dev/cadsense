import { scopedThreadKey } from "@cadsense/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@cadsense/contracts";
import { isValidElement, type ReactNode } from "react";
import { afterEach, expect, it } from "vite-plus/test";
import { useRightPanelStore } from "../rightPanelStore";
import { useCadCommentReviewStore } from "./cadCommentReviewStore";
import { CommentBadge } from "./CadCommentBadge";
import {
  CadPublishedComments,
  describeCadCommentRejection,
  describeCadCommentsHeading,
  describeCadCommentsPublished,
} from "./CadChatRows";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
};

afterEach(() => {
  useCadCommentReviewStore.setState({ pending: {} });
  useRightPanelStore.setState({ byThreadKey: {} });
});

function elements(node: ReactNode): Array<React.ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (!isValidElement<Record<string, unknown>>(node)) return "";
  if (typeof node.type === "function") return "";
  return text(node.props.children as ReactNode);
}

const card = {
  published: [
    {
      publicationKey: "motor",
      commentId: "comment-1",
      number: 1,
      title: "Can this motor come out without removing the roller shaft?",
      severity: "blocker" as const,
      category: "access" as const,
      location: "Motor mount",
    },
  ],
  rejected: [
    {
      publicationKey: "gusset",
      kind: "new" as const,
      title: "Add bolt heads",
      reason: "candidate-expired",
    },
  ],
  proposed: [],
  fixes: [],
};

it("opens a published comment at its location in the CAD panel", () => {
  const tree = CadPublishedComments({ card, threadRef });
  const buttons = elements(tree).filter((element) => element.type === "button");
  expect(text(tree)).toContain("1 review comment");
  expect(text(tree)).toContain('"Add bolt heads" was not published');

  const commentButton = buttons.find((button) => text(button).includes("roller shaft"));
  const badge = elements(commentButton).find((element) => element.type === CommentBadge);
  expect(badge?.props.severity).toBe("blocker");
  (commentButton!.props.onClick as () => void)();
  expect(useCadCommentReviewStore.getState().pending[scopedThreadKey(threadRef)]).toEqual({
    id: "comment-1",
    target: "all",
  });
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]).toMatchObject({
    isOpen: true,
    section: "cad",
  });
});

it("describes unknown rejection reasons without leaking codes", () => {
  expect(describeCadCommentRejection({ kind: null, title: null, reason: "render-busy" })).toEqual({
    kind: "finding",
    text: "A finding was not published: the CAD view could not be rendered.",
  });
  expect(
    describeCadCommentRejection({ kind: null, title: "Wire slack", reason: "something-new" }),
  ).toEqual({
    kind: "finding",
    text: '"Wire slack" was not published: the server rejected it.',
  });
});

it("lists resolution proposals apart from written comments and opens their comment", () => {
  const proposals = {
    published: [],
    rejected: [],
    proposed: [
      { publicationKey: "fixed", commentId: "comment-2", number: 2, title: "Loose cable" },
    ],
    fixes: [],
  };
  expect(describeCadCommentsPublished(proposals)).toBe("Proposed 1 resolution");
  expect(describeCadCommentsPublished({ ...card, proposed: proposals.proposed })).toBe(
    "Wrote 1 comment, proposed 1 resolution",
  );
  // Only a comments-only turn shortens to "N review comments"; proposals keep the summary.
  expect(describeCadCommentsHeading(card)).toBe("1 review comment");
  expect(describeCadCommentsHeading({ ...card, proposed: proposals.proposed })).toBe(
    "Wrote 1 comment, proposed 1 resolution",
  );
  const tree = CadPublishedComments({ card: proposals, threadRef });
  expect(text(tree)).toContain("Resolution proposed");
  const button = elements(tree)
    .filter((element) => element.type === "button")
    .find((element) => text(element).includes("Loose cable"));
  (button!.props.onClick as () => void)();
  expect(useCadCommentReviewStore.getState().pending[scopedThreadKey(threadRef)]).toEqual({
    id: "comment-2",
    target: "all",
  });
});

it("names suggested fixes apart from written comments and opens their comment", () => {
  const fixes = {
    published: [],
    rejected: [],
    proposed: [],
    fixes: [
      { publicationKey: "fix-1", commentId: "comment-1", number: 1, title: "Hole near edge" },
      { publicationKey: "fix-2", commentId: "comment-3", number: 3, title: "Sharp corner" },
    ],
  };
  expect(describeCadCommentsPublished(fixes)).toBe("Suggested 2 fixes");
  expect(describeCadCommentsHeading({ ...card, fixes: fixes.fixes.slice(0, 1) })).toBe(
    "Wrote 1 comment, suggested 1 fix",
  );
  const tree = CadPublishedComments({ card: fixes, threadRef });
  expect(text(tree)).toContain("Fix suggested");
  const button = elements(tree)
    .filter((element) => element.type === "button")
    .find((element) => text(element).includes("Sharp corner"));
  (button!.props.onClick as () => void)();
  expect(useCadCommentReviewStore.getState().pending[scopedThreadKey(threadRef)]).toEqual({
    id: "comment-3",
    target: "all",
  });
});

it("says a refused fix was not attached, as a note rather than a failed finding", () => {
  for (const reason of [
    "question-required",
    "tradeoff-required",
    "recommendation-required",
    "duplicate-option",
    "preview-unavailable",
    "preview-failed",
    "checks-required",
    "checks-failing",
    "checks-prove-nothing",
    "script-imports-workspace",
    "script-too-large",
    "fix-too-large",
    "snapshot-other-root",
  ]) {
    const note = describeCadCommentRejection({ kind: null, title: null, reason });
    expect(note.kind, reason).toBe("fix");
    expect(note.text, reason).toMatch(/^A fix was not attached: /);
    expect(note.text, reason).not.toContain("the server rejected it");
  }
  expect(
    describeCadCommentRejection({ kind: null, title: null, reason: "checks-prove-nothing" }).text,
  ).toBe(
    "A fix was not attached: its checks already passed before the fix, so they do not show it works.",
  );
  // Shared with resolution proposals, so on an older card without the item's kind the wording
  // names neither.
  expect(
    describeCadCommentRejection({ kind: null, title: null, reason: "comment-not-open" }),
  ).toEqual({
    kind: "comment",
    text: "A change to a comment was not saved: the comment is already reviewed.",
  });
  // The card's kind decides, so a fix refused for a reason any item can have isn't a lost finding.
  for (const reason of ["invalid-input", "catalog-changed", "idempotency-conflict"])
    expect(
      describeCadCommentRejection({ kind: "propose-fix", title: null, reason }).kind,
      reason,
    ).toBe("fix");
  expect(
    describeCadCommentRejection({ kind: "propose-fix", title: null, reason: "comment-not-open" })
      .text,
  ).toBe("A fix was not attached: the comment is already reviewed.");
  expect(
    describeCadCommentRejection({
      kind: "propose-resolve",
      title: null,
      reason: "comment-not-open",
    }).text,
  ).toBe("A resolution proposal was not saved: the comment is already reviewed.");
  expect(
    describeCadCommentRejection({ kind: "new", title: "Loose cable", reason: "invalid-input" })
      .text,
  ).toBe('"Loose cable" was not published: the finding was incomplete.');

  const tree = CadPublishedComments({
    card: {
      ...card,
      rejected: [
        ...card.rejected,
        {
          publicationKey: "unproven",
          kind: "propose-fix" as const,
          title: null,
          reason: "checks-prove-nothing",
        },
      ],
    },
    threadRef,
  });
  const notes = elements(tree).filter((element) => element.props["data-rejection"] !== undefined);
  expect(notes.map((note) => [note.props["data-rejection"], note.props.className])).toEqual([
    ["finding", expect.stringContaining("text-destructive")],
    ["fix", expect.not.stringContaining("text-destructive")],
  ]);
});
