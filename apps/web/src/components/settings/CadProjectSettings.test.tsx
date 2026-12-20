import { CadOperationId, EnvironmentId, OrchestrationProjectShell } from "@cadsense/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const commands = vi.hoisted(() => ({ start: vi.fn(), cancel: vi.fn(), enabled: vi.fn() }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return {
    ...actual,
    useRef: reactHookHarness.useRef,
    useState: reactHookHarness.useState,
    useEffect: reactHookHarness.useEffect,
  };
});
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});
vi.mock("../../state/onshapeProjects", () => ({
  onshapeProjectEnvironment: {
    startCadOperation: "start",
    cancelCadOperation: "cancel",
    setCadEnabled: "enabled",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (key: keyof typeof commands) => commands[key],
}));
import { CadProjectSettings } from "./CadProjectSettings";

const project = {
  ...Schema.decodeUnknownSync(OrchestrationProjectShell)({
    id: "cad-ui",
    title: "CAD",
    workspaceRoot: "C:/cad-ui",
    defaultModelSelection: null,
    createdAt: "2026-09-05T00:00:00Z",
    updatedAt: "2026-09-05T00:00:00Z",
    onshapeSource: {
      host: "https://cad.onshape.com",
      documentId: "a".repeat(24),
      workspaceType: "m",
      workspaceId: "b".repeat(24),
      configuration: "default",
      connectionId: "00000000-0000-4000-8000-000000000001",
    },
    cad: {
      enabled: true,
      roots: [],
      operation: null,
      lastOutcome: null,
      catalog: {
        refreshedAt: "2026-09-05T00:00:00Z",
        microversionId: "b".repeat(24),
        roots: [{ elementId: "c".repeat(24), name: "Intake", kind: "assembly" }],
        sourceElement: null,
      },
    },
  }),
  environmentId: EnvironmentId.make("test"),
};
const solidWorksElement = "d".repeat(24);
const stepElement = "e".repeat(24);
const snapshot = {
  snapshotId: "00000000-0000-4000-8000-000000000002",
  microversionId: "f".repeat(24),
  createdAt: "2026-09-05T00:00:00Z",
  manifestBytes: 1,
  assetBytes: 1,
};
/** A local project linking a SolidWorks assembly, imported in its default and NPD-16 configurations. */
const solidWorksProject = {
  ...Schema.decodeUnknownSync(OrchestrationProjectShell)({
    id: "cad-ui-local",
    title: "Pillow",
    workspaceRoot: "C:/cad-ui-local",
    defaultModelSelection: null,
    createdAt: "2026-09-05T00:00:00Z",
    updatedAt: "2026-09-05T00:00:00Z",
    localCadSource: { filePath: "cad/pillow_block.sldasm" },
    cad: {
      enabled: true,
      roots: ["default", "NPD-16"].map((configuration, index) => ({
        rootId: String(index + 1).repeat(64),
        elementId: solidWorksElement,
        kind: "assembly",
        configuration,
        current: snapshot,
        rollback: null,
        lastOutcome: null,
      })),
      operation: null,
      lastOutcome: null,
      catalog: {
        refreshedAt: "2026-09-05T00:00:00Z",
        microversionId: "b".repeat(24),
        roots: [
          { elementId: solidWorksElement, name: "cad/pillow_block.sldasm", kind: "assembly" },
          { elementId: stepElement, name: "cad/frame.step", kind: "assembly" },
        ],
        sourceElement: { elementId: solidWorksElement, status: "available" },
      },
    },
  }),
  environmentId: EnvironmentId.make("test"),
};
interface Props {
  children?: ReactNode;
  control?: ReactNode;
  onClick?: () => void;
  onValueChange?: (value: string) => void;
  onChange?: (event: { target: { value: string } }) => void;
  placeholder?: string;
  disabled?: boolean;
  role?: string;
}
const find = (tree: ReactNode, predicate: (props: Props) => boolean): Props[] => {
  if (Array.isArray(tree)) return tree.flatMap((child) => find(child, predicate));
  if (!isValidElement<Props>(tree)) return [];
  return [
    ...(predicate(tree.props) ? [tree.props] : []),
    ...find(tree.props.children, predicate),
    ...find(tree.props.control, predicate),
  ];
};
const render = (runActive = false, current = project) => {
  hooks.beginRender();
  return CadProjectSettings({ project: current, runActive });
};
const button = (text: string, active = false, current = project) =>
  find(render(active, current), (props) => props.children === text)[0]!;

/**
 * The line under a root that says when it was synced. Ways it could be wrong, written before
 * the code:
 *
 * 1. It shows when the root's snapshot was made. A sync that found nothing changed keeps the
 *    snapshot, so a user who just synced reads an old time.
 * 2. A root synced before the server recorded the sync's own time shows no time at all.
 */
describe("the time a root was synced", () => {
  const rootLine = (root: { readonly syncedAt?: string }) => {
    const synced: typeof project = {
      ...project,
      cad: {
        ...project.cad!,
        // A root with a snapshot, as the server sends one.
        roots: [{ ...solidWorksProject.cad!.roots[0]!, ...root }],
      },
    };
    return find(
      render(false, synced),
      (props) => typeof props.children === "string" && props.children.startsWith("Synced "),
    ).map((props) => props.children);
  };

  it("is when the last sync succeeded, not when the snapshot it kept was made (1)", () => {
    hooks.reset();
    const [line] = rootLine({ syncedAt: "2026-09-07T10:30:00Z" });
    expect(line).toContain(new Date("2026-09-07T10:30:00Z").toLocaleString());
    expect(line).not.toContain(new Date(snapshot.createdAt).toLocaleString());
  });

  it("is when the snapshot was made, for a root synced before that was recorded (2)", () => {
    hooks.reset();
    const [line] = rootLine({});
    expect(line).toContain(new Date(snapshot.createdAt).toLocaleString());
  });
});

/**
 * A past Onshape wait (`retryAt`). Ways it could be wrong, written before the code:
 *
 * 1. Sync stays disabled until the time passes, though the server no longer refuses a start for
 *    it: it fails at once, with no call, only while the access it would choose still waits, and
 *    a project switched to another access (a key instead of the browser) can sync now.
 * 2. The time disappears, so the user cannot tell when the limited access may be tried again.
 * 3. The panel retries by itself when the time passes.
 */
describe("manual CAD project controls", () => {
  it("shows the retry time without holding a sync back or retrying by itself (1, 2, 3)", async () => {
    hooks.reset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-05T00:00:00Z"));
    Object.values(commands).forEach((command) => command.mockReset());
    commands.start.mockResolvedValue(AsyncResult.success(undefined));
    try {
      const limited: typeof project = {
        ...project,
        cad: {
          ...project.cad!,
          lastOutcome: {
            operationId: CadOperationId.make("00000000-0000-4000-8000-000000000001"),
            kind: "discover",
            status: "failed",
            completedAt: "2026-09-05T00:00:00Z",
            reason: "Onshape is limiting requests.",
            retryAt: "2026-09-05T00:01:00Z",
          },
        },
      };
      const status = find(render(false, limited), (props) => props.role === "status");
      expect(JSON.stringify(status.map((props) => props.children))).toContain(
        "Onshape asked Cadsense to wait",
      );
      expect(button("Turn off CAD", false, limited).disabled).toBe(false);
      // Before the time passes, the user can still ask: the server decides.
      expect(button("Refresh CAD catalog", false, limited).disabled).toBe(false);
      button("Refresh CAD catalog", false, limited).onClick!();
      expect(commands.start).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(commands.start).toHaveBeenCalledTimes(1);
    } finally {
      hooks.reset();
      vi.useRealTimers();
    }
  });
  beforeEach(() => {
    hooks.reset();
    Object.values(commands).forEach((command) => {
      command.mockReset();
      command.mockResolvedValue(AsyncResult.success(undefined));
    });
  });
  it("does not contact Onshape on mount or selection, and syncs only the explicitly selected root", async () => {
    render();
    expect(commands.start).not.toHaveBeenCalled();
    expect(button("Sync snapshot").disabled).toBe(true);
    find(render(), (props) => props.onValueChange !== undefined)[0]!.onValueChange!("c".repeat(24));
    expect(commands.start).not.toHaveBeenCalled();
    button("Sync snapshot").onClick!();
    expect(commands.start).toHaveBeenCalledExactlyOnceWith({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        kind: "sync",
        root: { elementId: "c".repeat(24), kind: "assembly", configuration: "default" },
      },
    });
  });
  it("blocks repeated starts while admission is pending", async () => {
    let resolve!: (value: ReturnType<typeof AsyncResult.success<void>>) => void;
    const promise = new Promise<ReturnType<typeof AsyncResult.success<void>>>((complete) => {
      resolve = complete;
    });
    commands.start.mockReturnValue(promise);
    button("Refresh CAD catalog").onClick!();
    button("Refresh CAD catalog").onClick!();
    expect(commands.start).toHaveBeenCalledTimes(1);
    expect(button("Turn off CAD").disabled).toBe(true);
    resolve(AsyncResult.success(undefined));
    await promise;
    expect(button("Refresh CAD catalog").disabled).toBe(false);
  });
  it("locks all remote and enable actions during any project run", () => {
    for (const name of ["Refresh CAD catalog", "Turn off CAD", "Sync snapshot"]) {
      const control = button(name, true);
      expect(control.disabled).toBe(true);
      control.onClick!();
    }
    expect(commands.start).not.toHaveBeenCalled();
    expect(commands.enabled).not.toHaveBeenCalled();
  });
  it("offers a configuration for a SolidWorks file only, and imports in it", async () => {
    const configurationInput = () =>
      find(render(false, solidWorksProject), (props) => props.placeholder === "default")[0];
    const choose = (elementId: string) =>
      find(render(false, solidWorksProject), (props) => props.onValueChange !== undefined)[0]!
        .onValueChange!(elementId);
    // Each import waits for the last one's admission, as the settings do.
    const importNow = async () => {
      button("Import", false, solidWorksProject).onClick!();
      await commands.start.mock.results.at(-1)!.value;
    };
    const imported = (elementId: string, configuration: string) => ({
      environmentId: solidWorksProject.environmentId,
      input: {
        projectId: solidWorksProject.id,
        kind: "sync",
        root: { elementId, kind: "assembly", configuration },
      },
    });

    // STEP and IGES files have no configurations.
    choose(stepElement);
    expect(configurationInput()).toBeUndefined();
    await importNow();
    expect(commands.start).toHaveBeenLastCalledWith(imported(stepElement, "default"));

    choose(solidWorksElement);
    configurationInput()!.onChange!({ target: { value: "NPD-20" } });
    await importNow();
    expect(commands.start).toHaveBeenLastCalledWith(imported(solidWorksElement, "NPD-20"));

    // A configuration typed for a SolidWorks file does not follow the choice to a STEP file.
    choose(stepElement);
    await importNow();
    expect(commands.start).toHaveBeenLastCalledWith(imported(stepElement, "default"));
  });
  it("tells a SolidWorks file's configurations apart and syncs each in its own", () => {
    const tree = render(false, solidWorksProject);
    const configurationLines = find(
      tree,
      (props) => Array.isArray(props.children) && props.children[0] === "Configuration: ",
    ).flatMap((props) => (Array.isArray(props.children) ? [props.children[1]] : []));
    expect(configurationLines).toEqual(["default", "NPD-16"]);
    // Only the linked file's default configuration is the project's default.
    expect(find(tree, (props) => props.children === "Default")).toHaveLength(1);
    find(tree, (props) => props.children === "Sync")[1]!.onClick!();
    expect(commands.start).toHaveBeenCalledExactlyOnceWith({
      environmentId: solidWorksProject.environmentId,
      input: {
        projectId: solidWorksProject.id,
        kind: "sync",
        root: { elementId: solidWorksElement, kind: "assembly", configuration: "NPD-16" },
      },
    });
  });
  it("turns CAD off without invoking a sync and permits re-enabling retained data", async () => {
    button("Turn off CAD").onClick!();
    await commands.enabled.mock.results[0]!.value;
    expect(commands.enabled).toHaveBeenCalledWith({
      environmentId: project.environmentId,
      input: { projectId: project.id, enabled: false },
    });
    const disabled = { ...project, cad: { ...project.cad!, enabled: false } };
    expect(button("Refresh CAD catalog", false, disabled).disabled).toBe(true);
    button("Turn on CAD", false, disabled).onClick!();
    expect(commands.enabled).toHaveBeenLastCalledWith({
      environmentId: project.environmentId,
      input: { projectId: project.id, enabled: true },
    });
    expect(commands.start).not.toHaveBeenCalled();
  });
});
