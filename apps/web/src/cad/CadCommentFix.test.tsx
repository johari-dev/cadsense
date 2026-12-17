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
  fixChangeLabel,
  fixLinesUpWith,
} from "./CadCommentFix";

/**
 * The suggested fix in an open comment. Failure modes: preview offered for a fix that ran on another
 * file, or on this file before it changed, so it would be drawn in the wrong place; preview offered
 * for an option with no model; several options without the question, or nothing marking which one
 * is shown, or choosing one previewing another; steps shown as raw FeatureScript, queries and all,
 * instead of the dialog fields the server named; two steps or checks that read the same sharing a
 * React key; a failing check or a check's readings hidden; a check that already passed before the
 * fix read as proof of it; a proving check with no reading before said to have failed before; the
 * proving check's green left to a theme color that doesn't exist; a step's fields run together in
 * one wrapping sentence; Preview below the steps, clipped by the card; preview offered on an
 * exploded view, or refused without a reason.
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
      inputs: [
        { label: "Move face type", value: "Translate" },
        { label: "Distance", value: "7.7 mm" },
        { label: "Opposite direction", value: "on" },
      ],
    },
  ],
  base: { path: "bracket.step", sha256: "f".repeat(64), revision },
  status: "OK",
  checks: [
    {
      label: "Wall to edge at least 8 mm",
      before: "2.1 mm",
      after: "9.8 mm",
      passedBefore: false,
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

const card = (options: CadCommentFixOption[], previewBlocked: string | null = null) =>
  CadCommentFix({
    fix: fix(options),
    selected: 0,
    onSelect: vi.fn(),
    previewable: true,
    previewing: false,
    previewBlocked,
    onPreview: vi.fn(),
  });
/** The rendered rows of the list labelled `label`, each through its own component. */
const rows = (tree: ReactNode, label: string) => {
  const list = elements(tree).find((element) => element.props["aria-label"] === label)!;
  return (list.props.children as React.ReactElement<Record<string, unknown>>[]).map((row) => ({
    key: row.key,
    text: text(
      typeof row.type === "function" ? (row.type as (props: unknown) => ReactNode)(row.props) : row,
    ),
    tree:
      typeof row.type === "function" ? (row.type as (props: unknown) => ReactNode)(row.props) : row,
  }));
};
/** Text of a tree whose rows are components, rendered one level down. */
const deepText = (node: ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(deepText).join("");
  if (!isValidElement<Record<string, unknown>>(node)) return "";
  if (typeof node.type === "function")
    return deepText((node.type as (props: unknown) => ReactNode)(node.props));
  return deepText(node.props.children as ReactNode);
};

it("gives each step as the feature and the dialog fields the server named", () => {
  const step = option({}).steps[0]!;
  const tree = card([option({ steps: [step, step] })]);
  const steps = elements(tree).find(
    (element) => element.props["aria-label"] === "Steps in Onshape",
  )!;
  const items = steps.props.children as React.ReactElement[];
  // Each field is its own row: its label, then its value, never run together in a sentence.
  const fields = (tree: ReactNode): string[] => {
    if (Array.isArray(tree)) return tree.flatMap(fields);
    if (!isValidElement<Record<string, unknown>>(tree)) return [];
    if (typeof tree.type === "function")
      return fields((tree.type as (props: unknown) => ReactNode)(tree.props));
    return tree.type === "dt" || tree.type === "dd"
      ? [`${tree.type}:${deepText(tree)}`]
      : fields(tree.props.children as ReactNode);
  };
  const moveFace = [
    "dt:Move face type",
    "dd:Translate",
    "dt:Distance",
    "dd:7.7 mm",
    "dt:Opposite direction",
    "dd:on",
  ];
  expect(items.map(fields)).toEqual([moveFace, moveFace]);
  expect(items.map(deepText).map((item) => item.slice(0, 11))).toEqual([
    "1.Move face",
    "2.Move face",
  ]);
  // Nothing of the raw parameters: no query, no FeatureScript unit.
  expect(deepText(tree)).not.toMatch(/qContainsPoint|millimeter|MoveFaceType/);
  // Two steps that read the same keep their own keys.
  expect(new Set(items.map((item) => item.key)).size).toBe(2);
  // A custom step names its file, then its inputs.
  const custom = card([
    option({
      steps: [
        {
          kind: "custom",
          path: "hole.fs",
          feature: "hole",
          typeName: "Hole",
          parameters: { x: "80 * millimeter" },
          inputs: [{ label: "X", value: "80 mm" }],
          source: "",
        },
      ],
    }),
  ]);
  expect(deepText(custom)).toContain("Hole (custom feature from hole.fs)");
  expect(fields(custom)).toEqual(["dt:X", "dd:80 mm"]);
});

