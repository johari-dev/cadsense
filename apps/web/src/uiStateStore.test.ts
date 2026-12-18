import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  PERSISTED_STATE_KEY,
  legacyProjectCwdPreferenceKey,
  markThreadUnread,
  markThreadVisited,
  parsePersistedState,
  persistState,
  reorderProjects,
  resolveProjectExpanded,
  setProjectExpanded,
  setThreadChangedFilesExpanded,
  type UiState,
} from "./uiStateStore";

const emptyState: UiState = {
  projectExpandedById: {},
  projectOrder: [],
  threadLastVisitedAtById: {},
  threadChangedFilesExpandedById: {},
  defaultAdvertisedEndpointKey: null,
};

afterEach(() => vi.unstubAllGlobals());

describe("parsePersistedState", () => {
  it("drops entries of the wrong type instead of trusting stored JSON", () => {
    const state = parsePersistedState(
      JSON.parse(
        JSON.stringify({
          projectExpandedById: { a: true, b: "yes", "": false },
          projectOrder: ["a", "a", 3, "", "b"],
          threadLastVisitedAtById: { t1: "2026-01-01T00:00:00.000Z", t2: "not a date", t3: 5 },
          defaultAdvertisedEndpointKey: "",
          threadChangedFilesExpansionVersion: 1,
          threadChangedFilesExpandedById: { t1: { turn: true, bad: "x" }, t2: {}, t3: null },
        }),
      ),
    );
    expect(state).toEqual({
      projectExpandedById: { a: true },
      projectOrder: ["a", "b"],
      threadLastVisitedAtById: { t1: "2026-01-01T00:00:00.000Z" },
      threadChangedFilesExpandedById: { t1: { turn: true } },
      defaultAdvertisedEndpointKey: null,
    });
  });

  it("discards changed-files expansion saved under another version", () => {
    expect(
      parsePersistedState({ threadChangedFilesExpandedById: { t1: { turn: true } } })
        .threadChangedFilesExpandedById,
    ).toEqual({});
  });

  it("migrates legacy cwd lists, collapsing every project the old expanded list left out", () => {
    const state = parsePersistedState({
      expandedProjectCwds: ["/repo/a"],
      projectOrderCwds: ["/repo/b", "/repo/a"],
    });
    const a = legacyProjectCwdPreferenceKey("/repo/a");
    const b = legacyProjectCwdPreferenceKey("/repo/b");
    expect(state.projectOrder).toEqual([b, a]);
    expect(resolveProjectExpanded(state.projectExpandedById, [a])).toBe(true);
    expect(resolveProjectExpanded(state.projectExpandedById, [b])).toBe(false);
  });

  it("keeps projects expanded by default when the legacy state listed collapsed ones", () => {
    const state = parsePersistedState({ collapsedProjectCwds: ["/repo/a"] });
    const a = legacyProjectCwdPreferenceKey("/repo/a");
    expect(resolveProjectExpanded(state.projectExpandedById, [a])).toBe(false);
    expect(resolveProjectExpanded(state.projectExpandedById, ["other"])).toBe(true);
  });
});

describe("persistState", () => {
  it("writes state that parses back, without the migration-only default key", () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        setItem: (key: string, value: string) => stored.set(key, value),
        removeItem: (key: string) => stored.delete(key),
      },
    });
    const migrated = parsePersistedState({ expandedProjectCwds: ["/repo/a"] });
    const state: UiState = {
      ...migrated,
      projectOrder: ["p1"],
      threadLastVisitedAtById: { t1: "2026-01-01T00:00:00.000Z" },
      threadChangedFilesExpandedById: { t1: { turn: false } },
      defaultAdvertisedEndpointKey: "endpoint",
    };
    persistState(state);
    const reloaded = parsePersistedState(JSON.parse(stored.get(PERSISTED_STATE_KEY) ?? "null"));
    const a = legacyProjectCwdPreferenceKey("/repo/a");
    expect(reloaded).toEqual({ ...state, projectExpandedById: { [a]: true } });
  });

  it("swallows a storage failure", () => {
    vi.stubGlobal("window", {
      localStorage: {
        setItem: () => {
          throw new Error("quota exceeded");
        },
      },
    });
    expect(() => persistState(emptyState)).not.toThrow();
  });
});

