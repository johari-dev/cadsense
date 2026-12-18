import type { CadFeatureScriptPreviewCard } from "@cadsense/contracts";
import { isValidElement, type ReactNode } from "react";
import { expect, it } from "vite-plus/test";
import { FeatureScriptCardDetails } from "./FeatureScriptChatCard";

/**
 * The inputs on an agent preview's chat card. Failure modes: a step shown as raw FeatureScript
 * (`MoveFaceType.TRANSLATE`) when the server named its dialog fields; the expressions repeated
 * beside the fields; a card stored before it carried fields showing no inputs at all; fields run
 * together instead of one a row; the change or the base dropped once fields show.
 */
function elements(node: ReactNode): Array<React.ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (!isValidElement<Record<string, unknown>>(node)) return "";
  return text(node.props.children as ReactNode);
}

const card: CadFeatureScriptPreviewCard = {
  status: "OK",
  path: "onshape/std/moveFace.fs",
  native: "moveFace",
  feature: "moveFace",
  typeName: "Move face",
  failure: null,
  changes: { volumeMm3: 120, createdFaces: 0 },
  parameters: {
    moveFaceType: "MoveFaceType.TRANSLATE",
    translationDistance: "5 * millimeter",
  },
  inputs: [
    { label: "Move face type", value: "Translate", pick: null },
    { label: "Distance", value: "5 mm", pick: null },
  ],
  before: [],
  base: "parts/plate.step",
  images: [],
};

it("shows the dialog's fields, one a row, in place of the expressions", () => {
  const tree = FeatureScriptCardDetails({ card });
  const rows = elements(tree)
    .filter((element) => element.type === "dt" || element.type === "dd")
    .map((element) => [element.type, text(element)]);
  expect(rows).toEqual([
    ["dt", "Move face type"],
    ["dd", "Translate"],
    ["dt", "Distance"],
    ["dd", "5 mm"],
  ]);
  expect(text(tree)).not.toContain("MoveFaceType.TRANSLATE");
  expect(text(tree)).not.toContain("translationDistance");
  // The change and the base still show under the fields.
  expect(text(tree)).toContain("Volume");
  expect(text(tree)).toContain("on plate.step");
});

it("falls back to the short expressions on a card without fields", () => {
  const tree = FeatureScriptCardDetails({ card: { ...card, inputs: [] } });
  expect(elements(tree).some((element) => element.type === "dl")).toBe(false);
  expect(text(tree)).toContain(
    "moveFaceType MoveFaceType.TRANSLATE, translationDistance 5 millimeter",
  );
});
