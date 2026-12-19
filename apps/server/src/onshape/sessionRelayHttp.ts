/**
 * Where a browser extension's host gives a running server its browser session relay, and takes
 * it back. A server the desktop app started gets no relay in its bootstrap envelope, so the host
 * registers one here once it has attached. The wire contract is in `@cadsense/contracts`
 * (`ONSHAPE_SESSION_RELAY_PATH`):
 *
 *   PUT    /api/onshape/session-relay  { socketPath, secret }   204
 *   DELETE /api/onshape/session-relay  { socketPath }           204
 *
 * Both need the desktop's token, with the `extension:host` scope: they are the native host's act.
 * A credential issued for the extension's pages (`extensionSessionHttp.ts`) gets a 403. That keeps
 * the pages from this act by mistake. It is no security boundary: such a credential drives the
 * app, which can read the desktop's token through the file RPCs. A body of another shape gets a
 * 400 that says nothing about it.
 *
 * These are routes added by hand, not endpoints of `EnvironmentHttpApi`, so that this file owns
 * what happens to a body: it is decoded here, and neither it nor a failure to decode it is
 * logged. The relay goes to `OnshapeBrowserSession`, which keeps it in memory only.
 */
import {
  AuthExtensionHostScope,
  ONSHAPE_SESSION_RELAY_PATH,
  OnshapeSessionRelayRegistration,
  OnshapeSessionRelayRemoval,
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

import { authenticateRawRouteWithScope } from "../auth/http.ts";
import { OnshapeBrowserSession } from "./OnshapeTransport.ts";

/**
 * One of the two routes: authenticates, decodes the JSON body with `schema`, runs `apply` with
 * it, and answers 204. `apply` cannot fail: registering and removing a relay only change a list.
 */
const route = <Body, R>(
  schema: Schema.Codec<Body, unknown>,
  apply: (body: Body) => Effect.Effect<void, never, R>,
) => {
  const decode = Schema.decodeUnknownOption(schema);
  return Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthExtensionHostScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = Option.flatMap(yield* Effect.option(request.json), decode);
    if (Option.isNone(body))
      return HttpServerResponse.text("The body is not a session relay.", { status: 400 });
    yield* apply(body.value);
    return HttpServerResponse.empty({ status: 204 });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  );
};

export const routeLayer = Layer.mergeAll(
  HttpRouter.add(
    "PUT",
    ONSHAPE_SESSION_RELAY_PATH,
    route(OnshapeSessionRelayRegistration, ({ socketPath, secret }) =>
      Effect.flatMap(OnshapeBrowserSession, (session) =>
        session.register({ socket: socketPath, secret }),
      ),
    ),
  ),
  HttpRouter.add(
    "DELETE",
    ONSHAPE_SESSION_RELAY_PATH,
    route(OnshapeSessionRelayRemoval, ({ socketPath }) =>
      Effect.flatMap(OnshapeBrowserSession, (session) => session.remove(socketPath)),
    ),
  ),
);
