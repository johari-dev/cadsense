/**
 * Ways `onshape-relay.ts` could fail, written before the code.
 *
 * `relayTab` picks whose session makes a call:
 *
 *  1. A call about one document goes through a tab on another while a tab shows the first.
 *  2. With no tab on the document, the call goes through a signed-out tab, or one whose sign-in
 *     is not known yet.
 *  3. That fallback is not reported, so nothing can log it.
 *  4. After the first Onshape tab closes, no remaining tab takes over.
 *  5. A call that names no document, such as the sign-in check, is refused in a signed-out tab.
 *  6. A document id in the call's query, or in a tab address's query, counts as the document.
 *  7. A tab that has left its document (no address) still counts as showing it.
 */
import { describe, expect, it } from "vite-plus/test";

import { relayTab } from "./onshape-relay.ts";

const D = "a".repeat(24);
const W = "b".repeat(24);
const E = "c".repeat(24);
const api = "https://cad.onshape.com/api/v17";

describe("relayTab", () => {
  const tab = (name: string, document: string | null, signedIn: boolean | null) => ({
    name,
    info: {
      url: document && `https://cad.onshape.com/documents/${document}/w/${W}/e/${E}`,
      title: name,
      signedIn,
      userId: null,
    },
  });
  const other = "d".repeat(24);
  const about = (document: string) => `${api}/documents/d/${document}/w/${W}/elements`;

  it("1: picks the tab that shows the call's document", () => {
    const tabs = [tab("other", other, true), tab("same", D, false)];
    expect(relayTab(tabs, about(D))).toEqual({ tab: tabs[1], fallback: false });
    expect(relayTab(tabs, `${api}/documents/${D}`)).toEqual({ tab: tabs[1], fallback: false });
  });

  it("2, 3: with no tab on the document, only a signed-in tab makes the call, as a fallback", () => {
    const signedIn = tab("signed in", other, true);
    expect(relayTab([tab("out", other, false), signedIn], about(D))).toEqual({
      tab: signedIn,
      fallback: true,
    });
    expect(relayTab([tab("out", other, false), tab("unknown", other, null)], about(D))).toBeNull();
    expect(relayTab([], about(D))).toBeNull();
  });

  it("4: a remaining tab takes over when the first tab is gone", () => {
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

  it("5: a call that names no document goes through any tab, a signed-in one first", () => {
    const out = tab("out", other, false);
    const signedIn = tab("in", D, true);
    expect(relayTab([out], `${api}/users/sessioninfo`)).toEqual({ tab: out, fallback: false });
    expect(relayTab([out, signedIn], `${api}/users/sessioninfo`)).toEqual({
      tab: signedIn,
      fallback: false,
    });
    expect(relayTab([], `${api}/users/sessioninfo`)).toBeNull();
  });

  it("6: a document id in a query is not the call's or the tab's document", () => {
    const linked = tab("linked", D, false);
    // The call is about `other`. Its query only links to D.
    expect(relayTab([linked], `${about(other)}?linkDocumentId=${D}`)).toBeNull();
    const queried = {
      name: "queried",
      info: {
        url: `https://cad.onshape.com/documents/${other}/w/${W}/e/${E}?x=/documents/${D}/`,
        title: "",
        signedIn: false,
        userId: null,
      },
    };
    expect(relayTab([queried], about(D))).toBeNull();
  });

  it("7: a tab that left its document does not count as showing it", () => {
    expect(relayTab([tab("left", null, false)], about(D))).toBeNull();
    const left = tab("left", null, true);
    expect(relayTab([left], about(D))).toEqual({ tab: left, fallback: true });
  });
});
