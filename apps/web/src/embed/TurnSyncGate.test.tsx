/**
 * The sidebar's hold at Send (`TurnSyncGate`): it checks Onshape, asks "Do you want to sync the
 * CAD?" in the composer's top drawer, syncs, and sends the held message.
 *
 * Ways this can fail, written before the code:
 *
 *  1. Up to date, the message waits, a drawer shows, or it sends twice.
 *  2. A quick check flashes "Checking Onshape for changes"; a slow one shows nothing.
 *  3. Changed, the message sends before the user answers; or Yes sends before the sync ended, or
 *     syncs another root, or never sends.
 *  4. No syncs anyway, or forgets the revision, so the next message asks about the same edit.
 *  5. Always does not save the project's choice, or does not sync; later messages still ask, or
 *     the "Synced before sending" note does not offer to ask again.
 *  6. A failed sync holds the message, or the drawer does not say it was sent with the last
 *     synced model and why, or Retry syncs while the reply still runs.
 *  7. A start the server refuses holds the message.
 *  8. Another chat running: the sidebar asks or syncs, though the sync cannot start.
 *  9. A check that fails, or says unknown, holds the message or shows a drawer.
 * 10. A steer is checked.
 * 11. A sync past 10 seconds offers no "Send now"; or "Send now" sends while the sync still holds
 *     the project (the server refuses that turn), or sends twice.
 * 12. Enter on the question does not mean Yes; Escape sends, or leaves the drawer.
 * 13. A second Send while the message is held sends a second message.
 * 14. The composer is not told the message is held, so it can be edited or sent again.
 */
import {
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

const state = vi.hoisted(() => ({
  check: vi.fn(),
  setSyncBeforeSend: vi.fn(),
  cancel: vi.fn(),
  sync: vi.fn(),
  threads: [] as unknown[],
  commands: {
    checkSource: Symbol("checkSource"),
    setSyncBeforeSend: Symbol("setSyncBeforeSend"),
    cancelCadOperation: Symbol("cancelCadOperation"),
  },
}));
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
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => AsyncResult.success([]) }));
vi.mock("../state/cadProgress", () => ({ cadProgressEnvironment: { watch: () => null } }));
vi.mock("../state/onshapeProjects", () => ({ onshapeProjectEnvironment: state.commands }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: symbol) =>
    command === state.commands.checkSource
      ? state.check
      : command === state.commands.setSyncBeforeSend
        ? state.setSyncBeforeSend
        : state.cancel,
}));
vi.mock("../state/entities", () => ({ useThreadShells: () => state.threads }));
vi.mock("../cad/useCadSync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cad/useCadSync")>()),
  useCadSync: () => ({ sync: state.sync, discover: vi.fn() }),
}));
import TurnSyncGate, { type TurnSyncGateHandle, type TurnSyncHold } from "./TurnSyncGate";

const decodeProject = Schema.decodeUnknownSync(OrchestrationProjectShell);
const element = "e".repeat(24);
const SNAPSHOT = "c".repeat(24);
const NEW = "d".repeat(24);
const root = { elementId: element, kind: "assembly", configuration: "default" };
const operationId = CadSnapshotId.make("00000000-0000-4000-8000-00000000000a");
let projectCount = 0;
const project = (syncBeforeSend?: "ask" | "always", lastOutcome: unknown = null) => ({
  ...decodeProject({
    id: `turn-sync-gate-${projectCount}`,
    title: "Bracket",
    workspaceRoot: "C:/turn-sync-gate",
    defaultModelSelection: null,
    createdAt: "2026-09-05T00:00:00Z",
    updatedAt: "2026-09-05T00:00:00Z",
    onshapeSource: {
      connectionId: "00000000-0000-4000-8000-000000000000",
      host: "https://cad.onshape.com",
      documentId: "a".repeat(24),
      workspaceType: "w",
      workspaceId: "b".repeat(24),
      elementId: element,
      configuration: "",
      ...(syncBeforeSend ? { syncBeforeSend } : {}),
    },
    cad: {
      enabled: true,
      roots: [
        {
          rootId: "1".repeat(64),
          ...root,
          current: {
            snapshotId: "00000000-0000-4000-8000-000000000001",
            microversionId: SNAPSHOT,
            createdAt: "2026-09-05T00:00:00Z",
            manifestBytes: 1,
            assetBytes: 1,
          },
          rollback: null,
          lastOutcome: null,
        },
      ],
      operation: null,
      lastOutcome,
      catalog: {
        refreshedAt: "2026-09-05T00:00:00Z",
        microversionId: SNAPSHOT,
        roots: [{ elementId: element, name: "Bracket", kind: "assembly" }],
        sourceElement: { elementId: element, status: "available" },
      },
    },
  }),
  environmentId: EnvironmentId.make("test"),
});
type TestProject = ReturnType<typeof project>;

