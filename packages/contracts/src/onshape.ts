import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ONSHAPE_PUBLIC_STACK_ORIGIN, ONSHAPE_WORKSPACE_TYPES } from "./onshapeUrls.ts";

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const MAX_ONSHAPE_CONNECTION_NAME_LENGTH = 120;
export const MAX_ONSHAPE_CONNECTION_HOST_LENGTH = 253;
export const MAX_ONSHAPE_ACCESS_KEY_ID_LENGTH = 256;
export const MAX_ONSHAPE_SECRET_KEY_LENGTH = 512;
export const MAX_ONSHAPE_RETRY_AFTER_SECONDS = 86_400;
export const MAX_ONSHAPE_PROJECT_URL_LENGTH = 4_096;
export const MAX_ONSHAPE_CONFIGURATION_LENGTH = 4_096;
/**
 * The yearly API call limit a new connection assumes: Onshape's Free, Standard, and EDU Student
 * plans. Professional (5,000) and Enterprise (10,000) users set theirs on the connection.
 */
export const DEFAULT_ONSHAPE_YEARLY_API_LIMIT = 2_500;
export const MAX_ONSHAPE_YEARLY_API_LIMIT = 10_000_000;

const ONSHAPE_ENTITY_ID_PATTERN = /^[0-9a-f]{24}$/;

/** Server-generated environment-local UUID for one saved Onshape connection. */
export const OnshapeConnectionId = TrimmedNonEmptyString.check(
  Schema.isPattern(UUID_V4_PATTERN),
).pipe(Schema.brand("OnshapeConnectionId"));
export type OnshapeConnectionId = typeof OnshapeConnectionId.Type;

/**
 * The built-in connection of a server that reads Onshape through a browser tab's signed-in
 * session. It has no API key: the tab's cookies authenticate each call. A client finds it by this
 * id. It exists only while the server holds a browser session relay, which the browser
 * extension's host gives it, and it is never a saved connection: renaming it, changing its limit
 * or keys, or removing it fails with `OnshapeBuiltInConnectionError`.
 */
export const BROWSER_SESSION_ONSHAPE_CONNECTION_ID = OnshapeConnectionId.make(
  // Fixed, and unlike any id a test fixture uses, so no fixture connection is the built-in one.
  "b5e55100-b5e5-4b5e-8b5e-b5e551000001",
);

/**
 * Whether a connection is the server's built-in browser session connection, not an API key.
 * Settings hides the changes that fail for it. A project saved on it reads through the browser
 * only (`onshapeProjectAccess`).
 *
 * Which access a project's CAD operation uses is another matter: the server decides that at the
 * operation's start (`OnshapeRoute`), among those the project's access mode allows.
 */
export const isBrowserSessionConnectionId = (connectionId: OnshapeConnectionId): boolean =>
  connectionId === BROWSER_SESSION_ONSHAPE_CONNECTION_ID;

/**
 * How one CAD operation reached Onshape: through the browser's signed-in tab, which Onshape does
 * not meter, or with an API key. The project's access mode (`OnshapeAccessMode`) says which it
 * may use and in what order. One operation stays on one route.
 */
export const OnshapeRoute = Schema.Literals(["browser-session", "api-key"]);
export type OnshapeRoute = typeof OnshapeRoute.Type;

/**
 * An Onshape account an operation acted as: through a browser, the user its tab is signed in as.
 * `id` is Onshape's user id, and `name` and `email` the user's, from Onshape's `sessioninfo`
 * answer. Either is absent when Onshape did not say.
 */
export const OnshapeAccount = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  email: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
});
export type OnshapeAccount = typeof OnshapeAccount.Type;

export const OnshapeDocumentId = TrimmedNonEmptyString.check(
  Schema.isPattern(ONSHAPE_ENTITY_ID_PATTERN),
).pipe(Schema.brand("OnshapeDocumentId"));
export type OnshapeDocumentId = typeof OnshapeDocumentId.Type;

