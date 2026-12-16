/**
 * Ways `onshape-relay.ts` could fail, written before the code.
 *
 * `allowedOnshapeCall` runs a call with the user's Onshape session, so a wrong yes is the failure
 * that counts:
 *
 *  1. It allows another site: another host, a look-alike host, another scheme or port, or
 *     `cad.onshape.com` placed in the user-info part of an address.
 *  2. It allows a path outside the versioned API: `/api/` with no version, or a path that only
 *     starts with the same letters.
 *  3. It judges the address as written, so `/api/v17/../../signout` passes as an API path.
 *  4. It misses an encoded `..` (`%2e%2e`), or one hidden behind an encoded slash or backslash.
 *  5. Broken percent-encoding throws, or passes unjudged.
 *  6. It allows a method that changes something: DELETE, PUT, PATCH, or a method in another case.
 *  7. It allows POST anywhere, not only to the two export endpoints, or to an export address with
 *     more path after it.
 *  8. It throws on text that is not an address.
 *  9. It returns the address as written, not the parsed one it judged.
 * 10. It refuses a read it should allow, such as one whose query holds dots or a document id.
 *
 * `relayTab` picks whose session makes a call:
 *
 * 11. A call about one document goes through a tab on another while a tab shows the first.
 * 12. With no tab on the document, the call goes through a signed-out tab, or one whose sign-in
 *     is not known yet.
 * 13. That fallback is not reported, so nothing can log it.
 * 14. After the first Onshape tab closes, no remaining tab takes over.
 * 15. A call that names no document, such as the sign-in check, is refused in a signed-out tab.
 * 16. A document id in the call's query, or in a tab address's query, counts as the document.
 * 17. A tab that has left its document (no address) still counts as showing it.
 */
import { describe, expect, it } from "vite-plus/test";

import { allowedOnshapeCall, relayTab } from "./onshape-relay.ts";

const D = "a".repeat(24);
const W = "b".repeat(24);
const E = "c".repeat(24);
const api = "https://cad.onshape.com/api/v17";

describe("allowedOnshapeCall", () => {
  it("allows a read of the versioned API and returns the parsed address", () => {
    expect(allowedOnshapeCall("GET", `${api}/documents/d/${D}/w/${W}/elements`)).toEqual({
      method: "GET",
      url: `${api}/documents/d/${D}/w/${W}/elements`,
    });
    // 10: dots and ids in the query are not path segments.
    expect(
      allowedOnshapeCall("GET", `${api}/documents?q=..&linkDocumentId=${D}&v=1.2`),
    ).not.toBeNull();
    expect(allowedOnshapeCall("GET", `${api}/users/sessioninfo`)).not.toBeNull();
  });

  it.each([
    "https://evil.example/api/v17/users/sessioninfo",
    "https://cad.onshape.com.evil.example/api/v17/users/sessioninfo",
    "https://cad.onshape.com@evil.example/api/v17/users/sessioninfo",
    "https://user:pass@cad.onshape.com/api/v17/users/sessioninfo",
    "http://cad.onshape.com/api/v17/users/sessioninfo",
    "https://cad.onshape.com:8443/api/v17/users/sessioninfo",
    "https://team.onshape.com/api/v17/users/sessioninfo",
  ])("1: refuses another site: %s", (url) => {
    expect(allowedOnshapeCall("GET", url)).toBeNull();
  });

  it.each([
    "https://cad.onshape.com/api/users/sessioninfo",
    "https://cad.onshape.com/api/v/users",
    "https://cad.onshape.com/api/vx/users",
    "https://cad.onshape.com/apix/v17/users",
    "https://cad.onshape.com/api/v17",
    "https://cad.onshape.com/signout",
    "https://cad.onshape.com/",
  ])("2: refuses a path outside the versioned API: %s", (url) => {
    expect(allowedOnshapeCall("GET", url)).toBeNull();
  });

  it.each([
    "https://cad.onshape.com/api/../signout",
    "https://cad.onshape.com/api/v17/../../signout",
    "https://cad.onshape.com/api/%2e%2e/signout",
    "https://cad.onshape.com/api/v17/%2E%2E/%2e%2e/signout",
    "https://cad.onshape.com/api/v17/..%2f..%2f..%2fsignout",
    "https://cad.onshape.com/api/v17/..%5c..%5csignout",
    "https://cad.onshape.com/api/v17/x%2f..%2f..%2f..%2fsignout",
    "https://cad.onshape.com/api/v17/.%2fusers",
    "https://cad.onshape.com\\@evil.example/api/v17/users",
  ])("3, 4: refuses traversal, plain or encoded: %s", (url) => {
    expect(allowedOnshapeCall("GET", url)).toBeNull();
  });

  it("3: a traversal that stays inside the API is judged, and returned, as the parsed path", () => {
    expect(allowedOnshapeCall("GET", `${api}/documents/../users/sessioninfo`)).toEqual({
      method: "GET",
      url: `${api}/users/sessioninfo`,
    });
  });

  it("5, 8: refuses broken encoding and text that is not an address, without throwing", () => {
    expect(allowedOnshapeCall("GET", `${api}/users/%zz`)).toBeNull();
    expect(allowedOnshapeCall("GET", `${api}/users/%`)).toBeNull();
    expect(allowedOnshapeCall("GET", "")).toBeNull();
    expect(allowedOnshapeCall("GET", "/api/v17/users/sessioninfo")).toBeNull();
    expect(allowedOnshapeCall("GET", "not an address")).toBeNull();
  });

  it.each(["DELETE", "PUT", "PATCH", "HEAD", "OPTIONS", "get", "post", ""])(
    "6: refuses the method %s",
    (method) => {
      expect(allowedOnshapeCall(method, `${api}/documents/${D}`)).toBeNull();
      expect(
        allowedOnshapeCall(method, `${api}/assemblies/d/${D}/w/${W}/e/${E}/translations`),
      ).toBeNull();
    },
  );

  it("7: allows POST only to the two export endpoints", () => {
    for (const kind of ["assemblies", "partstudios"])
      for (const version of ["w", "v"])
        for (const end of ["export/gltf", "translations"])
          expect(
            allowedOnshapeCall("POST", `${api}/${kind}/d/${D}/${version}/${W}/e/${E}/${end}`),
          ).toEqual({ method: "POST", url: `${api}/${kind}/d/${D}/${version}/${W}/e/${E}/${end}` });
    for (const refused of [
      `${api}/partstudios/d/${D}/w/${W}/e/${E}/features`,
      `${api}/assemblies/d/${D}/w/${W}/e/${E}/export/gltf/../../x`,
      `${api}/assemblies/d/${D}/w/${W}/e/${E}/translations/extra`,
      `${api}/assemblies/d/${D}/m/${W}/e/${E}/translations`,
      `${api}/documents/d/${D}/w/${W}/e/${E}/translations`,
      `${api}/documents`,
      `${api}/assemblies/d/short/w/${W}/e/${E}/translations`,
    ])
      expect(allowedOnshapeCall("POST", refused)).toBeNull();
  });
});

