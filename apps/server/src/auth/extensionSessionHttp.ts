/**
 * Where the browser extension's native host gets the extension's pages a credential of their own,
 * and revokes it. The wire contract is in `@cadsense/contracts` (`BROWSER_EXTENSION_SESSION_PATH`):
 *
 *   POST   /api/auth/extension-session                  200 { token, sessionId, idleTimeoutMs }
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
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { authenticateRawRouteWithScope, failEnvironmentInternal } from "./http.ts";

const decodeRevocation = Schema.decodeUnknownOption(BrowserExtensionSessionRevocation);

/** Issues a credential: the body of the POST. */
const issue = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthExtensionHostScope);
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const grant = yield* auth.issueExtensionSession.pipe(
    Effect.catch((error) => failEnvironmentInternal("access_token_issuance_failed", error)),
  );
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
