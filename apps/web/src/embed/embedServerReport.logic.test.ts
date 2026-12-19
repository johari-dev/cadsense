/**
 * What the app tells the extension page around it about its server: "connected" once, and "lost"
 * when the connection has been gone for a while.
 *
 * Ways this can fail, written before the code:
 *
 * 1. The app never says it connected. The extension page then takes a working app for one that
 *    failed to start.
 * 2. It says "connected" again at each reconnect, or says "lost" before it ever connected, so a
 *    slow start reads as a server that went away and the page starts over, again and again.
 * 3. A blip is reported: the connection drops and is back at one of the app's own first two
 *    retries (3 and 7 seconds after the drop). The page starts over and the user loses their
 *    place for nothing.
 * 4. A server that is gone is not reported, or only once the connection is back, so the frame
 *    stays dead.
 * 5. One outage is reported more than once: at each change of the connection's phase while it
 *    reconnects, or each time the function is asked. The page asks the host again and again.
 * 6. After a recovery, the next outage is not reported, or its time counts from the first one.
 * 7. The function gives no time to look again while it waits, or one in the past, or reports
 *    when a timer comes early.
 */
import { describe, expect, it } from "vite-plus/test";

import {
  initialServerReportState,
  SERVER_LOST_AFTER_MS,
  serverReport,
  type ServerReportState,
} from "./embedServerReport.logic";

/** Runs `steps` in order, each a connection state at a time, and gives each step's result. */
const run = (steps: ReadonlyArray<readonly [connected: boolean, at: number]>) => {
  let state: ServerReportState = initialServerReportState;
  return steps.map(([connected, at]) => {
    const result = serverReport(state, connected, at);
    state = result.state;
    return { report: result.report, lookAgainAt: result.lookAgainAt };
  });
};
const reports = (steps: ReadonlyArray<readonly [boolean, number]>) =>
  run(steps).map(({ report }) => report);

describe("serverReport", () => {
  it("1, 2: says connected once, when the app first connects", () => {
    expect(
      reports([
        [false, 0],
        [false, 60_000],
        [true, 61_000],
        [true, 62_000],
        [false, 70_000],
        [true, 73_000],
      ]),
    ).toEqual([null, null, "connected", null, null, null]);
  });

  it("2: says nothing of a server it never connected to, however long", () => {
    expect(run([[false, 0]])).toEqual([{ report: null, lookAgainAt: null }]);
    expect(
      reports([
        [false, 0],
        [false, SERVER_LOST_AFTER_MS * 10],
      ]),
    ).toEqual([null, null]);
  });

  it("3: says nothing of a connection that is back by the app's second retry", () => {
    for (const backAfter of [3_000, 7_000])
      expect(
        reports([
          [true, 0],
          [false, 100_000],
          [true, 100_000 + backAfter],
          // The timer set at the drop still fires.
          [true, 100_000 + SERVER_LOST_AFTER_MS],
        ]),
      ).toEqual(["connected", null, null, null]);
    // The app's first two retries come 3 and 7 seconds after a drop. This waits them both out.
    expect(SERVER_LOST_AFTER_MS).toBeGreaterThan(7_000);
  });

  it("4, 7: says lost once the connection has been gone for the whole time", () => {
    expect(
      run([
        [true, 0],
        [false, 100_000],
        // A timer that came early, and one that came on time.
        [false, 100_000 + SERVER_LOST_AFTER_MS - 1],
        [false, 100_000 + SERVER_LOST_AFTER_MS],
      ]),
    ).toEqual([
      { report: "connected", lookAgainAt: null },
      { report: null, lookAgainAt: 100_000 + SERVER_LOST_AFTER_MS },
      { report: null, lookAgainAt: 100_000 + SERVER_LOST_AFTER_MS },
      { report: "lost", lookAgainAt: null },
    ]);
  });

  it("5: says lost once for one outage, however often it is asked", () => {
    expect(
      reports([
        [true, 0],
        [false, 1_000],
        [false, 1_000 + SERVER_LOST_AFTER_MS],
        [false, 1_000 + SERVER_LOST_AFTER_MS + 1],
        [false, 1_000 + SERVER_LOST_AFTER_MS * 30],
      ]),
    ).toEqual(["connected", null, "lost", null, null]);
  });

  it("6: counts each outage from its own start", () => {
    const again = 500_000;
    expect(
      run([
        [true, 0],
        [false, 1_000],
        [false, 1_000 + SERVER_LOST_AFTER_MS],
        [true, 200_000],
        [false, again],
        [false, again + SERVER_LOST_AFTER_MS - 1],
        [false, again + SERVER_LOST_AFTER_MS],
      ]).map(({ report }) => report),
    ).toEqual(["connected", null, "lost", null, null, null, "lost"]);
  });
});
