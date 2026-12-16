import { describe, expect, it } from "vite-plus/test";

import {
  deriveActiveWorkStartedAt,
  formatDuration,
  formatElapsed,
  isLatestTurnSettled,
} from "./orchestrationTiming.ts";

describe("formatDuration", () => {
  it("picks the unit from the size of the duration", () => {
    expect(formatDuration(1)).toBe("1ms");
    expect(formatDuration(999)).toBe("999ms");
    expect(formatDuration(1_000)).toBe("1.0s");
    expect(formatDuration(1_540)).toBe("1.5s");
    expect(formatDuration(12_400)).toBe("12s");
    expect(formatDuration(60_000)).toBe("1m");
    expect(formatDuration(61_400)).toBe("1m 1s");
    expect(formatDuration(3_725_000)).toBe("62m 5s");
  });

  it("never shows a value that rounding pushed past its own unit", () => {
    expect(formatDuration(999.6)).toBe("1.0s");
    expect(formatDuration(9_960)).toBe("10s");
    expect(formatDuration(59_600)).toBe("1m");
    expect(formatDuration(119_600)).toBe("2m");
  });

  it("shows sub-millisecond work as 1ms and invalid input as 0ms", () => {
    expect(formatDuration(0)).toBe("1ms");
    expect(formatDuration(0.2)).toBe("1ms");
    expect(formatDuration(-5)).toBe("0ms");
    expect(formatDuration(Number.NaN)).toBe("0ms");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0ms");
  });
});

describe("formatElapsed", () => {
  it("formats the gap between two timestamps", () => {
    expect(formatElapsed("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:02.500Z")).toBe("2.5s");
  });

  it("returns null without an end, for unparseable dates, or when the end is earlier", () => {
    expect(formatElapsed("2026-01-01T00:00:00.000Z", undefined)).toBeNull();
    expect(formatElapsed("not a date", "2026-01-01T00:00:00.000Z")).toBeNull();
    expect(formatElapsed("2026-01-01T00:00:00.000Z", "nope")).toBeNull();
    expect(formatElapsed("2026-01-01T00:00:02.000Z", "2026-01-01T00:00:01.000Z")).toBeNull();
  });
});

describe("turn settling", () => {
  const completed = {
    turnId: "t1",
    startedAt: "2026-01-01T00:00:00Z",
    completedAt: "2026-01-01T00:01:00Z",
  };
  const open = { ...completed, completedAt: null };

  it("treats a completed turn as settled unless the session is still running", () => {
    expect(isLatestTurnSettled(completed, null)).toBe(true);
    expect(isLatestTurnSettled(completed, { orchestrationStatus: "ready" })).toBe(true);
    expect(isLatestTurnSettled(completed, { orchestrationStatus: "running" })).toBe(false);
  });

  it("treats a missing, unstarted or uncompleted turn as unsettled", () => {
    expect(isLatestTurnSettled(null, null)).toBe(false);
    expect(isLatestTurnSettled({ ...completed, startedAt: null }, null)).toBe(false);
    expect(isLatestTurnSettled(open, { orchestrationStatus: "ready" })).toBe(false);
  });

  it("times active work from the open turn, else from the pending send", () => {
    const sendStartedAt = "2026-01-01T00:02:00Z";
    expect(deriveActiveWorkStartedAt(open, null, sendStartedAt)).toBe(open.startedAt);
    expect(deriveActiveWorkStartedAt(completed, null, sendStartedAt)).toBe(sendStartedAt);
    expect(deriveActiveWorkStartedAt(null, null, sendStartedAt)).toBe(sendStartedAt);
    expect(deriveActiveWorkStartedAt(completed, null, null)).toBeNull();
  });
});
