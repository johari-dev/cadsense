/**
 * Ways `parseOnshapeTabUrl` and `onshapeTabKey` could fail, written before the code:
 *
 *  1. Ids keep the address's case, so an upper-case address names another document than the
 *     lower-case one a project saved (the sidebar then never finds its project).
 *  2. It reads ids out of another site's address, or out of a query or fragment.
 *  3. It accepts an address with a user name, password or port, or plain http.
 *  4. It accepts more path after the tab, or a path with the wrong id length.
 *  5. It drops the workspace type, or accepts one other than w, v or m.
 *  6. A link with no tab is refused, though the server opens one as a document's workspace.
 *  7. Two addresses of one tab, with different queries or case, get different keys, or a link
 *     with no tab gets a key.
 *  8. It throws on text that is not an address.
 */
import { describe, expect, it } from "vite-plus/test";

import { onshapeTabKey, parseOnshapeTabUrl } from "./onshapeUrls.ts";

const D = "a1".repeat(12);
const W = "b2".repeat(12);
const E = "c3".repeat(12);
const tab = `https://cad.onshape.com/documents/${D}/w/${W}/e/${E}`;

describe("parseOnshapeTabUrl", () => {
  it("reads the ids of a tab", () => {
    expect(parseOnshapeTabUrl(tab)).toEqual({
      documentId: D,
      workspaceType: "w",
      workspaceId: W,
      elementId: E,
    });
  });

  it("1: reads an upper-case address as the lower-case ids", () => {
    const upper = `https://CAD.Onshape.com/DOCUMENTS/${D.toUpperCase()}/V/${W.toUpperCase()}/E/${E.toUpperCase()}`;
    expect(parseOnshapeTabUrl(upper)).toEqual({
      documentId: D,
      workspaceType: "v",
      workspaceId: W,
      elementId: E,
    });
  });

  it("2: ignores the query and fragment, and refuses another site", () => {
    expect(parseOnshapeTabUrl(`${tab}?renderMode=0&uiState=x#frag`)).toEqual(
      parseOnshapeTabUrl(tab),
    );
    for (const url of [
      `https://evil.example/documents/${D}/w/${W}/e/${E}`,
      `https://cad.onshape.com.evil.example/documents/${D}/w/${W}/e/${E}`,
      `https://evil.example/?next=${tab}`,
      `https://cad.onshape.com/signin#/documents/${D}/w/${W}/e/${E}`,
    ])
      expect(parseOnshapeTabUrl(url), url).toBeNull();
  });

  it("2: reads an enterprise stack's tab, which the server checks against its connection", () => {
    expect(parseOnshapeTabUrl(`https://acme.onshape.com/documents/${D}/w/${W}/e/${E}`)).toEqual(
      parseOnshapeTabUrl(tab),
    );
  });

  it("3: refuses credentials, a port and plain http", () => {
    for (const url of [
      `https://user:pass@cad.onshape.com/documents/${D}/w/${W}/e/${E}`,
      `https://cad.onshape.com:8443/documents/${D}/w/${W}/e/${E}`,
      `http://cad.onshape.com/documents/${D}/w/${W}/e/${E}`,
    ])
      expect(parseOnshapeTabUrl(url), url).toBeNull();
  });

  it("4: refuses another path", () => {
    for (const url of [
      `${tab}/extra`,
      `https://cad.onshape.com/documents/${D}/w/${W}/e/${E.slice(1)}`,
      `https://cad.onshape.com/documents/${D}`,
      `https://cad.onshape.com/x/documents/${D}/w/${W}/e/${E}`,
    ])
      expect(parseOnshapeTabUrl(url), url).toBeNull();
    expect(parseOnshapeTabUrl(`${tab}/`)).toEqual(parseOnshapeTabUrl(tab));
  });

  it("5: keeps the workspace type, and refuses another", () => {
    expect(parseOnshapeTabUrl(tab.replace("/w/", "/m/"))?.workspaceType).toBe("m");
    expect(parseOnshapeTabUrl(tab.replace("/w/", "/x/"))).toBeNull();
  });

  it("6: reads a link with no tab", () => {
    expect(parseOnshapeTabUrl(`https://cad.onshape.com/documents/${D}/v/${W}`)).toEqual({
      documentId: D,
      workspaceType: "v",
      workspaceId: W,
    });
  });

  it("8: refuses text that is not an address, without throwing", () => {
    for (const url of ["", "not an address", `/documents/${D}/w/${W}/e/${E}`])
      expect(parseOnshapeTabUrl(url), url).toBeNull();
  });
});

describe("onshapeTabKey", () => {
  it("7: names a tab the same for every spelling of its address", () => {
    expect(onshapeTabKey(tab)).toBe(`${D}/${W}/${E}`);
    expect(onshapeTabKey(`${tab.replace(D, D.toUpperCase())}?renderMode=0`)).toBe(`${D}/${W}/${E}`);
  });

  it("7: has no key for a link with no tab, or another address", () => {
    expect(onshapeTabKey(`https://cad.onshape.com/documents/${D}/w/${W}`)).toBeNull();
    expect(onshapeTabKey("https://cad.onshape.com/documents")).toBeNull();
  });
});
