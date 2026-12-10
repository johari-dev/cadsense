import type { CadPartMetadata } from "@cadsense/contracts";
import * as THREE from "three";

/**
 * How a part's surface looks in a snapshot. The viewer only knows display colors; a snapshot
 * also needs to know whether that color sits on bare metal, a coating, plastic, rubber, or clear
 * polycarbonate, because path traced reflections make the difference visible.
 */
export type CadFinishKind = "bare-metal" | "coated" | "plastic" | "rubber" | "clear" | "paint";

export interface CadFinish {
  readonly kind: CadFinishKind;
  /** Linear working-space color. */
  readonly color: THREE.Color;
  readonly metalness: number;
  readonly roughness: number;
  readonly clearcoat: number;
  readonly transmission: number;
}

type MaterialClass = "aluminum" | "steel" | "plastic" | "rubber" | "clear";

// Checked against the Onshape material's display name and id, in order.
const MATERIAL_NAMES: ReadonlyArray<readonly [RegExp, MaterialClass]> = [
  [/alumin|\b(?:2024|5052|6061|6063|7075)\b/i, "aluminum"],
  [/steel|stainless|\biron\b|chromoly|4140|1018/i, "steel"],
  [/polycarb|lexan|acrylic|plexi|\bglass\b/i, "clear"],
  [/neoprene|rubber|urethane|\btpu\b|silicone|nitrile|foam/i, "rubber"],
  [/\b(?:pla|abs|petg|asa|nylon|delrin|acetal|hdpe|uhmw|onyx)\b|plastic|polymer/i, "plastic"],
];
// Checked against the part name, whole words only, when the material says nothing.
const PART_NAMES: ReadonlyArray<readonly [RegExp, MaterialClass]> = [
  [/\b(?:hinge|bolt|screw|nut|washer|shaft|hex ?shaft|bearing|pin|spring|standoff)\b/i, "steel"],
  [/\b(?:angle|tube|tubing|plate|gusset|bracket|channel|extrusion)\b/i, "aluminum"],
  [/\b(?:belt|tread|grip|wheel tread)\b/i, "rubber"],
];
const KG_PER_M3: Record<string, number> = { "kg/m^3": 1, "lb/in^3": 27679.9, "g/cm^3": 1000 };

/** Density in kg/m^3 from the Onshape material's DENS property, or null. */
const density = (material: CadPartMetadata["material"]) => {
  const property = material?.properties?.find((p) => p.name === "DENS");
  const value = Number(property?.value);
  const scale = KG_PER_M3[property?.units ?? "kg/m^3"];
  return Number.isFinite(value) && value > 0 && scale ? value * scale : null;
};

const classify = (metadata: CadPartMetadata | null): MaterialClass | null => {
  if (!metadata) return null;
  const { material } = metadata;
  const label = `${material?.displayName ?? ""} ${material?.id ?? ""}`;
  for (const [pattern, kind] of MATERIAL_NAMES) if (pattern.test(label)) return kind;
  const kgPerM3 = density(material);
  if (kgPerM3 !== null) {
    if (kgPerM3 > 7000) return "steel";
    if (kgPerM3 > 2500 && kgPerM3 < 3000) return "aluminum";
    if (kgPerM3 < 2000) return "plastic";
  }
  for (const [pattern, kind] of PART_NAMES) if (pattern.test(metadata.name)) return kind;
  return null;
};

const BARE = {
  aluminum: new THREE.Color(0xe6e8eb),
  steel: new THREE.Color(0xc4c6c9),
} as const;

/** Lightness and chroma of a linear color, measured in sRGB the way a person picked it. */
const tone = (color: THREE.Color) => {
  const { r, g, b } = color.clone().convertLinearToSRGB();
  return {
    lightness: (Math.max(r, g, b) + Math.min(r, g, b)) / 2,
    chroma: Math.max(r, g, b) - Math.min(r, g, b),
  };
};

/**
 * The finish for one part from its Onshape metadata and the display color its mesh already has
 * (linear, after `prepareCadMaterials`). The material decides the surface; the color sets the hue.
 * Material name outranks density, which outranks the part name.
 */
export const resolveCadFinish = (
  metadata: CadPartMetadata | null,
  color: THREE.Color,
): CadFinish => {
  const kind = classify(metadata);
  const keep = color.clone();
  switch (kind) {
    case "aluminum":
    case "steel": {
      const { lightness, chroma } = tone(color);
      // Mid and light greys, and pale display tints, are how CAD shows unfinished metal. Dark
      // greys and real colors are anodize or powder coat and keep their color.
      const bare = (chroma < 0.18 && lightness >= 0.45) || (chroma < 0.35 && lightness > 0.7);
      return bare
        ? {
            kind: "bare-metal",
            color: BARE[kind].clone(),
            metalness: 1,
            roughness: kind === "steel" ? 0.28 : 0.32,
            clearcoat: 0,
            transmission: 0,
          }
        : {
            kind: "coated",
            color: keep,
            metalness: 0,
            roughness: 0.42,
            clearcoat: 0.25,
            transmission: 0,
          };
    }
    case "plastic":
      return { kind, color: keep, metalness: 0, roughness: 0.5, clearcoat: 0, transmission: 0 };
    case "rubber":
      return { kind, color: keep, metalness: 0, roughness: 0.85, clearcoat: 0, transmission: 0 };
    case "clear":
      return { kind, color: keep, metalness: 0, roughness: 0.05, clearcoat: 0, transmission: 0.9 };
    case null:
      return {
        kind: "paint",
        color: keep,
        metalness: 0,
        roughness: 0.45,
        clearcoat: 0,
        transmission: 0,
      };
  }
};