export const OnshapeWorkspaceId = TrimmedNonEmptyString.check(
  Schema.isPattern(ONSHAPE_ENTITY_ID_PATTERN),
).pipe(Schema.brand("OnshapeWorkspaceId"));
export type OnshapeWorkspaceId = typeof OnshapeWorkspaceId.Type;

export const OnshapeElementId = TrimmedNonEmptyString.check(
  Schema.isPattern(ONSHAPE_ENTITY_ID_PATTERN),
).pipe(Schema.brand("OnshapeElementId"));
export type OnshapeElementId = typeof OnshapeElementId.Type;

export const OnshapeWorkspaceType = Schema.Literals(ONSHAPE_WORKSPACE_TYPES);
export type OnshapeWorkspaceType = typeof OnshapeWorkspaceType.Type;

export const OnshapeConnectionName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_ONSHAPE_CONNECTION_NAME_LENGTH),
);
export type OnshapeConnectionName = typeof OnshapeConnectionName.Type;

/**
 * The user-selected Onshape stack, normalized by the server after validation.
 *
 * This remains a string on the wire because URL parsing and the allow-list of
 * supported URL parts belong to the server's Onshape boundary.
 */
export const OnshapeConnectionHost = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_ONSHAPE_CONNECTION_HOST_LENGTH),
);
export type OnshapeConnectionHost = typeof OnshapeConnectionHost.Type;

/**
 * Why an operation ran on another route than the first its project prefers:
 *
 * - "no-browser": no browser with the Cadsense extension was there.
 * - "no-tab": the browser had no Onshape tab that could make the call.
 * - "signed-out": the browser's Onshape tab was signed out.
 * - "not-answering": the browser's Onshape tab did not answer in time.
 * - "gone": the browser went away while it was asked.
 * - "account-changed": the browser signed in as another account while it was asked.
 * - "refused": Onshape refused the route's account this document.
 * - "refused-before": Onshape refused it this document part way through an earlier operation, in
 *   the last 12 hours.
 * - "failed": the first read failed some other way (a 404, a 5xx, a timeout).
 */
export const OnshapeFallbackReason = Schema.Literals([
  "no-browser",
  "no-tab",
  "signed-out",
  "not-answering",
  "gone",
  "account-changed",
  "refused",
  "refused-before",
  "failed",
]);
export type OnshapeFallbackReason = typeof OnshapeFallbackReason.Type;

/**
 * How a project's Onshape operations reach Onshape, which the user decides:
 *
 * - "browser-then-key": through the browser's signed-in tab when it can serve the operation, and
 *   else with the project's API-key connection.
 * - "browser-only": through the browser only. No key call is ever spent. When the browser cannot
 *   serve an operation, it fails and says what to do.
 * - "key-only": with the project's API-key connection only, never the browser.
 */
export const OnshapeAccessMode = Schema.Literals(["browser-then-key", "browser-only", "key-only"]);
export type OnshapeAccessMode = typeof OnshapeAccessMode.Type;

/**
 * The kinds of access each mode allows, in the order an operation tries them. The browser
 * session reads through a browser; every other kind reads with the project's saved connection
 * (`OnshapeProjectAccess.connectionId`). The server orders an operation's accesses by this
 * (`onshapeAccessOrder`), and checks a choice by it (`OnshapeProjects.setAccess`).
 */
export const ONSHAPE_ACCESS_MODE_KINDS = {
  "browser-then-key": ["browser-session", "api-key"],
  "browser-only": ["browser-session"],
  "key-only": ["api-key"],
} as const satisfies Record<OnshapeAccessMode, ReadonlyArray<OnshapeRoute>>;

/** Whether a mode reads through a browser, which reads `https://cad.onshape.com` only. */
export const onshapeAccessModeUsesBrowser = (mode: OnshapeAccessMode): boolean =>
  ONSHAPE_ACCESS_MODE_KINDS[mode].some((kind) => kind === "browser-session");

