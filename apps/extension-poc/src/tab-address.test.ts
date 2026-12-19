/**
 * The ways the address the Onshape page reports for its tab has failed or could fail, written
 * before the code. Onshape keeps a tab's configuration out of its address: a link that names one
 * opens the tab in it, and a few seconds later Onshape rewrites the address without it.
 *
 *  1. The page was opened by a link to one configuration of a tab, and the sidebar is told the
 *     bare address Onshape left. The server then names the project of the tab's default
 *     configuration: the reviewer who asked for "Long" got another model.
 *  2. The configuration the page was opened in is added to another tab of the document, or to
 *     another document the page moved to, which were never opened in it.
 *  3. It replaces a configuration the shown address names itself, as it still does in the first
 *     seconds after the load.
 *  4. A page opened with no configuration, an empty one, or several, adds one.
 *  5. A configuration with `=`, `;`, `+`, `&`, a space or a letter outside ASCII is changed on
 *     the way, so the server reads another configuration than Onshape opened.
 *  6. The ids of the two addresses differ in case, and the configuration is dropped.
 *  7. The rest of the shown address (another query parameter) is lost.
 *  8. An address that is no tab's (Onshape's document list, a broken address) throws, or gets a
 *     configuration.
 */
import { onshapeSourceKey, onshapeUrlConfiguration } from "@cadsense/contracts/onshapeUrls";
import { describe, expect, it } from "vite-plus/test";

import { tabAddress } from "./tab-address.ts";

const D = "a1".repeat(12);
const W = "b2".repeat(12);
const E = "c3".repeat(12);
const tab = `https://cad.onshape.com/documents/${D}/w/${W}/e/${E}`;
const long = `${tab}?configuration=Length%3DLong`;

/** The configuration the server would read from `url`. */
const configuration = (url: string) => onshapeUrlConfiguration(new URL(url));

describe("tabAddress", () => {
  it("1: names the configuration the tab was opened in, once Onshape has taken it out", () => {
    const reported = tabAddress(tab, long);
    expect(configuration(reported)).toBe("Length=Long");
    expect(onshapeSourceKey(reported)).toBe(onshapeSourceKey(long));
    expect(onshapeSourceKey(reported)).not.toBe(onshapeSourceKey(tab));
  });

  it("2: leaves another tab, workspace or document as it is", () => {
    for (const other of [
      tab.replace(E, "d4".repeat(12)),
      tab.replace(W, "e5".repeat(12)),
      tab.replace(D, "f6".repeat(12)),
      tab.replace("/w/", "/v/"),
    ])
      expect(tabAddress(other, long), other).toBe(other);
  });

  it("3: keeps a configuration the shown address names itself", () => {
    const short = `${tab}?configuration=Length%3DShort`;
    expect(tabAddress(short, long)).toBe(short);
    expect(tabAddress(long, long)).toBe(long);
  });

  it("4: adds nothing for a page opened with no one configuration", () => {
    for (const loaded of [
      tab,
      `${tab}?configuration=`,
      `${tab}?renderMode=0`,
      `${tab}?configuration=a&configuration=b`,
    ])
      expect(tabAddress(tab, loaded), loaded).toBe(tab);
  });

  it("5: carries a configuration over exactly", () => {
    for (const value of [
      "EffectiveLength=0.7620000000000001+meter",
      "Length=0.5+meter;Hex=List_a",
      "a=1&b=2",
      " spaced out ",
      "Größe=Lang",
      "a=1?configuration=b#c",
    ]) {
      const reported = tabAddress(tab, `${tab}?configuration=${encodeURIComponent(value)}`);
      expect(configuration(reported), value).toBe(value);
    }
  });

  it("6: matches the tab whatever the case of its ids", () => {
    const upper = tab.replace(D, D.toUpperCase()).replace(E, E.toUpperCase());
    expect(configuration(tabAddress(upper, long))).toBe("Length=Long");
    expect(configuration(tabAddress(tab, long.replace(W, W.toUpperCase())))).toBe("Length=Long");
  });

  it("7: keeps the rest of the shown address", () => {
    const reported = new URL(tabAddress(`${tab}?renderMode=0`, long));
    expect(reported.searchParams.get("renderMode")).toBe("0");
    expect(reported.searchParams.get("configuration")).toBe("Length=Long");
    expect(reported.pathname).toBe(new URL(tab).pathname);
  });

  it("8: leaves an address that is no tab's as it is, without throwing", () => {
    for (const shown of ["https://cad.onshape.com/documents", "not an address", ""])
      expect(tabAddress(shown, long), shown).toBe(shown);
    expect(tabAddress(tab, "not an address")).toBe(tab);
    expect(tabAddress(tab, "")).toBe(tab);
  });
});
