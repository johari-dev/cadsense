/**
 * Ways the shown-tab store could fail, written before the factory:
 *
 *  1. Outside the sidebar it reads a tab, or listens for messages.
 *  2. It does not start at the tab of the frame's first address, or loses that tab's name.
 *  3. A frame reloaded at an address with no tab forgets the tab it was on.
 *  4. Broken or missing storage throws, instead of starting with no tab or the address's tab.
 *  5. It takes a move from a frame other than its parent, or from another origin than the
 *     extension page's: any script in the Onshape page can post.
 *  6. It takes a move to another site's address, or one with no tab id.
 *  7. A move with an empty name reads as named, so the sidebar names the new tab after the old.
 *  8. A move does not reach subscribers, or reaches one that stopped.
 *  9. Without an extension page around it (no ancestors, or a web page) it listens anyway.
 */
import { describe, expect, it } from "vite-plus/test";

import type { EmbedWindow } from "./embedHost";
import { createOnshapeTabStore, nextBoundTab } from "./onshapeTabStore";

const HOST = "chrome-extension://hijgapdckifoollegoihmjnlghhmbjoi";
const tabUrl = (element: string) =>
  `https://cad.onshape.com/documents/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${element.repeat(24)}`;

type MessageListener = Parameters<EmbedWindow["addEventListener"]>[1];

/** A window framed by the extension page inside an Onshape page, unless told otherwise. */
function fakeWindow(
  input: {
    readonly search?: string;
    readonly kept?: string | undefined;
    readonly ancestors?: ArrayLike<string>;
    readonly storage?: "broken";
  } = {},
) {
  const parent = {};
  const stored = new Map<string, string>(
    input.kept === undefined ? [] : [["cadsense:embed-onshape-tab", input.kept]],
  );
  const listeners: MessageListener[] = [];
  const broken = () => {
    throw new Error("storage is off");
  };
  const win: EmbedWindow = {
    location: {
      search: input.search ?? "",
      ancestorOrigins: input.ancestors ?? [HOST, "https://cad.onshape.com"],
    },
    parent,
    sessionStorage: {
      getItem: input.storage ? broken : (key) => stored.get(key) ?? null,
      setItem: input.storage ? broken : (key, value) => void stored.set(key, value),
    },
    addEventListener: (_type, listener) => void listeners.push(listener),
  };
  const post = (data: unknown, from: { source?: unknown; origin?: string } = {}) => {
    for (const listener of listeners)
      listener({ source: from.source ?? parent, origin: from.origin ?? HOST, data });
  };
  return { win, stored, listeners, post };
}

const firstSearch = (url: string, title: string) =>
  `?embed=sidebar&onshape=${encodeURIComponent(url)}&title=${encodeURIComponent(title)}`;

