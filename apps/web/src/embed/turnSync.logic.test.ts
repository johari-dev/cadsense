/**
 * The sidebar's hold at Send (`turnSync.logic.ts`): whether to check Onshape, what a check leads
 * to, the remembered No, and the flow's timing and races. The real Yes, No, Escape and
 * Enter journeys, the drawer's text and its layout run in `apps/extension-poc/scripts/
 * e2e-attach.ts`, steps 8 and 9. Ways this could fail, written before the code:
 *
 * - A key-only project, a project on another Onshape host (key only too), a steer, a local file
 *   or folder project, CAD turned off, no snapshot yet, or a CAD operation running is checked.
 * - A failed check holds the message; a blocker (another chat running) asks or syncs, though the
 *   sync cannot start.
 * - A changed model syncs without a click: every sync must follow a Yes.
 * - A No is forgotten on reload, covers another project, or storage that throws breaks the send.
 * - "Checking" flashes for a quick check, or a slow one shows nothing.
 * - Yes sends before the sync ended, or a Yes carries over to the next change.
 * - A failed or refused sync holds the message; Retry syncs while the reply still runs.
 * - "Send now" sends while the sync still holds the project, sends twice, or, when the cancel
 *   fails, leaves the drawer stuck.
 * - A second Send while held sends a second message.
 * - A message held when its thread, project or view goes away sends anyway, to wherever the
 *   sidebar is now.
 */
import {
  CadOperationId,
  CadUserOperationError,
  EnvironmentId,
  OnshapeElementId,
  OnshapeWorkspaceId,
  OrchestrationProjectShell,
  type CadSyncRoot,
  type OnshapeSourceCheckResult,
} from "@cadsense/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { CadOperationOutcome, CadOperationStart } from "../cad/useCadSync";
import {
  BUTTONS,
  COMPOSER_FORM,
  declinedRevision,
  EDITABLE,
  rememberDeclined,
  turnSyncCheck,
  turnSyncFlow,
  turnSyncHoldOf,
  turnSyncKeyAnswer,
  turnSyncStep,
} from "./turnSync.logic";
import { turnSyncGateSlot } from "./turnSyncGateSlot";

