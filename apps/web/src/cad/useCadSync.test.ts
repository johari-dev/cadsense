/**
 * Starting a project's CAD operations and awaiting their end (`useCadSync`), which the panel's
 * Sync button and the sidebar's sync before a message share.
 *
 * Ways this can fail, written before the code:
 *
 * 1. `settled` never resolves: the outcome arrives in a render after the start, and nothing
 *    matches it to the operation.
 * 2. It resolves for the outcome of another operation, such as a catalog refresh or a sync the
 *    button started, so a message sends before its own sync ended.
 * 3. An outcome that arrived before the start's answer (a fast sync) is missed, and the message
 *    waits for good.
 * 4. It resolves twice, or a second render with the same outcome resolves another waiter.
 * 5. A refused start reads as started, so a caller waits on an outcome that never comes.
 * 6. The project it resolves with is the one from before the sync, so a caller compares the
 *    old version with itself.
 */
import {
  CadProjectState,
  CadSnapshotId,
  CadUserOperationError,
  EnvironmentId,
  OnshapeElementId,
  OrchestrationProjectShell,
} from "@cadsense/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../test/reactHookHarness";

const start = vi.hoisted(() => vi.fn());
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../test/reactHookHarness");
  return { ...actual, useEffect: reactHookHarness.useEffect, useRef: reactHookHarness.useRef };
});
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});
vi.mock("../state/onshapeProjects", () => ({
  onshapeProjectEnvironment: { startCadOperation: "start" },
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => start }));
import { useCadSync } from "./useCadSync";

const decodeProject = Schema.decodeUnknownSync(OrchestrationProjectShell);
const decodeCad = Schema.decodeUnknownSync(CadProjectState);
const operationId = CadSnapshotId.make("00000000-0000-4000-8000-00000000000a");
const otherId = CadSnapshotId.make("00000000-0000-4000-8000-00000000000b");
const root = {
  elementId: OnshapeElementId.make("d".repeat(24)),
  kind: "assembly",
  configuration: "default",
} as const;
const project = (lastOutcome: unknown = null, microversion = "f") => ({
  ...decodeProject({
    id: "use-cad-sync",
    title: "Bracket",
    workspaceRoot: "C:/use-cad-sync",
    defaultModelSelection: null,
    createdAt: "2026-09-05T00:00:00Z",
    updatedAt: "2026-09-05T00:00:00Z",
  }),
  cad: decodeCad({
    enabled: true,
    roots: [
      {
        rootId: "1".repeat(64),
        ...root,
        current: {
          snapshotId: "00000000-0000-4000-8000-000000000001",
          microversionId: microversion.repeat(24),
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
    catalog: null,
  }),
  environmentId: EnvironmentId.make("test"),
});
const outcome = (id = operationId, status = "succeeded") => ({
  operationId: id,
  kind: "sync",
  status,
  completedAt: "2026-09-05T00:01:00Z",
  reason: null,
});
const render = (shown: ReturnType<typeof project>) => {
  hooks.beginRender();
  return useCadSync(shown);
};
/** Whether `promise` has resolved, after queued work ran. */
const resolved = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return done;
};

describe("useCadSync", () => {
  beforeEach(() => {
    hooks.reset();
    start.mockReset();
    start.mockResolvedValue(AsyncResult.success({ operationId }));
  });

  it("resolves a started sync with its own outcome and the project then (1, 2, 6)", async () => {
    const started = await render(project()).sync(root);
    expect(start).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("test"),
      input: { projectId: "use-cad-sync", kind: "sync", root },
    });
    if (started.kind !== "started") return expect.unreachable();
    render(project(outcome(otherId)));
    expect(await resolved(started.settled)).toBe(false);
    const after = project(outcome(), "e");
    render(after);
    const settled = await started.settled;
    expect(settled.outcome.operationId).toBe(operationId);
    expect(settled.project).toBe(after);
  });

  it("resolves at once when the outcome came before the start's answer (3)", async () => {
    const fast = project(outcome());
    const started = await render(fast).sync(root);
    if (started.kind !== "started") return expect.unreachable();
    expect(await resolved(started.settled)).toBe(true);
  });

  it("resolves once, and a later start waits for its own outcome (4)", async () => {
    const first = await render(project()).sync(root);
    const shown = project(outcome());
    render(shown);
    start.mockResolvedValue(AsyncResult.success({ operationId: otherId }));
    const second = await render(shown).sync(root);
    if (first.kind !== "started" || second.kind !== "started") return expect.unreachable();
    expect(await resolved(first.settled)).toBe(true);
    render(shown);
    expect(await resolved(second.settled)).toBe(false);
  });

  it("returns a refused start as refused (5)", async () => {
    start.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new CadUserOperationError({ reason: "busy" }))),
    );
    expect((await render(project()).discover()).kind).toBe("refused");
  });
});
