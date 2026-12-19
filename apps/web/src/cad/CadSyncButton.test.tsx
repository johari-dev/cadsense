import {
  CadProjectState,
  CadSnapshotId,
  CadUserOperationError,
  EnvironmentId,
  OnshapeBrowserUnavailableError,
  OrchestrationProjectShell,
} from "@cadsense/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../test/reactHookHarness";

const start = vi.hoisted(() => vi.fn());
const checkSource = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
const toastUpdate = vi.hoisted(() => vi.fn());
const toastClose = vi.hoisted(() => vi.fn());
const threads = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../test/reactHookHarness");
  return {
    ...actual,
    useEffect: reactHookHarness.useEffect,
    useRef: reactHookHarness.useRef,
    useState: reactHookHarness.useState,
  };
});
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});
vi.mock("../state/onshapeProjects", () => ({
  onshapeProjectEnvironment: { startCadOperation: "start" },
}));
vi.mock("../state/localCadProjects", () => ({
  localCadProjectEnvironment: { checkSource: "checkSource" },
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "checkSource" ? checkSource : start),
}));
vi.mock("../state/entities", () => ({ useThreadShells: () => threads.current }));
vi.mock("../components/ui/toast", () => ({
  toastManager: { add: toast, update: toastUpdate, close: toastClose },
}));
vi.mock("../hooks/useSettings", () => ({
  useClientSettings: (select: (settings: { showOnshapeSyncApiCalls: boolean }) => unknown) =>
    select({ showOnshapeSyncApiCalls: false }),
}));
vi.mock("../state/cadProgress", () => ({ cadProgressEnvironment: { watch: () => null } }));
import { CadSyncButton } from "./CadSyncButton";
import { CadSyncApiBadge } from "./CadSyncToast";

const decodeProject = Schema.decodeUnknownSync(OrchestrationProjectShell);
const decodeCad = Schema.decodeUnknownSync(CadProjectState);

const element = "d".repeat(24);
/** Snapshot `n` of the CAD at `microversion`; an unchanged re-import is a new snapshot of the same one. */
const snapshot = (n: number, microversion = "f") => ({
  snapshotId: `00000000-0000-4000-8000-00000000000${n}`,
  microversionId: microversion.repeat(24),
  createdAt: "2026-09-05T00:00:00Z",
  manifestBytes: 1,
  assetBytes: 1,
});
const roots = ["default", "NPD-16"].map((configuration, index) => ({
  rootId: String(index + 1).repeat(64),
  elementId: element,
  kind: "assembly",
  configuration,
  current: snapshot(2),
  rollback: null,
  lastOutcome: null,
}));
const catalog = (name: string, kind: string) => ({
  refreshedAt: "2026-09-05T00:00:00Z",
  microversionId: "b".repeat(24),
  roots: [{ elementId: element, name, kind }],
  sourceElement: { elementId: element, status: "available" },
});
const cadState = (cadRoots: readonly unknown[], cadCatalog: unknown, extra: object = {}) => ({
  enabled: true,
  roots: cadRoots,
  operation: null,
  lastOutcome: null,
  catalog: cadCatalog,
  ...extra,
});
const shell = (fields: object) => ({
  ...decodeProject({
    id: "cad-sync-button",
    title: "Pillow",
    workspaceRoot: "C:/cad-sync-button",
    defaultModelSelection: null,
    createdAt: "2026-09-05T00:00:00Z",
    updatedAt: "2026-09-05T00:00:00Z",
    ...fields,
  }),
  environmentId: EnvironmentId.make("test"),
});
/** A local project linking a SolidWorks assembly, imported in `roots`. */
const projectWith = (cadRoots: readonly unknown[], extra: object = {}) =>
  shell({
    localCadSource: { filePath: "cad/pillow_block.sldasm" },
    cad: cadState(cadRoots, catalog("cad/pillow_block.sldasm", "assembly"), extra),
  });
