/**
 * The seam between an Onshape operation and the ways it can reach Onshape.
 *
 * An access is one way to reach Onshape for one account: a browser tab's signed-in session, an
 * API key. An operation (a catalog refresh, a CAD sync) runs on exactly one access, which
 * `OnshapeConnections.begin` chooses among the candidates in the order the project asks for, and
 * every later read of the operation goes through the `OnshapeOperation` handle `begin` returns.
 * Nothing outside this seam asks which kind of access an operation runs on: callers read what the
 * handle says (`fetchProfile`).
 *
 * A kind of access is an adapter (`OnshapeAccessKind`). Two exist: the browser session
 * (`OnshapeBrowserAccess.ts`) and an API key (in `OnshapeConnections.ts`). See "Adding an access
 * kind" in `apps/extension-poc/ARCHITECTURE.md` for what a new one implements.
 */
import type {
  OnshapeAccount,
  OnshapeConnectionError,
  OnshapeConnectionId,
  OnshapeFallbackReason,
} from "@cadsense/contracts";
import type * as Effect from "effect/Effect";

import type {
  OnshapeTransportFailure,
  OnshapeTransportRequest,
  OnshapeTransportResponse,
} from "./OnshapeTransport.ts";

/**
 * How the importer reads geometry through an access (`sourceGeometry` in
 * `OnshapeBulkAcquisition.ts`). "metered" spends as few calls as it can, with one 3MF export;
 * "unmetered" reads every Part Studio directly, 16 at a time, which is faster and would spend
 * hundreds of metered calls on a key.
 */
export type OnshapeFetchProfile = "metered" | "unmetered";

/**
 * Where an access's calls are counted: the saved connection whose yearly count each billed call
 * raises. With `budget`, that count is an allowance the server enforces: a call past the
 * connection's limit is refused before it is sent, and calls are reserved one at a time, so
 * operations running at once cannot spend past it together.
 */
export interface OnshapeAccessMeter {
  readonly connectionId: OnshapeConnectionId;
  /** The connection's name, for the operation's outcome, when it is one the user saved. */
  readonly name?: string;
  readonly budget: boolean;
}

/**
 * One way to reach Onshape for one account, bound for one operation. An adapter makes it
 * (`OnshapeAccessKind.open`). Everything else about the operation (signing, relays, which browser
 * and which Onshape user) is behind `send`.
 */
export interface OnshapeAccess {
  /**
   * A stable name of the kind, such as "browser-session" or "api-key". Cooldowns and refusals are
   * kept per kind and connection. When it is one of `OnshapeRoute` the operation's outcome names
   * it (`CadOperationApiCalls.route`).
   */
  readonly kind: string;
  /** The Onshape account the access acts as, when known. The outcome records it. */
  readonly account: OnshapeAccount | null;
  /**
   * Who Onshape answers through this access, as one string: for a browser its relay and the
   * account signed in there, for a key its connection. A refusal part way is remembered for
   * this holder only (`BROWSER_REFUSAL_MEMORY_MS`), so another account, or another browser, is
   * asked again.
   */
  readonly holder: string;
  /** Where its calls are counted, and whether that is an enforced budget. Null: nowhere. */
  readonly meter: OnshapeAccessMeter | null;
  /** How the importer should read geometry through it. */
  readonly fetchProfile: OnshapeFetchProfile;
  /**
   * Sends one request, as `OnshapeTransport.execute` does, with what the access adds (a
   * signature, a relay). A response comes back with its status, except that an access may fail
   * with its own `OnshapeConnectionError` for what only it can tell: the browser it was bound to
   * went away, or Onshape refused its account.
   */
  readonly send: <E, R>(
    request: OnshapeTransportRequest<E, R>,
  ) => Effect.Effect<
    OnshapeTransportResponse,
    OnshapeTransportFailure | OnshapeConnectionError | E,
    R
  >;
}

/**
 * One access the project allows, in its order: a kind, and for a kind that reads with a saved
 * connection, which one. `onshapeAccessOrder` makes the order from a project's source.
 */
export interface OnshapeAccessChoice {
  readonly kind: string;
  readonly connectionId?: OnshapeConnectionId | undefined;
}

/**
 * Why an access cannot serve an operation now. `decideAccess` says what follows from each. The
 * reasons an operation can go on to the next access are the outcome's (`OnshapeFallbackReason`):
 * "no-browser", "no-tab", "signed-out", "not-answering", "gone", "account-changed", "refused"
 * (Onshape refused the access's account this document, 401 or 403, on the operation's first
 * read), "refused-before" (part way through an earlier operation, `BROWSER_REFUSAL_MEMORY_MS` in
 * `OnshapeConnections.ts`) and "failed" (a 404, a 5xx, a timeout, the network). Two more never
 * can:
 *
 * - "rate-limited": Onshape asked for no more calls on it for a while (429).
 * - "over-budget": the access's connection has spent its yearly allowance.
 */
export type OnshapeAccessUnavailable = OnshapeFallbackReason | "rate-limited" | "over-budget";

