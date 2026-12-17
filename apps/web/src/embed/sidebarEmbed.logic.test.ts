/**
 * The ways the sidebar embed's decisions have failed or could fail, written before the code:
 *
 * Open in a full tab (`fullTabTarget`)
 * - From a draft it sent the draft's address. A full tab has other storage and no such draft, so
 *   it landed on the most recent model's chat.
 * - From a draft of a project with no thread it must offer nothing, not another project's thread.
 * - From an open thread it must stay on that thread, not jump to the project's latest.
 * - From the index, where a document is still being set up, it must still open the app: that is
 *   how a signed-out user reaches the full app from the sidebar.
 *
 * The binding's error (`bindingError`)
 * - A refused second "add this document" (the same tab bound twice while the first was still
 *   being added) kept its error up after the project arrived, and hid the chat.
 * - A failure to open the thread must still show once the project exists.
 * - A page that is no Onshape document must say so whatever else is set.
 *
 * Opening the document's thread (`shouldOpenThread`)
 * - A bound sidebar that came back to the index route stayed blank: it opened once and never again.
 * - It must not open before the project exists, before its CAD is in, or before the app is ready.
 * - It must not open again on every render of the same attempt while the chat is on a thread:
 *   that would pull the user back from a thread they picked.
 * - It must not start a second open while one is on its way (the route is still the index then).
 * - It must not retry by itself after an open failed. The user asks with "Try again".
 * - "Try again" must open again, on the index or not.
 *
 * The comment the chat asked for (`filterForAsked`)
 * - A comment asked for before the comments loaded never switched the filter.
 * - A reviewed comment must show under Reviewed, an open one under Open.
 * - An id that is in neither list yet must wait, not pick a list.
 *
 * The tab's project (`findOnshapeTabProject`)
 * - An Onshape address in upper case never found its project: the server saves ids in lower case,
 *   and the address's own case was compared.
 * - Another tab or workspace of the same document must not count as this tab's project.
 * - A link that names no tab must find the project of the document's workspace, not one of a tab.
 *
 * The project's threads (`projectThreadsNewestFirst`) and the running flag (`isThreadRunning`)
 * - Archived threads, threads of another project, or of the same project id in another
 *   environment, must not be listed or opened.
 * - The newest must come first: the binding opens it, and a full tab from a draft opens it.
 * - A project with no id yet must list nothing, not every thread with no project.
 * - A starting session counts as running, so a move made while a turn starts still asks first.
 */
import { describe, expect, it } from "vite-plus/test";

import {
  bindingError,
  filterForAsked,
  findOnshapeTabProject,
  fullTabTarget,
  isThreadRunning,
  projectThreadsNewestFirst,
  shouldOpenThread,
} from "./sidebarEmbed.logic";

const thread = (id: string) => ({ environmentId: "env", threadId: id });

describe("fullTabTarget", () => {
  const draft = { routeThread: null, atIndex: false };

  it("opens the project's latest thread from a draft", () => {
    expect(
      fullTabTarget({ ...draft, projectThreads: [thread("latest"), thread("older")] }),
    ).toEqual(thread("latest"));
  });

  it("offers nothing from a draft of a project with no thread", () => {
    expect(fullTabTarget({ ...draft, projectThreads: [] })).toBeNull();
  });

  it("stays on the open thread", () => {
    expect(
      fullTabTarget({
        routeThread: thread("open"),
        atIndex: false,
        projectThreads: [thread("latest")],
      }),
    ).toEqual(thread("open"));
  });

  it("opens the app's index from the index, while a document is set up", () => {
    expect(fullTabTarget({ routeThread: null, atIndex: true, projectThreads: [] })).toBe("index");
  });
});

describe("bindingError", () => {
  const none = { isDocument: true, hasProject: false, createError: null, openError: null };

  it("drops the add error once the project exists", () => {
    expect(bindingError({ ...none, hasProject: true, createError: "Already added." })).toBeNull();
  });

  it("shows the add error while there is no project", () => {
    expect(bindingError({ ...none, createError: "Already added." })).toBe("Already added.");
  });

  it("shows a failed open once the project exists", () => {
    expect(bindingError({ ...none, hasProject: true, openError: "No thread." })).toBe("No thread.");
  });

  it("says a page is no Onshape document, whatever else is set", () => {
    expect(bindingError({ ...none, isDocument: false, hasProject: true })).toBe(
      "This page is not an Onshape document.",
    );
  });
});

