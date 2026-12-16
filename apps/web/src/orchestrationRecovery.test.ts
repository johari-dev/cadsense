import { describe, expect, it } from "vite-plus/test";

import {
  createOrchestrationRecoveryCoordinator,
  deriveReplayRetryDecision,
} from "./orchestrationRecovery";

const bootstrapped = (snapshotSequence: number) => {
  const coordinator = createOrchestrationRecoveryCoordinator();
  coordinator.beginSnapshotRecovery("bootstrap");
  coordinator.completeSnapshotRecovery(snapshotSequence);
  return coordinator;
};

describe("orchestration recovery coordinator", () => {
  it("defers events until the first snapshot lands, then asks for a replay of what it missed", () => {
    const coordinator = createOrchestrationRecoveryCoordinator();
    expect(coordinator.classifyDomainEvent(4)).toBe("defer");
    expect(coordinator.beginSnapshotRecovery("bootstrap")).toBe(true);
    expect(coordinator.classifyDomainEvent(5)).toBe("defer");
    // The snapshot covers sequence 3; events 4 and 5 arrived meanwhile.
    expect(coordinator.completeSnapshotRecovery(3)).toBe(true);
    expect(coordinator.getState()).toMatchObject({
      latestSequence: 3,
      highestObservedSequence: 5,
      bootstrapped: true,
      pendingReplay: false,
      inFlight: null,
    });
  });

  it("needs no replay when nothing arrived while the snapshot loaded", () => {
    const coordinator = createOrchestrationRecoveryCoordinator();
    coordinator.beginSnapshotRecovery("bootstrap");
    expect(coordinator.completeSnapshotRecovery(7)).toBe(false);
    expect(coordinator.getState()).toMatchObject({ latestSequence: 7, highestObservedSequence: 7 });
  });

  it("never moves the applied sequence back for an older snapshot", () => {
    const coordinator = bootstrapped(10);
    coordinator.beginSnapshotRecovery("resubscribe");
    coordinator.completeSnapshotRecovery(4);
    expect(coordinator.getState().latestSequence).toBe(10);
  });

  it("applies the next event, ignores old ones, and recovers on a gap", () => {
    const coordinator = bootstrapped(10);
    expect(coordinator.classifyDomainEvent(10)).toBe("ignore");
    expect(coordinator.classifyDomainEvent(11)).toBe("apply");
    expect(coordinator.classifyDomainEvent(13)).toBe("recover");
    expect(coordinator.getState().pendingReplay).toBe(true);
  });

  it("applies a batch in sequence order, skipping events already applied", () => {
    const coordinator = bootstrapped(10);
    const applied = coordinator.markEventBatchApplied([
      { sequence: 12 },
      { sequence: 9 },
      { sequence: 11 },
    ]);
    expect(applied.map((event) => event.sequence)).toEqual([11, 12]);
    expect(coordinator.getState().latestSequence).toBe(12);
    expect(coordinator.markEventBatchApplied([{ sequence: 12 }])).toEqual([]);
  });

  it("runs one recovery at a time and remembers a request made meanwhile", () => {
    const coordinator = bootstrapped(10);
    expect(coordinator.beginReplayRecovery("sequence-gap")).toBe(true);
    expect(coordinator.beginReplayRecovery("sequence-gap")).toBe(false);
    expect(coordinator.beginSnapshotRecovery("resubscribe")).toBe(false);
    coordinator.markEventBatchApplied([{ sequence: 11 }]);
    expect(coordinator.completeReplayRecovery()).toEqual({
      replayMadeProgress: true,
      shouldReplay: true,
    });
    // The remembered request is spent: a replay that finds nothing ends the loop.
    expect(coordinator.beginReplayRecovery("sequence-gap")).toBe(true);
    expect(coordinator.completeReplayRecovery()).toEqual({
      replayMadeProgress: false,
      shouldReplay: false,
    });
  });

  it("keeps asking for a replay while an observed event is still ahead", () => {
    const coordinator = bootstrapped(10);
    coordinator.classifyDomainEvent(13);
    coordinator.beginReplayRecovery("sequence-gap");
    coordinator.markEventBatchApplied([{ sequence: 11 }]);
    expect(coordinator.completeReplayRecovery().shouldReplay).toBe(true);
  });

  it("refuses a replay before bootstrap and after a failed replay until a snapshot lands", () => {
    const coordinator = createOrchestrationRecoveryCoordinator();
    expect(coordinator.beginReplayRecovery("sequence-gap")).toBe(false);
    coordinator.beginSnapshotRecovery("bootstrap");
    coordinator.completeSnapshotRecovery(1);
    coordinator.beginReplayRecovery("sequence-gap");
    coordinator.failReplayRecovery();
    expect(coordinator.classifyDomainEvent(2)).toBe("defer");
    expect(coordinator.beginReplayRecovery("replay-failed")).toBe(false);
    expect(coordinator.beginSnapshotRecovery("replay-failed")).toBe(true);
  });

  it("hands out state copies that later changes do not reach", () => {
    const coordinator = bootstrapped(1);
    coordinator.beginReplayRecovery("sequence-gap");
    const before = coordinator.getState();
    coordinator.completeReplayRecovery();
    expect(before.inFlight).toEqual({ kind: "replay", reason: "sequence-gap" });
  });
});

describe("deriveReplayRetryDecision", () => {
  const frontier = { latestSequence: 5, highestObservedSequence: 8 };
  const stalled = { replayMadeProgress: false, shouldReplay: true };
  const decide = (
    previousTracker: Parameters<typeof deriveReplayRetryDecision>[0]["previousTracker"],
  ) =>
    deriveReplayRetryDecision({
      previousTracker,
      completion: stalled,
      recoveryState: frontier,
      baseDelayMs: 100,
      maxNoProgressRetries: 3,
    });

  it("stops when no replay is needed and retries at once after progress", () => {
    const base = { previousTracker: null, recoveryState: frontier, baseDelayMs: 100 };
    expect(
      deriveReplayRetryDecision({
        ...base,
        completion: { replayMadeProgress: true, shouldReplay: false },
        maxNoProgressRetries: 3,
      }),
    ).toEqual({ shouldRetry: false, delayMs: 0, tracker: null });
    expect(
      deriveReplayRetryDecision({
        ...base,
        completion: { replayMadeProgress: true, shouldReplay: true },
        maxNoProgressRetries: 3,
      }),
    ).toEqual({ shouldRetry: true, delayMs: 0, tracker: null });
  });

  it("backs off exponentially on a stalled frontier and gives up past the limit", () => {
    const first = decide(null);
    expect(first).toMatchObject({ shouldRetry: true, delayMs: 100, tracker: { attempts: 1 } });
    const second = decide(first.tracker);
    expect(second).toMatchObject({ shouldRetry: true, delayMs: 200, tracker: { attempts: 2 } });
    const third = decide(second.tracker);
    expect(third).toMatchObject({ shouldRetry: true, delayMs: 400, tracker: { attempts: 3 } });
    expect(decide(third.tracker)).toEqual({ shouldRetry: false, delayMs: 0, tracker: null });
  });

  it("restarts the count when the frontier moved since the last stalled attempt", () => {
    expect(decide({ attempts: 3, latestSequence: 4, highestObservedSequence: 8 })).toMatchObject({
      shouldRetry: true,
      delayMs: 100,
      tracker: { attempts: 1 },
    });
  });
});