/**
 * What `begin` does about an access that cannot serve the operation now.
 *
 * - "next": tries the next access the project allows. The operation's outcome records which
 *   access it passed over and why (`CadOperationApiCalls.fallback`), so a fallback is never
 *   silent.
 * - "use": uses this access anyway. A signed-out tab can read a public document, and a tab
 *   refused before is the only way the user sees that refusal again.
 * - "fail": the operation fails with the reason, and spends nothing elsewhere.
 */
export type OnshapeAccessStep = "next" | "use" | "fail";

/**
 * The decision, by why the access cannot serve and whether the project allows another after it.
 *
 * | why                                   | another after it | nothing after it |
 * | ------------------------------------- | ---------------- | ---------------- |
 * | no-browser, no-tab, not-answering,    | next             | fail             |
 * | gone, account-changed, failed         |                  |                  |
 * | signed-out                            | next             | use              |
 * | refused                               | next             | fail             |
 * | refused-before                        | next             | use              |
 * | rate-limited                          | fail             | fail             |
 * | over-budget                           | fail             | fail             |
 *
 * A rate limit is temporary and says nothing about the document, so it never sends an operation
 * on to a key, and a spent budget never sends one elsewhere. An operation already running on an
 * access is not judged here: any failure part way fails it. Tested row by row in
 * `OnshapeAccess.test.ts`.
 */
export const decideAccess = (
  unavailable: OnshapeAccessUnavailable,
  hasNext: boolean,
): OnshapeAccessStep => {
  switch (unavailable) {
    case "no-browser":
    case "no-tab":
    case "not-answering":
    case "gone":
    case "account-changed":
    case "failed":
    case "refused":
      return hasNext ? "next" : "fail";
    case "signed-out":
    case "refused-before":
      return hasNext ? "next" : "use";
    case "rate-limited":
    case "over-budget":
      return "fail";
  }
};

/**
 * Why an access cannot serve an operation, and the error the operation fails with when
 * `decideAccess` says it fails for that.
 */
export interface OnshapeAccessDoubt {
  readonly reason: OnshapeAccessUnavailable;
  readonly error: OnshapeConnectionError;
}

/**
 * What an adapter offers one operation: an access, and when it has doubts, why
 * (`decideAccess` weighs them). With no access, only the doubt.
 */
export type OnshapeAccessOffer =
  | { readonly access: OnshapeAccess; readonly doubt: OnshapeAccessDoubt | null }
  | { readonly access: null; readonly doubt: OnshapeAccessDoubt };

/**
 * One GET through `access`, made the way every call of the seam is: counted, held back while
 * Onshape's Retry-After for that access runs, and failed with the error its status means. For an
 * adapter that must ask Onshape something before it offers an access, such as who is signed in.
 */
export type OnshapeAccessAsk = (
  access: OnshapeAccess,
  request: OnshapeOperationRead,
) => Effect.Effect<OnshapeTransportResponse, OnshapeConnectionError>;

/**
 * A kind of access: the adapter at this seam. `open` finds the access it offers one operation on
 * `host`, bound to one account, and may `ask` Onshape who that is. It fails only for what no
 * other access would change, such as a saved connection that is gone.
 */
export interface OnshapeAccessKind {
  readonly kind: string;
  readonly open: (
    choice: OnshapeAccessChoice,
    target: { readonly host: string; readonly ask: OnshapeAccessAsk },
  ) => Effect.Effect<OnshapeAccessOffer, OnshapeConnectionError>;
}

/** A read of an operation, on the operation's own Onshape host. */
export interface OnshapeOperationRead {
  readonly path: string;
  readonly query: string;
}

export type OnshapeJsonMethod =
  | { readonly method?: "GET"; readonly body?: never }
  | { readonly method: "POST"; readonly body: Readonly<Record<string, unknown>> };

export interface OnshapeOperationBinaryRead<E = never, R = never> extends OnshapeOperationRead {
  readonly bulkExport?: boolean;
  readonly beforeRequest?: Effect.Effect<void, E, R>;
  readonly beforeChunk?: (receivedBytes: number) => Effect.Effect<void, E, R>;
}

export interface OnshapeBinaryReadResult {
  readonly bytes: Uint8Array;
  readonly contentType: string | null;
}

/**
 * One operation, bound to the access `begin` chose for it. Every read goes through that access
 * and no other: when it fails, the operation fails, and the next operation chooses again.
 */
export interface OnshapeOperation {
  /** The JSON answer to the operation's first read. */
  readonly body: unknown;
  /** How the importer should read geometry: the chosen access's. */
  readonly fetchProfile: OnshapeFetchProfile;
  readonly readJson: (
    request: OnshapeOperationRead & OnshapeJsonMethod,
  ) => Effect.Effect<unknown, OnshapeConnectionError>;
  readonly readBinary: <E = never, R = never>(
    request: OnshapeOperationBinaryRead<E, R>,
  ) => Effect.Effect<OnshapeBinaryReadResult, OnshapeConnectionError | E, R>;
}
