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
 * The binding's error (`bindingError`, `tabLookupFailure`)
 * - A refused second "add this document" (the same tab bound twice while the first was still
 *   being added) kept its error up after the project arrived, and hid the chat.
 * - A failure to open the thread must still show once the project exists.
 * - A page the server says is no Onshape document must say so, in the server's words, before
 *   any failure to add it, and with no Try again: asking again changes nothing.
 * - A lookup that failed for another reason (the connection dropped) must offer Try again.
 * - A lookup that fails while the tab's project is on screen must not cover the chat.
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
 * The tab's project (`tabProject`)
 * - The sidebar picked the project itself, by document, workspace and tab id. Two configurations
 *   of one tab are two projects on the server, and it showed the first for both: a reviewer
 *   asked for "Long" and got "Short". It must show the project the server names
 *   (`onshape.projects.findForTab`), also when the list holds another project with the same ids.
 * - When the server says the tab has no project, it must show none, whatever the list holds.
 * - Before the server has answered, it must show no project and must not say the tab has none:
 *   "none" is what offers Review and adds the document.
 * - A project the server names and the list does not hold (the list is behind, or the project
 *   was just removed) must read as not known yet, not as "none", and not as another project.
 * - The same project id in another environment is not the tab's project.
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
 * - It must not add before the server has said the tab has no project (a project that exists,
 *   an answer still on its way, a page that is no document), before the app is ready, or twice
 *   for one attempt.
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
 *
 * The configuration the tab was opened in, in the header (`openedInConfiguration`)
 * - A tab with no configuration, an empty one, several, or an address that is no tab's shows a
 *   line (an empty "Opened in"), or throws. The header must look as it did before.
 * - Onshape's names for one parameter land on another, or a parameter the address names but
 *   Onshape's names lack is dropped. It must show the address's text for that one.
 * - Names Onshape sent for a parameter the address does not name show.
 * - The order is the names' order, not the address's.
 * - Before Onshape's names come, or when they never do, there is no line: the address's own
 *   text must show ("EffectiveLength = 0.762 meter").
 * - The text differs from the mock's: "<name> = <value>", joined by ", ".
 */
import { OnshapeProjectOperationError, OnshapeTabNotDocumentError } from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  bindingError,
  openedInConfiguration,
  fullTabTarget,
  importFailureNote,
  isThreadRunning,
  nextFoundThread,
  projectThreadsNewestFirst,
  shouldCreateProject,
  shouldOpenThread,
  showsOtherProjectThread,
  tabLookupFailure,
  tabProject,
} from "./sidebarEmbed.logic";