const decodeProject = Schema.decodeUnknownSync(OrchestrationProjectShell);
const element = "e".repeat(24);
const SNAPSHOT = OnshapeWorkspaceId.make("c".repeat(24));
const NEW = OnshapeWorkspaceId.make("d".repeat(24));
const KEY = "11111111-1111-4111-8111-111111111111";
const root: CadSyncRoot = {
  elementId: OnshapeElementId.make(element),
  kind: "assembly",
  configuration: "default",
};
/** A sidebar project on one Onshape element with a snapshot, unless `fields` says otherwise. */
const project = (
  fields: {
    readonly accessMode?: string;
    readonly connectionId?: string;
    readonly host?: string;
    readonly cad?: object;
    readonly local?: boolean;
    readonly snapshot?: boolean;
    readonly operation?: boolean;
  } = {},
) => ({
  ...decodeProject({
    id: "turn-sync",
    title: "Bracket",
    workspaceRoot: "C:/turn-sync",
    defaultModelSelection: null,
    createdAt: "2026-09-05T00:00:00Z",
    updatedAt: "2026-09-05T00:00:00Z",
    ...(fields.local
      ? { localCadSource: { filePath: "bracket.step" } }
      : {
          onshapeSource: {
            // The built-in browser session connection, as a sidebar project has.
            connectionId: fields.connectionId ?? "00000000-0000-4000-8000-000000000000",
            host: fields.host ?? "https://cad.onshape.com",
            documentId: "a".repeat(24),
            workspaceType: "w",
            workspaceId: "b".repeat(24),
            elementId: element,
            configuration: "",
            ...(fields.accessMode ? { accessMode: fields.accessMode } : {}),
          },
        }),
    cad: {
      enabled: true,
      roots: [
        {
          rootId: "1".repeat(64),
          ...root,
          current:
            fields.snapshot === false
              ? null
              : {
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
      operation: fields.operation
        ? {
            operationId: "00000000-0000-4000-8000-00000000000a",
            kind: "sync",
            root: null,
            startedAt: "2026-09-05T00:00:00Z",
          }
        : null,
      lastOutcome: null,
      catalog: {
        refreshedAt: "2026-09-05T00:00:00Z",
        microversionId: SNAPSHOT,
        roots: [{ elementId: element, name: "Bracket", kind: "assembly" }],
        sourceElement: { elementId: element, status: "available" },
      },
      ...fields.cad,
    },
  }),
  environmentId: EnvironmentId.make("test"),
});

describe("whether to check Onshape before a message", () => {
  const rows: ReadonlyArray<{
    readonly name: string;
    readonly project: ReturnType<typeof project>;
    readonly steering?: boolean;
    readonly check: boolean;
  }> = [
    { name: "a sidebar project (browser only)", project: project(), check: true },
    {
      name: "browser only, chosen",
      project: project({ connectionId: KEY, accessMode: "browser-only" }),
      check: true,
    },
    {
      name: "browser then key",
      project: project({ connectionId: KEY, accessMode: "browser-then-key" }),
      check: true,
    },
    {
      name: "a key project saved before modes (browser then key)",
      project: project({ connectionId: KEY }),
      check: true,
    },
    {
      name: "key only",
      project: project({ connectionId: KEY, accessMode: "key-only" }),
      check: false,
    },
    {
      name: "another Onshape host, which reads with its key only",
      project: project({
        connectionId: KEY,
        accessMode: "browser-then-key",
        host: "https://acme.onshape.com",
      }),
      check: false,
    },
    { name: "a steer while this chat runs", project: project(), steering: true, check: false },
    { name: "a local file project", project: project({ local: true }), check: false },
    { name: "CAD turned off", project: project({ cad: { enabled: false } }), check: false },
    { name: "no snapshot yet", project: project({ snapshot: false }), check: false },
    { name: "a CAD operation running", project: project({ operation: true }), check: false },
  ];
  for (const row of rows)
    it(`${row.check ? "checks" : "does not check"}: ${row.name}`, () => {
      const decided = turnSyncCheck(row.project, row.steering ?? false);
      expect(decided === null ? "skip" : "check").toBe(row.check ? "check" : "skip");
      if (decided) expect(decided).toEqual(root);
    });
});

describe("what follows a check", () => {
  const OTHER = OnshapeWorkspaceId.make("f".repeat(24));
  const changed: OnshapeSourceCheckResult = { status: "changed", revision: NEW };
  const blocker = "Wall review is running in this project. Sync after it finishes.";
  const rows: ReadonlyArray<{
    readonly name: string;
    readonly answer: OnshapeSourceCheckResult;
    readonly declined?: string | null;
    readonly blocker?: string | null;
    readonly step: ReturnType<typeof turnSyncStep>;
  }> = [
    {
      name: "unknown: no browser",
      answer: { status: "unknown", reason: "no-browser" },
      step: { kind: "send" },
    },
    {
      name: "unknown: the read failed",
      answer: { status: "unknown", reason: "failed" },
      step: { kind: "send" },
    },
    {
      name: "unchanged",
      answer: { status: "unchanged", revision: NEW },
      step: { kind: "send" },
    },
    { name: "changed", answer: changed, step: { kind: "ask" } },
    {
      name: "changed to the revision the user said No to",
      answer: changed,
      declined: NEW,
      step: { kind: "send" },
    },
    {
      name: "changed again after a No",
      answer: changed,
      declined: OTHER,
      step: { kind: "ask" },
    },
    {
      name: "changed while another chat runs",
      answer: changed,
      blocker,
      step: { kind: "blocked", reason: blocker },
    },
    {
      name: "unchanged while another chat runs",
      answer: { status: "unchanged", revision: NEW },
      blocker,
      step: { kind: "send" },
    },
  ];
  for (const row of rows)
    it(row.name, () => {
      expect(
        turnSyncStep({
          answer: row.answer,
          declined: row.declined ?? null,
          blocker: row.blocker ?? null,
        }),
      ).toEqual(row.step);
    });
});

describe("the remembered No", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the revision per project, across a reload of the sidebar", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    });
    expect(declinedRevision("project-a")).toBeNull();
    rememberDeclined("project-a", "d".repeat(24));
    expect(declinedRevision("project-a")).toBe("d".repeat(24));
    expect(declinedRevision("project-b")).toBeNull();
    // A later No replaces the earlier one: only the newest revision is covered.
    rememberDeclined("project-a", "f".repeat(24));
    expect(declinedRevision("project-a")).toBe("f".repeat(24));
  });

  it("still remembers for this page when storage throws", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked });
    expect(() => rememberDeclined("project-c", "d".repeat(24))).not.toThrow();
    expect(declinedRevision("project-c")).toBe("d".repeat(24));
  });
});

