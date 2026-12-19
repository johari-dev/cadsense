/**
 * How a project's syncs reach Onshape (`OnshapeProjectSettings`): three radio rows, the key
 * picker on the selected key mode, and `onshape.projects.setAccess` on a choice.
 *
 * Ways this can fail, written before the code:
 *
 * 1. A key mode is offered with no key saved for the project's host, so the server refuses it,
 *    or a key on another host or the built-in browser connection counts as one.
 * 2. With no key, nothing says how to add one.
 * 3. Choosing a key mode sends no key, or a key on another host, or forgets the key the project
 *    already names.
 * 4. Choosing the mode already saved sends a command anyway.
 * 5. Another key in the selected mode is not saved, or is saved with another mode.
 * 6. The key picker shows on a mode that does not use it, or on a mode not selected.
 * 7. A refused save leaves the radio on the refused choice, or hides the server's message.
 * 8. A second choice while one saves, or a choice while CAD runs, sends a command.
 * 9. A browser mode is offered on a host a browser cannot read, which the server refuses, or
 *    such a project shows a browser mode as saved.
 * 10. The sidebar line shows for a project the user already chose a mode for, or for a key
 *     project, or does not show for a project the sidebar made.
 * 11. A key mode whose key was removed shows as fine.
 * 12. While the saved keys load or fail to load, a key mode can be chosen.
 *
 * And "Sync before each message", the sidebar's choice before it sends (`syncBeforeSend`):
 *
 * 13. A project with no choice saved reads as on, or one saved as "always" reads as off.
 * 14. Turning it on or off sends nothing, sends the access command instead, or sends the choice
 *     already saved.
 * 15. A refused save leaves the switch on the refused value, or hides why.
 * 16. It is offered on a key-only project, where the sidebar never checks, so it would do
 *     nothing; or it says nothing of applying in the browser extension's sidebar only.
 * 17. A CAD operation, which holds back access changes, holds back this choice too.
 */
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  EnvironmentId,
  OnshapeConnectionId,
  OnshapeProjectHostMismatchError,
  OnshapeProjectSource,
  OrchestrationProjectShell,
} from "@cadsense/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const state = vi.hoisted(() => ({
  catalog: vi.fn(),
  command: vi.fn(),
  syncCommand: vi.fn(),
  setSyncBeforeSend: Symbol("setSyncBeforeSend"),
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { ...actual, useRef: reactHookHarness.useRef, useState: reactHookHarness.useState };
});
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});
vi.mock("./useOnshapeConnectionsController", () => ({
  useOnshapeConnectionsController: state.catalog,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === state.setSyncBeforeSend ? state.syncCommand : state.command,
}));
vi.mock("../../state/onshapeProjects", () => ({
  onshapeProjectEnvironment: {
    setAccess: Symbol("setAccess"),
    setSyncBeforeSend: state.setSyncBeforeSend,
  },
}));

import { OnshapeProjectSettings } from "./OnshapeProjectSettings";

interface ControlProps {
  children?: ReactNode;
  control?: ReactNode;
  description?: ReactNode;
  role?: string;
  value?: string | null;
  disabled?: boolean;
  "data-access-mode"?: string;
  "aria-label"?: string;
  onValueChange?: (value: unknown) => void;
  onClick?: () => void;
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}
function findAll(tree: ReactNode, predicate: (props: ControlProps) => boolean): ControlProps[] {
  if (Array.isArray(tree)) return tree.flatMap((child) => findAll(child, predicate));
  if (!isValidElement<ControlProps>(tree)) return [];
  return [
    ...(predicate(tree.props) ? [tree.props] : []),
    ...findAll(tree.props.children, predicate),
    ...findAll(tree.props.control, predicate),
  ];
}
/** Every string in the tree, for "does it say X". */
function texts(tree: ReactNode): string[] {
  if (typeof tree === "string") return [tree];
  if (Array.isArray(tree)) return tree.flatMap(texts);
  if (!isValidElement<ControlProps>(tree)) return [];
  return [
    ...texts(tree.props.children),
    ...texts(tree.props.control),
    ...texts(tree.props.description),
  ];
}