describe("shouldCreateProject", () => {
  const ready = {
    ready: true,
    noProject: true,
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

  it("never adds twice, or before the server has said the tab has no project", () => {
    expect(shouldCreateProject({ ...ready, createdAttempt: 0 })).toBe(false);
    expect(shouldCreateProject({ ...ready, noProject: false })).toBe(false);
    expect(shouldCreateProject({ ...ready, ready: false })).toBe(false);
  });

  it("waits for Review on a followed tab the server has no project for", () => {
    const followed = tabProject({
      environmentId: "env",
      answer: { projectId: null },
      projects: [],
    });
    expect(followed.none).toBe(true);
    expect(shouldCreateProject({ ...ready, noProject: followed.none, asked: false })).toBe(false);
    // Review marks the tab asked. Then it is added.
    expect(shouldCreateProject({ ...ready, noProject: followed.none, asked: true })).toBe(true);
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
  const none = { lookup: null, hasProject: false, createError: null, openError: null };
  const refused = { message: "This page is not an Onshape document.", retry: false };

  it("drops the add error once the project exists", () => {
    expect(bindingError({ ...none, hasProject: true, createError: "Already added." })).toBeNull();
  });

  it("shows the add error while there is no project", () => {
    expect(bindingError({ ...none, createError: "Already added." })).toEqual({
      message: "Already added.",
      retry: true,
    });
  });

  it("shows a failed open once the project exists", () => {
    expect(bindingError({ ...none, hasProject: true, openError: "No thread." })).toEqual({
      message: "No thread.",
      retry: true,
    });
  });

  it("says what the server says of a page that is no document, with no Try again", () => {
    expect(bindingError({ ...none, lookup: refused, createError: "Could not add." })).toEqual(
      refused,
    );
  });

  it("offers Try again for a lookup that failed for another reason", () => {
    const lost = { message: "Could not look up the Onshape project.", retry: true };
    expect(bindingError({ ...none, lookup: lost })).toEqual(lost);
  });

  it("keeps the chat of a project on screen when a later lookup fails", () => {
    expect(bindingError({ ...none, lookup: refused, hasProject: true })).toBeNull();
  });
});

describe("tabLookupFailure", () => {
  it("shows the server's refusal of the address as written, with no Try again", () => {
    expect(tabLookupFailure(new OnshapeTabNotDocumentError())).toEqual({
      message: "This page is not an Onshape document.",
      retry: false,
    });
  });

  it("offers Try again for every other failure", () => {
    expect(tabLookupFailure(new OnshapeProjectOperationError({ operation: "find" }))).toEqual({
      message: "Could not look up the Onshape project.",
      retry: true,
    });
    expect(tabLookupFailure(new Error("Environment env is not connected."))).toEqual({
      message: "Environment env is not connected.",
      retry: true,
    });
    expect(tabLookupFailure("no words")).toEqual({
      message: "Cadsense could not find this Onshape tab's project.",
      retry: true,
    });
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

describe("tabProject", () => {
  // Two configurations of one tab: the same document, workspace and tab ids, two projects.
  const ids = { documentId: "a1".repeat(12), workspaceId: "b2".repeat(12), elementId: "c3" };
  const project = (id: string, configuration: string, environmentId = "env") => ({
    id,
    environmentId,
    onshapeSource: { ...ids, configuration },
  });
  const short = project("short", "Length=Short");
  const long = project("long", "Length=Long");
  const projects = [short, long];
  const asked = { environmentId: "env", projects };

  it("shows the project the server names, not the first with the tab's ids", () => {
    expect(tabProject({ ...asked, answer: { projectId: "long" } })).toEqual({
      project: long,
      none: false,
    });
    expect(tabProject({ ...asked, answer: { projectId: "short" } })).toEqual({
      project: short,
      none: false,
    });
  });

  it("shows none when the server says the tab has none, whatever the list holds", () => {
    expect(tabProject({ ...asked, answer: { projectId: null } })).toEqual({
      project: undefined,
      none: true,
    });
  });

  it("knows nothing before the server has answered", () => {
    expect(tabProject({ ...asked, answer: null })).toEqual({ project: undefined, none: false });
    expect(tabProject({ ...asked, environmentId: null, answer: { projectId: "long" } })).toEqual({
      project: undefined,
      none: false,
    });
  });

  it("waits for a project the list does not hold, and takes no other in its place", () => {
    expect(tabProject({ ...asked, answer: { projectId: "not listed yet" } })).toEqual({
      project: undefined,
      none: false,
    });
  });

  it("does not take the same project id from another environment", () => {
    expect(
      tabProject({
        environmentId: "env",
        answer: { projectId: "long" },
        projects: [project("long", "Length=Long", "env2")],
      }),
    ).toEqual({ project: undefined, none: false });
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

describe("openedInConfiguration", () => {
  const tab = `https://cad.onshape.com/documents/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${"c".repeat(24)}`;
  const at = (configuration: string) => `${tab}?configuration=${encodeURIComponent(configuration)}`;
  const four = "Length=0.508+meter;Hook=List_w;Motor=List_k60;Spool=0.0381+meter";
  const fourNames = [
    { id: "Spool", name: "Spool", value: "1.5 in" },
    { id: "Hook", name: "Hook", value: "Wide" },
    { id: "Length", name: "Length", value: "20 in" },
    { id: "Motor", name: "Motor", value: "Kraken X60" },
  ];

  it.each([
    ["no configuration", tab, undefined, null],
    ["an empty configuration", `${tab}?configuration=`, undefined, null],
    ["several", `${tab}?configuration=a%3D1&configuration=b%3D2`, undefined, null],
    ["an address that is no tab's", "not an address", undefined, null],
    ["names but no configuration", tab, [{ id: "L", name: "L", value: "1 in" }], null],
    [
      "the address's text before names come",
      at("EffectiveLength=0.7620000000000001+meter"),
      undefined,
      "EffectiveLength = 0.762 meter",
    ],
    [
      "the address's text when Onshape gave none",
      at("Length=0.762+meter;Hex=List_a"),
      [],
      "Length = 0.762 meter, Hex = List_a",
    ],
    [
      "Onshape's names",
      at("EffectiveLength=0.7620000000000001+meter"),
      [{ id: "EffectiveLength", name: "EffectiveLength", value: "30 in" }],
      "EffectiveLength = 30 in",
    ],
    [
      "four in the address's order",
      at(four),
      fourNames,
      "Length = 20 in, Hook = Wide, Motor = Kraken X60, Spool = 1.5 in",
    ],
    [
      "the address's text for a parameter Onshape did not name",
      at(four),
      fourNames.filter(({ id }) => id !== "Motor"),
      "Length = 20 in, Hook = Wide, Motor = List_k60, Spool = 1.5 in",
    ],
    [
      "no name for a parameter the address does not name",
      at("Length=0.508+meter"),
      [...fourNames, { id: "Extra", name: "Extra", value: "x" }],
      "Length = 20 in",
    ],
  ])("%s", (_name, url, configurationNames, expected) => {
    expect(openedInConfiguration({ url, configurationNames })).toBe(expected);
  });
});
