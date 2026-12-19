/**
 * Who a request comes from. Two kinds of credential:
 *
 * - The desktop's own token, from the bootstrap envelope (`desktopBootstrapToken`). It has every
 *   scope, `extension:host` among them, for the server's whole run. The desktop app's renderer
 *   uses it, and the browser extension's native host reads it from `runtime/server.json`.
 * - A credential for the browser extension's pages, which the host gets with the desktop's token
 *   (`issueExtensionSession`, `extensionSessionHttp.ts`), so the desktop's long-lived token never
 *   sits in a browser. It has the web app's scopes, and neither `extension:host` nor
 *   `environment:admin`: it runs the app inside its projects (`RpcAuthorization.ts`). It has a
 *   session id and subject of its own, so the server tells it apart from the desktop. It ends
 *   when revoked, when
 *   the server stops (it is kept in memory only), and when it has gone unused for
 *   `EXTENSION_SESSION_IDLE_MS`. A request with it is a use. So is a websocket opened with a
 *   ticket it got, for as long as the socket is open (`holdOpen`), and revoking it closes that
 *   socket.
 *
 * With no bootstrap token (a development backend on loopback) every request is the desktop's.
 */
import {
  AuthAccessTokenType,
  AuthAdministrativeScopes,
  type AuthEnvironmentScope,
  AuthSessionId,
  AuthStandardClientScopes,
  type AuthAccessTokenResult,
  type AuthSessionState,
  type AuthWebSocketTicketResult,
  type BrowserExtensionSessionGrant,
  type ServerAuthDescriptor,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";

import * as ServerConfig from "../config.ts";

const AUTHORIZATION_PREFIX = "Bearer ";
const WEBSOCKET_TICKET_QUERY_PARAM = "wsTicket";
const WEBSOCKET_TICKET_TTL_MS = 60_000;
const LOCAL_SESSION_ID = AuthSessionId.make("desktop-local");
/**
 * How long an extension credential lives unused. An open sidebar holds a websocket, which keeps
 * it alive however long it stays open, so this only ends credentials nobody uses: a page that
 * closed, or a host that was killed before it could revoke what it issued.
 */
export const EXTENSION_SESSION_IDLE_MS = 10 * 60_000;

const descriptor: ServerAuthDescriptor = {
  policy: "desktop-managed-local",
  bootstrapMethods: ["desktop-bootstrap"],
  sessionMethods: ["bearer-access-token"],
};

export interface AuthenticatedSession {
  readonly sessionId: AuthSessionId;
  /** The desktop's own token, or a credential issued for the browser extension's pages. */
  readonly subject: "desktop-local" | "browser-extension";
  readonly method: "bearer-access-token";
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  /**
   * For an extension credential, the session relay of the host that asked for it, when the
   * server held it then (`extensionSessionHttp.ts`): the browser its pages' Onshape work runs in.
   */
  readonly relayId?: string;
}

const desktopSession: AuthenticatedSession = {
  sessionId: LOCAL_SESSION_ID,
  subject: "desktop-local",
  method: "bearer-access-token",
  scopes: AuthAdministrativeScopes,
};

/** One credential issued for the extension's pages, while it lives. */
interface ExtensionSession {
  readonly token: string;
  readonly session: AuthenticatedSession;
  /** When it ends unless used again. Not while a websocket holds it. */
  expiresAt: number;
  /** Websockets open with tickets it got. */
  openSockets: number;
  /** Done when it ends, which closes those websockets. */
  readonly ended: Deferred.Deferred<void>;
}

export class ServerAuthWebSocketTokenIssueError extends Schema.TaggedErrorClass<ServerAuthWebSocketTokenIssueError>()(
  "ServerAuthWebSocketTokenIssueError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to issue websocket token.";
  }
}

export class ServerAuthExtensionSessionIssueError extends Schema.TaggedErrorClass<ServerAuthExtensionSessionIssueError>()(
  "ServerAuthExtensionSessionIssueError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to issue a browser extension credential.";
  }
}

export const ServerAuthInternalError = Schema.Union([
  ServerAuthWebSocketTokenIssueError,
  ServerAuthExtensionSessionIssueError,
]);
export type ServerAuthInternalError = typeof ServerAuthInternalError.Type;
export const isServerAuthInternalError = Schema.is(ServerAuthInternalError);

