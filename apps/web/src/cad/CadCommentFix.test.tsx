import {
  TurnId,
  type CadComment,
  type CadCommentFixOption,
  type CadSnapshotManifest,
} from "@cadsense/contracts";
import { isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import {
  CadCommentFix,
  CadFixPreviewBanner,
  describeFixStep,
  fixChangeLabel,
  fixLinesUpWith,
} from "./CadCommentFix";

/**
 * The suggested fix in an open comment. Failure modes: preview offered for a fix that ran on another
 * file, or on this file before it changed, so it would be drawn in the wrong place; preview offered
 * for an option with no model; several options without the question, or nothing marking which one
 * is shown, or choosing one previewing another; steps shown as raw FeatureScript, queries and all;
 * a failing check or a check's readings hidden.
 */
function elements(node: ReactNode): Array<React.ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}
/** Text inside the tree, through component children (labels inside buttons included). */
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (!isValidElement<Record<string, unknown>>(node)) return "";
  return text(node.props.children as ReactNode);
}
/** Clicks the control labelled `label`; throws when there's none. */
const click = (tree: ReactNode, label: string) => {
  const target = clickable(tree, label);
  if (!target) throw new Error(`No control labelled ${label}`);
  (target.props.onClick as () => void)();
};
const clickable = (tree: ReactNode, label: string) =>
  elements(tree).find(
    (element) =>
      typeof element.props.onClick === "function" &&
      (text(element).includes(label) || element.props["aria-label"] === label),
  );

const revision = "0123456789abcdef01234567";
const option = (overrides: Partial<CadCommentFixOption>): CadCommentFixOption => ({
  runId: "1-00000000-0000-4000-8000-000000000000",
  title: "Slide the end hole 7.7 mm inward",
  tradeoff: null,
  steps: [
    {
      kind: "native",
      feature: "moveFace",
      typeName: "Move face",
      parameters: {
        moveFaces:
          'qContainsPoint(qCreatedBy(makeId("Base"), EntityType.FACE), vector(77.9, 34, 2.5) * millimeter)',
        moveFaceType: "MoveFaceType.TRANSLATE",
        translationDistance: "7.7 * millimeter",
        oppositeDirection: "true",
      },
    },
  ],
  base: { path: "bracket.step", sha256: "f".repeat(64), revision },
  status: "OK",
  checks: [
    {
      label: "Wall to edge at least 8 mm",
      before: "2.1 mm",
      after: "9.8 mm",
      passed: true,
      failure: null,
    },
  ],
  changes: { volumeMm3: 0, createdFaces: 0 },
  image: null,
  model: "thread-model.bin",
  ...overrides,
});
const fix = (
  options: CadCommentFixOption[],
  question: string | null = null,
): NonNullable<CadComment["fix"]> => ({
  options,
  question,
  turnId: TurnId.make("turn"),
  createdAt: "2026-11-22T00:00:00Z",
});
const shown = { root: { microversionId: revision } } as CadSnapshotManifest;

it("previews only a fix that ran on the exact file the panel shows", () => {
  expect(fixLinesUpWith(option({}), shown)).toBe(true);
  // The file changed and was synced since: the fix ran on older bytes.
  expect(
    fixLinesUpWith(option({}), { root: { microversionId: "f".repeat(24) } } as CadSnapshotManifest),
  ).toBe(false);
  // An Onshape model, or a fix from a STEP file exported elsewhere.
  expect(
    fixLinesUpWith(option({ base: { path: "x.step", sha256: "0", revision: null } }), shown),
  ).toBe(false);
  expect(fixLinesUpWith(option({ model: null }), shown)).toBe(false);
  expect(fixLinesUpWith(option({}), null)).toBe(false);
});

it("names native steps as Onshape inputs, without the queries", () => {
  expect(describeFixStep(option({}).steps[0]!)).toBe(
    "Move face: translate, translation distance 7.7 mm, opposite direction",
  );
});