describe("thread visit state", () => {
  it("never moves a visit backwards and ignores an unparseable time", () => {
    const visited = markThreadVisited(emptyState, "t1", "2026-01-02T00:00:00.000Z");
    expect(markThreadVisited(visited, "t1", "2026-01-01T00:00:00.000Z")).toBe(visited);
    expect(markThreadVisited(visited, "t1", "garbage")).toBe(visited);
    expect(
      markThreadVisited(visited, "t1", "2026-01-03T00:00:00.000Z").threadLastVisitedAtById.t1,
    ).toBe("2026-01-03T00:00:00.000Z");
  });

  it("marks a thread unread by placing the visit just before its last completed turn", () => {
    const visited = markThreadVisited(emptyState, "t1", "2026-01-05T00:00:00.000Z");
    const unread = markThreadUnread(visited, "t1", "2026-01-02T00:00:00.000Z");
    expect(unread.threadLastVisitedAtById.t1).toBe("2026-01-01T23:59:59.999Z");
    expect(markThreadUnread(unread, "t1", "2026-01-02T00:00:00.000Z")).toBe(unread);
    expect(markThreadUnread(visited, "t1", null)).toBe(visited);
    expect(markThreadUnread(visited, "t1", "garbage")).toBe(visited);
  });

  it("keeps changed-files expansion per thread and turn", () => {
    const first = setThreadChangedFilesExpanded(emptyState, "t1", "turn-1", true);
    const second = setThreadChangedFilesExpanded(first, "t1", "turn-2", false);
    expect(second.threadChangedFilesExpandedById).toEqual({
      t1: { "turn-1": true, "turn-2": false },
    });
    expect(setThreadChangedFilesExpanded(second, "t1", "turn-2", false)).toBe(second);
  });
});

describe("project sidebar state", () => {
  it("resolves expansion from the first preference key that has a value", () => {
    expect(resolveProjectExpanded({ b: false }, ["a", "b"])).toBe(false);
    expect(resolveProjectExpanded({ a: true, b: false }, ["a", "b"])).toBe(true);
    expect(resolveProjectExpanded({}, ["a"])).toBe(true);
  });

  it("returns the same state when no project changes expansion", () => {
    const state = setProjectExpanded(emptyState, ["a", "b"], false);
    expect(state.projectExpandedById).toEqual({ a: false, b: false });
    expect(setProjectExpanded(state, "a", false)).toBe(state);
  });

  it("moves a project to its drop target's place in either direction", () => {
    const order = ["a", "b", "c", "d"];
    expect(reorderProjects(emptyState, order, ["a"], ["c"]).projectOrder).toEqual([
      "b",
      "c",
      "a",
      "d",
    ]);
    expect(reorderProjects(emptyState, order, ["d"], ["b"]).projectOrder).toEqual([
      "a",
      "d",
      "b",
      "c",
    ]);
  });

  it("moves a group of projects together, keeping their order", () => {
    expect(
      reorderProjects(emptyState, ["a", "b", "c", "d"], ["a", "b"], ["d"]).projectOrder,
    ).toEqual(["c", "d", "a", "b"]);
  });

  it("ignores a drop onto itself, an unknown target, and unknown dragged projects", () => {
    const order = ["a", "b", "c"];
    expect(reorderProjects(emptyState, order, ["a"], ["a"])).toBe(emptyState);
    expect(reorderProjects(emptyState, order, ["a"], ["missing"])).toBe(emptyState);
    expect(reorderProjects(emptyState, order, ["missing"], ["b"])).toBe(emptyState);
    expect(reorderProjects(emptyState, order, [], ["b"])).toBe(emptyState);
  });
});
