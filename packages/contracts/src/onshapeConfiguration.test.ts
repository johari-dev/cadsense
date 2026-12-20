/**
 * `onshapeConfigurationParameters` turns the configuration an address names into text for the
 * sidebar's header when Onshape gave no names for it. Ways it could fail:
 *
 * K1. Several parameters come back as one, one is lost, or their order changes.
 * K2. A quantity keeps Onshape's `+` ("0.762+meter") instead of the space it stands for.
 * K3. The float noise of Onshape's encoder shows ("0.7620000000000001"). Or the tidying changes a
 *     number as a person wrote it (0.0254, 1.5, 20), or touches a value that is not a number
 *     (List_a, true, "M5 bolt", 1e-4 written in a word).
 * K4. A unit is guessed or converted: meter shown as inch, or a unit added to a bare number.
 * K5. An encoded character in a value (%3B, %2B, %3D) shows encoded, or broken encoding throws.
 * K6. A value that holds `=` is cut at its second `=`.
 * K7. An empty configuration, an empty piece (`a=1;;b=2`, a trailing `;`) or a piece with no `=`
 *     throws, shows an empty entry, or loses the piece's text.
 *
 * `onshapeConfigurationNamesUrl` is Onshape's read of the names and display values a person sees
 * for that configuration. Ways it could fail:
 *
 * K8. It is built for an address that names no configuration, several, or no tab.
 * K9. The configuration reaches Onshape changed: `=`, `;`, `+`, `/`, a space or a letter outside
 *     ASCII is not encoded in the path, so Onshape decodes another configuration.
 * K10. It is not a read `allowedOnshapeCall` allows, so every tab refuses it, or it asks Onshape
 *      without display values (`includeDisplay`).
 * K11. It reads the workspace when the tab shows a version or a microversion.
 */
import { describe, expect, it } from "vite-plus/test";

import {
  onshapeConfigurationNamesUrl,
  onshapeConfigurationParameters,
} from "./onshapeConfiguration.ts";
import { allowedOnshapeCall } from "./onshapeUrls.ts";

const D = "a1".repeat(12);
const W = "b2".repeat(12);
const E = "c3".repeat(12);
const tab = `https://cad.onshape.com/documents/${D}/w/${W}/e/${E}`;

describe("onshapeConfigurationParameters", () => {
  it.each([
    ["one quantity", "Length=0.508+meter", [["Length", "0.508 meter"]]],
    [
      "K1, K2: a quantity and a list option, in order",
      "Length=0.762+meter;Hex=List_a",
      [
        ["Length", "0.762 meter"],
        ["Hex", "List_a"],
      ],
    ],
    [
      "K1: four parameters",
      "Length=0.508+meter;Hook=Wide;Motor=List_k60;Spool=0.0381+meter",
      [
        ["Length", "0.508 meter"],
        ["Hook", "Wide"],
        ["Motor", "List_k60"],
        ["Spool", "0.0381 meter"],
      ],
    ],
    [
      "K3: the encoder's float noise",
      "EffectiveLength=0.7620000000000001+meter",
      [["EffectiveLength", "0.762 meter"]],
    ],
    ["K3: noise in an exponent", "Bore=1.0160000000000002E-4+meter", [["Bore", "0.0001016 meter"]]],
    [
      "K3: numbers as written",
      "A=0.0254+meter;B=1.5;C=20;D=-3.25+degree",
      [
        ["A", "0.0254 meter"],
        ["B", "1.5"],
        ["C", "20"],
        ["D", "-3.25 degree"],
      ],
    ],
    [
      "K3: values that are not numbers",
      "A=true;B=M5+bolt;C=List_1e4;D=1e-4mm;E=0x10",
      [
        ["A", "true"],
        ["B", "M5 bolt"],
        ["C", "List_1e4"],
        ["D", "1e-4mm"],
        ["E", "0x10"],
      ],
    ],
    ["K4: no unit is added", "Count=4", [["Count", "4"]]],
    [
      "K5: encoded characters",
      "Name=a%3Bb%2Bc%3Dd;Bad=50%",
      [
        ["Name", "a;b+c=d"],
        ["Bad", "50%"],
      ],
    ],
    ["K6: a value with =", "Expr=a=b", [["Expr", "a=b"]]],
    [
      "K7: empty pieces and a piece with no =",
      "a=1;;b=2;Lonely;",
      [
        ["a", "1"],
        ["b", "2"],
        ["Lonely", ""],
      ],
    ],
    ["K7: nothing", "", []],
  ])("%s", (_name, configuration, expected) => {
    expect(
      onshapeConfigurationParameters(configuration).map(({ id, value }) => [id, value]),
    ).toEqual(expected);
  });
});

describe("onshapeConfigurationNamesUrl", () => {
  const api = "https://cad.onshape.com/api/v17";

  it("K10: is a read of the configuration's display values that a tab may make", () => {
    const url = onshapeConfigurationNamesUrl(
      `${tab}?configuration=${encodeURIComponent("EffectiveLength=0.762+meter")}`,
    );
    expect(url).toBe(
      `${api}/elements/d/${D}/w/${W}/e/${E}/configurationencodings/EffectiveLength%3D0.762%2Bmeter?includeDisplay=true`,
    );
    expect(allowedOnshapeCall("GET", url ?? "")).toEqual({ method: "GET", url });
  });

  it("K9: encodes every character Onshape could read as another configuration", () => {
    const configuration = "Name=a b/c;Size=Grö+ße&x?y#z";
    const url = onshapeConfigurationNamesUrl(
      `${tab}?configuration=${encodeURIComponent(configuration)}`,
    );
    const last = new URL(url ?? "").pathname.split("/").at(-1) ?? "";
    expect(last).toMatch(/^[\w%.~!*'()-]+$/);
    expect(decodeURIComponent(last)).toBe(configuration);
  });

  it("K11: reads the version or microversion the tab shows", () => {
    for (const type of ["v", "m"]) {
      const url = onshapeConfigurationNamesUrl(
        `https://cad.onshape.com/documents/${D}/${type}/${W}/e/${E}?configuration=a%3D1`,
      );
      expect(url).toContain(`/elements/d/${D}/${type}/${W}/e/${E}/`);
    }
  });

  it.each([
    ["no configuration", tab],
    ["an empty configuration", `${tab}?configuration=`],
    ["several", `${tab}?configuration=a%3D1&configuration=b%3D2`],
    ["no tab", `https://cad.onshape.com/documents/${D}/w/${W}?configuration=a%3D1`],
    ["no address", "configuration=a%3D1"],
  ])("K8: is none for %s", (_name, url) => {
    expect(onshapeConfigurationNamesUrl(url)).toBeNull();
  });
});