/** An Onshape project whose document's own element is a Part Studio. */
const onshapeWith = (cadRoots: readonly unknown[], cadCatalog: unknown) =>
  shell({
    onshapeSource: {
      connectionId: "00000000-0000-4000-8000-0000000000c1",
      host: "https://cad.onshape.com",
      documentId: "a".repeat(24),
      workspaceType: "w",
      workspaceId: "c".repeat(24),
      elementId: element,
      configuration: "size=large",
    },
    cad: cadState(cadRoots, cadCatalog),
  });
type TestProject = ReturnType<typeof shell>;
/** `project` with its CAD state changed by `change`, decoded so the result is a real project. */
const withCad = (project: TestProject, change: object): TestProject => ({
  ...project,
  cad: decodeCad({ ...project.cad, ...change }),
});

interface Props {
  className?: string;
  children?: ReactNode;
  render?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
}
/** The Sync button, which the tooltip trigger renders. */
const syncButton = (tree: ReactNode): Props | undefined => {
  if (Array.isArray(tree)) return tree.map(syncButton).find(Boolean);
  if (!isValidElement<Props>(tree)) return undefined;
  if (tree.props.onClick) return tree.props;
  return syncButton(tree.props.children) ?? syncButton(tree.props.render);
};
/** Every string in the rendered tree, which includes the tooltip's text. */
const text = (tree: ReactNode): string => {
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (!isValidElement<Props>(tree)) return "";
  return text(tree.props.children) + text(tree.props.render);
};
/** Whether the tree has the "API" badge a sync on an API key gets. */
const hasApiBadge = (tree: ReactNode): boolean => {
  if (Array.isArray(tree)) return tree.some(hasApiBadge);
  if (!isValidElement<Props>(tree)) return false;
  return tree.type === CadSyncApiBadge || hasApiBadge(tree.props.children);
};
/** The description of the toast the sync last updated. */
const lastToastDescription = (): ReactNode => {
  const options: unknown = toastUpdate.mock.lastCall?.[1];
  if (typeof options !== "object" || options === null || !("description" in options)) return null;
  const { description } = options;
  return typeof description === "string" || isValidElement(description) ? description : null;
};
const render = (project: TestProject, rootId: string | null) => {
  hooks.beginRender();
  return CadSyncButton({ project, rootId, disabled: false, prompted: false });
};
const press = (project: TestProject, rootId: string | null) =>
  syncButton(render(project, rootId))!.onClick!();
const synced = (root: object) => ({
  environmentId: EnvironmentId.make("test"),
  input: { projectId: "cad-sync-button", kind: "sync", root },
});
const operationId = CadSnapshotId.make("00000000-0000-4000-8000-00000000000a");
const outcome = (status: string, reason: string | null = null) => ({
  operationId,
  kind: "sync",
  status,
  completedAt: "2026-09-05T00:01:00Z",
  reason,
});
/** The toast an Onshape sync shows while it runs, until its outcome replaces it. */
const loading = (name: string) => ({
  type: "loading",
  title: `Syncing ${name}`,
  description: "Checking Onshape for changes.",
});
/**
 * Lets the click handler's awaited start settle, and the toast's sentences load: the button
 * imports them when a sync finishes, to keep them out of the app's first chunk.
 */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await vi.dynamicImportSettled();
};