it("shows the question, marks the shown option, and previews the one chosen", () => {
  const onSelect = vi.fn();
  const onPreview = vi.fn();
  const options = [
    option({ tradeoff: "Hole lands on the 28 mm pitch" }),
    option({
      title: "Push the end face out 6 mm",
      tradeoff: "6 mm longer",
      checks: [
        {
          label: "Wall to edge at least 8 mm",
          before: "2.1 mm",
          after: "8.1 mm",
          passed: true,
          failure: null,
        },
        {
          label: "Hole stays put",
          before: "0 mm",
          after: null,
          passed: false,
          failure: "No reading.",
        },
      ],
    }),
  ];
  const tree = CadCommentFix({
    fix: fix(options, "Are the frame holes 28 mm apart?"),
    selected: 1,
    onSelect,
    previewable: true,
    previewing: false,
    onPreview,
  });
  const all = text(tree);
  expect(all).toContain("Are the frame holes 28 mm apart?");
  expect(all).toContain("6 mm longer");
  // The shown option's checks, readings and failures included; not the other option's.
  expect(all).toContain("2.1 mm → 8.1 mm");
  // A check with nothing to read says so in words.
  expect(all).toContain("0 mm → none");
  expect(all).not.toContain("9.8 mm");
  expect(all).toContain("No reading.");
  const pressed = elements(tree).filter((element) => element.props["aria-pressed"] === true);
  expect(pressed.map(text).join("")).toContain("Push the end face out 6 mm");
  click(tree, "Slide the end hole 7.7 mm inward");
  expect(onSelect).toHaveBeenCalledWith(0);
  click(tree, "Preview on model");
  expect(onPreview).toHaveBeenCalledWith(true);
});

it("explains why a fix can't be drawn on this model instead of offering preview", () => {
  const tree = CadCommentFix({
    fix: fix([option({})]),
    selected: 0,
    onSelect: vi.fn(),
    previewable: false,
    previewing: false,
    onPreview: vi.fn(),
  });
  expect(clickable(tree, "Preview on model")).toBeUndefined();
  expect(text(tree)).toContain("needs the fix to have run on the exact file");
});

/**
 * What the viewport says while a fix is drawn. Failure modes: nothing says the model shown is a
 * preview, or which fix; the switch doesn't say which of the two is on screen; the banner still
 * claims a preview while the model is shown as it is, or before the fix's model is drawn; the label on the change repeats the whole
 * step, or shows a query, instead of the number that changed.
 */
it("says the viewport shows a preview, of which fix, and switches to the model as it is", () => {
  const onShow = vi.fn();
  const previewing = CadFixPreviewBanner({
    title: "Slide the end hole 7.7 mm inward",
    state: "shown",
    showing: "fix",
    onShow,
  });
  expect(text(previewing)).toContain("Preview");
  expect(text(previewing)).toContain("Slide the end hole 7.7 mm inward");
  expect(text(previewing)).toContain("Not in your CAD");
  const pressed = (tree: ReactNode) =>
    elements(tree)
      .filter((element) => element.props["aria-pressed"] === true)
      .map(text);
  expect(pressed(previewing)).toEqual(["With fix"]);
  click(previewing, "Current");
  expect(onShow).toHaveBeenCalledWith("current");

  const current = CadFixPreviewBanner({
    title: "Slide the end hole 7.7 mm inward",
    state: "shown",
    showing: "current",
    onShow,
  });
  expect(pressed(current)).toEqual(["Current"]);
  expect(text(current)).toContain("Your CAD as it is");
  expect(text(current)).not.toContain("Not in your CAD");
  click(current, "With fix");
  expect(onShow).toHaveBeenLastCalledWith("fix");

  // Until the fix's model is drawn, nothing claims it is, and there is nothing to switch.
  for (const [state, says] of [
    ["loading", "Loading preview"],
    ["failed", "Couldn't load this preview"],
  ] as const) {
    const waiting = CadFixPreviewBanner({ title: "Slide", state, showing: "fix", onShow });
    expect(text(waiting)).toContain(says);
    expect(text(waiting)).not.toContain("Not in your CAD");
    expect(pressed(waiting)).toEqual([]);
    expect(clickable(waiting, "With fix")).toBeUndefined();
  }
});

it("labels the change with the lengths the step sets, and nothing else", () => {
  expect(fixChangeLabel(option({}))).toBe("7.7 mm");
  const fillet = option({
    steps: [
      {
        kind: "native",
        feature: "fillet",
        typeName: "Fillet",
        parameters: {
          entities: "qNothing()",
          radius: "4 * millimeter",
          tangentPropagation: "true",
        },
      },
    ],
  });
  expect(fixChangeLabel(fillet)).toBe("4 mm");
  // A custom script's inputs aren't Onshape's: no label rather than a guess.
  const custom = option({
    steps: [
      {
        kind: "custom",
        path: "hole.fs",
        feature: "hole",
        typeName: "Hole",
        parameters: { x: "80 * millimeter" },
        source: "",
      },
    ],
  });
  expect(fixChangeLabel(custom)).toBeNull();
});
