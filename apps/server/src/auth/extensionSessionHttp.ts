/**
 * Where the browser extension's native host gets the extension's pages a credential of their own,
 * and revokes it. The wire contract is in `@cadsense/contracts` (`BROWSER_EXTENSION_SESSION_PATH`):
 *
 *   POST   /api/auth/extension-session  { relayId? }    200 { token, sessionId, idleTimeoutMs, relayId? }
 *   DELETE /api/auth/extension-session  { sessionId }   204
 *
 * Both need the desktop's token, with the `extension:host` scope. The host reads that token from
 * `runtime/server.json` and never gives it to the browser. A credential issued here lacks that
 * scope, so a request with it gets a 403 here and on the relay routes. That keeps the
 * extension's pages from these acts by mistake. It is no security boundary: the credential drives
 * the app, which can act as the user, and can read `runtime/server.json` through the file RPCs.
 * What the credential is and how long it lives is `EnvironmentAuth`'s.
 *
 * Routes added by hand, as the relay routes are, so neither a body nor a token is logged.
 */
import {
  AuthExtensionHostScope,
  BROWSER_EXTENSION_SESSION_PATH,
  BrowserExtensionSessionRequest,
  BrowserExtensionSessionRevocation,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";
import { OnshapeBrowserSession } from "../onshape/OnshapeTransport.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { authenticateRawRouteWithScope, failEnvironmentInternal } from "./http.ts";

const decodeRevocation = Schema.decodeUnknownOption(BrowserExtensionSessionRevocation);
const decodeIssue = Schema.decodeUnknownOption(
  Schema.fromJsonString(BrowserExtensionSessionRequest),
);

/**
 * The relay the asking host named (`BrowserExtensionSessionRequest`), when the server holds a
 * relay that answers with that id now, else none. The host's relay is registered before its pages
 * ask (`attach.ts` gives it with each `open_backend`, and a standalone server starts with it), so
 * a host whose relay is not held is one this server does not reach, such as a host attached to
 * another host's standalone server. Its pages are then bound to no browser, as before.
 */
const heldRelay = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // No body is an older host's request.
  const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
  if (text.trim() === "") return undefined;
  const asked = decodeIssue(text);
  if (Option.isNone(asked) || asked.value.relayId === undefined) return undefined;
  const relayId = asked.value.relayId;
  const relays = yield* (yield* OnshapeBrowserSession).relays;
  if (relays.some((relay) => relay.id === relayId)) return relayId;
  yield* Effect.logInfo("The host named a relay this server does not hold.");
  return undefined;
});

/** Issues a credential: the body of the POST. */
const issue = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthExtensionHostScope);
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const grant = yield* auth
    .issueExtensionSession(yield* heldRelay)
    .pipe(Effect.catch((error) => failEnvironmentInternal("access_token_issuance_failed", error)));
  return yield* HttpServerResponse.json(grant).pipe(Effect.orDie);
}).pipe(
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

/** Revokes a credential: the body of the DELETE. */
const revoke = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthExtensionHostScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = Option.flatMap(yield* Effect.option(request.json), decodeRevocation);
  if (Option.isNone(body))
    return HttpServerResponse.text("The body is not a session revocation.", { status: 400 });
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  yield* auth.revokeExtensionSession(body.value.sessionId);
  return HttpServerResponse.empty({ status: 204 });
}).pipe(
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

export const routeLayer = Layer.mergeAll(
  HttpRouter.add("POST", BROWSER_EXTENSION_SESSION_PATH, issue),
  HttpRouter.add("DELETE", BROWSER_EXTENSION_SESSION_PATH, revoke),
);