/**
 * What the browser extension's sidebar does before it sends a message when the project's Onshape
 * document changed since its last sync. The desktop app never checks, whatever this says.
 *
 * - "ask": asks "Do you want to sync the CAD?", with Yes, No and Always.
 * - "always": syncs without asking. The user's "Always" sets it.
 */
export const OnshapeSyncBeforeSend = Schema.Literals(["ask", "always"]);
export type OnshapeSyncBeforeSend = typeof OnshapeSyncBeforeSend.Type;

/**
 * The name of a kind of access, as the server's adapters name theirs (`OnshapeAccessKind.kind`):
 * one of `OnshapeRoute` for the kinds the product has.
 */
export const OnshapeAccessKindName = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type OnshapeAccessKindName = typeof OnshapeAccessKindName.Type;

/** Non-secret Onshape document binding and managed-workspace state for a project. */
export const OnshapeProjectSource = Schema.Struct({
  connectionId: OnshapeConnectionId,
  host: OnshapeConnectionHost,
  documentId: OnshapeDocumentId,
  workspaceType: OnshapeWorkspaceType,
  workspaceId: OnshapeWorkspaceId,
  elementId: Schema.optionalKey(OnshapeElementId),
  // Configuration strings are opaque and case-sensitive. Do not trim or normalize them.
  configuration: Schema.String.check(Schema.isMaxLength(MAX_ONSHAPE_CONFIGURATION_LENGTH)),
  // Optional for events written before managed workspace provisioning became reactor-owned.
  managedWorkspaceReady: Schema.optionalKey(Schema.Boolean),
  // How operations reach Onshape (`onshapeProjectAccess`). Absent on sources saved before the
  // user could choose, and on new ones until the user does: then it follows the connection.
  accessMode: Schema.optionalKey(OnshapeAccessMode),
  // What the sidebar does before a message when the document changed (`onshapeSyncBeforeSend`).
  // Absent on sources saved before the choice existed, and until the user makes it: "ask".
  syncBeforeSend: Schema.optionalKey(OnshapeSyncBeforeSend),
});
export type OnshapeProjectSource = typeof OnshapeProjectSource.Type;

/** A project's choice of what the sidebar does before a message. Old projects ask. */
export const onshapeSyncBeforeSend = (
  source: Pick<OnshapeProjectSource, "syncBeforeSend">,
): OnshapeSyncBeforeSend => source.syncBeforeSend ?? "ask";

/**
 * A project's choice of how its operations reach Onshape: a mode, and for a mode that reads with
 * a saved connection (any kind but the browser session in `ONSHAPE_ACCESS_MODE_KINDS`), the
 * connection it names.
 */
export const OnshapeProjectAccess = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("browser-only") }),
  Schema.Struct({
    mode: Schema.Literals(["browser-then-key", "key-only"]),
    connectionId: OnshapeConnectionId,
  }),
]);
export type OnshapeProjectAccess = typeof OnshapeProjectAccess.Type;

/**
 * A project's access, from its source. A source with no `accessMode` follows its connection, as
 * before the user could choose: on the built-in browser session connection (a project made in the
 * sidebar) it reads through the browser only, and on an API-key connection it tries the browser
 * first and then that key. A key mode with the built-in connection, which no command writes, is
 * read as the browser only. A browser reads `https://cad.onshape.com` only, so a project with a
 * key on another Onshape host reads with that key only, whatever it saved.
 */
export const onshapeProjectAccess = (
  source: Pick<OnshapeProjectSource, "connectionId" | "accessMode" | "host">,
): OnshapeProjectAccess => {
  const builtIn = isBrowserSessionConnectionId(source.connectionId);
  if (builtIn) return { mode: "browser-only" };
  const mode = source.accessMode ?? "browser-then-key";
  if (source.host !== ONSHAPE_PUBLIC_STACK_ORIGIN && onshapeAccessModeUsesBrowser(mode))
    return { mode: "key-only", connectionId: source.connectionId };
  return mode === "browser-only" ? { mode } : { mode, connectionId: source.connectionId };
};

