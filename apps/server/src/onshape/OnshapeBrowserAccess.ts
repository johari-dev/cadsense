import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  ONSHAPE_API_BASE_PATH,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  OnshapeAccount,
  OnshapeBrowserRefusedError,
  OnshapeBrowserUnavailableError,
  type OnshapeConnectionError,
  OnshapeNetworkError,
  OnshapeResponseError,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OnshapeAccess, OnshapeAccessDoubt, OnshapeAccessKind } from "./OnshapeAccess.ts";
import {
  OnshapeRelayGone,
  OnshapeRelayUnanswered,
  OnshapeRelayWrongUser,
  type OnshapeBrowserSession,
} from "./OnshapeTransport.ts";

export const BROWSER_SESSION_ACCESS_KIND = "browser-session";

/**
 * The browser an operation was started from, as the id of its relay. A job inherits it from the
 * request that started it, so a sync that runs on after its request answered is still bound to it.
 * Null: no starting browser is known, and `open` asks every relay, most recent first.
 *
 * Nothing in the request path provides it yet, so every operation runs with null. Only tests set
 * it. Binding a page's requests to its own relay comes with the page credential that records the
 * relay of the host that asked for it.
 */
export const OnshapeInitiatingBrowser = Context.Reference<string | null>(
  "@cadsense/server/onshape/OnshapeInitiatingBrowser",
  { defaultValue: () => null },
);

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
/** Who a signed-in tab is, from its `sessioninfo` answer, as far as Onshape said. */
const decodeAccount = Schema.decodeUnknownOption(OnshapeAccount);
const decodeAccountId = Schema.decodeUnknownOption(Schema.Struct({ id: OnshapeAccount.fields.id }));
const isRelayGone = Schema.is(OnshapeRelayGone);
const isRelayWrongUser = Schema.is(OnshapeRelayWrongUser);
const isRelayUnanswered = Schema.is(OnshapeRelayUnanswered);

const doubt = (
  reason: OnshapeAccessDoubt["reason"],
  error: OnshapeConnectionError,
): OnshapeAccessDoubt => ({ reason, error });

/**
 * The browser session: Onshape through a browser tab's signed-in session, by way of the relays
 * the server holds (`OnshapeBrowserSession`). Onshape meters none of its calls, so the importer
 * reads every studio through it (`fetchProfile` "unmetered"), and its calls count on the built-in
 * connection's row, never on a key.
 *
 * One browser, one account. `open` asks a browser Onshape's `sessioninfo`, through that browser
 * only, to learn whether it is signed in and as whom. That answer is the one account check: the
 * user id a relay reports by itself (`OnshapeSessionRelayStatus.userId`) is not read here, and
 * is only what the relay holds a bound call against. Which browsers `open` asks:
 *
 * - The operation was started from an extension page whose browser is known
 *   (`OnshapeInitiatingBrowser`, which nothing in the request path sets yet): that browser alone. Whatever it answers, no other browser is
 *   asked, so the operation never runs as another browser's account. Its doubts go to
 *   `decideAccess` like any other, and the project's mode says what follows.
 * - Else (the desktop app, or a page whose browser is not known): the browsers there now
 *   (`relays`, most recent first), in turn, until one says it is signed in and as whom.
 *
 * The access it offers is bound to that browser, and to that user: every call of the operation
 * goes to that browser (`executeOn`), and runs only while it is signed in as that user. When that
 * browser goes away, or signs in as someone else, the call fails
 * (`OnshapeBrowserUnavailableError` "gone" or "wrong-user") and the operation with it: it never
 * goes on in another browser or on a key.
 *
 * What `open` offers, by what it finds, in this order:
 *
 * - Not `https://cad.onshape.com`, which is all a relay serves (`allowedOnshapeCall`), or no
 *   relay: no access, "no-browser".
 * - A browser signed in, as an account Onshape names: the access, bound to it and that user. A
 *   browser before it that could not say goes unused.
 * - The starting browser has gone: no access, "gone".
 * - None signed in, one signed out: the access, bound to that browser and no user, with the doubt
 *   "signed-out". A signed-out tab can list a public document and is then refused its geometry.
 * - Else the first browser's own doubt: it did not answer in `SESSION_CHECK_DEADLINE`
 *   ("not-answering"), Onshape limited it ("rate-limited"), or it failed some other way, a 5xx
 *   or a sign-in that names no account ("failed").
 * - Else browsers with no Onshape tab, or gone: no access, "no-tab" or "no-browser".
 *
 * Onshape's refusal of a call through it (401 or 403) is the browser's own error,
 * `OnshapeBrowserRefusedError`, with the account it was refused: the user signs in, there is no
 * key to check.
 *
 * `ready` is whether the server holds a relay, and makes the built-in connection's row the first
 * time it does.
 */
