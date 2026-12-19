/**
 * Ways the names of a tab's configuration could fail, written before the code. The Onshape page
 * reads them from Onshape (`onshapeConfigurationNamesUrl`), and the sidebar's header shows them
 * after "Opened in". `configurationNames` turns Onshape's answer into them:
 *
 *  1. A parameter the address does not name shows. Onshape's answer lists every parameter of the
 *     tab (26 for the public roller below), so the header would list defaults nobody chose.
 *  2. The order is Onshape's, not the address's, so the names and the address's own text list
 *     the same configuration in two orders.
 *  3. The value is Onshape's base-unit value ("0.762 meter") rather than what it shows a person
 *     ("30 in"), or the long form ("30 inch") where Onshape gives the short one.
 *  4. An entry with no short display value, or no name, loses the parameter: the long display
 *     value, then the id, must stand in. An entry with no display value at all is left out, so
 *     the address's text shows for it.
 *  5. An answer of another shape throws: an error body, null, text, `parameters` that is not a
 *     list, an entry that is not an object, an id that is not text.
 *  6. A name or a value that is not text passes on to the sidebar.
 *
 * What the content script does with them (one read per configuration of a tab, at most; the
 * header never waits for it; a refused, failed or slow read leaves the address's text) runs in a
 * real Onshape page, and is checked end to end in `scripts/e2e-attach.ts`, step 7.
 */
import { onshapeConfigurationParameters } from "@cadsense/contracts/onshapeConfiguration";
import { describe, expect, it } from "vite-plus/test";

import { configurationNames } from "./tab-configuration.ts";

/**
 * Onshape's answer, signed out, to the read of a public roller's configuration
 * `EffectiveLength=0.508+meter;List_SuhRK5LkLKyMck=Default`, recorded on 2026-12-18 from
 * `GET /api/v17/elements/d/b75886a5660c38eee7d50e47/w/58faeca16d5b2008a9485b5c/e/6274f59b451ed6222cd7523d/configurationencodings/<that>?includeDisplay=true`.
 * Cut to its first four parameters of 26.
 */
const recorded = {
  parameters: [
    {
      explicit: true,
      parameterDisplayValue: "20 inch",
      parameterValueInBaseUnits: 0.508,
      parameterAbbreviatedDisplayValue: "20 in",
      isCosmetic: false,
      isVisible: true,
      parameterName: "EffectiveLength",
      parameterType: 3,
      parameterId: "EffectiveLength",
      parameterValue: "0.508 meter",
    },
    {
      explicit: true,
      parameterDisplayValue: "7075",
      parameterAbbreviatedDisplayValue: "7075",
      isCosmetic: false,
      isVisible: true,
      parameterName: "Hex Material",
      parameterType: 0,
      parameterId: "List_SuhRK5LkLKyMck",
      parameterValue: "Default",
    },
    {
      explicit: false,
      parameterDisplayValue: '1/2" Deadaxle',
      parameterAbbreviatedDisplayValue: '1/2" Deadaxle',
      isCosmetic: false,
      isVisible: true,
      parameterName: "Shaft Type",
      parameterType: 0,
      parameterId: "List_OCHHFZVovPzyq2",
      parameterValue: "Default",
    },
    {
      explicit: false,
      parameterDisplayValue: "0.004 inch",
      parameterValueInBaseUnits: 1.0160000000000002e-4,
      parameterAbbreviatedDisplayValue: "0.004 in",
      isCosmetic: false,
      isVisible: true,
      parameterName: "Bore Adder",
      parameterType: 3,
      parameterId: "Bore_Adder",
      parameterValue: "1.0160000000000002E-4 meter",
    },
  ],
};
const named = (configuration: string) => onshapeConfigurationParameters(configuration);

describe("configurationNames", () => {
  it("1, 3: names only the address's parameters, with the values Onshape shows", () => {
    expect(
      configurationNames(
        recorded,
        named("EffectiveLength=0.508+meter;List_SuhRK5LkLKyMck=Default"),
      ),
    ).toEqual([
      { id: "EffectiveLength", name: "EffectiveLength", value: "20 in" },
      { id: "List_SuhRK5LkLKyMck", name: "Hex Material", value: "7075" },
    ]);
  });

  it("2: keeps the address's order", () => {
    expect(
      configurationNames(recorded, named("Bore_Adder=1+meter;EffectiveLength=1+meter")).map(
        ({ id }) => id,
      ),
    ).toEqual(["Bore_Adder", "EffectiveLength"]);
  });

  it.each([
    [
      "no short value",
      { parameterId: "L", parameterName: "Length", parameterDisplayValue: "30 inch" },
      [{ id: "L", name: "Length", value: "30 inch" }],
    ],
    [
      "no name",
      { parameterId: "L", parameterAbbreviatedDisplayValue: "30 in" },
      [{ id: "L", name: "L", value: "30 in" }],
    ],
    ["no display value", { parameterId: "L", parameterName: "Length", parameterValue: "1" }, []],
    [
      "a value that is not text",
      { parameterId: "L", parameterName: "Length", parameterAbbreviatedDisplayValue: 30 },
      [],
    ],
    [
      "a name that is not text",
      { parameterId: "L", parameterName: 3, parameterAbbreviatedDisplayValue: "30 in" },
      [{ id: "L", name: "L", value: "30 in" }],
    ],
  ])("4, 6: an entry with %s", (_name, entry, expected) => {
    expect(configurationNames({ parameters: [entry] }, named("L=1"))).toEqual(expected);
  });

  it.each([
    ["an error body", { message: "Unauthenticated API request", status: 401 }],
    ["null", null],
    ["text", "parameters"],
    ["parameters that are not a list", { parameters: { L: "30 in" } }],
    ["an entry that is not an object", { parameters: ["L = 30 in", null] }],
    ["an id that is not text", { parameters: [{ parameterId: 1, parameterName: "L" }] }],
  ])("5: gives nothing for %s", (_name, answer) => {
    expect(configurationNames(answer, named("L=1"))).toEqual([]);
  });
});
