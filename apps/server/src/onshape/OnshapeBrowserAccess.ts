import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  ONSHAPE_API_BASE_PATH,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  OnshapeBrowserUnavailableError,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";

import type { OnshapeAccess, OnshapeAccessKind } from "./OnshapeAccess.ts";
import type { OnshapeBrowserSession } from "./OnshapeTransport.ts";

export const BROWSER_SESSION_ACCESS_KIND = "browser-session";

/** Onshape's own sign-in check: 200 with the user when signed in, 204 for a visitor. */
const SESSION_PATH = `${ONSHAPE_API_BASE_PATH}/users/sessioninfo`;
/**
 * How long `open` waits for a tab to answer the sign-in check. A relayed call has a minute
 * (`RELAYED_READ_DEADLINE`), which a tab that takes a call and never answers (a frozen background
 * tab) would add to every operation. Five seconds:
 *
 * - The check is a GET with a small answer. Through a real tab it took 148 ms, and the relayed
 *   calls of that run took 52 ms to 1.2 s (the host log of an e2e run), so five seconds is about
 *   four times the slowest and thirty times the check itself.
 * - What it costs when it is wrong: a tab busy enough to take longer (one relayed call took 17
 *   seconds) loses that one operation to the next access, 1 to 7 metered calls on a key, and the
 *   next operation asks the tab again.
 */
const SESSION_CHECK_DEADLINE = "5 seconds";

/**
 * The browser session: Onshape through a browser tab's signed-in session, by way of the relays
 * the server holds (`OnshapeBrowserSession`). Onshape meters none of its calls, so the importer
 * reads every studio through it (`fetchProfile` "unmetered"), and its calls count on the built-in
 * connection's row, never on a key.
 *
 * `open` offers it for documents on `https://cad.onshape.com` only, which is all a relay serves
 * (`allowedOnshapeCall`), and asks the tab Onshape's `sessioninfo`: a signed-out tab can list a
 * public document and is then refused its geometry, so it is offered with the doubt
 * "signed-out". `ready` is whether the server holds a relay, and makes the built-in connection's
 * row the first time it does.
 */
export const makeBrowserAccessKind = (deps: {
  readonly session: OnshapeBrowserSession["Service"];
  readonly ready: Effect.Effect<boolean>;
}): OnshapeAccessKind => {
  const access: OnshapeAccess = {
    kind: BROWSER_SESSION_ACCESS_KIND,
    account: null,
    meter: { connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID, budget: false },
    fetchProfile: "unmetered",
    send: (request) => deps.session.execute(request),
  };
  const noBrowser = {
    access: null,
    doubt: {
      reason: "no-browser",
      error: new OnshapeBrowserUnavailableError({ reason: "no-browser" }),
    },
  } as const;
  return {
    kind: BROWSER_SESSION_ACCESS_KIND,
    open: Effect.fn("OnshapeBrowserAccess.open")(function* (_choice, { host, ask }) {
      if (host !== ONSHAPE_PUBLIC_STACK_ORIGIN || !(yield* deps.ready)) return noBrowser;
      return yield* ask(access, { path: SESSION_PATH, query: "" }).pipe(
        // A tab that does not answer in time cannot, for this operation.
        Effect.timeoutOrElse({
          duration: SESSION_CHECK_DEADLINE,
          orElse: () =>
            Effect.fail(new OnshapeBrowserUnavailableError({ reason: "not-answering" })),
        }),
        Effect.map((session) =>
          session.status === 200
            ? { access, doubt: null }
            : {
                access,
                doubt: {
                  reason: "signed-out" as const,
                  error: new OnshapeBrowserUnavailableError({ reason: "no-browser" }),
                },
              },
        ),
        Effect.catch((error) =>
          Effect.succeed({
            access: null,
            doubt: {
              reason:
                error._tag === "OnshapeRateLimitError"
                  ? ("rate-limited" as const)
                  : error._tag === "OnshapeResponseError" && error.reason === "no-browser-tab"
                    ? ("no-tab" as const)
                    : error._tag === "OnshapeBrowserUnavailableError" &&
                        error.reason === "not-answering"
                      ? ("not-answering" as const)
                      : error._tag === "OnshapeInvalidCredentialsError" ||
                          error._tag === "OnshapeInsufficientPermissionsError"
                        ? ("signed-out" as const)
                        : ("failed" as const),
              error,
            },
          }),
        ),
      );
    }),
  };
};