/** Stable identity for duplicate detection; the saved connection is intentionally excluded. */
export function onshapeProjectSourceIdentity(source: {
  readonly host: string;
  readonly documentId: string;
  readonly workspaceType: OnshapeWorkspaceType;
  readonly workspaceId: string;
  readonly elementId?: string;
  readonly configuration: string;
}): string {
  return JSON.stringify([
    source.host,
    source.documentId,
    source.workspaceType,
    source.workspaceId,
    source.elementId ?? null,
    source.configuration,
  ]);
}

export const OnshapeProjectCreateBaseInput = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  connectionId: OnshapeConnectionId,
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_ONSHAPE_PROJECT_URL_LENGTH)),
});
export type OnshapeProjectCreateBaseInput = typeof OnshapeProjectCreateBaseInput.Type;

export const OnshapeProjectSetConnectionInput = Schema.Struct({
  projectId: ProjectId,
  connectionId: OnshapeConnectionId,
});
export type OnshapeProjectSetConnectionInput = typeof OnshapeProjectSetConnectionInput.Type;

/**
 * Sets how a project's operations reach Onshape. A key mode's connection must be a saved API-key
 * connection for the project's Onshape host, and only `https://cad.onshape.com` can be read
 * through the browser. Local; contacts no one.
 */
export const OnshapeProjectSetAccessInput = Schema.Struct({
  projectId: ProjectId,
  access: OnshapeProjectAccess,
});
export type OnshapeProjectSetAccessInput = typeof OnshapeProjectSetAccessInput.Type;

/** Sets what the sidebar does before a message when the document changed. Local; contacts no one. */
export const OnshapeProjectSetSyncBeforeSendInput = Schema.Struct({
  projectId: ProjectId,
  syncBeforeSend: OnshapeSyncBeforeSend,
});
export type OnshapeProjectSetSyncBeforeSendInput = typeof OnshapeProjectSetSyncBeforeSendInput.Type;

export const OnshapeProjectMutationResult = Schema.Struct({
  projectId: ProjectId,
});
export type OnshapeProjectMutationResult = typeof OnshapeProjectMutationResult.Type;

/**
 * An Onshape tab, as the address of the page that shows it. Only the server reads which CAD
 * source an address names (`onshapeProjectSourceIdentity`: the Onshape host, the document, the
 * workspace, version or microversion, the tab, and the configuration), so a client sends the
 * address whole and compares no ids of its own.
 */
export const OnshapeTabProjectFindInput = Schema.Struct({
  url: OnshapeProjectCreateBaseInput.fields.url,
});
export type OnshapeTabProjectFindInput = typeof OnshapeTabProjectFindInput.Type;

/** The project of an Onshape tab's source, or null when no project reviews that source. */
export const OnshapeTabProjectFindResult = Schema.Struct({
  projectId: Schema.NullOr(ProjectId),
});
export type OnshapeTabProjectFindResult = typeof OnshapeTabProjectFindResult.Type;

/** A tab to open a project for. `title` names the project when the server has to make one. */
export const OnshapeTabProjectOpenInput = Schema.Struct({
  ...OnshapeTabProjectFindInput.fields,
  title: OnshapeProjectCreateBaseInput.fields.title,
});
export type OnshapeTabProjectOpenInput = typeof OnshapeTabProjectOpenInput.Type;

export const OnshapeAccessKeyId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_ONSHAPE_ACCESS_KEY_ID_LENGTH),
);
export type OnshapeAccessKeyId = typeof OnshapeAccessKeyId.Type;

export const OnshapeSecretKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_ONSHAPE_SECRET_KEY_LENGTH),
);
export type OnshapeSecretKey = typeof OnshapeSecretKey.Type;

