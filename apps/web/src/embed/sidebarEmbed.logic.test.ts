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
 *
 * Adding the tab's document (`shouldCreateProject`)
 * - Clicking through eight part studios with the sidebar open made eight projects and eight
 *   downloads: a tab the sidebar only followed to must wait for Review.
 * - A tab with no name yet must wait for it, or the project takes the previous tab's name or the
 *   stand-in, and keeps it.
 * - It must not add a document that has a project, add it before the app is ready, add a page
 *   that is no document, or add it twice for one attempt.
 * - "Try again" must add it again.
 *
 * The import's failure in the sidebar (`importFailureNote`)
 * - Signed out, the first open was a dead end: the server's sign-in reason, with no way to sign in.
 * - "Existing downloaded CAD is unchanged." showed on a first import, where there is none.
 * - With CAD in, that sentence must stay. Any other reason must stay as the server wrote it.
 *
 * Another model's thread in an Onshape tab (`nextFoundThread`, `showsOtherProjectThread`)
 * - Picking another model's thread in Threads changed the route, but the tab's import card kept
 *   covering the chat, so the thread's messages never showed.
 * - After the sidebar follows to another tab, the route still shows the previous tab's thread. That
 *   thread must stay covered (by Review or the import card), not show under the new tab.
 * - Picking that same previous thread on purpose, after another one, must show it.
 * - A route with no thread (the index, settings) must not count as a pick.
 * - The tab's own model must stay covered until its card is done: a thread or draft of it is no
 *   other model's. The same project id in another environment is another model.
 * - A thread whose project is not known yet must not uncover the chat.
 */
import { describe, expect, it } from "vite-plus/test";

import {
  bindingError,
  findOnshapeTabProject,
  fullTabTarget,
  importFailureNote,
  isThreadRunning,
  nextFoundThread,
  projectThreadsNewestFirst,
  shouldCreateProject,
  shouldOpenThread,
  showsOtherProjectThread,
} from "./sidebarEmbed.logic";

describe("shouldCreateProject", () => {
  const ready = {
    isDocument: true,
    ready: true,
    hasProject: false,
    asked: true,
    named: true,
    createdAttempt: -1,
    attempt: 0,
  };

  it("adds an asked-for, named document once the app is ready", () => {
    expect(shouldCreateProject(ready)).toBe(true);
  });

  it("waits for Review on a tab the sidebar only followed to", () => {
    expect(shouldCreateProject({ ...ready, asked: false })).toBe(false);
  });

  it("waits for the tab's own name", () => {
    expect(shouldCreateProject({ ...ready, named: false })).toBe(false);
  });

  it("never adds twice, or what it must not add", () => {
    expect(shouldCreateProject({ ...ready, createdAttempt: 0 })).toBe(false);
    expect(shouldCreateProject({ ...ready, hasProject: true })).toBe(false);
    expect(shouldCreateProject({ ...ready, ready: false })).toBe(false);
    expect(shouldCreateProject({ ...ready, isDocument: false })).toBe(false);
  });

  it("adds again on Try again", () => {
    expect(shouldCreateProject({ ...ready, createdAttempt: 0, attempt: 1 })).toBe(true);
  });
});

describe("importFailureNote", () => {
  const signedOut =
    "Sign in to Onshape in this browser tab, with an account that can open this document. Existing downloaded CAD is unchanged.";

  it("asks a signed-out tab to sign in, and to try again", () => {
    expect(importFailureNote(signedOut, false)).toEqual({
      signIn: true,
      text: "Sign in to Onshape in this browser, then try again.",
    });
  });

  it("drops the existing-CAD sentence when there is no CAD", () => {
    expect(
      importFailureNote("Could not reach Onshape. Existing downloaded CAD is unchanged.", false),
    ).toEqual({ signIn: false, text: "Could not reach Onshape." });
    expect(
      importFailureNote("A long reason that was cut… Existing imported CAD is unchanged.", false),
    ).toEqual({ signIn: false, text: "A long reason that was cut…" });
  });

  it("keeps the existing-CAD sentence with CAD in, and any other reason as written", () => {
    const reason = "Could not reach Onshape. Existing downloaded CAD is unchanged.";
    expect(importFailureNote(reason, true)).toEqual({ signIn: false, text: reason });
    expect(importFailureNote("The import failed.", false)).toEqual({
      signIn: false,
      text: "The import failed.",
    });
  });
});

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

describe("nextFoundThread", () => {
  it("keeps the thread the route showed when the binding started", () => {
    expect(nextFoundThread("previous", "previous")).toBe("previous");
  });

  it("keeps it over a route with no thread", () => {
    expect(nextFoundThread("previous", null)).toBe("previous");
  });

  it("drops it once another thread opens, and does not take it back", () => {
    const after = nextFoundThread("previous", "picked");
    expect(after).toBeNull();
    expect(nextFoundThread(after, "previous")).toBeNull();
  });
});

describe("showsOtherProjectThread", () => {
  const tabProject = { environmentId: "env", projectId: "tab" };
  const picked = {
    routeThread: { key: "t", environmentId: "env", projectId: "local" },
    tabProject,
    foundThread: null,
  };

  it("shows a thread of another model the user opened", () => {
    expect(showsOtherProjectThread(picked)).toBe(true);
  });

  it("shows it on a tab that has no model yet", () => {
    expect(showsOtherProjectThread({ ...picked, tabProject: undefined })).toBe(true);
  });

  it("counts the same project id in another environment as another model", () => {
    expect(
      showsOtherProjectThread({
        ...picked,
        routeThread: { key: "t", environmentId: "env2", projectId: "tab" },
      }),
    ).toBe(true);
  });

  it("keeps the previous tab's thread covered", () => {
    expect(showsOtherProjectThread({ ...picked, foundThread: "t" })).toBe(false);
  });

  it("keeps the tab's own model covered", () => {
    expect(
      showsOtherProjectThread({
        ...picked,
        routeThread: { key: "t", environmentId: "env", projectId: "tab" },
      }),
    ).toBe(false);
  });

  it("uncovers nothing without a thread whose project is known", () => {
    expect(showsOtherProjectThread({ ...picked, routeThread: null })).toBe(false);
    expect(
      showsOtherProjectThread({
        ...picked,
        routeThread: { key: "t", environmentId: "env", projectId: undefined },
      }),
    ).toBe(false);
  });
});
