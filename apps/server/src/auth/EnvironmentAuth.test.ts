/**
 * The server's authentication: the desktop's own token, and the credentials the browser
 * extension's host gets for the extension's pages (`issueExtensionSession`).
 *
 * Ways an extension credential could fail, written before the code:
 *
 *  1. It is the desktop's token, or one made from something the pages could guess.
 *  2. It authenticates as the desktop (the same session id or subject), so the server cannot tell
 *     who is connected, or the desktop's leases and the extension's mix.
 *  3. It carries `extension:host`, so a page could give the server a relay or issue itself more.
 *  4. It never ends: still accepted after it went unused for the idle time.
 *  5. It ends while in use: a request every few minutes, or one websocket open for an hour, does
 *     not keep it alive, and the sidebar's app fails on its next call.
 *  6. Revoking it leaves it working: for a request, for a websocket ticket it got before, or for
 *     a websocket that is already open.
 *  7. A websocket ticket it got opens a desktop session, with the desktop's scopes.
 *  8. `/oauth/token` takes it as the bootstrap credential and hands back the desktop's scopes.
 *  9. A server started again still accepts it. It must live in memory only, which the process
 *     test of the routes covers (`extensionSessionHttp.test.ts`).
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthAdministrativeScopes, AuthStandardClientScopes } from "@cadsense/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";

import * as ServerConfig from "../config.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";

const makeConfigLayer = (desktopBootstrapToken: string | undefined) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) =>
      ServerConfig.make({ ...config, desktopBootstrapToken }),
    ),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-local-auth-test-" })),
  );

const makeAuthLayer = (desktopBootstrapToken: string | undefined) =>
  EnvironmentAuth.layer.pipe(Layer.provide(makeConfigLayer(desktopBootstrapToken)));

const makeRequest = (authorization?: string) =>
  HttpServerRequest.fromWeb(
    new Request("http://127.0.0.1/api/auth/session", {
      headers: authorization === undefined ? {} : { authorization },
    }),
  );
const upgradeRequest = (ticket: string) =>
  HttpServerRequest.fromWeb(new Request(`http://127.0.0.1/ws?wsTicket=${ticket}`));

it.layer(NodeServices.layer)("EnvironmentAuth", (it) => {
  it.effect("describes the fixed desktop-local authentication policy", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;

      expect(yield* auth.getDescriptor()).toEqual({
        policy: "desktop-managed-local",
        bootstrapMethods: ["desktop-bootstrap"],
        sessionMethods: ["bearer-access-token"],
      });
    }).pipe(Effect.provide(makeAuthLayer("desktop-token"))),
  );

  it.effect("requires the desktop bootstrap token when one is configured", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const missing = yield* auth.authenticateHttpRequest(makeRequest()).pipe(Effect.flip);
      const invalid = yield* auth
        .authenticateHttpRequest(makeRequest("Bearer wrong-token"))
        .pipe(Effect.flip);
      const session = yield* auth.authenticateHttpRequest(makeRequest("Bearer desktop-token"));

      expect(missing._tag).toBe("ServerAuthMissingCredentialError");
      expect(invalid._tag).toBe("ServerAuthInvalidCredentialError");
      expect(session.subject).toBe("desktop-local");
      expect(session.scopes).toEqual(AuthAdministrativeScopes);
    }).pipe(Effect.provide(makeAuthLayer("desktop-token"))),
  );

  it.effect("exchanges only the configured desktop bootstrap credential (8)", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const invalid = yield* auth
        .exchangeBootstrapCredentialForAccessToken("wrong-token")
        .pipe(Effect.flip);
      const token = yield* auth.exchangeBootstrapCredentialForAccessToken("desktop-token");
      const extension = yield* auth.issueExtensionSession();
      const notBootstrap = yield* auth
        .exchangeBootstrapCredentialForAccessToken(extension.token)
        .pipe(Effect.flip);

      expect(invalid._tag).toBe("ServerAuthInvalidCredentialError");
      expect(token.access_token).toBe("desktop-token");
      expect(token.token_type).toBe("Bearer");
      expect(notBootstrap._tag).toBe("ServerAuthInvalidCredentialError");
    }).pipe(Effect.provide(makeAuthLayer("desktop-token"))),
  );

  it.effect("allows the loopback development backend without a bootstrap envelope", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth.authenticateHttpRequest(makeRequest());

      expect(session.subject).toBe("desktop-local");
    }).pipe(Effect.provide(makeAuthLayer(undefined))),
  );

  it.effect("issues the extension a credential of its own, apart from the desktop (1, 2, 3)", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const first = yield* auth.issueExtensionSession();
      const second = yield* auth.issueExtensionSession();

      expect(first.token).not.toBe("desktop-token");
      expect(first.token.length).toBeGreaterThanOrEqual(40);
      expect(second.token).not.toBe(first.token);
      expect(second.sessionId).not.toBe(first.sessionId);
      expect(first.idleTimeoutMs).toBe(EnvironmentAuth.EXTENSION_SESSION_IDLE_MS);

      const session = yield* auth.authenticateHttpRequest(makeRequest(`Bearer ${first.token}`));
      expect(session).toEqual({
        sessionId: first.sessionId,
        subject: "browser-extension",
        method: "bearer-access-token",
        scopes: AuthStandardClientScopes,
      });
      const desktop = yield* auth.authenticateHttpRequest(makeRequest("Bearer desktop-token"));
      expect(desktop.sessionId).not.toBe(session.sessionId);
      // What the web app asks first, and what it is told.
      expect(yield* auth.getSessionState(makeRequest(`Bearer ${first.token}`))).toMatchObject({
        authenticated: true,
        scopes: AuthStandardClientScopes,
      });
    }).pipe(Effect.provide(makeAuthLayer("desktop-token"))),
  );

  it.effect("ends a credential left unused, and keeps one in use (4, 5)", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const idle = EnvironmentAuth.EXTENSION_SESSION_IDLE_MS;
      const used = yield* auth.issueExtensionSession();
      const unused = yield* auth.issueExtensionSession();
      const use = (token: string) => auth.authenticateHttpRequest(makeRequest(`Bearer ${token}`));

      // `used` is used a little before each idle time runs out, for three idle times.
      for (let step = 0; step < 3; step++) {
        yield* TestClock.adjust(idle - 1_000);
        yield* use(used.token);
      }
      expect((yield* use(unused.token).pipe(Effect.flip))._tag).toBe(
        "ServerAuthInvalidCredentialError",
      );
      // And once it too goes unused for the idle time, it ends.
      yield* TestClock.adjust(idle);
      expect((yield* use(used.token).pipe(Effect.flip))._tag).toBe(
        "ServerAuthInvalidCredentialError",
      );
    }).pipe(Effect.provide(makeAuthLayer("desktop-token"))),
  );

  it.effect("opens a websocket for the credential's own session, which keeps it alive (5, 7)", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const idle = EnvironmentAuth.EXTENSION_SESSION_IDLE_MS;
      const grant = yield* auth.issueExtensionSession();
      const session = yield* auth.authenticateHttpRequest(makeRequest(`Bearer ${grant.token}`));
      const { ticket } = yield* auth.issueWebSocketTicket(session);

      const socket = yield* auth.authenticateWebSocketUpgrade(upgradeRequest(ticket));
      expect(socket).toEqual(session);
      // An open websocket for an hour, with no request beside it.
      const open = yield* auth.holdOpen(socket)(Effect.never).pipe(Effect.forkChild);
      yield* TestClock.adjust(6 * idle);
      expect(
        (yield* auth.authenticateHttpRequest(makeRequest(`Bearer ${grant.token}`))).sessionId,
      ).toBe(grant.sessionId);
      // It closes. The credential then has one idle time.
      yield* Fiber.interrupt(open);
      yield* TestClock.adjust(idle + 1);
      expect(
        (yield* auth
          .authenticateHttpRequest(makeRequest(`Bearer ${grant.token}`))
          .pipe(Effect.flip))._tag,
      ).toBe("ServerAuthInvalidCredentialError");
      // The desktop's own ticket still opens the desktop's session.
      const desktop = yield* auth.authenticateHttpRequest(makeRequest("Bearer desktop-token"));
      const desktopTicket = yield* auth.issueWebSocketTicket(desktop);
      expect(
        (yield* auth.authenticateWebSocketUpgrade(upgradeRequest(desktopTicket.ticket))).subject,
      ).toBe("desktop-local");
    }).pipe(Effect.provide(makeAuthLayer("desktop-token"))),
  );

  it.effect("revokes a credential: its requests, its tickets and its open websockets (6)", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const grant = yield* auth.issueExtensionSession();
      const other = yield* auth.issueExtensionSession();
      const session = yield* auth.authenticateHttpRequest(makeRequest(`Bearer ${grant.token}`));
      const unused = yield* auth.issueWebSocketTicket(session);
      const { ticket } = yield* auth.issueWebSocketTicket(session);
      const socket = yield* auth.authenticateWebSocketUpgrade(upgradeRequest(ticket));
      const open = yield* auth.holdOpen(socket)(Effect.never).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      expect(yield* auth.revokeExtensionSession(grant.sessionId)).toBe(true);
      // Again is no error: the host may revoke what the server already ended.
      expect(yield* auth.revokeExtensionSession(grant.sessionId)).toBe(false);

      expect(Exit.hasInterrupts(yield* Fiber.await(open))).toBe(true);
      expect(
        (yield* auth
          .authenticateHttpRequest(makeRequest(`Bearer ${grant.token}`))
          .pipe(Effect.flip))._tag,
      ).toBe("ServerAuthInvalidCredentialError");
      expect(
        (yield* auth.authenticateWebSocketUpgrade(upgradeRequest(unused.ticket)).pipe(Effect.flip))
          ._tag,
      ).toBe("ServerAuthInvalidCredentialError");
      // Another credential is untouched.
      expect(
        (yield* auth.authenticateHttpRequest(makeRequest(`Bearer ${other.token}`))).sessionId,
      ).toBe(other.sessionId);
    }).pipe(Effect.provide(makeAuthLayer("desktop-token"))),
  );
});