const key = {
  connectionId: OnshapeConnectionId.make("11111111-1111-4111-8111-111111111111"),
  name: "Team CAD key",
  host: "https://cad.onshape.com",
};
const otherKey = {
  connectionId: OnshapeConnectionId.make("22222222-2222-4222-8222-222222222222"),
  name: "Spare key",
  host: "https://cad.onshape.com",
};
const elsewhere = {
  connectionId: OnshapeConnectionId.make("33333333-3333-4333-8333-333333333333"),
  name: "Enterprise key",
  host: "https://acme.onshape.com",
};
const browserSession = {
  connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  name: "Browser session",
  host: "https://cad.onshape.com",
};
const keySource = Schema.decodeUnknownSync(OnshapeProjectSource)({
  connectionId: key.connectionId,
  host: "https://cad.onshape.com",
  documentId: "05760c4d8b40fba37db8fa48",
  workspaceType: "w",
  workspaceId: "f31b499c519e8471cced93dc",
  configuration: "",
});
// A project the sidebar made: the built-in connection, and no mode chosen yet.
const sidebarSource: OnshapeProjectSource = {
  ...keySource,
  connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
};
const project = {
  ...Schema.decodeUnknownSync(OrchestrationProjectShell)({
    id: "project-test",
    title: "CAD",
    workspaceRoot: "D:/managed/project-test",
    defaultModelSelection: null,
    onshapeSource: keySource,
    createdAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-04T00:00:00.000Z",
  }),
  environmentId: EnvironmentId.make("test"),
};
const catalog = {
  connections: [browserSession, key, otherKey, elsewhere],
  hasListData: true,
  listError: null,
  pendingKey: null,
  isListPending: false,
  refresh: vi.fn(),
};

function render(source: OnshapeProjectSource = keySource, busy = false) {
  hooks.beginRender();
  return OnshapeProjectSettings({ project: { ...project, onshapeSource: source }, source, busy });
}
const MODE_GROUP = "How syncs reach Onshape";
const modeGroup = (tree: ReactNode) =>
  findAll(tree, (props) => props["aria-label"] === MODE_GROUP)[0];
/** The radio of a mode: its `disabled`, and the row's side text. */
const row = (tree: ReactNode, mode: string) => {
  const found = findAll(tree, (props) => props["data-access-mode"] === mode)[0];
  return {
    disabled: findAll(found?.children, (props) => props.value === mode)[0]?.disabled ?? false,
    text: texts(found?.children),
  };
};
const keyPicker = (tree: ReactNode) =>
  findAll(
    tree,
    (props) => props.onValueChange !== undefined && props["aria-label"] !== MODE_GROUP,
  )[0];
const succeed = () => {
  const result = Promise.resolve(AsyncResult.success({ projectId: project.id }));
  state.command.mockReturnValue(result);
  return result;
};

