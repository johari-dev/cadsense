/**
 * What the app tells the extension page that frames it about its server, decided without React
 * so it can be tested on its own. `EmbedServerReport` runs it and sends what it says.
 *
 *   const next = serverReport(state, connected, Date.now());
 *   state = next.state;
 *   if (next.report) send(next.report);
 *   if (next.lookAgainAt !== null) ask again at that time, unless `connected` changes first
 *
 * - "connected" once, the first time the app has its connection.
 * - "lost" once for each time the connection then goes and stays gone for
 *   `SERVER_LOST_AFTER_MS`. Before the app first connected it says nothing: the extension page
 *   has its own limit for an app that never starts.
 */

/**
 * How long the connection must be gone before the app says so. The app reconnects by itself: 3
 * and 7 seconds after a drop, then at 15 (`RETRY_DELAYS_MS` in the client runtime's
 * `connection/supervisor.ts`). A connection that is back at either of the first two needs
 * nothing from the extension, so this waits them both out. It does not wait for the third: a
 * server on this computer that refused two tries is closed, or has moved to another port.
 */
export const SERVER_LOST_AFTER_MS = 10_000;

export interface ServerReportState {
  /** Whether the app has connected at least once, and said so. */
  readonly started: boolean;
  /** When the connection went, while it is gone. */
  readonly goneSince: number | null;
  /** Whether this outage was reported. */
  readonly reported: boolean;
}

export const initialServerReportState: ServerReportState = {
  started: false,
  goneSince: null,
  reported: false,
};

export function serverReport(
  state: ServerReportState,
  connected: boolean,
  now: number,
): {
  readonly state: ServerReportState;
  /** What to tell the extension page now, if anything. */
  readonly report: "connected" | "lost" | null;
  /** When to ask again with the same `connected`: the moment a wait ends. Null when none runs. */
  readonly lookAgainAt: number | null;
} {
  if (connected)
    return {
      state: { started: true, goneSince: null, reported: false },
      report: state.started ? null : "connected",
      lookAgainAt: null,
    };
  if (!state.started || state.reported) return { state, report: null, lookAgainAt: null };
  const goneSince = state.goneSince ?? now;
  const lostAt = goneSince + SERVER_LOST_AFTER_MS;
  return now >= lostAt
    ? { state: { ...state, goneSince, reported: true }, report: "lost", lookAgainAt: null }
    : { state: { ...state, goneSince }, report: null, lookAgainAt: lostAt };
}
