/**
 * Ways the header's "Opened in" text (`openedInConfiguration`) could fail, written before the
 * code. How the line looks, that it stays after Onshape drops the query, and that the header did
 * not grow, are checked end to end in the extension (`scripts/e2e-attach.ts`, step 7).
 *
 * - A tab with no configuration, an empty one, several, or an address that is no tab's shows a
 *   line (an empty "Opened in"), or throws. The header must look as it did before.
 * - Onshape's names for one parameter land on another, or a parameter the address names but
 *   Onshape's names lack is dropped. It must show the address's text for that one.
 * - Names Onshape sent for a parameter the address does not name show.
 * - The order is the names' order, not the address's.
 * - Before Onshape's names come, or when they never do, there is no line: the address's own
 *   text must show ("EffectiveLength = 0.762 meter").
 * - The text differs from the mock's: "<name> = <value>", joined by ", ".
 */
import { describe, expect, it } from "vite-plus/test";

import { openedInConfiguration } from "./openedInConfiguration";

describe("openedInConfiguration", () => {
  const tab = `https://cad.onshape.com/documents/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${"c".repeat(24)}`;
  const at = (configuration: string) => `${tab}?configuration=${encodeURIComponent(configuration)}`;
  const four = "Length=0.508+meter;Hook=List_w;Motor=List_k60;Spool=0.0381+meter";
  const fourNames = [
    { id: "Spool", name: "Spool", value: "1.5 in" },
    { id: "Hook", name: "Hook", value: "Wide" },
    { id: "Length", name: "Length", value: "20 in" },
    { id: "Motor", name: "Motor", value: "Kraken X60" },
  ];

  it.each([
    ["no configuration", tab, undefined, null],
    ["an empty configuration", `${tab}?configuration=`, undefined, null],
    ["several", `${tab}?configuration=a%3D1&configuration=b%3D2`, undefined, null],
    ["an address that is no tab's", "not an address", undefined, null],
    ["names but no configuration", tab, [{ id: "L", name: "L", value: "1 in" }], null],
    [
      "the address's text before names come",
      at("EffectiveLength=0.7620000000000001+meter"),
      undefined,
      "EffectiveLength = 0.762 meter",
    ],
    [
      "the address's text when Onshape gave none",
      at("Length=0.762+meter;Hex=List_a"),
      [],
      "Length = 0.762 meter, Hex = List_a",
    ],
    [
      "Onshape's names",
      at("EffectiveLength=0.7620000000000001+meter"),
      [{ id: "EffectiveLength", name: "EffectiveLength", value: "30 in" }],
      "EffectiveLength = 30 in",
    ],
    [
      "four in the address's order",
      at(four),
      fourNames,
      "Length = 20 in, Hook = Wide, Motor = Kraken X60, Spool = 1.5 in",
    ],
    [
      "the address's text for a parameter Onshape did not name",
      at(four),
      fourNames.filter(({ id }) => id !== "Motor"),
      "Length = 20 in, Hook = Wide, Motor = List_k60, Spool = 1.5 in",
    ],
    [
      "no name for a parameter the address does not name",
      at("Length=0.508+meter"),
      [...fourNames, { id: "Extra", name: "Extra", value: "x" }],
      "Length = 20 in",
    ],
  ])("%s", (_name, url, configurationNames, expected) => {
    expect(openedInConfiguration({ url, configurationNames })).toBe(expected);
  });
});
