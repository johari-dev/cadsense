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
 * 15. The first address's tab, which the user opened the sidebar on, is not asked for, so it
 *     never imports. A tab the page merely followed to is asked for, so every tab the user clicks
 *     through gets a project and a download.
 * 16. A tab sent after the Cadsense button was pressed on it (`opened`) is not asked for.
 * 17. A later message for an asked tab (its late name, the sign-in) takes the ask back, or an
 *     ask carries over to another tab.
 * 18. A first address with no name gets a name anyway, so the project is named after the
 *     previous tab or "Onshape document" instead of waiting for the tab's own name.
 * 19. The page's sign-in is lost, read before the page has asked Onshape, or cleared by a
 *     message that carries none.
 * 22. An ask carries over to another configuration of the same tab. The server keeps each
 *     configuration as a project of its own, so every configuration the page shows would get a
 *     project and a download.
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
      asked: true,
    });
    const reloaded = fakeWindow({ kept: stored.get("cadsense:embed-onshape-tab") });
    expect(createOnshapeTabStore(reloaded.win, true).read()).toEqual({
      url: tabUrl("c"),
      title: "Part Studio 1",
      asked: true,
    });
  });

  it("18: a first address with no name waits for the tab's name", () => {
    const { win, post } = fakeWindow({
      search: `?embed=sidebar&onshape=${encodeURIComponent(tabUrl("c"))}&title=`,
    });
    const store = createOnshapeTabStore(win, true);
    expect(store.read()).toEqual({ url: tabUrl("c"), title: null, asked: true });
    post({ cadsenseTab: { url: tabUrl("c"), title: "Part Studio 2" } });
    expect(store.read()).toEqual({ url: tabUrl("c"), title: "Part Studio 2", asked: true });
  });

  it("3, 4: a reload reads the kept tab, and bad storage starts with none", () => {
    const kept = JSON.stringify({ url: tabUrl("d"), title: null });
    expect(createOnshapeTabStore(fakeWindow({ kept }).win, true).read()).toEqual({
      url: tabUrl("d"),
      title: null,
      asked: false,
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
      asked: true,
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
    expect(store.read()).toEqual({ url: tabUrl("c"), title: "A", asked: true });
    post(move);
    expect(store.read()).toEqual({ url: tabUrl("d"), title: "B", asked: false });
  });

  it("7, 8: an unnamed move reads as unnamed, reaches subscribers, and is kept", () => {
    const { win, post, stored } = fakeWindow({ search: firstSearch(tabUrl("c"), "A") });
    const store = createOnshapeTabStore(win, true);
    const heard: Array<string | null | undefined> = [];
    const stop = store.subscribe(() => heard.push(store.read()?.title));
    post({ cadsenseTab: { url: tabUrl("d"), title: "" } });
    expect(store.read()).toEqual({ url: tabUrl("d"), title: null, asked: false });
    expect(JSON.parse(stored.get("cadsense:embed-onshape-tab") ?? "null")).toEqual({
      url: tabUrl("d"),
      title: null,
      asked: false,
    });
    stop();
    post({ cadsenseTab: { url: tabUrl("d"), title: "B" } });
    expect(heard).toEqual([null]);
    expect(store.read()?.title).toBe("B");
  });

  it("15, 16, 17: asks for the opened tab and a tab the button was pressed on, and keeps it", () => {
    const { win, post } = fakeWindow({ search: firstSearch(tabUrl("c"), "A") });
    const store = createOnshapeTabStore(win, true);
    post({ cadsenseTab: { url: tabUrl("c"), title: "A2" } });
    expect(store.read()?.asked).toBe(true);
    post({ cadsenseTab: { url: tabUrl("d"), title: "" } });
    expect(store.read()?.asked).toBe(false);
    post({ cadsenseTab: { url: tabUrl("d"), title: "B" } });
    expect(store.read()?.asked).toBe(false);
    post({ cadsenseTab: { url: tabUrl("e"), title: "C", opened: true } });
    expect(store.read()).toEqual({ url: tabUrl("e"), title: "C", asked: true });
    post({ cadsenseTab: { url: tabUrl("e"), title: "C" } });
    expect(store.read()?.asked).toBe(true);
    post({ cadsenseTab: { url: tabUrl("d"), title: "B" } });
    expect(store.read()?.asked).toBe(false);
  });

  it("22: an ask does not carry over to another configuration of the tab", () => {
    const { win, post } = fakeWindow({ search: firstSearch(tabUrl("c"), "A") });
    const store = createOnshapeTabStore(win, true);
    expect(store.read()?.asked).toBe(true);
    const long = `${tabUrl("c")}?configuration=Length%3DLong`;
    post({ cadsenseTab: { url: long, title: "A" } });
    expect(store.read()).toEqual({ url: long, title: "A", asked: false });
    // The Cadsense button pressed on that configuration asks for it, and a later message keeps it.
    post({ cadsenseTab: { url: long, title: "A", opened: true } });
    post({ cadsenseTab: { url: `${long}&renderMode=0`, title: "A" } });
    expect(store.read()?.asked).toBe(true);
  });

  it("19: keeps the page's sign-in until a message brings another", () => {
    const { win, post } = fakeWindow({ search: firstSearch(tabUrl("c"), "A") });
    const store = createOnshapeTabStore(win, true);
    expect(store.readSession()).toBeNull();
    const heard: number[] = [];
    store.subscribe(() => heard.push(1));
    post({
      cadsenseTab: { url: tabUrl("c"), title: "A", session: { signedIn: false, name: null } },
    });
    expect(store.readSession()).toEqual({ signedIn: false, name: null });
    post({ cadsenseTab: { url: tabUrl("d"), title: "B" } });
    expect(store.readSession()).toEqual({ signedIn: false, name: null });
    post({
      cadsenseTab: { url: tabUrl("d"), title: "B", session: { signedIn: true, name: "Ada L" } },
    });
    expect(store.readSession()).toEqual({ signedIn: true, name: "Ada L" });
    expect(heard).toHaveLength(3);
    expect(createOnshapeTabStore(win, false).readSession()).toBeNull();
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
 * 20. A Review pressed on the bound tab is taken back by the next message for it (its late name),
 *     so the project is never created once the name comes.
 * 21. Another configuration of the bound tab counts as the same tab, so the sidebar stays on the
 *     first configuration's project while the page shows the second. Or it counts as a move
 *     while the agent works, and takes the chat away.
 */
describe("nextBoundTab", () => {
  const bound = { url: tabUrl("c"), title: "A", asked: false };
  const other = { url: tabUrl("d"), title: "B", asked: false };

  it("20: keeps a Review pressed on the bound tab through its next message", () => {
    const reviewed = { ...bound, title: null, asked: true };
    expect(nextBoundTab(reviewed, bound, false)).toEqual({
      tab: { ...bound, asked: true },
      moved: false,
    });
    expect(nextBoundTab({ ...other, asked: true }, bound, false).tab?.asked).toBe(false);
  });

  it("10, 13: takes a new name for the bound tab at once, also while the agent works", () => {
    const renamed = {
      url: `${tabUrl("c").replace("/e/c", "/e/C")}?x=1`,
      title: "A2",
      asked: false,
    };
    for (const running of [false, true])
      expect(nextBoundTab(bound, renamed, running)).toEqual({ tab: renamed, moved: false });
  });

  it("21: another configuration of the bound tab is a move, and waits while the agent works", () => {
    const long = { ...bound, url: `${bound.url}?configuration=Length%3DLong` };
    expect(nextBoundTab({ ...bound, asked: true }, long, false)).toEqual({
      tab: long,
      moved: true,
    });
    expect(nextBoundTab(bound, long, true)).toEqual({ tab: bound, moved: false });
    // The same configuration at another spelling of its address is the same tab.
    const again = { ...long, url: `${long.url.replace("/e/c", "/e/C")}&x=1`, title: "A2" };
    expect(nextBoundTab({ ...long, asked: true }, again, true)).toEqual({
      tab: { ...again, asked: true },
      moved: false,
    });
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