describe("CAD panel Sync button", () => {
  beforeEach(() => {
    hooks.reset();
    start.mockReset();
    start.mockResolvedValue(AsyncResult.success({ operationId }));
    toast.mockReset();
    toast.mockReturnValue("loading-toast");
    toastUpdate.mockReset();
    toastClose.mockReset();
    threads.current = [];
    checkSource.mockReset();
    checkSource.mockResolvedValue(AsyncResult.success({ status: "unchanged" }));
    // The source check listens for the window coming back into focus.
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  });
  afterEach(() => {
    hooks.reset();
    vi.unstubAllGlobals();
  });
  describe("when the local file changed on disk", () => {
    const checked = {
      environmentId: EnvironmentId.make("test"),
      input: { projectId: "cad-sync-button", rootId: roots[0]!.rootId },
    };
    it("checks on open and again on focus, and then offers to sync the changes", async () => {
      render(projectWith(roots), roots[0]!.rootId);
      await settle();
      expect(checkSource).toHaveBeenCalledExactlyOnceWith(checked);
      expect(text(render(projectWith(roots), roots[0]!.rootId))).not.toContain("Sync changes");

      checkSource.mockResolvedValue(AsyncResult.success({ status: "changed" }));
      window.dispatchEvent(new Event("focus"));
      await settle();
      expect(checkSource).toHaveBeenCalledTimes(2);
      const tree = render(projectWith(roots), roots[0]!.rootId);
      expect(text(tree)).toContain("Sync changes");
      expect(text(tree)).toContain("changed on disk since it was imported");
      // The same accent label the onboarding prompt gives a first sync.
      expect(syncButton(tree)!.className).toContain("text-(--accent-text)");
      // The prompt is the same button, so it still syncs the shown root.
      syncButton(tree)!.onClick!();
      expect(start).toHaveBeenLastCalledWith(
        synced({ elementId: element, kind: "assembly", configuration: "default" }),
      );
    });
    it("drops the prompt once a sync gives the root a new snapshot, and checks that one", async () => {
      checkSource.mockResolvedValue(AsyncResult.success({ status: "changed" }));
      render(projectWith(roots), roots[0]!.rootId);
      await settle();
      expect(text(render(projectWith(roots), roots[0]!.rootId))).toContain("Sync changes");

      checkSource.mockResolvedValue(AsyncResult.success({ status: "unchanged" }));
      const resynced = projectWith([{ ...roots[0]!, current: snapshot(3, "e") }]);
      expect(text(render(resynced, roots[0]!.rootId))).not.toContain("Sync changes");
      await settle();
      expect(checkSource).toHaveBeenCalledTimes(2);
      expect(text(render(resynced, roots[0]!.rootId))).not.toContain("Sync changes");
    });
    it("never checks an Onshape project or a root with nothing imported", async () => {
      render(onshapeWith([roots[0]!], catalog("Bracket", "assembly")), roots[0]!.rootId);
      render(projectWith([]), null);
      await settle();
      expect(checkSource).not.toHaveBeenCalled();
    });
  });
  it("syncs the local root the panel shows in that root's configuration", () => {
    press(projectWith(roots), roots[1]!.rootId);
    expect(start).toHaveBeenLastCalledWith(
      synced({ elementId: element, kind: "assembly", configuration: "NPD-16" }),
    );
    press(projectWith(roots), roots[0]!.rootId);
    expect(start).toHaveBeenLastCalledWith(
      synced({ elementId: element, kind: "assembly", configuration: "default" }),
    );
  });
  it("imports the linked file in its default configuration before anything is shown", () => {
    press(projectWith([]), null);
    expect(start).toHaveBeenCalledExactlyOnceWith(
      synced({ elementId: element, kind: "assembly", configuration: "default" }),
    );
  });
  it("syncs an Onshape root with its own kind and configuration", () => {
    const studio = [{ ...roots[1]!, kind: "part-studio" }];
    press(onshapeWith(studio, catalog("Bracket", "part-studio")), studio[0]!.rootId);
    expect(start).toHaveBeenCalledExactlyOnceWith(
      synced({ elementId: element, kind: "part-studio", configuration: "NPD-16" }),
    );
  });
  it("syncs the Onshape document's own element first, in the project's configuration", () => {
    press(onshapeWith([], catalog("Bracket", "part-studio")), null);
    expect(start).toHaveBeenCalledExactlyOnceWith(
      synced({ elementId: element, kind: "part-studio", configuration: "size=large" }),
    );
  });
  it("renders nothing when an Onshape project has no root to sync from the panel", () => {
    const missing = { ...catalog("Bracket", "assembly"), roots: [] };
    expect(render(onshapeWith([], missing), null)).toBeNull();
    // A document link without an element names nothing to sync, so a refresh can't help either.
    const documentOnly = onshapeWith([], null);
    const { elementId: _, ...source } = documentOnly.onshapeSource!;
    expect(render({ ...documentOnly, onshapeSource: source }, null)).toBeNull();
  });
  describe("before the Onshape catalog was ever refreshed", () => {
    // The refresh is its own operation, so its outcome never reads as the sync's.
    const discoverId = CadSnapshotId.make("00000000-0000-4000-8000-00000000000d");
    beforeEach(() => {
      start.mockResolvedValueOnce(AsyncResult.success({ operationId: discoverId }));
    });
    const discoverOutcome = (status: string, reason: string | null = null) => ({
      ...outcome(status, reason),
      operationId: discoverId,
      kind: "discover",
    });
    const fresh = () => onshapeWith([], null);
    const discovered = (project: TestProject, sourceCatalog: unknown) =>
      withCad(project, { catalog: sourceCatalog, lastOutcome: discoverOutcome("succeeded") });
    const discover = {
      environmentId: EnvironmentId.make("test"),
      input: { projectId: "cad-sync-button", kind: "discover" },
    };
    it("refreshes the catalog first, as only it says which kind the linked element is", async () => {
      expect(syncButton(render(fresh(), null))).toBeDefined();
      press(fresh(), null);
      await settle();
      expect(start).toHaveBeenCalledExactlyOnceWith(discover);
      expect(text(render(fresh(), null))).toContain("Syncing…");
    });
    it("then syncs the linked element once, with the catalog's kind and the project's configuration", async () => {
      press(fresh(), null);
      await settle();
      const after = discovered(fresh(), catalog("FullTelescope", "assembly"));
      render(after, null);
      await settle();
      render(after, null);
      await settle();
      expect(start).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenLastCalledWith(
        synced({ elementId: element, kind: "assembly", configuration: "size=large" }),
      );
      // The sync it chained reports its outcome like any other.
      render(
        withCad(after, {
          roots: [{ ...roots[0]!, configuration: "size=large", current: snapshot(3) }],
          lastOutcome: outcome("succeeded"),
        }),
        null,
      );
      await settle();
      expect(toast).toHaveBeenCalledExactlyOnceWith(loading("FullTelescope"));
      expect(toastUpdate).toHaveBeenCalledExactlyOnceWith("loading-toast", {
        type: "success",
        title: "FullTelescope synced",
        description: "Chats showing it now show the new revision.",
      });
    });
    it("explains a linked element it can't sync, and syncs nothing", async () => {
      for (const status of ["unsupported", "missing"] as const) {
        hooks.reset();
        start.mockClear();
        start.mockResolvedValueOnce(AsyncResult.success({ operationId: discoverId }));
        toast.mockReset();
        press(fresh(), null);
        await settle();
        const unsyncable = {
          ...catalog("Drawing", "assembly"),
          roots: [],
          sourceElement: { elementId: element, status },
        };
        render(discovered(fresh(), unsyncable), null);
        await settle();
        expect(start).toHaveBeenCalledOnce();
        expect(toast).toHaveBeenCalledExactlyOnceWith({
          type: "error",
          title: "Could not sync CAD",
          description:
            status === "missing"
              ? "The Onshape tab this project links to is no longer in the document. Choose CAD in project settings."
              : "The Onshape tab this project links to is not an Assembly or Part Studio. Choose CAD in project settings.",
        });
      }
    });
    it("shows why the refresh failed, stays quiet when it is cancelled, and syncs nothing", async () => {
      const reason = "Could not reach Onshape.";
      press(fresh(), null);
      await settle();
      render(withCad(fresh(), { lastOutcome: discoverOutcome("failed", reason) }), null);
      expect(toast).toHaveBeenCalledExactlyOnceWith({
        type: "error",
        title: "Could not sync CAD",
        description: reason,
      });
      hooks.reset();
      toast.mockReset();
      start.mockResolvedValueOnce(AsyncResult.success({ operationId: discoverId }));
      press(fresh(), null);
      await settle();
      render(withCad(fresh(), { lastOutcome: discoverOutcome("cancelled") }), null);
      await settle();
      expect(toast).not.toHaveBeenCalled();
      expect(start).toHaveBeenCalledTimes(2);
    });
    it("explains a refresh the server refuses to start", async () => {
      start.mockReset();
      start.mockResolvedValue(
        AsyncResult.failure(Cause.fail(new CadUserOperationError({ reason: "throttled" }))),
      );
      press(fresh(), null);
      await settle();
      expect(toast).toHaveBeenCalledExactlyOnceWith({
        type: "error",
        title: "Could not sync CAD",
        description: "Onshape is limiting requests. Try again in a few minutes.",
      });
    });
  });
  it("is disabled and names the chats that block it while another chat runs", () => {
    threads.current = [
      {
        id: "other",
        environmentId: EnvironmentId.make("test"),
        projectId: "cad-sync-button",
        title: "Bracket review",
        latestTurn: { state: "running" },
        session: null,
      },
    ];
    const tree = render(projectWith(roots), roots[0]!.rootId);
    expect(syncButton(tree)!.disabled).toBe(true);
    expect(text(tree)).toContain(
      "Bracket review is running in this project. Sync after it finishes.",
    );
  });
  it("labels a running sync by what it does", () => {
    const running = {
      operation: { operationId, kind: "sync", root: null, startedAt: "2026-09-05T00:00:00Z" },
    };
    expect(text(render(projectWith(roots, running), roots[0]!.rootId))).toContain("Converting…");
    const onshape = onshapeWith(roots, catalog("Robot", "assembly"));
    const syncing = withCad(onshape, running);
    expect(text(render(syncing, roots[0]!.rootId))).toContain("Syncing…");
  });
  it("reports the outcome of the sync it started once the server records it", async () => {
    const before = onshapeWith(roots, catalog("Robot", "assembly"));
    press(before, roots[0]!.rootId);
    await settle();
    render(before, roots[0]!.rootId);
    expect(toast).toHaveBeenCalledExactlyOnceWith(loading("Robot"));
    expect(toastUpdate).not.toHaveBeenCalled();
    const after = withCad(before, {
      roots: [{ ...roots[0]!, current: snapshot(3, "e") }, roots[1]!],
      lastOutcome: outcome("succeeded"),
    });
    render(after, roots[0]!.rootId);
    await settle();
    expect(toastUpdate).toHaveBeenCalledExactlyOnceWith("loading-toast", {
      type: "success",
      title: "Robot synced",
      description: "Chats showing it now show the new revision.",
    });
    render(after, roots[0]!.rootId);
    await settle();
    expect(toastUpdate).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledOnce();
  });
  it("says an unchanged sync left the model as it was, even as a new snapshot", async () => {
    // A local STEP import writes a new snapshot of unchanged bytes; only the microversion holds.
    for (const current of [snapshot(2), snapshot(3)]) {
      hooks.reset();
      toastUpdate.mockReset();
      const before = onshapeWith(roots, catalog("Robot", "assembly"));
      press(before, roots[0]!.rootId);
      await settle();
      const after = withCad(before, {
        roots: [{ ...roots[0]!, current }, roots[1]!],
        lastOutcome: outcome("succeeded"),
      });
      render(after, roots[0]!.rootId);
      await settle();
      expect(toastUpdate).toHaveBeenCalledExactlyOnceWith("loading-toast", {
        type: "info",
        title: "Robot is already up to date",
      });
    }
  });
  it("shows the recorded reason when the sync fails, and stays quiet when it is cancelled", async () => {
    const before = onshapeWith(roots, catalog("Robot", "assembly"));
    const reason = "Could not reach Onshape. Existing downloaded CAD is unchanged.";
    press(before, roots[0]!.rootId);
    await settle();
    render(withCad(before, { lastOutcome: outcome("failed", reason) }), roots[0]!.rootId);
    await settle();
    expect(toastUpdate).toHaveBeenCalledExactlyOnceWith("loading-toast", {
      type: "error",
      title: "Could not sync Robot",
      description: reason,
    });
    hooks.reset();
    toastUpdate.mockReset();
    press(before, roots[0]!.rootId);
    await settle();
    render(withCad(before, { lastOutcome: outcome("cancelled") }), roots[0]!.rootId);
    // A cancelled sync only takes its loading toast away.
    expect(toastUpdate).not.toHaveBeenCalled();
    expect(toastClose).toHaveBeenCalledExactlyOnceWith("loading-toast");
  });
  it("says in one sentence how the sync reached Onshape, or why it stopped, from its data", async () => {
    const before = onshapeWith(roots, catalog("Robot", "assembly"));
    press(before, roots[0]!.rootId);
    await settle();
    render(
      withCad(before, {
        roots: [{ ...roots[0]!, current: snapshot(3, "e") }, roots[1]!],
        lastOutcome: {
          ...outcome("succeeded"),
          apiCalls: {
            calls: 38,
            usage: { year: 2026, used: 450, limit: 2_500 },
            route: "api-key",
            connectionName: "Team CAD key",
            fallback: { from: "browser-session", reason: "no-tab" },
          },
        },
      }),
      roots[0]!.rootId,
    );
    await settle();
    expect(toastUpdate).toHaveBeenLastCalledWith(
      "loading-toast",
      expect.objectContaining({ type: "success", title: "Robot synced" }),
    );
    // A sync that spent an API key's calls carries the "API" badge beside its sentence.
    expect(hasApiBadge(lastToastDescription())).toBe(true);
    expect(text(lastToastDescription())).toBe(
      "Chats showing it now show the new revision. No Onshape tab was open, so it used Team CAD key: 38 calls, 2,050 left this year.",
    );
    hooks.reset();
    press(before, roots[0]!.rootId);
    await settle();
    render(
      withCad(before, {
        lastOutcome: {
          ...outcome("failed", "The server's own words."),
          onshapeFailure: {
            mode: "browser-only",
            error: new OnshapeBrowserUnavailableError({ reason: "gone" }),
          },
        },
      }),
      roots[0]!.rootId,
    );
    await settle();
    expect(toastUpdate).toHaveBeenLastCalledWith("loading-toast", {
      type: "error",
      title: "Could not sync Robot",
      description:
        "The browser running this sync was closed part way. Nothing changed. Sync again from an open Onshape tab.",
    });
  });
  it("ignores an outcome that belongs to another operation", async () => {
    const before = onshapeWith(roots, catalog("Robot", "assembly"));
    press(before, roots[0]!.rootId);
    await settle();
    const other = {
      ...outcome("succeeded"),
      operationId: CadSnapshotId.make("00000000-0000-4000-8000-00000000000b"),
    };
    render(withCad(before, { lastOutcome: other }), roots[0]!.rootId);
    expect(toast).toHaveBeenCalledExactlyOnceWith(loading("Robot"));
    expect(toastUpdate).not.toHaveBeenCalled();
  });
  it("explains a sync the server refuses to start", async () => {
    start.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new CadUserOperationError({ reason: "throttled" }))),
    );
    press(onshapeWith(roots, catalog("Robot", "assembly")), roots[0]!.rootId);
    await settle();
    expect(toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Could not sync Robot",
      description: "Onshape is limiting requests. Try again in a few minutes.",
    });
  });
});