describe("how a project's syncs reach Onshape", () => {
  beforeEach(() => {
    hooks.reset();
    state.command.mockReset();
    state.catalog.mockReturnValue(catalog);
  });

  it("offers the key modes only with a key saved for the project's host (1, 2)", () => {
    const tree = render(sidebarSource);
    expect(row(tree, "browser-then-key").disabled).toBe(false);
    expect(texts(tree)).not.toContain("Add an API key");

    // Keys for another host and the built-in browser connection are no API key for this one.
    state.catalog.mockReturnValue({ ...catalog, connections: [browserSession, elsewhere] });
    const none = render(sidebarSource);
    for (const mode of ["browser-then-key", "key-only"]) {
      expect(row(none, mode).disabled).toBe(true);
      expect(row(none, mode).text).toContain("Needs an API key");
    }
    expect(row(none, "browser-only").disabled).toBe(false);
    expect(texts(none)).toContain("Add an API key");
    expect(texts(none)).toContain("Opens Integrations. Keys are saved per Onshape host.");
    modeGroup(none)?.onValueChange?.("key-only");
    expect(state.command).not.toHaveBeenCalled();
  });

  it("saves a key mode with the project's own key, else the host's first (3)", async () => {
    const result = succeed();
    // A key project shown as browser-only keeps its key for when it goes back to one.
    modeGroup(
      render({ ...keySource, connectionId: otherKey.connectionId, accessMode: "key-only" }),
    )?.onValueChange?.("browser-then-key");
    await result;
    expect(state.command).toHaveBeenLastCalledWith({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        access: { mode: "browser-then-key", connectionId: otherKey.connectionId },
      },
    });
    hooks.reset();
    modeGroup(render(sidebarSource))?.onValueChange?.("key-only");
    await result;
    expect(state.command).toHaveBeenLastCalledWith({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        access: { mode: "key-only", connectionId: key.connectionId },
      },
    });
    hooks.reset();
    modeGroup(render(keySource))?.onValueChange?.("browser-only");
    await result;
    expect(state.command).toHaveBeenLastCalledWith({
      environmentId: project.environmentId,
      input: { projectId: project.id, access: { mode: "browser-only" } },
    });
  });

  it("sends nothing for the mode already saved (4)", () => {
    modeGroup(render(keySource))?.onValueChange?.("browser-then-key");
    modeGroup(render(sidebarSource))?.onValueChange?.("browser-only");
    expect(state.command).not.toHaveBeenCalled();
  });

  it("saves another key in the selected mode, and shows the picker only there (5, 6)", async () => {
    const result = succeed();
    const keyOnly = { ...keySource, accessMode: "key-only" as const };
    const tree = render(keyOnly);
    const picker = keyPicker(tree);
    expect(picker?.value).toBe(key.connectionId);
    expect(keyPicker(render(sidebarSource))).toBeUndefined();
    picker?.onValueChange?.(otherKey.connectionId);
    await result;
    expect(state.command).toHaveBeenCalledExactlyOnceWith({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        access: { mode: "key-only", connectionId: otherKey.connectionId },
      },
    });
  });

  it("returns to the saved mode and shows the server's message when a save is refused (7)", async () => {
    const result = Promise.resolve(
      AsyncResult.failure(Cause.fail(new OnshapeProjectHostMismatchError())),
    );
    state.command.mockReturnValue(result);
    modeGroup(render(keySource))?.onValueChange?.("browser-only");
    await result;
    const tree = render(keySource);
    expect(findAll(tree, (props) => props.role === "alert")[0]?.children).toBe(
      "This Onshape URL belongs to a different Onshape host.",
    );
    expect(modeGroup(tree)?.value).toBe("browser-then-key");
  });

  it("shows the choice while it saves, and takes no other until it is done (8)", async () => {
    let finish!: (value: ReturnType<typeof AsyncResult.success<{ projectId: string }>>) => void;
    state.command.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    modeGroup(render(keySource))?.onValueChange?.("key-only");
    const saving = render(keySource);
    expect(modeGroup(saving)?.value).toBe("key-only");
    expect(modeGroup(saving)?.disabled).toBe(true);
    modeGroup(saving)?.onValueChange?.("browser-only");
    expect(state.command).toHaveBeenCalledTimes(1);
    finish(AsyncResult.success({ projectId: project.id }));
    await Promise.resolve();

    hooks.reset();
    state.command.mockReset();
    const busy = render(keySource, true);
    expect(modeGroup(busy)?.disabled).toBe(true);
    modeGroup(busy)?.onValueChange?.("browser-only");
    expect(state.command).not.toHaveBeenCalled();
  });

  it("offers the browser modes on cad.onshape.com only (9)", () => {
    state.catalog.mockReturnValue({
      ...catalog,
      connections: [{ ...elsewhere, host: "https://acme.onshape.com" }],
    });
    const acme = {
      ...keySource,
      host: "https://acme.onshape.com",
      connectionId: elsewhere.connectionId,
    };
    const tree = render(acme);
    for (const mode of ["browser-then-key", "browser-only"]) {
      expect(row(tree, mode).disabled).toBe(true);
      expect(row(tree, mode).text).toContain("Only on cad.onshape.com");
      modeGroup(tree)?.onValueChange?.(mode);
    }
    expect(row(tree, "key-only").disabled).toBe(false);
    // A source saved before modes reads as key only there, as the server reads it.
    expect(modeGroup(tree)?.value).toBe("key-only");
    expect(keyPicker(tree)?.value).toBe(elsewhere.connectionId);
    expect(state.command).not.toHaveBeenCalled();
  });

  it("says a sidebar project starts as Browser only until the user chooses (10)", () => {
    const line = "Added from the Onshape sidebar, so it starts as Browser only.";
    expect(texts(render(sidebarSource))).toContain(line);
    expect(texts(render({ ...sidebarSource, accessMode: "browser-only" }))).not.toContain(line);
    expect(texts(render(keySource))).not.toContain(line);
  });

  it("says when a key mode's key is no longer saved (11)", () => {
    state.catalog.mockReturnValue({ ...catalog, connections: [otherKey] });
    expect(findAll(render(keySource), (props) => props.role === "status")[0]?.children).toBe(
      "This project's API key is no longer saved for its Onshape host. Existing CAD stays available offline. Choose a key or another mode before the next sync.",
    );
  });

  it("offers no key mode while the saved keys load or fail to load (12)", () => {
    for (const unavailable of [
      { ...catalog, hasListData: false, isListPending: true },
      { ...catalog, listError: new Error("down") },
    ]) {
      state.catalog.mockReturnValue(unavailable);
      const tree = render(sidebarSource);
      expect(row(tree, "key-only").disabled).toBe(true);
      modeGroup(tree)?.onValueChange?.("key-only");
    }
    expect(state.command).not.toHaveBeenCalled();
  });
});