it("tells the check that proves the fix from one that already passed", () => {
  const reading = { before: "1", after: "1", failure: null };
  const checks = rows(
    card([
      option({
        checks: [
          {
            label: "Wall",
            before: "2.1 mm",
            after: "9.8 mm",
            passedBefore: false,
            passed: true,
            failure: null,
          },
          { label: "Same", ...reading, passedBefore: true, passed: true },
          { label: "Same", ...reading, passedBefore: true, passed: true },
          {
            label: "Radius",
            before: null,
            after: "4 mm",
            passedBefore: false,
            passed: true,
            failure: null,
          },
          { label: "Broke", ...reading, passedBefore: true, passed: false },
          {
            label: "Never",
            ...reading,
            passedBefore: false,
            passed: false,
            failure: "No reading.",
          },
        ],
      }),
    ]),
    "Checks",
  );
  expect(checks.map((check) => check.text)).toEqual([
    "WallFailed before, passes with the fix2.1 mm → 9.8 mm",
    "SameAlready passed before the fix1 → 1",
    "SameAlready passed before the fix1 → 1",
    // Nothing was read before the fix made the fillet: it didn't fail, it wasn't there.
    "RadiusNot there before, passes with the fixnone → 4 mm",
    "BrokePassed before, fails with the fix1 → 1",
    "NeverNo reading.1 → 1",
  ]);
  // Two checks with one label keep their own keys.
  expect(new Set(checks.map((check) => check.key)).size).toBe(6);
  const icon = (tree: ReactNode) =>
    elements(tree).find((element) => typeof element.props["aria-label"] === "string")!;
  // Only the proving check is green; the guard's tick is quiet, a failure is red.
  expect(icon(checks[0]!.tree).props.className).toContain("text-success");
  expect(icon(checks[1]!.tree).props.className).not.toContain("text-success");
  expect(icon(checks[4]!.tree).props["aria-label"]).toBe("Failed");
  // The theme has no success color of its own; the card gives the green a value.
  expect(card([option({})]).props.className).toContain("[--success:#4ade80]");
});

it("refuses to preview on an exploded view, and says why", () => {
  const reason = "Preview needs the parts in place. Turn off Explode to preview.";
  const blocked = card([option({})], reason);
  expect(clickable(blocked, "Preview on model")?.props.disabled).toBe(true);
  expect(text(blocked)).toContain(reason);
  expect(clickable(card([option({})]), "Preview on model")?.props.disabled).toBe(false);
});

it("puts Preview above the steps, where long steps can't push it out of view", () => {
  const order = elements(card([option({})])).flatMap((element) =>
    element.props["aria-label"] === "Steps in Onshape"
      ? ["steps"]
      : typeof element.props.onClick === "function" && text(element).includes("Preview on model")
        ? ["preview"]
        : [],
  );
  expect(order).toEqual(["preview", "steps"]);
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
          passedBefore: false,
          passed: true,
          failure: null,
        },
        {
          label: "Hole stays put",
          before: "0 mm",
          after: null,
          passedBefore: true,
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
  const all = deepText(tree);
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
  const onHide = vi.fn();
  const previewing = CadFixPreviewBanner({
    title: "Slide the end hole 7.7 mm inward",
    state: "shown",
    showing: "fix",
    onShow,
    onHide,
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
    onHide,
    everyPart: true,
  });
  expect(pressed(current)).toEqual(["Current"]);
  expect(text(current)).toContain("Your CAD as it is");
  expect(text(current)).not.toContain("Not in your CAD");
  click(current, "With fix");
  expect(onShow).toHaveBeenLastCalledWith("fix");
  // The banner ends the preview itself: the comment's control can be scrolled or filtered away.
  click(previewing, "Hide preview");
  expect(onHide).toHaveBeenCalledTimes(1);
  // With parts hidden or faded in the view, the fix says it shows them all; the model as it is
  // doesn't.
  expect(text(previewing)).not.toContain("every part");
  expect(text(current)).not.toContain("every part");
  expect(
    text(
      CadFixPreviewBanner({
        title: "Slide",
        state: "shown",
        showing: "fix",
        onShow,
        onHide,
        everyPart: true,
      }),
    ),
  ).toContain("shows every part");

  // Until the fix's model is drawn, nothing claims it is, and there is nothing to switch.
  for (const [state, says] of [
    ["loading", "Loading preview"],
    ["failed", "Couldn't load this preview"],
  ] as const) {
    const waiting = CadFixPreviewBanner({ title: "Slide", state, showing: "fix", onShow, onHide });
    // A preview that never loads can still be closed.
    expect(clickable(waiting, "Hide preview")).toBeDefined();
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
        inputs: [
          { label: "Measurement", value: "Radius" },
          { label: "Radius", value: "4 mm" },
          { label: "Tangent propagation", value: "on" },
        ],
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
        inputs: [{ label: "X", value: "80 mm" }],
        source: "",
      },
    ],
  });
  expect(fixChangeLabel(custom)).toBeNull();
});