export const OnshapeRetryAfterSeconds = NonNegativeInt.check(
  Schema.isLessThanOrEqualTo(MAX_ONSHAPE_RETRY_AFTER_SECONDS),
);
export type OnshapeRetryAfterSeconds = typeof OnshapeRetryAfterSeconds.Type;

/**
 * Onshape API calls this app made with one connection in a calendar year. Onshape bills only calls
 * that return 2xx or 3xx and reports usage nowhere in its API, so this is cadsense's own count:
 * other apps using the same account are not in it.
 */
export const OnshapeApiUsage = Schema.Struct({
  year: Schema.Int,
  used: NonNegativeInt,
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_ONSHAPE_YEARLY_API_LIMIT)),
});
export type OnshapeApiUsage = typeof OnshapeApiUsage.Type;

/**
 * The only saved connection shape permitted to cross the server boundary.
 * Credentials deliberately exist only on the write inputs below.
 */
export const OnshapeConnectionSummary = Schema.Struct({
  connectionId: OnshapeConnectionId,
  name: OnshapeConnectionName,
  host: OnshapeConnectionHost,
  verifiedAt: IsoDateTime,
  updatedAt: IsoDateTime,
  apiUsage: OnshapeApiUsage,
});
export type OnshapeConnectionSummary = typeof OnshapeConnectionSummary.Type;

export const OnshapeConnectionListResult = Schema.Struct({
  connections: Schema.Array(OnshapeConnectionSummary),
  catalogUpdatedAt: IsoDateTime,
});
export type OnshapeConnectionListResult = typeof OnshapeConnectionListResult.Type;

/** Creates and verifies a connection in one explicit user action. */
export const OnshapeConnectionCreateInput = Schema.Struct({
  name: OnshapeConnectionName,
  host: OnshapeConnectionHost,
  accessKeyId: OnshapeAccessKeyId,
  secretKey: OnshapeSecretKey,
});
export type OnshapeConnectionCreateInput = typeof OnshapeConnectionCreateInput.Type;

/** Renaming is entirely local and must not cause an Onshape request. */
export const OnshapeConnectionRenameInput = Schema.Struct({
  connectionId: OnshapeConnectionId,
  name: OnshapeConnectionName,
});
export type OnshapeConnectionRenameInput = typeof OnshapeConnectionRenameInput.Type;

/** Sets the yearly API call limit of the account's Onshape plan. Local; contacts no one. */
export const OnshapeConnectionSetApiLimitInput = Schema.Struct({
  connectionId: OnshapeConnectionId,
  limit: OnshapeApiUsage.fields.limit,
});
export type OnshapeConnectionSetApiLimitInput = typeof OnshapeConnectionSetApiLimitInput.Type;

/** Replaces the host and credentials after one explicit verification request. */
export const OnshapeConnectionReplaceCredentialsInput = Schema.Struct({
  connectionId: OnshapeConnectionId,
  host: OnshapeConnectionHost,
  accessKeyId: OnshapeAccessKeyId,
  secretKey: OnshapeSecretKey,
});
export type OnshapeConnectionReplaceCredentialsInput =
  typeof OnshapeConnectionReplaceCredentialsInput.Type;

export const OnshapeConnectionRemoveInput = Schema.Struct({
  connectionId: OnshapeConnectionId,
});
export type OnshapeConnectionRemoveInput = typeof OnshapeConnectionRemoveInput.Type;

export const OnshapeConnectionRemoveResult = Schema.Struct({
  connectionId: OnshapeConnectionId,
  updatedAt: IsoDateTime,
});
export type OnshapeConnectionRemoveResult = typeof OnshapeConnectionRemoveResult.Type;

export class OnshapeInvalidCredentialsError extends Schema.TaggedErrorClass<OnshapeInvalidCredentialsError>()(
  "OnshapeInvalidCredentialsError",
  {},
) {
  override get message(): string {
    return "Onshape rejected these credentials.";
  }
}