export const makeBrowserAccessKind = (deps: {
  readonly session: OnshapeBrowserSession["Service"];
  readonly ready: Effect.Effect<boolean>;
}): OnshapeAccessKind => {
  /** The access bound to the browser of `relayId`, acting as `account` when it is known. */
  const boundTo = (relayId: string, account: OnshapeAccount | null): OnshapeAccess => ({
    kind: BROWSER_SESSION_ACCESS_KIND,
    account,
    holder: JSON.stringify([relayId, account?.id ?? null]),
    meter: { connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID, budget: false },
    fetchProfile: "unmetered",
    send: (request) =>
      deps.session
        .executeOn({ relayId, ...(account === null ? {} : { userId: account.id }) }, request)
        .pipe(
          Effect.mapError((error) =>
            isRelayGone(error)
              ? new OnshapeBrowserUnavailableError({ reason: "gone" })
              : isRelayWrongUser(error)
                ? new OnshapeBrowserUnavailableError({ reason: "wrong-user" })
                : // The browser may still be there: it was too slow to say who it is.
                  isRelayUnanswered(error)
                  ? new OnshapeBrowserUnavailableError({ reason: "not-answering" })
                  : error,
          ),
          // Onshape refused this account the call. There is no key to check: the user must
          // sign in, as someone who may open the document.
          Effect.flatMap((response) =>
            response.status === 401 || response.status === 403
              ? Effect.fail(new OnshapeBrowserRefusedError(account === null ? {} : { account }))
              : Effect.succeed(response),
          ),
        ),
  });
  const noBrowser = {
    access: null,
    doubt: doubt("no-browser", new OnshapeBrowserUnavailableError({ reason: "no-browser" })),
  } as const;
  return {
    kind: BROWSER_SESSION_ACCESS_KIND,
    open: Effect.fn("OnshapeBrowserAccess.open")(function* (_choice, { host, ask }) {
      if (host !== ONSHAPE_PUBLIC_STACK_ORIGIN || !(yield* deps.ready)) return noBrowser;
      let signedOut: OnshapeAccess | null = null;
      // The first browser that could not say who it is, and why.
      let unsure: OnshapeAccessDoubt | null = null;
      let noTab = false;
      const initiating = yield* OnshapeInitiatingBrowser;
      // The browser that started the operation alone, or, with none known, every one there now.
      // `executeOn` finds out by itself whether the starting browser is still there.
      const relayIds =
        initiating === null ? (yield* deps.session.relays).map((relay) => relay.id) : [initiating];
      for (const relayId of relayIds) {
        const unbound = boundTo(relayId, null);
        const session = yield* ask(unbound, { path: SESSION_PATH, query: "" }).pipe(
          // A tab that does not answer in time cannot, for this operation.
          Effect.timeoutOrElse({
            duration: SESSION_CHECK_DEADLINE,
            orElse: () =>
              Effect.fail(new OnshapeBrowserUnavailableError({ reason: "not-answering" })),
          }),
          Effect.result,
        );
        if (session._tag === "Success") {
          if (session.success.status !== 200) {
            signedOut ??= unbound;
            continue;
          }
          const body = session.success.body;
          const account = Option.getOrNull(
            Option.orElse(decodeAccount(body), () => decodeAccountId(body)),
          );
          if (account !== null) return { access: boundTo(relayId, account), doubt: null };
          // Signed in, it says, and not as whom: the operation could not be bound to its
          // account, so a sign-in as someone else part way would go unnoticed.
          unsure ??= doubt("failed", new OnshapeNetworkError());
          continue;
        }
        const error = session.failure;
        switch (error._tag) {
          case "OnshapeResponseError":
            if (error.reason === "no-browser-tab") noTab = true;
            else unsure ??= doubt("failed", error);
            continue;
          case "OnshapeBrowserUnavailableError":
            // This browser went away while it was asked. Another may be there, unless it was
            // the one the operation started in.
            if (error.reason !== "gone") unsure ??= doubt("not-answering", error);
            else if (initiating !== null) unsure ??= doubt("gone", error);
            continue;
          case "OnshapeRateLimitError":
            unsure ??= doubt("rate-limited", error);
            continue;
          // Onshape refused the tab's session itself: it is signed out.
          case "OnshapeBrowserRefusedError":
            signedOut ??= unbound;
            continue;
          default:
            unsure ??= doubt("failed", error);
            continue;
        }
      }
      if (signedOut !== null)
        return {
          access: signedOut,
          doubt: doubt("signed-out", new OnshapeBrowserUnavailableError({ reason: "no-browser" })),
        };
      if (unsure !== null) return { access: null, doubt: unsure };
      return noTab
        ? {
            access: null,
            doubt: doubt("no-tab", new OnshapeResponseError({ reason: "no-browser-tab" })),
          }
        : noBrowser;
    }),
  };
};
