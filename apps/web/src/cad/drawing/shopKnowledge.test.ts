import { describe, expect, it } from "vite-plus/test";
import { METERS_PER_INCH, analyzePart, weldMesh, type Hole, type HoleGroup } from "./analysis";
import {
  formatFraction,
  formatInch,
  formatLength,
  holeCallout,
  holeReadings,
  stockFor,
} from "./shopKnowledge";

const INCH = METERS_PER_INCH;

const hole = (direction: Hole["direction"]): Hole => ({
  id: "0",
  diameter: 0.201 * INCH,
  hex: false,
  depth: null,
  countersink: null,
  farCountersink: null,
  bothWalls: false,
  entry: [0, 0, 0],
  direction,
});

const group = (overrides: Partial<HoleGroup> = {}): HoleGroup => ({
  key: "test",
  diameter: 0.201 * INCH,
  hex: false,
  depth: null,
  countersink: null,
  farCountersink: null,
  bothWalls: false,
  holes: [hole([0, 0, -1])],
  bothEnds: false,
  ...overrides,
});

/** A 4 x 2 x 1 inch block, which no stock rule claims. */
const block = () => {
  const [x, y, z] = [4 * INCH, 2 * INCH, 1 * INCH];
  return analyzePart(
    weldMesh(
      [0, 0, 0, x, 0, 0, x, y, 0, 0, y, 0, 0, 0, z, x, 0, z, x, y, z, 0, y, z],
      [
        0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3,
        0, 4, 3, 4, 7,
      ],
    ),
  );
};

describe("drawing number formats", () => {
  it("prints inches without a leading zero and millimeters with one fewer place", () => {
    expect(formatInch(0.375 * INCH)).toBe(".375");
    expect(formatInch(1.5 * INCH)).toBe("1.500");
    expect(formatLength(0.5 * INCH, "mm")).toBe("12.70");
    expect(formatLength(0.5 * INCH, "in", 2)).toBe(".50");
  });

  it("prints a fraction only when the size lands on a 64th", () => {
    expect(formatFraction(1.5 * INCH)).toBe('1-1/2"');
    expect(formatFraction(0.0625 * INCH)).toBe('1/16"');
    expect(formatFraction(2 * INCH)).toBe('2"');
    expect(formatFraction(0.201 * INCH)).toBe('.201"');
  });
});

describe("holeReadings", () => {
  it("guesses clearance first for a through hole and the tap first for a blind one", () => {
    expect(holeReadings(group(), "in").map((reading) => reading.id)).toEqual([
      "#10 free clearance",
      "1/4-20 tap",
      "plain",
    ]);
    expect(holeReadings(group({ depth: 0.5 * INCH }), "in").map((reading) => reading.id)).toEqual([
      "1/4-20 tap",
      "#10 free clearance",
      "plain",
    ]);
  });

  it("offers only the plain reading for a size no rule knows", () => {
    expect(holeReadings(group({ diameter: 0.3 * INCH }), "in")).toEqual([
      { id: "plain", label: "Plain Ø.300 hole", callout: "Ø.300", drill: "Ø.300", tap: null },
    ]);
  });

  it("names a hex bore by its stock size and keeps the inch mark on a millimeter sheet", () => {
    const hex = group({ hex: true, diameter: 0.502 * INCH });
    expect(holeReadings(hex, "in")[0]!.callout).toBe("1/2 HEX");
    expect(holeReadings(hex, "mm")[0]!.callout).toBe('1/2" HEX');
  });
});

describe("holeCallout", () => {
  const tap = holeReadings(group({ depth: 0.3 * INCH }), "in")[0]!;
  const tapDepth = 0.5 * INCH;

  it("threads a blind hole to its bottom when the tap reaches it", () => {
    expect(holeCallout(group({ depth: 0.5 * INCH }), tap, "in", tapDepth)).toEqual([
      "1/4-20 UNC ↧.50",
    ]);
  });

  it("drills a through hole thru and taps it from both ends", () => {
    expect(
      holeCallout(group({ holes: [hole([0, 0, -1]), hole([0, 0, -1])] }), tap, "in", tapDepth),
    ).toEqual(["2X Ø.201 THRU", "1/4-20 UNC ↧.50 BOTH ENDS"]);
  });

  it("drills a blind hole past the tap's reach and taps only its entry", () => {
    expect(holeCallout(group({ depth: 1 * INCH }), tap, "in", tapDepth)).toEqual([
      "Ø.201 ↧1.00",
      "1/4-20 UNC ↧.50",
    ]);
  });

  it("puts a countersink on the far side when the drill enters away from the viewer", () => {
    const sunk = group({ countersink: { diameter: 0.4 * INCH, angle: 82, rim: [0, 0, 0] } });
    const plain = holeReadings(sunk, "in").at(-1)!;
    // The drill travels -z: a viewer on +z sees the entry, one on -z sees the exit.
    expect(holeCallout(sunk, plain, "in", tapDepth, [0, 0, 1])).toEqual(["Ø.201 THRU ⌵Ø.400×82°"]);
    expect(holeCallout(sunk, plain, "in", tapDepth, [0, 0, -1])).toEqual([
      "Ø.201 THRU ⌵Ø.400×82° FAR SIDE",
    ]);
  });
});

describe("stockFor", () => {
  it("sends printed materials to the printer", () => {
    expect(stockFor(block(), "PLA", "in").description).toBe("3D print (PLA)");
    expect(stockFor(block(), "Onyx", "in").description).toBe("3D print (Onyx)");
  });

  it("does not mistake a material that only contains the letters pla for a printed one", () => {
    for (const material of ["Plain Carbon Steel", "Aluminum 6061 plate", "Acetal plastic"]) {
      expect(stockFor(block(), material, "in")).toEqual({
        description: "Block 4.000 × 2.000 × 1.000",
        note: "Mill from bar",
      });
    }
  });
});