interface Props {
  children?: ReactNode;
  render?: ReactNode;
  onClick?: () => void;
  "aria-label"?: string;
  "data-turn-sync"?: string;
  "data-variant"?: string;
}
const text = (tree: ReactNode): string => {
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (!isValidElement<Props>(tree)) return "";
  return text(tree.props.children) + text(tree.props.render);
};
const find = (tree: ReactNode, match: (props: Props) => boolean): Props | undefined => {
  if (Array.isArray(tree)) return tree.map((child) => find(child, match)).find(Boolean);
  if (!isValidElement<Props>(tree)) return undefined;
  if (match(tree.props)) return tree.props;
  return find(tree.props.children, match) ?? find(tree.props.render, match);
};
/** The control whose own text, or label, is `name`. */
const control = (tree: ReactNode, name: string) =>
  find(
    tree,
    (props) =>
      props.onClick !== undefined &&
      (text(props.children) === name || props["aria-label"] === name),
  );

const handle: { current: TurnSyncGateHandle | null } = { current: null };
const holds: TurnSyncHold[] = [];
const send = vi.fn();
let shown: TestProject = project();
let replyRunning = false;
const render = (next: TestProject = shown) => {
  shown = next;
  hooks.beginRender();
  return TurnSyncGate({
    project: shown,
    replyRunning,
    onReady: (ready) => {
      handle.current = ready;
    },
    onHoldChange: (hold) => holds.push(hold),
  });
};
const settle = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.dynamicImportSettled();
};
const hold = (steering = false) => handle.current!.hold(send, steering);
const answers = (result: object) => state.check.mockResolvedValue(AsyncResult.success(result));
/** A sync that starts, and ends when the test says, with `status`. */
const syncEnding = () => {
  let end!: (status: string, extra?: object) => void;
  state.sync.mockResolvedValue({
    kind: "started",
    operationId,
    settled: new Promise((resolve) => {
      end = (status, extra = {}) =>
        resolve({
          outcome: {
            operationId,
            kind: "sync",
            status,
            completedAt: "2026-09-05T00:01:00Z",
            reason: null,
            ...extra,
          },
          project: shown,
        });
    }),
  });
  return (status: string, extra?: object) => end(status, extra);
};