describe("the flow that holds a message", () => {
  const operationId = CadOperationId.make("00000000-0000-4000-8000-00000000000a");
  const ended = (status: CadOperationOutcome["status"], reason: string | null = null) => ({
    outcome: {
      operationId,
      kind: "sync" as const,
      status,
      completedAt: "2026-09-05T00:01:00Z",
      reason,
    },
    project: project(),
  });
  const success = <A>(value: A) => ({ _tag: "Success" as const, value });

  /** A flow on `now`, which a test changes, with every command a mock it can answer. */
  const setup = () => {
    const now = { project: project(), blocker: null as string | null, replyRunning: false };
    const check =
      vi.fn<
        (
          root: CadSyncRoot,
        ) => Promise<
          | { readonly _tag: "Success"; readonly value: OnshapeSourceCheckResult }
          | { readonly _tag: "Failure" }
        >
      >();
    const sync = vi.fn<(root: CadSyncRoot) => Promise<CadOperationStart>>();
    const cancel =
      vi.fn<
        () => Promise<
          { readonly _tag: "Success"; readonly value: null } | { readonly _tag: "Failure" }
        >
      >();
    const flow = turnSyncFlow({
      now: () => now,
      check,
      sync,
      cancel,
      reducedMotion: () => false,
    });
    const send = vi.fn();
    /** Answers the next check with `answer`, at once. */
    const answers = (answer: OnshapeSourceCheckResult) => check.mockResolvedValue(success(answer));
    /** Holds the next check's answer until the test calls the result with it. */
    const answersLater = () => {
      let answer!: (value: OnshapeSourceCheckResult) => void;
      check.mockReturnValue(
        new Promise((resolve) => (answer = (value) => resolve(success(value)))),
      );
      return (value: OnshapeSourceCheckResult) => answer(value);
    };
    /** A sync that starts, and ends when the test calls the result. */
    const syncEnding = () => {
      let end!: (settled: ReturnType<typeof ended>) => void;
      sync.mockResolvedValue({
        kind: "started",
        operationId,
        settled: new Promise((resolve) => (end = resolve)),
      });
      return (status: CadOperationOutcome["status"], reason?: string) => end(ended(status, reason));
    };
    /** Holds a message, and lets the check's answer arrive. */
    const holdAndSettle = async () => {
      flow.hold(send, false);
      await vi.advanceTimersByTimeAsync(0);
    };
    return {
      now,
      check,
      sync,
      cancel,
      flow,
      send,
      answers,
      answersLater,
      syncEnding,
      holdAndSettle,
    };
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("shows the check, and holds the composer for it, only past half a second", async () => {
    const { flow, send, answersLater } = setup();
    const answer = answersLater();
    flow.hold(send, false);
    await vi.advanceTimersByTimeAsync(400);
    expect(turnSyncHoldOf(flow.view())).toBe("none");
    await vi.advanceTimersByTimeAsync(200);
    expect(flow.view()).toEqual({ kind: "checking", shown: true });
    expect(turnSyncHoldOf(flow.view())).toBe("checking");
    answer({ status: "unchanged", revision: SNAPSHOT });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect(turnSyncHoldOf(flow.view())).toBe("none");
  });

  it("Yes holds the message until the sync ended, then closes", async () => {
    const { flow, sync, send, answers, syncEnding, holdAndSettle } = setup();
    answers({ status: "changed", revision: NEW });
    await holdAndSettle();
    expect(turnSyncHoldOf(flow.view())).toBe("asking");
    const end = syncEnding();
    flow.answer("yes");
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledExactlyOnceWith(root);
    expect(turnSyncHoldOf(flow.view())).toBe("syncing");
    expect(send).not.toHaveBeenCalled();
    end("succeeded");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).toHaveBeenCalledOnce();
    expect(flow.view()).toEqual({ kind: "idle" });
  });

  it("asks again at the next change after a Yes: no sync starts without a click", async () => {
    const { flow, sync, send, answers, syncEnding, holdAndSettle } = setup();
    answers({ status: "changed", revision: NEW });
    await holdAndSettle();
    const end = syncEnding();
    flow.answer("yes");
    end("succeeded");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).toHaveBeenCalledOnce();
    answers({ status: "changed", revision: OnshapeWorkspaceId.make("f".repeat(24)) });
    await holdAndSettle();
    expect(flow.view()).toMatchObject({ kind: "asking" });
    expect(sync).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it("sends when the sync fails, says why, and retries only once the reply is done", async () => {
    const { now, flow, sync, send, answers, syncEnding, holdAndSettle } = setup();
    answers({ status: "changed", revision: NEW });
    await holdAndSettle();
    const end = syncEnding();
    flow.answer("yes");
    await vi.advanceTimersByTimeAsync(0);
    end("failed", "Disk full.");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect(flow.view()).toMatchObject({ kind: "failed", reason: "Disk full.", sent: true });
    now.replyRunning = true;
    flow.retry();
    expect(flow.view()).toMatchObject({ kind: "failed", retryWaiting: true });
    expect(sync).toHaveBeenCalledOnce();
    now.replyRunning = false;
    syncEnding();
    flow.replyFinished();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("sends when the server refuses to start the sync, and says why", async () => {
    const { flow, sync, send, answers, holdAndSettle } = setup();
    answers({ status: "changed", revision: NEW });
    await holdAndSettle();
    sync.mockResolvedValue({
      kind: "refused",
      result: AsyncResult.failure(Cause.fail(new CadUserOperationError({ reason: "busy" }))),
    });
    flow.answer("yes");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect(flow.view()).toMatchObject({
      kind: "failed",
      reason: "CAD is busy. Wait for agent runs and the current CAD operation to finish.",
    });
  });

  it("while another chat runs, sends with nothing shown when unchanged, and with the blocker's words when changed", async () => {
    const { now, flow, sync, send, answers, holdAndSettle } = setup();
    now.blocker = "Wall review is running in this project. Sync after it finishes.";
    answers({ status: "unchanged", revision: SNAPSHOT });
    await holdAndSettle();
    expect(flow.view()).toEqual({ kind: "idle" });
    answers({ status: "changed", revision: NEW });
    await holdAndSettle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(sync).not.toHaveBeenCalled();
    expect(flow.view()).toEqual({ kind: "blocked", reason: now.blocker });
  });

  it("sends with nothing shown when the check fails", async () => {
    const { flow, check, send, holdAndSettle } = setup();
    check.mockResolvedValue({ _tag: "Failure" });
    await holdAndSettle();
    expect(send).toHaveBeenCalledOnce();
    expect(flow.view()).toEqual({ kind: "idle" });
  });

  it("offers Send now past 10 seconds; the message sends once the sync stopped, also when the cancel fails", async () => {
    const { flow, cancel, send, answers, syncEnding, holdAndSettle } = setup();
    for (const cancelled of ["Success", "Failure"] as const) {
      answers({ status: "changed", revision: NEW });
      await holdAndSettle();
      const end = syncEnding();
      flow.answer("yes");
      await vi.advanceTimersByTimeAsync(9_000);
      expect(flow.view()).toMatchObject({ kind: "syncing", slow: false });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(flow.view()).toMatchObject({ kind: "syncing", slow: true });
      cancel.mockResolvedValue(cancelled === "Success" ? success(null) : { _tag: "Failure" });
      flow.sendNow();
      flow.sendNow();
      expect(cancel).toHaveBeenLastCalledWith(operationId);
      await vi.advanceTimersByTimeAsync(0);
      // The server refuses a turn while the sync holds the project: nothing sends yet.
      expect(send).toHaveBeenCalledTimes(cancelled === "Success" ? 0 : 1);
      expect(flow.view()).toMatchObject(
        cancelled === "Success"
          ? { kind: "syncing", cancelling: true }
          : { kind: "syncing", cancelling: false, cancelFailed: true },
      );
      end(cancelled === "Success" ? "cancelled" : "succeeded");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(send).toHaveBeenCalledTimes(cancelled === "Success" ? 1 : 2);
    }
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("sends one message for a second Send while it is held", async () => {
    const { flow, check, send, answersLater } = setup();
    const answer = answersLater();
    flow.hold(send, false);
    flow.hold(send, false);
    expect(check).toHaveBeenCalledOnce();
    answer({ status: "unchanged", revision: SNAPSHOT });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
  });

  it("never sends a message held when the gate goes away, and holds the next one as usual", async () => {
    const { flow, send, answers, answersLater, holdAndSettle } = setup();
    const answer = answersLater();
    flow.hold(send, false);
    // The thread or project changed, or the view closed: `TurnSyncGate` unmounts.
    flow.abandon();
    answer({ status: "unchanged", revision: SNAPSHOT });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).not.toHaveBeenCalled();
    expect(flow.view()).toEqual({ kind: "idle" });
    // React's strict mode mounts the gate again with the same flow.
    answers({ status: "unchanged", revision: SNAPSHOT });
    await holdAndSettle();
    expect(send).toHaveBeenCalledOnce();
  });
});

/**
 * The question's keys (`turnSyncKeyAnswer`). Ways this could fail, written before the code: an
 * IME user's Enter that confirms a word (`isComposing`, or Safari's key code 229) starts a sync;
 * Enter in another input on the page starts one; Enter on a button presses it and answers Yes as
 * well; Shift+Enter, a new line, answers Yes; and the fix stops Enter from meaning Yes in the
 * composer, in the drawer, with nothing focused (where focus is once the held composer's editor
 * is disabled), or on a part of the page that takes no text, where a click on the drawer's own
 * words left it in a real sidebar (e2e-attach step 10).
 */
describe("turnSyncKeyAnswer", () => {
  /**
   * An element inside the composer's form (the drawer is in it too), a button there, another
   * input of the page, or a part of the page outside the form that takes no text.
   */
  const at = (where: "composer" | "editor" | "button" | "input" | "page") => ({
    closest: (selector: string) =>
      (selector === COMPOSER_FORM &&
        (where === "composer" || where === "editor" || where === "button")) ||
      (selector === BUTTONS && where === "button") ||
      (selector === EDITABLE && (where === "input" || where === "editor"))
        ? {}
        : null,
  });
  const key = (
    fields: Partial<Parameters<typeof turnSyncKeyAnswer>[0]> = {},
  ): Parameters<typeof turnSyncKeyAnswer>[0] => ({
    key: "Enter",
    shiftKey: false,
    isComposing: false,
    keyCode: 13,
    target: at("composer"),
    ...fields,
  });

  it("answers Yes to Enter and goes back to editing on Escape, in the composer or with nothing focused", () => {
    expect(turnSyncKeyAnswer(key())).toBe("yes");
    expect(turnSyncKeyAnswer(key({ key: "Escape", keyCode: 27 }))).toBe("escape");
    expect(turnSyncKeyAnswer(key({ target: null }))).toBe("yes");
    expect(turnSyncKeyAnswer(key({ key: "Escape", target: null }))).toBe("escape");
    expect(turnSyncKeyAnswer(key({ target: at("page") }))).toBe("yes");
    expect(turnSyncKeyAnswer(key({ target: at("editor") }))).toBe("yes");
  });

  it("ignores an Enter or Escape that ends an IME composition", () => {
    expect(turnSyncKeyAnswer(key({ isComposing: true }))).toBeNull();
    expect(turnSyncKeyAnswer(key({ keyCode: 229 }))).toBeNull();
    expect(turnSyncKeyAnswer(key({ key: "Escape", isComposing: true }))).toBeNull();
  });

  it("ignores keys in another input of the page", () => {
    expect(turnSyncKeyAnswer(key({ target: at("input") }))).toBeNull();
    expect(turnSyncKeyAnswer(key({ key: "Escape", target: at("input") }))).toBeNull();
  });

  it("leaves Enter on a button to the button, and Shift+Enter to the editor", () => {
    expect(turnSyncKeyAnswer(key({ target: at("button") }))).toBeNull();
    expect(turnSyncKeyAnswer(key({ shiftKey: true }))).toBeNull();
  });
});

/**
 * Where `ChatView` hands a turn to the gate (`turnSyncGateSlot`). Ways this could fail, written
 * before the code: a second Send before the gate's lazy chunk loads replaces the first, so the
 * first message is lost; or both go through, so two messages send; a turn queued in one thread
 * goes through another thread's gate; a turn after the route moved on is dropped for the old
 * thread's queued one; a hold once the gate is there skips it.
 */
describe("turnSyncGateSlot", () => {
  /** A gate that holds what it is given, in order. */
  const gate = () => {
    const held: Array<() => void> = [];
    return { held, handle: { hold: (send: () => void) => void held.push(send) } };
  };

  it("keeps the first of two Sends made before the gate mounts, and holds only it", () => {
    const slot = turnSyncGateSlot(() => "thread-a");
    const first = vi.fn();
    const second = vi.fn();
    slot.hold(first, false, "thread-a");
    slot.hold(second, false, "thread-a");
    const { held, handle } = gate();
    slot.register(handle);
    expect(held).toEqual([first]);
  });

  it("holds a turn of the thread shown now, not one queued in a thread left before", () => {
    let route = "thread-a";
    const slot = turnSyncGateSlot(() => route);
    const left = vi.fn();
    const shown = vi.fn();
    slot.hold(left, false, "thread-a");
    route = "thread-b";
    slot.hold(shown, false, "thread-b");
    const { held, handle } = gate();
    slot.register(handle);
    expect(held).toEqual([shown]);
  });

  it("drops a queued turn when the gate that mounts is another thread's", () => {
    let route = "thread-a";
    const slot = turnSyncGateSlot(() => route);
    slot.hold(vi.fn(), false, "thread-a");
    route = "thread-b";
    const { held, handle } = gate();
    slot.register(handle);
    expect(held).toEqual([]);
  });

  it("hands a turn straight to a mounted gate, and queues again once it is gone", () => {
    const slot = turnSyncGateSlot(() => "thread-a");
    const { held, handle } = gate();
    slot.register(handle);
    const first = vi.fn();
    slot.hold(first, false, "thread-a");
    expect(held).toEqual([first]);
    slot.register(null);
    const second = vi.fn();
    slot.hold(second, false, "thread-a");
    expect(held).toEqual([first]);
    slot.register(handle);
    expect(held).toEqual([first, second]);
  });
});
