/**
 * Where `ChatView` hands a sidebar turn to the gate (`TurnSyncGate`). It imports nothing, so the
 * desktop's first chunk can carry it while the gate and its logic load lazily.
 */

/** What `ChatView` asks of the gate: hold a message's send until the check settles. */
export interface TurnSyncGateHandle {
  /**
   * Holds `send` while the gate checks Onshape, asks and syncs, and calls it at most once: never
   * after the gate is gone. `steering`: the message joins a reply that runs, so it is never
   * checked. While a question is open, a second Send means Yes; while a check or sync runs, it
   * does nothing.
   */
  readonly hold: (send: () => void, steering: boolean) => void;
}

/**
 * The gate's chunk loads lazily, so a turn sent before it mounts waits here for the gate of its
 * own thread (`currentThreadKey` when the gate registers), and no turn skips the check. A second
 * Send of the same thread before then does nothing, as a second Send does while the mounted gate
 * checks: the first message stays held. A Send in another thread replaces the turn queued in the
 * thread left, which could never go.
 */
export function turnSyncGateSlot(currentThreadKey: () => string | null) {
  let gate: TurnSyncGateHandle | null = null;
  let queued: {
    readonly threadKey: string;
    readonly hold: (ready: TurnSyncGateHandle) => void;
  } | null = null;
  return {
    /** The gate once it is mounted, and null once it is gone. */
    register: (handle: TurnSyncGateHandle | null) => {
      gate = handle;
      const waiting = queued;
      if (handle === null || waiting === null) return;
      queued = null;
      if (waiting.threadKey === currentThreadKey()) waiting.hold(handle);
    },
    /**
     * Holds a turn's `send` in the gate, or until the gate of thread `threadKey` mounts. A gate
     * that goes away (another thread or project, or the view closing) never calls `send`.
     */
    hold: (send: () => void, steering: boolean, threadKey: string) => {
      if (gate !== null) return gate.hold(send, steering);
      if (queued?.threadKey === threadKey) return;
      queued = { threadKey, hold: (ready) => ready.hold(send, steering) };
    },
  };
}
