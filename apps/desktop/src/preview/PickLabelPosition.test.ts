import { describe, expect, it } from "vite-plus/test";

import { computeLabelPosition, LABEL_GAP, VIEWPORT_MARGIN } from "./PickLabelPosition.ts";

const viewport = { viewportWidth: 800, viewportHeight: 600 };
const label = { labelWidth: 120, labelHeight: 20 };

describe("computeLabelPosition", () => {
  it("places the label above the target, aligned to its left edge", () => {
    expect(
      computeLabelPosition({
        ...viewport,
        ...label,
        targetLeft: 100,
        targetTop: 200,
        targetBottom: 260,
      }),
    ).toEqual({ x: 100, y: 200 - label.labelHeight - LABEL_GAP });
  });

  it("flips below the target when there is no room above", () => {
    expect(
      computeLabelPosition({
        ...viewport,
        ...label,
        targetLeft: 100,
        targetTop: 10,
        targetBottom: 60,
      }),
    ).toEqual({ x: 100, y: 60 + LABEL_GAP });
  });

  it("pins to the bottom margin when the target fills the viewport", () => {
    expect(
      computeLabelPosition({
        ...viewport,
        ...label,
        targetLeft: 100,
        targetTop: 0,
        targetBottom: 600,
      }),
    ).toEqual({ x: 100, y: 600 - label.labelHeight - VIEWPORT_MARGIN });
  });

  it("keeps the label inside the horizontal margins", () => {
    const base = { ...viewport, ...label, targetTop: 200, targetBottom: 260 };
    expect(computeLabelPosition({ ...base, targetLeft: 790 }).x).toBe(
      800 - label.labelWidth - VIEWPORT_MARGIN,
    );
    expect(computeLabelPosition({ ...base, targetLeft: -50 }).x).toBe(VIEWPORT_MARGIN);
  });

  it("never returns a negative position when the label is larger than the viewport", () => {
    const position = computeLabelPosition({
      viewportWidth: 100,
      viewportHeight: 30,
      labelWidth: 300,
      labelHeight: 80,
      targetLeft: 10,
      targetTop: 5,
      targetBottom: 25,
    });
    expect(position).toEqual({ x: VIEWPORT_MARGIN, y: VIEWPORT_MARGIN });
  });
});