describe("shouldOpenThread", () => {
  const first = {
    hasProject: true,
    imported: true,
    ready: true,
    opening: false,
    failed: false,
    openedAttempt: -1,
    attempt: 0,
    atIndex: true,
  };
  const opened = { ...first, openedAttempt: 0, atIndex: false };

  it("opens the first time", () => {
    expect(shouldOpenThread(first)).toBe(true);
  });

  it("opens again when the route is back on the index", () => {
    expect(shouldOpenThread({ ...opened, atIndex: true })).toBe(true);
  });

  it("waits for the project, its CAD and the app", () => {
    expect(shouldOpenThread({ ...first, hasProject: false })).toBe(false);
    expect(shouldOpenThread({ ...first, imported: false })).toBe(false);
    expect(shouldOpenThread({ ...first, ready: false })).toBe(false);
  });

  it("leaves the user on the thread they picked", () => {
    expect(shouldOpenThread(opened)).toBe(false);
  });

  it("does not start a second open while one is on its way", () => {
    expect(shouldOpenThread({ ...opened, atIndex: true, opening: true })).toBe(false);
  });

  it("does not retry a failed open by itself", () => {
    expect(shouldOpenThread({ ...opened, atIndex: true, failed: true })).toBe(false);
  });

  it("opens again when the user asks to try again", () => {
    expect(shouldOpenThread({ ...opened, attempt: 1 })).toBe(true);
  });
});

describe("filterForAsked", () => {
  const comments = [
    { id: "a", state: "open" },
    { id: "b", state: "resolved" },
    { id: "c", state: "dismissed" },
  ] as const;

  it("waits for a comment that has not loaded", () => {
    expect(filterForAsked("a", [])).toBeNull();
    expect(filterForAsked("z", comments)).toBeNull();
  });

  it("shows a reviewed comment under Reviewed and an open one under Open", () => {
    expect(filterForAsked("a", comments)).toBe("open");
    expect(filterForAsked("b", comments)).toBe("reviewed");
    expect(filterForAsked("c", comments)).toBe("reviewed");
  });
});

describe("findOnshapeTabProject", () => {
  const D = "a1".repeat(12);
  const W = "b2".repeat(12);
  const E = "c3".repeat(12);
  const project = (id: string, elementId?: string) => ({
    id,
    onshapeSource: { documentId: D, workspaceId: W, ...(elementId ? { elementId } : {}) },
  });
  const projects = [
    { id: "local", onshapeSource: undefined },
    project("workspace"),
    project("tab", E),
  ];

  it("finds the project of an upper-case address", () => {
    const upper = `https://cad.onshape.com/documents/${D.toUpperCase()}/W/${W.toUpperCase()}/e/${E.toUpperCase()}`;
    expect(findOnshapeTabProject(projects, upper)?.id).toBe("tab");
  });

  it("does not take another tab or workspace of the document", () => {
    const base = `https://cad.onshape.com/documents/${D}`;
    expect(findOnshapeTabProject(projects, `${base}/w/${W}/e/${"d4".repeat(12)}`)).toBeUndefined();
    expect(findOnshapeTabProject(projects, `${base}/w/${"e5".repeat(12)}/e/${E}`)).toBeUndefined();
  });

  it("finds the workspace's project for a link with no tab", () => {
    expect(
      findOnshapeTabProject(projects, `https://cad.onshape.com/documents/${D}/w/${W}`)?.id,
    ).toBe("workspace");
    expect(findOnshapeTabProject(projects, "https://example.com/")).toBeUndefined();
  });
});

describe("projectThreadsNewestFirst", () => {
  const shell = (
    id: string,
    updatedAt: string,
    more: { environmentId?: string; projectId?: string; archivedAt?: string } = {},
  ) => ({
    id,
    environmentId: more.environmentId ?? "env",
    projectId: more.projectId ?? "p",
    archivedAt: more.archivedAt ?? null,
    updatedAt,
  });
  const shells = [
    shell("old", "2026-01-01"),
    shell("new", "2026-03-01"),
    shell("archived", "2026-04-01", { archivedAt: "2026-04-02" }),
    shell("other project", "2026-05-01", { projectId: "q" }),
    shell("other environment", "2026-05-01", { environmentId: "env2" }),
  ];

  it("lists the project's unarchived threads, newest first", () => {
    const listed = projectThreadsNewestFirst(shells, { environmentId: "env", projectId: "p" });
    expect(listed.map(({ id }) => id)).toEqual(["new", "old"]);
  });

  it("lists nothing for a project with no id yet", () => {
    expect(
      projectThreadsNewestFirst(shells, { environmentId: "env", projectId: undefined }),
    ).toEqual([]);
    expect(projectThreadsNewestFirst(shells, { environmentId: undefined, projectId: "p" })).toEqual(
      [],
    );
  });
});

describe("isThreadRunning", () => {
  it("counts a starting or running session, and nothing else", () => {
    expect(isThreadRunning({ session: { status: "running" } })).toBe(true);
    expect(isThreadRunning({ session: { status: "starting" } })).toBe(true);
    expect(isThreadRunning({ session: { status: "ready" } })).toBe(false);
    expect(isThreadRunning({ session: null })).toBe(false);
    expect(isThreadRunning({})).toBe(false);
    expect(isThreadRunning(undefined)).toBe(false);
  });
});