describe("createOnshapeTabStore", () => {
  it("1: outside the sidebar reads nothing and does not listen", () => {
    const { win, listeners } = fakeWindow({ search: firstSearch(tabUrl("c"), "Part") });
    expect(createOnshapeTabStore(win, false).read()).toBeNull();
    expect(createOnshapeTabStore(null, true).read()).toBeNull();
    expect(listeners).toHaveLength(0);
  });

  it("2: starts at the first address's tab and keeps it for a reload", () => {
    const { win, stored } = fakeWindow({ search: firstSearch(tabUrl("c"), "Part Studio 1") });
    expect(createOnshapeTabStore(win, true).read()).toEqual({
      url: tabUrl("c"),
      title: "Part Studio 1",
    });
    const reloaded = fakeWindow({ kept: stored.get("cadsense:embed-onshape-tab") });
    expect(createOnshapeTabStore(reloaded.win, true).read()).toEqual({
      url: tabUrl("c"),
      title: "Part Studio 1",
    });
  });

  it("2: a first address with no name gets the stand-in name, not none", () => {
    const { win } = fakeWindow({
      search: `?embed=sidebar&onshape=${encodeURIComponent(tabUrl("c"))}`,
    });
    expect(createOnshapeTabStore(win, true).read()?.title).toBe("Onshape document");
  });

  it("3, 4: a reload reads the kept tab, and bad storage starts with none", () => {
    const kept = JSON.stringify({ url: tabUrl("d"), title: null });
    expect(createOnshapeTabStore(fakeWindow({ kept }).win, true).read()).toEqual({
      url: tabUrl("d"),
      title: null,
    });
    expect(createOnshapeTabStore(fakeWindow({ kept: "{not json" }).win, true).read()).toBeNull();
    expect(
      createOnshapeTabStore(fakeWindow({ kept: JSON.stringify({ url: 1 }) }).win, true).read(),
    ).toBeNull();
    expect(createOnshapeTabStore(fakeWindow({ storage: "broken" }).win, true).read()).toBeNull();
    const broken = fakeWindow({ storage: "broken", search: firstSearch(tabUrl("c"), "A") });
    expect(createOnshapeTabStore(broken.win, true).read()).toEqual({
      url: tabUrl("c"),
      title: "A",
    });
  });

  it("5, 6: takes moves only from the extension page, to a cad.onshape.com tab", () => {
    const { win, post } = fakeWindow({ search: firstSearch(tabUrl("c"), "A") });
    const store = createOnshapeTabStore(win, true);
    const move = { cadsenseTab: { url: tabUrl("d"), title: "B" } };
    post(move, { source: {} });
    post(move, { origin: "https://cad.onshape.com" });
    post({
      cadsenseTab: { url: tabUrl("d").replace("cad.onshape.com", "evil.example"), title: "B" },
    });
    post({ cadsenseTab: { url: tabUrl("d").replace(/\/e\/.*/, ""), title: "B" } });
    post({ cadsensePanel: "ready" });
    expect(store.read()).toEqual({ url: tabUrl("c"), title: "A" });
    post(move);
    expect(store.read()).toEqual({ url: tabUrl("d"), title: "B" });
  });

  it("7, 8: an unnamed move reads as unnamed, reaches subscribers, and is kept", () => {
    const { win, post, stored } = fakeWindow({ search: firstSearch(tabUrl("c"), "A") });
    const store = createOnshapeTabStore(win, true);
    const heard: Array<string | null | undefined> = [];
    const stop = store.subscribe(() => heard.push(store.read()?.title));
    post({ cadsenseTab: { url: tabUrl("d"), title: "" } });
    expect(store.read()).toEqual({ url: tabUrl("d"), title: null });
    expect(JSON.parse(stored.get("cadsense:embed-onshape-tab") ?? "null")).toEqual({
      url: tabUrl("d"),
      title: null,
    });
    stop();
    post({ cadsenseTab: { url: tabUrl("d"), title: "B" } });
    expect(heard).toEqual([null]);
    expect(store.read()?.title).toBe("B");
  });

  it("9: does not listen without an extension page around it", () => {
    for (const ancestors of [[], ["https://example.com"]]) {
      const { win, listeners } = fakeWindow({ ancestors, search: firstSearch(tabUrl("c"), "A") });
      expect(createOnshapeTabStore(win, true).read()?.url).toBe(tabUrl("c"));
      expect(listeners).toHaveLength(0);
    }
  });
});

/**
 * Ways `nextBoundTab`, the sidebar's follow-or-ask policy, could fail:
 *
 * 10. A new name for the bound tab is dropped while the agent works, so the header keeps the old.
 * 11. The sidebar moves to another tab while the agent works on the open thread.
 * 12. It does not move, or does not say it moved, when the agent is idle.
 * 13. The same tab at another address (case, query) counts as a move.
 * 14. A page with no tab unbinds the sidebar.
 */
describe("nextBoundTab", () => {
  const bound = { url: tabUrl("c"), title: "A" };
  const other = { url: tabUrl("d"), title: "B" };

  it("10, 13: takes a new name for the bound tab at once, also while the agent works", () => {
    const renamed = { url: `${tabUrl("c").replace("/e/c", "/e/C")}?x=1`, title: "A2" };
    for (const running of [false, true])
      expect(nextBoundTab(bound, renamed, running)).toEqual({ tab: renamed, moved: false });
  });

  it("11: stays on its tab while the agent works", () => {
    expect(nextBoundTab(bound, other, true)).toEqual({ tab: bound, moved: false });
  });

  it("12: moves to another tab when the agent is idle, and says so", () => {
    expect(nextBoundTab(bound, other, false)).toEqual({ tab: other, moved: true });
    expect(nextBoundTab(null, other, false)).toEqual({ tab: other, moved: true });
  });

  it("14: keeps its tab when the page shows none", () => {
    expect(nextBoundTab(bound, null, false)).toEqual({ tab: bound, moved: false });
  });
});