export class ServerAuthMissingCredentialError extends Schema.TaggedErrorClass<ServerAuthMissingCredentialError>()(
  "ServerAuthMissingCredentialError",
  {},
) {
  override get message(): string {
    return "Server authentication credential is missing.";
  }
}

export class ServerAuthInvalidCredentialError extends Schema.TaggedErrorClass<ServerAuthInvalidCredentialError>()(
  "ServerAuthInvalidCredentialError",
  {},
) {
  override get message(): string {
    return "Server authentication credential is invalid.";
  }
}

export const ServerAuthCredentialError = Schema.Union([
  ServerAuthMissingCredentialError,
  ServerAuthInvalidCredentialError,
]);
export type ServerAuthCredentialError = typeof ServerAuthCredentialError.Type;
export const isServerAuthCredentialError = Schema.is(ServerAuthCredentialError);

export const serverAuthCredentialReason = (
  error: ServerAuthCredentialError,
): "missing_credential" | "invalid_credential" =>
  error._tag === "ServerAuthMissingCredentialError" ? "missing_credential" : "invalid_credential";

export class EnvironmentAuth extends Context.Service<
  EnvironmentAuth,
  {
    readonly getDescriptor: () => Effect.Effect<ServerAuthDescriptor>;
    readonly getSessionState: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<AuthSessionState>;
    readonly exchangeBootstrapCredentialForAccessToken: (
      credential: string,
    ) => Effect.Effect<AuthAccessTokenResult, ServerAuthInvalidCredentialError>;
    readonly authenticateHttpRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<AuthenticatedSession, ServerAuthCredentialError>;
    readonly authenticateWebSocketUpgrade: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<AuthenticatedSession, ServerAuthCredentialError>;
    /** A one-time ticket that opens a websocket for `session`, for a minute. */
    readonly issueWebSocketTicket: (
      session: Pick<AuthenticatedSession, "sessionId">,
    ) => Effect.Effect<AuthWebSocketTicketResult, ServerAuthWebSocketTokenIssueError>;
    /**
     * Runs a websocket for `session`. An extension credential stays alive while it runs, and
     * revoking the credential interrupts it. The desktop's session runs it as it is.
     */
    readonly holdOpen: (
      session: AuthenticatedSession,
    ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /**
     * A new credential for the browser extension's pages, bound to the browser of `relayId` when
     * given. The caller checks that the request came with `extension:host`, and that the server
     * holds that relay (`extensionSessionHttp.ts`).
     */
    readonly issueExtensionSession: (
      relayId?: string,
    ) => Effect.Effect<BrowserExtensionSessionGrant, ServerAuthExtensionSessionIssueError>;
    /** Ends an extension credential. False when no such credential lives. */
    readonly revokeExtensionSession: (sessionId: string) => Effect.Effect<boolean>;
  }
>()("@cadsense/server/auth/EnvironmentAuth") {}

function parseBearerToken(request: HttpServerRequest.HttpServerRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith(AUTHORIZATION_PREFIX)) {
    return null;
  }
  const token = header.slice(AUTHORIZATION_PREFIX.length).trim();
  return token.length > 0 ? token : null;
}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const crypto = yield* Crypto.Crypto;
  const tickets = yield* Ref.make(
    new Map<string, { readonly expiresAt: number; readonly sessionId: AuthSessionId }>(),
  );
  const credential = config.desktopBootstrapToken;
  /** The extension credentials that live, by token. */
  const extensionSessions = new Map<string, ExtensionSession>();

  /** Ends `entry`: it authenticates nothing more, and its websockets close. */
  const end = (entry: ExtensionSession) =>
    Effect.gen(function* () {
      extensionSessions.delete(entry.token);
      yield* Deferred.succeed(entry.ended, undefined);
    });

  /** Whether `entry` ran out unused by `now`. */
  const expired = (entry: ExtensionSession, now: number) =>
    entry.openSockets === 0 && entry.expiresAt <= now;

  /** The live extension session that matches, used now: it gets a new idle time. */
  const useExtensionSession = (matches: (entry: ExtensionSession) => boolean) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const entry = [...extensionSessions.values()].find(matches);
      if (entry === undefined) return Option.none<ExtensionSession>();
      if (expired(entry, now)) {
        yield* end(entry);
        return Option.none<ExtensionSession>();
      }
      entry.expiresAt = now + EXTENSION_SESSION_IDLE_MS;
      return Option.some(entry);
    });

  const validateCredential = (
    token: string | null,
  ): Effect.Effect<AuthenticatedSession, ServerAuthCredentialError> => {
    // The development renderer starts its own loopback-only backend without
    // an Electron bootstrap envelope. That local process has no credential to
    // protect; packaged desktop and WSL instances always provide one.
    if (credential === undefined) {
      return Effect.succeed(desktopSession);
    }
    if (token === null) {
      return Effect.fail(new ServerAuthMissingCredentialError({}));
    }
    if (token === credential) {
      return Effect.succeed(desktopSession);
    }
    return useExtensionSession((entry) => entry.token === token).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new ServerAuthInvalidCredentialError({})),
          onSome: (entry) => Effect.succeed(entry.session),
        }),
      ),
    );
  };

  const authenticateHttpRequest: EnvironmentAuth["Service"]["authenticateHttpRequest"] = (
    request,
  ) =>
    validateCredential(parseBearerToken(request)).pipe(
      Effect.withSpan("EnvironmentAuth.authenticateHttpRequest"),
    );

  const authenticateWebSocketUpgrade: EnvironmentAuth["Service"]["authenticateWebSocketUpgrade"] =
    Effect.fn("EnvironmentAuth.authenticateWebSocketUpgrade")(function* (request) {
      if (credential === undefined) {
        return desktopSession;
      }
      const requestUrl = HttpServerRequest.toURL(request);
      if (Option.isNone(requestUrl)) {
        return yield* new ServerAuthMissingCredentialError({});
      }
      const ticket = requestUrl.value.searchParams.get(WEBSOCKET_TICKET_QUERY_PARAM)?.trim();
      if (!ticket) {
        return yield* new ServerAuthMissingCredentialError({});
      }
      const now = yield* Clock.currentTimeMillis;
      const accepted = yield* Ref.modify(tickets, (current) => {
        const issued = current.get(ticket);
        const next = new Map(
          Array.from(current.entries()).filter(([, entry]) => entry.expiresAt > now),
        );
        next.delete(ticket);
        return [issued !== undefined && issued.expiresAt > now ? issued : null, next] as const;
      });
      if (accepted === null) {
        return yield* new ServerAuthInvalidCredentialError({});
      }
      if (accepted.sessionId === LOCAL_SESSION_ID) {
        return desktopSession;
      }
      // The credential that got the ticket must still live.
      const entry = yield* useExtensionSession(
        (candidate) => candidate.session.sessionId === accepted.sessionId,
      );
      if (Option.isNone(entry)) {
        return yield* new ServerAuthInvalidCredentialError({});
      }
      return entry.value.session;
    });

  const issueWebSocketTicket: EnvironmentAuth["Service"]["issueWebSocketTicket"] = Effect.fn(
    "EnvironmentAuth.issueWebSocketTicket",
  )(function* (session) {
    const ticket = yield* crypto.randomUUIDv4.pipe(
      Effect.mapError((cause) => new ServerAuthWebSocketTokenIssueError({ cause })),
    );
    const now = yield* DateTime.now;
    const expiresAt = DateTime.add(now, { milliseconds: WEBSOCKET_TICKET_TTL_MS });
    yield* Ref.update(tickets, (current) => {
      const next = new Map(current);
      next.set(ticket, {
        expiresAt: expiresAt.epochMilliseconds,
        sessionId: session.sessionId,
      });
      return next;
    });
    return {
      ticket,
      expiresAt: DateTime.toUtc(expiresAt),
    } satisfies AuthWebSocketTicketResult;
  });

  const holdOpen: EnvironmentAuth["Service"]["holdOpen"] = (session) => (effect) => {
    if (session.subject === "desktop-local") return effect;
    return Effect.acquireUseRelease(
      useExtensionSession((entry) => entry.session.sessionId === session.sessionId).pipe(
        Effect.tap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (entry) => Effect.sync(() => void entry.openSockets++),
          }),
        ),
      ),
      Option.match({
        // Revoked between the upgrade and now.
        onNone: () => Effect.interrupt,
        onSome: (entry) =>
          Effect.raceFirst(
            effect,
            Deferred.await(entry.ended).pipe(Effect.andThen(Effect.interrupt)),
          ),
      }),
      (held) =>
        Option.match(held, {
          onNone: () => Effect.void,
          onSome: (entry) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => {
                entry.openSockets--;
                entry.expiresAt = now + EXTENSION_SESSION_IDLE_MS;
              }),
            ),
        }),
    );
  };

  const issueExtensionSession: EnvironmentAuth["Service"]["issueExtensionSession"] = (relayId) =>
    Effect.gen(function* () {
      const bytes = yield* crypto.randomBytes(32);
      const id = yield* crypto.randomUUIDv4;
      const now = yield* Clock.currentTimeMillis;
      // Credentials nobody used for their idle time are gone, before another one is added.
      for (const entry of [...extensionSessions.values()])
        if (expired(entry, now)) yield* end(entry);
      const entry: ExtensionSession = {
        token: Encoding.encodeBase64Url(bytes),
        session: {
          sessionId: AuthSessionId.make(`browser-extension-${id}`),
          subject: "browser-extension",
          method: "bearer-access-token",
          scopes: AuthStandardClientScopes,
          ...(relayId === undefined ? {} : { relayId }),
        },
        expiresAt: now + EXTENSION_SESSION_IDLE_MS,
        openSockets: 0,
        ended: yield* Deferred.make<void>(),
      };
      extensionSessions.set(entry.token, entry);
      yield* Effect.logInfo("issued a browser extension credential", {
        sessionId: entry.session.sessionId,
        boundToBrowser: relayId !== undefined,
      });
      return {
        token: entry.token,
        sessionId: entry.session.sessionId,
        idleTimeoutMs: EXTENSION_SESSION_IDLE_MS,
        ...(relayId === undefined ? {} : { relayId }),
      } satisfies BrowserExtensionSessionGrant;
    }).pipe(
      Effect.mapError((cause) => new ServerAuthExtensionSessionIssueError({ cause })),
      Effect.withSpan("EnvironmentAuth.issueExtensionSession"),
    );

  const revokeExtensionSession: EnvironmentAuth["Service"]["revokeExtensionSession"] = Effect.fn(
    "EnvironmentAuth.revokeExtensionSession",
  )(function* (sessionId) {
    const entry = [...extensionSessions.values()].find(
      (candidate) => candidate.session.sessionId === sessionId,
    );
    if (entry === undefined) return false;
    yield* end(entry);
    yield* Effect.logInfo("revoked a browser extension credential", { sessionId });
    return true;
  });

  return EnvironmentAuth.of({
    getDescriptor: () => Effect.succeed(descriptor),
    getSessionState: (request) =>
      authenticateHttpRequest(request).pipe(
        Effect.map(
          (session): AuthSessionState => ({
            authenticated: true,
            auth: descriptor,
            scopes: session.scopes,
            sessionMethod: "bearer-access-token",
          }),
        ),
        Effect.catchIf(isServerAuthCredentialError, () =>
          Effect.succeed({ authenticated: false, auth: descriptor }),
        ),
      ),
    // Only the bootstrap credential itself. An extension credential is no bootstrap credential.
    exchangeBootstrapCredentialForAccessToken: (input) =>
      credential === undefined || input === credential
        ? Effect.succeed({
            access_token: input,
            issued_token_type: AuthAccessTokenType,
            token_type: "Bearer",
            expires_in: 86_400,
            scope: AuthAdministrativeScopes.join(" "),
          } satisfies AuthAccessTokenResult)
        : Effect.fail(new ServerAuthInvalidCredentialError({})),
    authenticateHttpRequest,
    authenticateWebSocketUpgrade,
    issueWebSocketTicket,
    holdOpen,
    issueExtensionSession,
    revokeExtensionSession,
  });
});

export const layer = Layer.effect(EnvironmentAuth, make);
