import type { CadPartMetadata } from "@cadsense/contracts";
import * as THREE from "three";
import { describe, expect, it } from "vite-plus/test";
import { resolveCadFinish } from "./cadSnapshotFinish";

/*
 * Ways the finish resolver can go wrong, each covered below:
 *
 * 1. An Onshape library or custom material name ("Aluminum - 7075", "6061-T6", "Hardened Alloy
 *    Steel") is not recognized, so a metal part renders as paint.
 * 2. A custom material with only a part-number name is ignored although its density says what it
 *    is, or a density given in lb/in^3 is read as kg/m^3.
 * 3. A part name outranks the Onshape material (a "hinge pin" made of Delrin renders as steel).
 * 4. A part-name word matches inside another word ("Deck (hinged)" becomes steel).
 * 5. A saturated color on a metal part turns into bare metal and loses its hue.
 * 6. Black or dark grey anodize turns into bright bare metal.
 * 7. A pale display tint on a metal part (a light blue hinge) renders as a pastel coating.
 * 8. Rubber and clear parts lose the properties that make them read as rubber or clear.
 * 9. A part with no metadata or no recognizable class loses its color.
 */

const srgb = (hex: number) => new THREE.Color(hex);
const metadata = (
  name: string,
  material: CadPartMetadata["material"] = null,
  appearance: number | null = null,
): CadPartMetadata => ({
  name,
  bodyType: "solid",
  isHidden: false,
  isMesh: false,
  partIdentity: null,
  configurationId: null,
  appearance:
    appearance === null
      ? null
      : {
          color: {
            red: (appearance >> 16) & 0xff,
            green: (appearance >> 8) & 0xff,
            blue: appearance & 0xff,
          },
          opacity: 255,
        },
  material,
});
const named = (displayName: string, density?: { value: string; units: string }) => ({
  displayName,
  id: "Custom",
  libraryName: "Custom",
  ...(density
    ? { properties: [{ name: "DENS", value: density.value, units: density.units }] }
    : {}),
});
const grey = srgb(0x9a9a9a);

describe("snapshot finishes", () => {
  it("recognizes Onshape material names (1)", () => {
    for (const name of ["Aluminum - 7075", "6061-T6", "Aluminum", "5052-H32 sheet"])
      expect(resolveCadFinish(metadata("Plate", named(name)), grey).kind).toBe("bare-metal");
    for (const name of ["Hardened Alloy Steel", "300 Series Stainless Steel", "Steel"]) {
      const finish = resolveCadFinish(metadata("Plate", named(name)), grey);
      expect(finish.kind).toBe("bare-metal");
      expect(finish.metalness).toBe(1);
    }
  });

  it("falls back to density, in either unit (2)", () => {
    const steel = resolveCadFinish(
      metadata("217-5829", named("217-5829", { value: "8347.5", units: "kg/m^3" })),
      grey,
    );
    expect(steel.kind).toBe("bare-metal");
    const aluminum = resolveCadFinish(
      metadata("Spacer", named(".375 x .875", { value: "0.0975", units: "lb/in^3" })),
      grey,
    );
    expect(aluminum.kind).toBe("bare-metal");
    // Steel and aluminum are told apart by their natural color.
    expect(aluminum.color.getHex()).not.toBe(steel.color.getHex());
    const light = resolveCadFinish(
      metadata("Bumper", named("MCM 8560K", { value: "1200", units: "kg/m^3" })),
      srgb(0x202020),
    );
    expect(light.kind).toBe("plastic");
  });

  it("lets the Onshape material outrank the part name (3)", () => {
    expect(resolveCadFinish(metadata("Hinge pin", named("Delrin")), grey).kind).toBe("plastic");
  });

  it("matches part-name words whole (4)", () => {
    expect(resolveCadFinish(metadata("DS-04 Deck (hinged)"), srgb(0xff0000)).kind).toBe("paint");
    expect(resolveCadFinish(metadata("DS-10 Piano hinge 26in"), grey).kind).toBe("bare-metal");
    expect(resolveCadFinish(metadata("Deck rail (1x1x1/8 angle)"), grey).kind).toBe("bare-metal");
  });

  it("keeps a saturated color on metal as a coating (5)", () => {
    const blue = srgb(0x3b61b4);
    const finish = resolveCadFinish(metadata("Side panel", named("Aluminum")), blue);
    expect(finish.kind).toBe("coated");
    expect(finish.color.getHex()).toBe(blue.getHex());
    expect(finish.metalness).toBe(0);
  });

  it("keeps black and dark grey anodize dark (6)", () => {
    for (const hex of [0x1c1c1f, 0x0d0d0f, 0x3d3d42, 0x545459]) {
      const finish = resolveCadFinish(metadata("Gusset", named("Aluminum - 6061")), srgb(hex));
      expect(finish.kind).toBe("coated");
      expect(finish.color.getHex()).toBe(srgb(hex).getHex());
    }
  });

  it("reads a pale tint on metal as bare metal (7)", () => {
    expect(resolveCadFinish(metadata("Piano hinge"), srgb(0x9dcfed)).kind).toBe("bare-metal");
    expect(resolveCadFinish(metadata("Tube", named("Aluminum")), srgb(0xb3b3b3)).kind).toBe(
      "bare-metal",
    );
  });

  it("gives rubber and clear parts their own surfaces (8)", () => {
    const rubber = resolveCadFinish(metadata("Tread", named("Neoprene")), srgb(0x111111));
    expect(rubber.kind).toBe("rubber");
    expect(rubber.roughness).toBeGreaterThan(0.7);
    const clear = resolveCadFinish(metadata("Window", named("Polycarbonate")), srgb(0xffffff));
    expect(clear.kind).toBe("clear");
    expect(clear.transmission).toBeGreaterThan(0.5);
  });

  it("keeps the color of parts it cannot classify (9)", () => {
    const red = srgb(0xff0000);
    expect(resolveCadFinish(null, red)).toMatchObject({ kind: "paint" });
    expect(resolveCadFinish(null, red).color.getHex()).toBe(0xff0000);
    const lid = resolveCadFinish(metadata("Raceway lid"), srgb(0xeaeaea));
    expect(lid.kind).toBe("paint");
    expect(lid.color.getHex()).toBe(0xeaeaea);
  });
});