describe("sync before each message", () => {
  beforeEach(() => {
    hooks.reset();
    state.command.mockReset();
    state.syncCommand.mockReset();
    state.catalog.mockReturnValue(catalog);
  });
  const SWITCH = "Sync before each message";
  const toggle = (tree: ReactNode) => findAll(tree, (props) => props["aria-label"] === SWITCH)[0];
  const savesWith = (value: Promise<unknown>) => state.syncCommand.mockReturnValue(value);

  it("reads off with no choice saved, and on for Always (13)", () => {
    expect(toggle(render(sidebarSource))?.checked).toBe(false);
    expect(toggle(render({ ...sidebarSource, syncBeforeSend: "ask" }))?.checked).toBe(false);
    expect(toggle(render({ ...sidebarSource, syncBeforeSend: "always" }))?.checked).toBe(true);
  });

  it("saves the new choice alone, and nothing for the saved one (14)", async () => {
    const result = Promise.resolve(AsyncResult.success({ projectId: project.id }));
    savesWith(result);
    toggle(render(sidebarSource))?.onCheckedChange?.(true);
    await result;
    expect(state.syncCommand).toHaveBeenCalledExactlyOnceWith({
      environmentId: project.environmentId,
      input: { projectId: project.id, syncBeforeSend: "always" },
    });
    expect(state.command).not.toHaveBeenCalled();
    hooks.reset();
    toggle(render({ ...sidebarSource, syncBeforeSend: "always" }))?.onCheckedChange?.(false);
    await result;
    expect(state.syncCommand).toHaveBeenLastCalledWith({
      environmentId: project.environmentId,
      input: { projectId: project.id, syncBeforeSend: "ask" },
    });
    hooks.reset();
    state.syncCommand.mockClear();
    toggle(render({ ...sidebarSource, syncBeforeSend: "always" }))?.onCheckedChange?.(true);
    expect(state.syncCommand).not.toHaveBeenCalled();
  });

  it("goes back to the saved value and says why when a save is refused (15)", async () => {
    const result = Promise.resolve(
      AsyncResult.failure(Cause.fail(new OnshapeProjectHostMismatchError())),
    );
    savesWith(result);
    toggle(render(sidebarSource))?.onCheckedChange?.(true);
    await result;
    const tree = render(sidebarSource);
    expect(toggle(tree)?.checked).toBe(false);
    expect(texts(tree)).toContain("This Onshape URL belongs to a different Onshape host.");
  });

  it("says it is the sidebar's, and is off and fixed on a key-only project (16)", () => {
    expect(texts(render(sidebarSource))).toContain(
      "In the Onshape sidebar, Cadsense checks Onshape for changes when you send. On: it syncs them without asking. Off: it asks first. The desktop app does not check.",
    );
    const keyOnly = {
      ...keySource,
      accessMode: "key-only" as const,
      syncBeforeSend: "always" as const,
    };
    const tree = render(keyOnly);
    expect(toggle(tree)?.disabled).toBe(true);
    expect(toggle(tree)?.checked).toBe(false);
    expect(texts(tree)).toContain(
      "The sidebar checks through the browser, so a key-only project never asks.",
    );
  });

  it("can be changed while CAD runs (17)", async () => {
    const result = Promise.resolve(AsyncResult.success({ projectId: project.id }));
    savesWith(result);
    const tree = render(sidebarSource, true);
    expect(toggle(tree)?.disabled).toBe(false);
    toggle(tree)?.onCheckedChange?.(true);
    await result;
    expect(state.syncCommand).toHaveBeenCalledOnce();
  });
});
