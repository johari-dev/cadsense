/**
 * How the Comments tab's picks could go wrong, each covered below:
 *
 * commentCaptureId
 * 1. A comment with a point location shows a capture other than that point's own.
 * 2. A comment on whole parts shows no picture although the agent captured the model in the turn
 *    that wrote it.
 * 3. It shows a capture of another revision of the model.
 * 4. It shows a capture from another turn, such as a later review's.
 * 5. It shows a capture taken after the comment was published while an earlier one exists.
 * 6. Of several earlier captures it shows the first, not the last (the view nearest the finding).
 * 7. With no captures at all it throws or invents one instead of giving null.
 *
 * commentTabLists
 * 1. A comment on an earlier snapshot of the same model (same descriptor) lands in History.
 * 2. A comment on another revision of the model shows under Open or Reviewed.
 * 3. While the current model is unknown (no snapshot yet, or no comment on it and no loaded
 *    model to name it), every comment lands in History.
 * 4. Open is not in number order.
 * 5. A resolved or dismissed comment shows under Open.
 * 6. The previous-revision mark disagrees with History.
 */
import { expect, it } from "vite-plus/test";

import { commentCaptureId, commentTabLists } from "./EmbedComments.logic";

const point = (captureId: string) => ({ kind: "point" as const, captureId });
const part = { kind: "part" as const };
const comment = (overrides: Partial<Parameters<typeof commentCaptureId>[0]> = {}) => ({
  targets: [part],
  turnId: "turn-1",
  snapshotId: "snap-1",
  createdAt: "2026-12-16T10:00:00.000Z",
  ...overrides,
});
const capture = (
  captureId: string,
  overrides: Partial<{ snapshotId: string; turnId: string | null; createdAt: string }> = {},
) => ({
  captureId,
  snapshotId: "snap-1",
  turnId: "turn-1",
  createdAt: "2026-12-16T09:59:00.000Z",
  ...overrides,
});

it("shows a point comment's own capture, whatever else the turn captured", () => {
  expect(commentCaptureId(comment({ targets: [part, point("own")] }), [capture("other")])).toBe(
    "own",
  );
});

it("shows the turn's capture of the same model for a comment on whole parts", () => {
  expect(commentCaptureId(comment(), [capture("view")])).toBe("view");
});

it("never shows a capture of another revision or from another turn", () => {
  expect(
    commentCaptureId(comment(), [
      capture("old-revision", { snapshotId: "snap-0" }),
      capture("later-review", { turnId: "turn-2" }),
      capture("no-turn", { turnId: null }),
    ]),
  ).toBeNull();
});

it("prefers the last capture before the comment, then any of its turn", () => {
  const before = [
    capture("first", { createdAt: "2026-12-16T09:58:00.000Z" }),
    capture("last-before", { createdAt: "2026-12-16T09:59:30.000Z" }),
  ];
  const after = capture("after", { createdAt: "2026-12-16T10:01:00.000Z" });
  expect(commentCaptureId(comment(), [after, ...before])).toBe("last-before");
  expect(commentCaptureId(comment(), [after])).toBe("after");
});

it("gives null with no captures", () => {
  expect(commentCaptureId(comment(), [])).toBeNull();
});

const finding = (
  number: number,
  overrides: Partial<{ snapshotId: string; modelDescriptor: string; state: string }> = {},
) => ({
  id: `c${number}`,
  number,
  snapshotId: "snap-2",
  modelDescriptor: "model-b",
  state: "open",
  ...overrides,
});

it("lists comments on any snapshot of the current model as current", () => {
  const sameModelEarlier = finding(1, { snapshotId: "snap-1" });
  const onCurrent = finding(2);
  const otherRevision = finding(3, { snapshotId: "snap-0", modelDescriptor: "model-a" });
  const { lists, previousRevision } = commentTabLists(
    [otherRevision, onCurrent, sameModelEarlier],
    {
      snapshotId: "snap-2",
    },
  );
  expect(lists.open.map((c) => c.id)).toEqual(["c1", "c2"]);
  expect(lists.history.map((c) => c.id)).toEqual(["c3"]);
  expect([sameModelEarlier, onCurrent, otherRevision].map(previousRevision)).toEqual([
    false,
    false,
    true,
  ]);
});

it("uses the shown model's descriptor when no comment is on the current snapshot", () => {
  const sameModel = finding(1, { snapshotId: "snap-1" });
  const otherModel = finding(2, { snapshotId: "snap-0", modelDescriptor: "model-a" });
  const { lists } = commentTabLists([sameModel, otherModel], {
    snapshotId: "snap-2",
    descriptor: "model-b",
  });
  expect(lists.open.map((c) => c.id)).toEqual(["c1"]);
  expect(lists.history.map((c) => c.id)).toEqual(["c2"]);
});

it("lists comments as current when nothing names the current model", () => {
  // Hiding every open finding in History would be worse than listing an older revision's.
  const { lists } = commentTabLists([finding(1, { snapshotId: "snap-1" })], {
    snapshotId: "snap-2",
  });
  expect(lists.open.map((c) => c.id)).toEqual(["c1"]);
});

it("lists everything as current while the current snapshot is unknown", () => {
  const { lists, previousRevision } = commentTabLists(
    [finding(2), finding(1, { snapshotId: "snap-1", modelDescriptor: "model-a" })],
    { snapshotId: null },
  );
  expect(lists.open.map((c) => c.id)).toEqual(["c1", "c2"]);
  expect(lists.history).toEqual([]);
  expect(previousRevision(finding(1))).toBe(false);
});

it("puts reviewed comments under Reviewed only", () => {
  const { lists } = commentTabLists(
    [finding(1, { state: "resolved" }), finding(2, { state: "dismissed" }), finding(3)],
    { snapshotId: "snap-2" },
  );
  expect(lists.open.map((c) => c.id)).toEqual(["c3"]);
  expect(lists.reviewed.map((c) => c.id)).toEqual(["c1", "c2"]);
});