describe("the sidebar's hold at Send", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hooks.reset();
    projectCount++;
    shown = project();
    replyRunning = false;
    handle.current = null;
    holds.length = 0;
    send.mockReset();
    state.threads = [];
    for (const mock of [state.check, state.setSyncBeforeSend, state.cancel, state.sync])
      mock.mockReset();
    state.setSyncBeforeSend.mockResolvedValue(AsyncResult.success({}));
    state.cancel.mockResolvedValue(AsyncResult.success({}));
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
    });
  });
  afterEach(() => {
    hooks.reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends at once when the model is up to date, with nothing shown (1, 2)", async () => {
    render();
    answers({ status: "unchanged", revision: SNAPSHOT });
    hold();
    expect(state.check).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("test"),
      input: { projectId: shown.id, root },
    });
    await settle();
    expect(send).toHaveBeenCalledOnce();
    expect(render()).toBeNull();
  });

  it("says it is checking only past half a second (2, 14)", async () => {
    render();
    let answer!: (value: unknown) => void;
    state.check.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    hold();
    await settle(400);
    expect(render()).toBeNull();
    await settle(200);
    const tree = render();
    expect(text(tree)).toBe("Checking Onshape for changes");
    expect(holds.at(-1)).toBe("checking");
    answer(AsyncResult.success({ status: "unchanged", revision: SNAPSHOT }));
    await settle();
    expect(send).toHaveBeenCalledOnce();
    render();
    expect(holds.at(-1)).toBe("none");
  });

  it("asks when it changed, and Yes syncs, then sends (3, 14)", async () => {
    render();
    answers({ status: "changed", revision: NEW });
    hold();
    await settle();
    const asking = render();
    expect(text(asking)).toContain("Do you want to sync the CAD?");
    expect(text(asking)).toContain("Onshape has changes since the last sync.");
    expect(holds.at(-1)).toBe("asking");
    expect(send).not.toHaveBeenCalled();

    const end = syncEnding();
    control(asking, "Yes")!.onClick!();
    await settle();
    expect(state.sync).toHaveBeenCalledExactlyOnceWith(root);
    const syncing = render();
    expect(text(syncing)).toContain("Syncing the CAD");
    expect(text(syncing)).toContain("Your message sends when it is done.");
    expect(holds.at(-1)).toBe("syncing");
    expect(send).not.toHaveBeenCalled();
    end("succeeded");
    // The drawer glides shut, then goes.
    await settle(1_000);
    expect(send).toHaveBeenCalledOnce();
    expect(render()).toBeNull();
  });

  it("No sends with the last synced model, and asks again only after the next change (4)", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
    render();
    answers({ status: "changed", revision: NEW });
    hold();
    await settle();
    control(render(), "No")!.onClick!();
    expect(send).toHaveBeenCalledOnce();
    expect(state.sync).not.toHaveBeenCalled();
    await settle(1_000);
    expect(render()).toBeNull();
    // The same edit: no question.
    hold();
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(render()).toBeNull();
    // The next edit asks again.
    answers({ status: "changed", revision: "f".repeat(24) });
    hold();
    await settle();
    expect(text(render())).toContain("Do you want to sync the CAD?");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("Always saves the choice, syncs, sends, and later messages sync without asking (5)", async () => {
    render();
    answers({ status: "changed", revision: NEW });
    hold();
    await settle();
    let end = syncEnding();
    control(render(), "Always")!.onClick!();
    await settle();
    expect(state.setSyncBeforeSend).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("test"),
      input: { projectId: shown.id, syncBeforeSend: "always" },
    });
    expect(state.sync).toHaveBeenCalledOnce();
    end("succeeded");
    await settle();
    expect(send).toHaveBeenCalledOnce();
    expect(text(render())).toContain("Synced before sending");

    // The server saved "always": the next change syncs with no question.
    render(project("always"));
    end = syncEnding();
    hold();
    await settle();
    expect(text(render())).not.toContain("Do you want to sync the CAD?");
    expect(state.sync).toHaveBeenCalledTimes(2);
    end("succeeded");
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    const note = render();
    expect(text(note)).toContain("Synced before sending");
    control(note, "Ask before syncing")!.onClick!();
    expect(state.setSyncBeforeSend).toHaveBeenLastCalledWith({
      environmentId: EnvironmentId.make("test"),
      input: { projectId: shown.id, syncBeforeSend: "ask" },
    });
  });

  it("sends when the sync fails, says why, and retries once the reply is done (6)", async () => {
    render();
    answers({ status: "changed", revision: NEW });
    hold();
    await settle();
    const end = syncEnding();
    control(render(), "Yes")!.onClick!();
    await settle();
    end("failed", {
      onshapeFailure: {
        mode: "browser-only",
        error: new OnshapeBrowserUnavailableError({ reason: "gone" }),
      },
    });
    await settle();
    expect(send).toHaveBeenCalledOnce();
    replyRunning = true;
    const failed = render();
    expect(find(failed, (props) => props["data-variant"] === "error")).toBeDefined();
    expect(text(failed)).toContain("Could not sync.");
    expect(text(failed)).toContain(
      "Sent with the last synced model. The browser running this sync was closed part way.",
    );

    // Retry waits for the reply this message started.
    const retried = syncEnding();
    control(failed, "Retry")!.onClick!();
    await settle();
    expect(state.sync).toHaveBeenCalledOnce();
    expect(text(render())).toContain("Syncs when this reply finishes.");
    replyRunning = false;
    render();
    await settle();
    expect(state.sync).toHaveBeenCalledTimes(2);
    retried("succeeded");
    await settle(1_000);
    expect(render()).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });

  it("sends when the server refuses to start the sync, and says why (7)", async () => {
    render();
    answers({ status: "changed", revision: NEW });
    hold();
    await settle();
    state.sync.mockResolvedValue({
      kind: "refused",
      result: AsyncResult.failure(Cause.fail(new CadUserOperationError({ reason: "busy" }))),
    });
    control(render(), "Yes")!.onClick!();
    await settle();
    expect(send).toHaveBeenCalledOnce();
    expect(text(render())).toContain(
      "CAD is busy. Wait for agent runs and the current CAD operation to finish.",
    );
  });

  it("sends with the blocker's words while another chat runs (8)", async () => {
    state.threads = [
      {
        id: "other",
        environmentId: EnvironmentId.make("test"),
        projectId: shown.id,
        title: "Wall review",
        latestTurn: { state: "running" },
        session: null,
      },
    ];
    render();
    answers({ status: "changed", revision: NEW });
    hold();
    await settle();
    expect(send).toHaveBeenCalledOnce();
    expect(state.sync).not.toHaveBeenCalled();
    const blocked = text(render());
    expect(blocked).toContain("Wall review is running in this project. Sync after it finishes.");
    expect(blocked).toContain("Sent with the last synced model.");
  });

  it("sends with nothing shown when the check cannot tell or fails (9)", async () => {
    render();
    answers({ status: "unknown", reason: "no-browser" });
    hold();
    await settle();
    state.check.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("socket closed"))));
    hold();
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(render()).toBeNull();
  });

  it("does not check a steer (10)", () => {
    render();
    hold(true);
    expect(state.check).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it("offers Send now past 10 seconds, which cancels the sync and sends once it stops (11)", async () => {
    render();
    answers({ status: "changed", revision: NEW });
    hold();
    await settle();
    const end = syncEnding();
    control(render(), "Yes")!.onClick!();
    await settle(9_000);
    expect(control(render(), "Send now")).toBeUndefined();
    await settle(1_500);
    control(render(), "Send now")!.onClick!();
    expect(state.cancel).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("test"),
      input: { projectId: shown.id, operationId },
    });
    // The server refuses a turn while the sync holds the project: it sends once that ends.
    expect(send).not.toHaveBeenCalled();
    end("cancelled");
    await settle(1_000);
    expect(send).toHaveBeenCalledOnce();
    expect(render()).toBeNull();
  });

  it("takes Enter as Yes and Escape back to editing (12)", async () => {
    render();
    answers({ status: "changed", revision: NEW });
    hold();
    await settle();
    render();
    window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
    await settle(1_000);
    expect(render()).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(holds.at(-1)).toBe("none");

    hold();
    await settle();
    render();
    const end = syncEnding();
    window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
    await settle();
    expect(state.sync).toHaveBeenCalledOnce();
    end("succeeded");
    await settle();
    expect(send).toHaveBeenCalledOnce();
  });

  it("sends one message for a second Send while it is held (13)", async () => {
    render();
    let answer!: (value: unknown) => void;
    state.check.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    hold();
    hold();
    expect(state.check).toHaveBeenCalledOnce();
    answer(AsyncResult.success({ status: "unchanged", revision: SNAPSHOT }));
    await settle();
    expect(send).toHaveBeenCalledOnce();
  });
});