export class OnshapeAnnualQuotaExceededError extends Schema.TaggedErrorClass<OnshapeAnnualQuotaExceededError>()(
  "OnshapeAnnualQuotaExceededError",
  {},
) {
  override get message(): string {
    return "The Onshape API annual quota is exhausted.";
  }
}

/**
 * Onshape asked for no more calls for a while (429), or the server still waits out its last ask.
 * `route` is the route it limits, when the call went by one: Onshape limits each by itself.
 */
export class OnshapeRateLimitError extends Schema.TaggedErrorClass<OnshapeRateLimitError>()(
  "OnshapeRateLimitError",
  {
    retryAfterSeconds: Schema.optionalKey(OnshapeRetryAfterSeconds),
    route: Schema.optionalKey(OnshapeRoute),
  },
) {
  override get message(): string {
    return this.retryAfterSeconds === undefined
      ? "Onshape is rate limiting requests."
      : `Onshape is rate limiting requests. Try again in ${this.retryAfterSeconds} seconds.`;
  }
}

export class OnshapeInsufficientPermissionsError extends Schema.TaggedErrorClass<OnshapeInsufficientPermissionsError>()(
  "OnshapeInsufficientPermissionsError",
  {},
) {
  override get message(): string {
    return "These Onshape credentials do not grant the required read access.";
  }
}

export class OnshapeRedirectError extends Schema.TaggedErrorClass<OnshapeRedirectError>()(
  "OnshapeRedirectError",
  {},
) {
  override get message(): string {
    return "Onshape redirected the verification request unexpectedly.";
  }
}

export class OnshapeVerificationThrottledError extends Schema.TaggedErrorClass<OnshapeVerificationThrottledError>()(
  "OnshapeVerificationThrottledError",
  {
    retryAfterSeconds: Schema.optionalKey(OnshapeRetryAfterSeconds),
  },
) {
  override get message(): string {
    return this.retryAfterSeconds === undefined
      ? "Connection verification is temporarily throttled."
      : `Connection verification is temporarily throttled. Try again in ${this.retryAfterSeconds} seconds.`;
  }
}

export class OnshapeResponseError extends Schema.TaggedErrorClass<OnshapeResponseError>()(
  "OnshapeResponseError",
  /** `no-browser-tab`: a browser session call found no Onshape tab in the browser to make it. */
  { reason: Schema.Literals(["too-large", "timeout", "no-browser-tab"]) },
) {
  override get message(): string {
    switch (this.reason) {
      case "too-large":
        return "The Onshape response exceeds the supported download size.";
      case "timeout":
        return "The Onshape request timed out.";
      case "no-browser-tab":
        return "Open the document in Onshape in this browser, then try again.";
    }
  }
}

export class OnshapeNetworkError extends Schema.TaggedErrorClass<OnshapeNetworkError>()(
  "OnshapeNetworkError",
  {},
) {
  override get message(): string {
    return "Could not reach Onshape.";
  }
}

export class OnshapeInvalidHostError extends Schema.TaggedErrorClass<OnshapeInvalidHostError>()(
  "OnshapeInvalidHostError",
  {},
) {
  override get message(): string {
    return "The Onshape host is invalid.";
  }
}

export class OnshapeConnectionNotFoundError extends Schema.TaggedErrorClass<OnshapeConnectionNotFoundError>()(
  "OnshapeConnectionNotFoundError",
  {
    connectionId: OnshapeConnectionId,
  },
) {
  // The built-in browser session connection exists only while a browser has given the server a
  // relay, so its absence means the browser and Cadsense desktop are not linked.
  override get message(): string {
    return this.connectionId === BROWSER_SESSION_ONSHAPE_CONNECTION_ID
      ? "This browser is not linked to Cadsense desktop. Open Cadsense desktop, then try again."
      : "The Onshape connection was not found.";
  }
}