describe("relayTab", () => {
  const tab = (name: string, document: string | null, signedIn: boolean | null) => ({
    name,
    info: {
      url: document && `https://cad.onshape.com/documents/${document}/w/${W}/e/${E}`,
      title: name,
      signedIn,
    },
  });
  const other = "d".repeat(24);
  const about = (document: string) => `${api}/documents/d/${document}/w/${W}/elements`;

  it("11: picks the tab that shows the call's document", () => {
    const tabs = [tab("other", other, true), tab("same", D, false)];
    expect(relayTab(tabs, about(D))).toEqual({ tab: tabs[1], fallback: false });
    expect(relayTab(tabs, `${api}/documents/${D}`)).toEqual({ tab: tabs[1], fallback: false });
  });

  it("12, 13: with no tab on the document, only a signed-in tab makes the call, as a fallback", () => {
    const signedIn = tab("signed in", other, true);
    expect(relayTab([tab("out", other, false), signedIn], about(D))).toEqual({
      tab: signedIn,
      fallback: true,
    });
    expect(relayTab([tab("out", other, false), tab("unknown", other, null)], about(D))).toBeNull();
    expect(relayTab([], about(D))).toBeNull();
  });

  it("14: a remaining tab takes over when the first tab is gone", () => {
    const first = tab("first", D, true);
    const second = tab("second", other, true);
    const tabs = new Map([
      [1, first],
      [2, second],
    ]);
    expect(relayTab(tabs.values(), about(D))?.tab).toBe(first);
    tabs.delete(1);
    expect(relayTab(tabs.values(), about(D))).toEqual({ tab: second, fallback: true });
    expect(relayTab(tabs.values(), about(other))).toEqual({ tab: second, fallback: false });
  });

  it("15: a call that names no document goes through any tab, a signed-in one first", () => {
    const out = tab("out", other, false);
    const signedIn = tab("in", D, true);
    expect(relayTab([out], `${api}/users/sessioninfo`)).toEqual({ tab: out, fallback: false });
    expect(relayTab([out, signedIn], `${api}/users/sessioninfo`)).toEqual({
      tab: signedIn,
      fallback: false,
    });
    expect(relayTab([], `${api}/users/sessioninfo`)).toBeNull();
  });

  it("16: a document id in a query is not the call's or the tab's document", () => {
    const linked = tab("linked", D, false);
    // The call is about `other`. Its query only links to D.
    expect(relayTab([linked], `${about(other)}?linkDocumentId=${D}`)).toBeNull();
    const queried = {
      name: "queried",
      info: {
        url: `https://cad.onshape.com/documents/${other}/w/${W}/e/${E}?x=/documents/${D}/`,
        title: "",
        signedIn: false,
      },
    };
    expect(relayTab([queried], about(D))).toBeNull();
  });

  it("17: a tab that left its document does not count as showing it", () => {
    expect(relayTab([tab("left", null, false)], about(D))).toBeNull();
    const left = tab("left", null, true);
    expect(relayTab([left], about(D))).toEqual({ tab: left, fallback: true });
  });
});
