/**
 * Awaiting a started CAD operation's end (`cadOperationWaiters`, behind `useCadSync`), which the
 * panel's Sync button and the sidebar's sync before a message share.
 *
 * Ways this can fail, written before the code:
 *
 * 1. It resolves for the outcome of another operation, so a message sends before its own sync
 *    ended. Or it never resolves once the outcome arrives in a later update.
 * 2. An outcome that arrived before the start's answer (a fast sync) is missed, and the message
 *    waits for good.
 * 3. It resolves twice, or a later update resolves another waiter with the same outcome.
 * 4. After a reconnect the project's last outcome is another operation's, so the wait never
 *    resolves, though the server kept the operation's own outcome on its root.
 * 5. The server kept no outcome of it at all (another sync of the same root replaced it), and
 *    the wait never resolves; or an outcome from before the ask reads as its end.
 * 6. The project it resolves with is the one from before the sync.
 *
 * A start the server refuses: `CadSyncButton.test.tsx`, "explains a sync the server refuses to
 * start", through the real hook.
 */
import { CadOperationId, type CadProjectState } from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cadOperationWaiters } from "./useCadSync";

const id = (last: string) => CadOperationId.make(`00000000-0000-4000-8000-00000000000${last}`);
const [A, B, C] = [id("a"), id("b"), id("c")];
const outcome = (operationId: CadOperationId): NonNullable<CadProjectState["lastOutcome"]> => ({
  operationId,
  kind: "sync",
  status: "succeeded",
  completedAt: "2026-09-05T00:01:00Z",
  reason: null,
});
/** A project as the waiters read it: the running operation, the last outcome, its root's last. */
const project = (shown: {
  readonly running?: CadOperationId;
  readonly last?: CadOperationId;
  readonly rootLast?: CadOperationId;
}) => ({
  cad: {
    operation: shown.running ? { operationId: shown.running } : null,
    lastOutcome: shown.last ? outcome(shown.last) : null,
    roots: shown.rootLast ? [{ lastOutcome: outcome(shown.rootLast) }] : [],
  },
});
type Shown = ReturnType<typeof project>;
/** Whether `promise` has resolved, after queued work ran. */
const resolved = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return done;
};
const none = new Set<CadOperationId>();

describe("awaiting a CAD operation's end", () => {
  it("resolves with its own outcome and the project then, once (1, 3, 6)", async () => {
    const waiters = cadOperationWaiters<Shown>();
    // B's outcome was there before the ask.
    const settled = waiters.wait(A, new Set([B]), project({ last: B }));
    waiters.update(project({ running: A, last: B }));
    expect(await resolved(settled)).toBe(false);
    const after = project({ last: A });
    waiters.update(after);
    expect(await settled).toEqual({ outcome: outcome(A), project: after });
    // A later wait on another operation is not settled by the same outcome.
    const second = waiters.wait(B, new Set([A]), after);
    waiters.update(after);
    expect(await resolved(second)).toBe(false);
  });

  it("resolves at once when the outcome came before the start's answer (2)", async () => {
    const settled = cadOperationWaiters<Shown>().wait(A, none, project({ last: A }));
    expect((await settled).outcome).toEqual(outcome(A));
  });

  it("recovers its own outcome from its root after another operation ended (4)", async () => {
    const waiters = cadOperationWaiters<Shown>();
    const settled = waiters.wait(A, none, project({ running: A }));
    // Reconnected: the desktop's discover B ended since. A's outcome stays on its root.
    waiters.update(project({ last: B, rootLast: A }));
    expect((await settled).outcome).toEqual(outcome(A));
  });

  it("settles with no outcome once it is over and the server kept none (5)", async () => {
    const waiters = cadOperationWaiters<Shown>();
    // B ended before the ask: it is not A's end, and A has not shown yet.
    const settled = waiters.wait(A, new Set([B]), project({ last: B, rootLast: B }));
    waiters.update(project({ last: B, rootLast: B }));
    expect(await resolved(settled)).toBe(false);
    // Reconnected after C, another sync of the same root, replaced A's outcome there.
    waiters.update(project({ last: C, rootLast: C }));
    expect((await settled).outcome).toBeNull();

    // Or the project showed A running, and now shows nothing of it.
    const seen = cadOperationWaiters<Shown>();
    const ended = seen.wait(A, none, project({ running: A }));
    seen.update(project({}));
    expect((await ended).outcome).toBeNull();
  });
});