export class OnshapeConnectionConflictError extends Schema.TaggedErrorClass<OnshapeConnectionConflictError>()(
  "OnshapeConnectionConflictError",
  {},
) {
  override get message(): string {
    return "An Onshape connection with that name already exists.";
  }
}

export class OnshapeBuiltInConnectionError extends Schema.TaggedErrorClass<OnshapeBuiltInConnectionError>()(
  "OnshapeBuiltInConnectionError",
  {},
) {
  override get message(): string {
    return "The browser session connection is built in. It cannot be changed or removed.";
  }
}

/**
 * Onshape refused the account of the browser an operation read through this document (401 or
 * 403). There is no key to check: the tab is signed out, or signed in as someone who may not open
 * the document. `account` is that someone, when known.
 */
export class OnshapeBrowserRefusedError extends Schema.TaggedErrorClass<OnshapeBrowserRefusedError>()(
  "OnshapeBrowserRefusedError",
  { account: Schema.optionalKey(OnshapeAccount) },
) {
  override get message(): string {
    const advice =
      "Sign in to Onshape in this browser tab, with an account that can open this document.";
    return this.account?.name === undefined ? advice : `${advice} ${this.account.name} cannot.`;
  }
}

/**
 * The browser an operation reads through cannot serve it, and the project allows nothing else,
 * or the operation was already running there:
 *
 * - "no-browser": no browser with the Cadsense extension has the server's relay.
 * - "not-answering": the browser's Onshape tab did not answer.
 * - "gone": the browser the operation was reading through went away.
 * - "wrong-user": that browser is now signed in to Onshape as another account.
 */
export class OnshapeBrowserUnavailableError extends Schema.TaggedErrorClass<OnshapeBrowserUnavailableError>()(
  "OnshapeBrowserUnavailableError",
  { reason: Schema.Literals(["no-browser", "not-answering", "gone", "wrong-user"]) },
) {
  override get message(): string {
    switch (this.reason) {
      case "no-browser":
        return "This project reads Onshape through the Cadsense browser extension. Open the document in Onshape in a browser that has the extension, then try again.";
      case "not-answering":
        return "The Onshape tab in your browser did not answer. Reload it, then try again.";
      case "gone":
        return "The browser that was reading Onshape for this project is no longer connected. Open the document in Onshape in that browser, then try again.";
      case "wrong-user":
        return "The browser signed in to Onshape as another account while this ran. Try again.";
    }
  }
}

/**
 * An API-key connection has spent the calls its yearly limit allows (`OnshapeApiUsage`), and the
 * server refused to make another on it. Nothing was sent. `used` and `limit` are the
 * connection's count and limit for `year` when it was refused. `host` is its Onshape host: a
 * browser can read `https://cad.onshape.com` only, so only there is syncing through the browser
 * a way on (for a "key only" project, after the user chooses a browser mode).
 */
export class OnshapeApiBudgetError extends Schema.TaggedErrorClass<OnshapeApiBudgetError>()(
  "OnshapeApiBudgetError",
  {
    connectionId: OnshapeConnectionId,
    connectionName: OnshapeConnectionName,
    host: OnshapeConnectionHost,
    year: Schema.Int,
    used: NonNegativeInt,
    limit: OnshapeApiUsage.fields.limit,
  },
) {
  override get message(): string {
    return `${this.connectionName} has used ${this.used} of its ${this.limit} Onshape API calls for ${this.year}. Raise its limit in Settings${
      this.host === ONSHAPE_PUBLIC_STACK_ORIGIN ? ", or sync through your browser" : ""
    }.`;
  }
}

export const OnshapeConnectionPersistenceOperation = Schema.Literals([
  "list",
  "create",
  "rename",
  "set-api-limit",
  "replace-credentials",
  "remove",
]);
export type OnshapeConnectionPersistenceOperation =
  typeof OnshapeConnectionPersistenceOperation.Type;

export class OnshapeConnectionPersistenceError extends Schema.TaggedErrorClass<OnshapeConnectionPersistenceError>()(
  "OnshapeConnectionPersistenceError",
  {
    operation: OnshapeConnectionPersistenceOperation,
  },
) {
  override get message(): string {
    return "Could not save the Onshape connection change.";
  }
}

export const OnshapeConnectionError = Schema.Union([
  OnshapeInvalidCredentialsError,
  OnshapeInsufficientPermissionsError,
  OnshapeAnnualQuotaExceededError,
  OnshapeRateLimitError,
  OnshapeRedirectError,
  OnshapeVerificationThrottledError,
  OnshapeNetworkError,
  OnshapeResponseError,
  OnshapeInvalidHostError,
  OnshapeConnectionNotFoundError,
  OnshapeConnectionConflictError,
  OnshapeBuiltInConnectionError,
  OnshapeBrowserRefusedError,
  OnshapeBrowserUnavailableError,
  OnshapeApiBudgetError,
  OnshapeConnectionPersistenceError,
]);
export type OnshapeConnectionError = typeof OnshapeConnectionError.Type;

export const isOnshapeConnectionError = Schema.is(OnshapeConnectionError);

export class OnshapeProjectInvalidUrlError extends Schema.TaggedErrorClass<OnshapeProjectInvalidUrlError>()(
  "OnshapeProjectInvalidUrlError",
  {},
) {
  override get message(): string {
    return "Enter an Onshape document or element URL.";
  }
}

/**
 * The address a client sent as an Onshape tab's is none: another site, another page of Onshape,
 * or an address the server cannot read one source from. The sidebar shows the message as it is.
 */
export class OnshapeTabNotDocumentError extends Schema.TaggedErrorClass<OnshapeTabNotDocumentError>()(
  "OnshapeTabNotDocumentError",
  {},
) {
  override get message(): string {
    return "This page is not an Onshape document.";
  }
}

export class OnshapeProjectHostMismatchError extends Schema.TaggedErrorClass<OnshapeProjectHostMismatchError>()(
  "OnshapeProjectHostMismatchError",
  {},
) {
  override get message(): string {
    return "This Onshape URL belongs to a different Onshape host.";
  }
}

export class OnshapeProjectNotFoundError extends Schema.TaggedErrorClass<OnshapeProjectNotFoundError>()(
  "OnshapeProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return "The Onshape project was not found.";
  }
}

export class OnshapeProjectConflictError extends Schema.TaggedErrorClass<OnshapeProjectConflictError>()(
  "OnshapeProjectConflictError",
  {},
) {
  override get message(): string {
    return "That Onshape CAD source is already added as a project.";
  }
}

export const OnshapeProjectOperation = Schema.Literals([
  "create",
  "set-connection",
  "set-access",
  "set-sync-before-send",
  "find",
]);
export type OnshapeProjectOperation = typeof OnshapeProjectOperation.Type;

export class OnshapeProjectOperationError extends Schema.TaggedErrorClass<OnshapeProjectOperationError>()(
  "OnshapeProjectOperationError",
  { operation: OnshapeProjectOperation },
) {
  override get message(): string {
    return this.operation === "find"
      ? "Could not look up the Onshape project."
      : "Could not save the Onshape project change.";
  }
}

export const OnshapeProjectError = Schema.Union([
  OnshapeConnectionNotFoundError,
  OnshapeProjectInvalidUrlError,
  OnshapeTabNotDocumentError,
  OnshapeProjectHostMismatchError,
  OnshapeProjectNotFoundError,
  OnshapeProjectConflictError,
  OnshapeProjectOperationError,
]);
export type OnshapeProjectError = typeof OnshapeProjectError.Type;

export const isOnshapeProjectError = Schema.is(OnshapeProjectError);
