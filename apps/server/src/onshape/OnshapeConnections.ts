import {
  OnshapeAnnualQuotaExceededError,
  OnshapeApiBudgetError,
  OnshapeAccessKeyId,
  OnshapeSecretKey,
  OnshapeConnectionConflictError,
  type OnshapeConnectionCreateInput,
  type OnshapeConnectionError,
  OnshapeConnectionId,
  type OnshapeConnectionListResult,
  OnshapeConnectionNotFoundError,
  OnshapeConnectionPersistenceError,
  type OnshapeConnectionPersistenceOperation,
  type OnshapeConnectionRemoveInput,
  type OnshapeConnectionRemoveResult,
  type OnshapeConnectionRenameInput,
  type OnshapeConnectionReplaceCredentialsInput,
  type OnshapeConnectionSetApiLimitInput,
  type OnshapeApiUsage,
  OnshapeApiKeyRequiredError,
  OnshapeBuiltInConnectionError,
  type OnshapeRoute,
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  isBrowserSessionConnectionId,
  DEFAULT_ONSHAPE_YEARLY_API_LIMIT,
  MAX_ONSHAPE_YEARLY_API_LIMIT,
  OnshapeConnectionSummary,
  OnshapeInsufficientPermissionsError,
  OnshapeInvalidCredentialsError,
  OnshapeInvalidHostError,
  OnshapeNetworkError,
  OnshapeResponseError,
  OnshapeRateLimitError,
  OnshapeRedirectError,
  OnshapeVerificationThrottledError,
  ONSHAPE_API_BASE_PATH,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  allowedOnshapeExport,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { CadProgressReporter } from "../cad/CadOperationProgress.ts";
import { MAX_ONSHAPE_DOWNLOAD_REDIRECTS } from "./OnshapeApiPolicy.ts";
import * as OnshapeRequestSigner from "./OnshapeRequestSigner.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";

const CREDENTIAL_VERSION = 1 as const;
const VERIFY_PATH = `${ONSHAPE_API_BASE_PATH}/documents`;
const VERIFY_QUERY = "limit=1";
const VERIFY_CONTENT_TYPE = "application/json";
const VERIFICATION_WINDOW_MS = 60_000;
const VERIFICATION_LIMIT_PER_WINDOW = 5;

const StoredCredentials = Schema.Struct({
  version: Schema.Literal(CREDENTIAL_VERSION),
  accessKeyId: OnshapeAccessKeyId,
  secretKey: OnshapeSecretKey,
});
type StoredCredentials = typeof StoredCredentials.Type;
/**
 * How one connection's calls reach Onshape. An API-key connection signs each call and sends it
 * straight to Onshape. The built-in browser session connection sends it unsigned through a
 * relay, where the tab's cookies authenticate it.
 */
type OnshapeAccess =
  | { readonly kind: "api-key"; readonly credentials: StoredCredentials }
  | { readonly kind: "browser-session" };

/**
 * The kind of access a connection's calls use, from its id alone: the built-in connection reads
 * through a browser tab, every other connection with its API key. Onshape meters API-key calls
 * against a yearly allowance and not a browser session's, so the importer spends calls more
 * freely on "browser-session" (`sourceGeometry` in `OnshapeBulkAcquisition.ts`).
 *
 * Ask it of the connection `OnshapeConnections.begin` gave an operation, not of the one a
 * project saved: `begin` decides which of the two an operation runs on.
 */
export const onshapeAccessKind = (connectionId: OnshapeConnectionId): OnshapeRoute =>
  isBrowserSessionConnectionId(connectionId) ? "browser-session" : "api-key";
/** Onshape's own sign-in check: 200 with the user when signed in, 204 for a visitor. */
const SESSION_PATH = `${ONSHAPE_API_BASE_PATH}/users/sessioninfo`;
/**
 * How long `begin` waits for a tab to answer the sign-in check before the operation runs on the
 * key. A relayed call has a minute (`RELAYED_READ_DEADLINE`), which a tab that takes a call and
 * never answers (a frozen background tab) would add to every operation. Five seconds:
 *
 * - The check is a GET with a small answer. Through a real tab it took 148 ms, and the relayed
 *   calls of that run took 52 ms to 1.2 s (the host log of an e2e run), so five seconds is about
 *   four times the slowest and thirty times the check itself.
 * - What it costs when it is wrong: a tab busy enough to take longer (one relayed call took 17
 *   seconds) loses that one operation to the key, 1 to 7 metered calls, and the next operation
 *   asks the tab again.
 */
const SESSION_CHECK_DEADLINE = "5 seconds";
/**
 * How long a document stays off the browser route after a tab was refused it part way through an
 * operation, while a key can read it instead. Twelve hours, about a working day:
 *
 * - What refuses a tab part way (the signed-in user may view a shared document and not export
 *   it, or is another user than the key's owner) does not change by itself in minutes. Each time
 *   the memory ends, the next sync picks the tab, is refused, and fails once before the one after
 *   it runs on the key. A short time would make that failure a regular one.
 * - What a long time costs is metered calls on the key after the user did fix the tab's access:
 *   1 for a sync that finds nothing changed and 2 to 7 for one that does
 *   (`OnshapeRequestExperiments.md`, "Changed syncs"). The memory also ends when any browser
 *   registers its relay, which the extension does each time one of its pages opens, and when the
 *   server restarts, so a user who goes back to the extension gets the tab back at once.
 */
export const BROWSER_REFUSAL_MEMORY_MS = 12 * 60 * 60 * 1_000;
/**
 * Whether a read's refusal is remembered for its document (`BROWSER_REFUSAL_MEMORY_MS`). Off
 * while `begin` tries the tab for an operation's first read: a refusal there sends that one
 * operation to the key by itself, and the next operation asks the tab again.
 */
const RemembersBrowserRefusals = Context.Reference<boolean>(
  "@cadsense/server/onshape/OnshapeConnections/RemembersBrowserRefusals",
  { defaultValue: () => true },
);
/**
 * The documents a read is about: the one in its path, and the one a linked part's read names as
 * the document it is read for (`linkDocumentId`, which the importer sets to the document being
 * synced). Empty for a read about no document, such as the sign-in check.
 */
const documentsOf = (path: string, query: string): ReadonlyArray<string> => {
  const inPath = /\/d\/([0-9a-f]{24})(?:\/|$)/i.exec(path)?.[1];
  const linkedFrom = new URLSearchParams(query).get("linkDocumentId");
  return [inPath, linkedFrom].flatMap((id) => (id ? [id.toLowerCase()] : []));
};
/** Reserved for the built-in connection, so a user's connection can never take its row's name. */
const BROWSER_SESSION_CONNECTION_NAME = "Browser session";
const isReservedName = (name: string) =>
  name.trim().toLowerCase() === BROWSER_SESSION_CONNECTION_NAME.toLowerCase();
/** The built-in connection has no secret. Its row carries this in place of a revision. */
const BROWSER_SESSION_CREDENTIAL_REVISION = "browser-session";
const decodeOnshapeConnectionSummary = Schema.decodeUnknownEffect(OnshapeConnectionSummary);
const encodeRequestBody = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeStoredCredentials = Schema.encodeSync(Schema.fromJsonString(StoredCredentials));
const decodeStoredCredentials = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredCredentials),
);

interface ConnectionRow {
  readonly connectionId: string;
  readonly name: string;
  readonly host: string;
  readonly credentialRevision: string;
  readonly verifiedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly apiCallsYear: number;
  readonly apiCallsUsed: number;
  readonly apiCallLimit: number;
}

interface CredentialBlobRow {
  readonly connectionId: string;
  readonly credentialRevision: string;
}

interface ConnectionCatalogRow {
  readonly updatedAt: string;
}

export interface OnshapeReadRequest {
  readonly connectionId: OnshapeConnectionId;
  readonly host: string;
  readonly path: string;
  readonly query: string;
}

export type OnshapeJsonMethod =
  | { readonly method?: "GET"; readonly body?: never }
  | { readonly method: "POST"; readonly body: Readonly<Record<string, unknown>> };
export type OnshapeJsonRequest = OnshapeReadRequest & OnshapeJsonMethod;

export interface OnshapeBinaryReadRequest<E = never, R = never> extends OnshapeReadRequest {
  readonly bulkExport?: boolean;
  readonly beforeRequest?: Effect.Effect<void, E, R>;
  readonly beforeChunk?: (receivedBytes: number) => Effect.Effect<void, E, R>;
}

export interface OnshapeBinaryReadResult {
  readonly bytes: Uint8Array;
  readonly contentType: string | null;
}

/** What `begin` gives an operation: the connection to name on every later read, and its first. */
export interface OnshapeOperationStart {
  /**
   * The connection this operation runs on, which may not be the one the project saved. Pass it to
   * every later `readJson` and `readBinary`, and to whatever keys off a connection.
   */
  readonly connectionId: OnshapeConnectionId;
  /** The JSON answer to the operation's first read, made on that connection. */
  readonly body: unknown;
}

/**
 * Saved Onshape connections and every read through them. A caller names a connection by id and
 * never chooses how its calls travel: this module signs and sends an API-key connection's calls
 * straight to Onshape, and relays the built-in browser session connection's calls to a signed-in
 * tab (`BROWSER_SESSION_ONSHAPE_CONNECTION_ID`).
 *
 * An operation on a project's document (a catalog refresh, a sync) starts with `begin`, which
 * decides its route once and makes its first read on it:
 *
 *   const { connectionId, body } = yield* connections.begin({ ...firstRead, connectionId: saved });
 *   yield* connections.readJson({ ...nextRead, connectionId });   // and every later read
 *
 * - A browser tab first, when a tab can read the document: its calls are not metered. That means
 *   the first read answers through a relay, and, when a key could be used instead, that the tab
 *   is signed in. A signed-out tab lists a public document and is then refused its geometry, so
 *   the first read alone would send such an operation to a route that cannot finish it.
 * - Else an API key: the project's saved connection, or for a project saved on the built-in
 *   connection the one saved connection for its Onshape host. With none or several, `begin` fails
 *   with the tab's own refusal if it has one to act on, else `OnshapeApiKeyRequiredError`.
 * - The route is the connection `begin` returns, and it is fixed for the operation: a read through
 *   the built-in connection never falls back to a key. The fetch profiles differ (see
 *   `sourceGeometry`), and the browser's would spend hundreds of metered calls on a key. An
 *   operation whose route fails mid-way fails, and the next one decides again.
 * - Calls a tab makes count on the built-in connection, never on a key. `begin` tells the running
 *   operation its route (`CadProgressReporter.route`), and counts for it only calls on that route.
 * - Onshape limits each route by itself. After a 429 with Retry-After a route makes no call
 *   until that time has passed, and the other route goes on. A limited tab counts as a tab that
 *   cannot, so the operation runs on the key.
 * - A tab has `SESSION_CHECK_DEADLINE` to answer the sign-in check. One that takes the call and
 *   does not answer in that time cannot, for this operation only.
 * - A tab that passes those checks can still be refused a later read: its user may view a shared
 *   document and not export it. Such an operation fails, and without more the next one would
 *   pick the tab and fail again, for good. So a read through the tab that Onshape refuses for
 *   its document (401 or 403) is remembered for that document, and `begin` leaves the tab out
 *   for it while a key can be used instead, for `BROWSER_REFUSAL_MEMORY_MS` or until the set of
 *   relays changes. With no key the tab is still tried: its refusal is what the user must see.
 *   Nothing else is remembered. A 404, a 5xx, a timeout and a browser with no tab are not
 *   refusals of the tab's user: the code cannot tell a 404 from a failed network call once it is
 *   an `OnshapeNetworkError`, callers carry on after one (the BOM read), and a key gets the same
 *   404 for a part that is gone.
 *
 * The built-in connection exists only while the server holds a browser session relay. Without one
 * it is absent from `list` and every read through it fails with `OnshapeConnectionNotFoundError`.
 * It is never a saved connection, so `rename`, `setApiLimit`, `replaceCredentials` and `remove`
 * fail for it with `OnshapeBuiltInConnectionError`. Its name is reserved: `create` and `rename`
 * answer `OnshapeConnectionConflictError` for it.
 */
export interface OnshapeConnectionsShape {
  /** `input` is the operation's first read, a GET, naming the connection the project saved. */
  readonly begin: (
    input: OnshapeReadRequest,
  ) => Effect.Effect<OnshapeOperationStart, OnshapeConnectionError>;
  readonly readBinary: <E = never, R = never>(
    input: OnshapeBinaryReadRequest<E, R>,
  ) => Effect.Effect<OnshapeBinaryReadResult, OnshapeConnectionError | E, R>;
  readonly readJson: (input: OnshapeJsonRequest) => Effect.Effect<unknown, OnshapeConnectionError>;
  readonly list: () => Effect.Effect<OnshapeConnectionListResult, OnshapeConnectionError>;
  readonly create: (
    input: OnshapeConnectionCreateInput,
  ) => Effect.Effect<OnshapeConnectionSummary, OnshapeConnectionError>;
  readonly rename: (
    input: OnshapeConnectionRenameInput,
  ) => Effect.Effect<OnshapeConnectionSummary, OnshapeConnectionError>;
  readonly setApiLimit: (
    input: OnshapeConnectionSetApiLimitInput,
  ) => Effect.Effect<OnshapeConnectionSummary, OnshapeConnectionError>;
  /** This year's API calls through a connection. Reads the database; contacts no one. */
  readonly apiUsage: (
    connectionId: OnshapeConnectionId,
  ) => Effect.Effect<OnshapeApiUsage, OnshapeConnectionError>;
  readonly replaceCredentials: (
    input: OnshapeConnectionReplaceCredentialsInput,
  ) => Effect.Effect<OnshapeConnectionSummary, OnshapeConnectionError>;
  readonly remove: (
    input: OnshapeConnectionRemoveInput,
  ) => Effect.Effect<OnshapeConnectionRemoveResult, OnshapeConnectionError>;
}

export class OnshapeConnections extends Context.Service<
  OnshapeConnections,
  OnshapeConnectionsShape
>()("@cadsense/server/onshape/OnshapeConnections") {}

const secretName = (connectionId: string, revision: string) =>
  `onshape-connection-${connectionId}-credentials-${revision}`;

const persistenceError = (operation: OnshapeConnectionPersistenceOperation) =>
  new OnshapeConnectionPersistenceError({ operation });

const encodeCredentials = (credentials: StoredCredentials) =>
  new TextEncoder().encode(encodeStoredCredentials(credentials));

const normalizeHost = Effect.fn("OnshapeConnections.normalizeHost")(function* (host: string) {
  return yield* Effect.try({
    try: () => {
      const candidate = host.includes("://") ? host : `https://${host}`;
      const url = new URL(candidate);
      const hostname = url.hostname.toLowerCase();
      if (
        url.protocol !== "https:" ||
        (hostname !== "onshape.com" && !hostname.endsWith(".onshape.com")) ||
        url.port !== "" ||
        url.username !== "" ||
        url.password !== "" ||
        url.pathname !== "/" ||
        url.search !== "" ||
        url.hash !== ""
      ) {
        throw new Error("unsupported host shape");
      }
      return url.origin;
    },
    catch: () => new OnshapeInvalidHostError(),
  });
});

const parseRetryAfterSeconds = (value: string | null): number | undefined => {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds <= 86_400 ? seconds : undefined;
};

const nextUpdatedAt = Effect.fn("OnshapeConnections.nextUpdatedAt")(function* (
  previousUpdatedAt: string | null,
) {
  const now = yield* DateTime.now;
  if (previousUpdatedAt === null) return DateTime.formatIso(now);
  const previous = DateTime.makeUnsafe(previousUpdatedAt);
  return DateTime.formatIso(
    DateTime.isLessThan(previous, now) ? now : DateTime.add(previous, { milliseconds: 1 }),
  );
});

const currentYear = DateTime.now.pipe(Effect.map((now) => DateTime.getPartUtc(now, "year")));

/** A count saved in an earlier year is this year's zero. */
const apiUsageOf = (row: ConnectionRow, year: number): OnshapeApiUsage => ({
  year,
  used: row.apiCallsYear === year ? row.apiCallsUsed : 0,
  limit: row.apiCallLimit,
});

const decodeSummary = Effect.fn("OnshapeConnections.decodeSummary")(function* (
  row: ConnectionRow,
  operation: OnshapeConnectionPersistenceOperation,
) {
  return yield* decodeOnshapeConnectionSummary({
    connectionId: row.connectionId,
    name: row.name,
    host: row.host,
    verifiedAt: row.verifiedAt,
    updatedAt: row.updatedAt,
    apiUsage: apiUsageOf(row, yield* currentYear),
  }).pipe(Effect.mapError(() => persistenceError(operation)));
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secretStore = yield* ServerSecretStore;
  const signer = yield* OnshapeRequestSigner.OnshapeRequestSigner;
  const transport = yield* OnshapeTransport.OnshapeTransport;
  const browserSession = yield* OnshapeTransport.OnshapeBrowserSession;
  const crypto = yield* Crypto.Crypto;
  const mutationLock = yield* Semaphore.make(1);
  const verificationAttempts: Array<number> = [];
  const cleanupRetries = new Map<
    string,
    {
      readonly row: CredentialBlobRow;
      readonly operation: OnshapeConnectionPersistenceOperation;
    }
  >();
  /**
   * Until when Onshape asked for no more calls (a 429 with Retry-After), for each route. The two
   * are apart: Onshape limits a browser session and an API key separately, so a limit on the tab,
   * which reads 16 studios at a time, must not stop a key, nor a key's limit the tab.
   */
  const blockedUntilMs: Record<OnshapeRoute, number> = { "browser-session": 0, "api-key": 0 };
  /**
   * Documents a tab was refused part way through an operation, by document id: until when that is
   * remembered, and the browser session's change count it was learned under.
   */
  const browserRefusals = new Map<string, { readonly untilMs: number; readonly changes: number }>();

  const cleanupRetryKey = (row: CredentialBlobRow) =>
    `${row.connectionId}:${row.credentialRevision}`;

  const queryRows = Effect.fn("OnshapeConnections.queryRows")(function* (
    operation: OnshapeConnectionPersistenceOperation,
  ) {
    return yield* sql<ConnectionRow>`
      SELECT
        connection_id AS "connectionId",
        name,
        host,
        credential_revision AS "credentialRevision",
        verified_at AS "verifiedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        api_calls_year AS "apiCallsYear",
        api_calls_used AS "apiCallsUsed",
        api_call_limit AS "apiCallLimit"
      FROM onshape_connections
      ORDER BY created_at ASC, connection_id ASC
    `.pipe(Effect.mapError(() => persistenceError(operation)));
  });

  const getRow = Effect.fn("OnshapeConnections.getRow")(function* (
    connectionId: OnshapeConnectionId,
    operation: OnshapeConnectionPersistenceOperation,
  ) {
    return yield* sql<ConnectionRow>`
      SELECT
        connection_id AS "connectionId",
        name,
        host,
        credential_revision AS "credentialRevision",
        verified_at AS "verifiedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        api_calls_year AS "apiCallsYear",
        api_calls_used AS "apiCallsUsed",
        api_call_limit AS "apiCallLimit"
      FROM onshape_connections
      WHERE connection_id = ${connectionId}
      LIMIT 1
    `.pipe(
      Effect.mapError(() => persistenceError(operation)),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );
  });

  const getCatalogUpdatedAt = Effect.fn("OnshapeConnections.getCatalogUpdatedAt")(function* (
    operation: OnshapeConnectionPersistenceOperation,
  ) {
    const rows = yield* sql<ConnectionCatalogRow>`
      SELECT updated_at AS "updatedAt"
      FROM onshape_connection_catalog_state
      WHERE singleton = 1
    `.pipe(Effect.mapError(() => persistenceError(operation)));
    const row = rows[0];
    if (row === undefined) return yield* persistenceError(operation);
    return row.updatedAt;
  });

  const setCatalogUpdatedAt = Effect.fn("OnshapeConnections.setCatalogUpdatedAt")(function* (
    updatedAt: string,
    operation: OnshapeConnectionPersistenceOperation,
  ) {
    yield* sql`
      UPDATE onshape_connection_catalog_state
      SET updated_at = ${updatedAt}
      WHERE singleton = 1
    `.pipe(Effect.mapError(() => persistenceError(operation)));
  });

  const nameExists = Effect.fn("OnshapeConnections.nameExists")(function* (
    name: string,
    operation: OnshapeConnectionPersistenceOperation,
    excluding?: OnshapeConnectionId,
  ) {
    const rows = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found
      FROM onshape_connections
      WHERE name = ${name} COLLATE NOCASE
        AND (${excluding ?? null} IS NULL OR connection_id <> ${excluding ?? null})
      LIMIT 1
    `.pipe(Effect.mapError(() => persistenceError(operation)));
    return rows.length > 0;
  });

  const insertConnection = Effect.fn("OnshapeConnections.insertConnection")(function* (
    row: ConnectionRow,
    operation: OnshapeConnectionPersistenceOperation,
  ) {
    yield* sql`
      INSERT INTO onshape_connections (
        connection_id, name, host, credential_revision, verified_at, created_at, updated_at,
        api_calls_year, api_calls_used, api_call_limit
      ) VALUES (
        ${row.connectionId}, ${row.name}, ${row.host}, ${row.credentialRevision}, ${row.verifiedAt},
        ${row.createdAt}, ${row.updatedAt}, ${row.apiCallsYear}, ${row.apiCallsUsed},
        ${row.apiCallLimit}
      )
    `.pipe(Effect.mapError(() => persistenceError(operation)));
  });

  const trackCredential = Effect.fn("OnshapeConnections.trackCredential")(function* (
    row: CredentialBlobRow,
    state: "active" | "cleanup_pending",
    operation: OnshapeConnectionPersistenceOperation,
  ) {
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO onshape_credential_blobs (
        connection_id, credential_revision, state, created_at
      ) VALUES (
        ${row.connectionId}, ${row.credentialRevision}, ${state}, ${createdAt}
      )
      ON CONFLICT (connection_id, credential_revision) DO UPDATE SET state = excluded.state
    `.pipe(Effect.mapError(() => persistenceError(operation)));
  });

  const untrackCredential = Effect.fn("OnshapeConnections.untrackCredential")(function* (
    row: CredentialBlobRow,
    operation: OnshapeConnectionPersistenceOperation,
  ) {
    yield* sql`
      DELETE FROM onshape_credential_blobs
      WHERE connection_id = ${row.connectionId}
        AND credential_revision = ${row.credentialRevision}
    `.pipe(Effect.mapError(() => persistenceError(operation)));
  });

  const cleanupTrackedCredential = Effect.fn("OnshapeConnections.cleanupTrackedCredential")(
    function* (row: CredentialBlobRow, operation: OnshapeConnectionPersistenceOperation) {
      yield* secretStore
        .remove(secretName(row.connectionId, row.credentialRevision))
        .pipe(Effect.mapError(() => persistenceError(operation)));
      yield* untrackCredential(row, operation);
      cleanupRetries.delete(cleanupRetryKey(row));
    },
  );

  const scheduleCleanupRetry = Effect.fn("OnshapeConnections.scheduleCleanupRetry")(
    (row: CredentialBlobRow, operation: OnshapeConnectionPersistenceOperation) =>
      Effect.sync(() => cleanupRetries.set(cleanupRetryKey(row), { row, operation })).pipe(
        Effect.asVoid,
      ),
  );

  const retryPendingCleanup = Effect.fn("OnshapeConnections.retryPendingCleanup")(function* () {
    yield* Effect.forEach(
      [...cleanupRetries.values()],
      ({ row, operation }) => cleanupTrackedCredential(row, operation).pipe(Effect.ignore),
      { discard: true },
    );
  });

  const sweepPendingCredentials = Effect.fn("OnshapeConnections.sweepPendingCredentials")(
    function* () {
      const rows = yield* sql<CredentialBlobRow>`
        SELECT
          connection_id AS "connectionId",
          credential_revision AS "credentialRevision"
        FROM onshape_credential_blobs
        WHERE state = 'cleanup_pending'
        ORDER BY created_at ASC
      `.pipe(Effect.mapError(() => persistenceError("list")));
      yield* Effect.forEach(
        rows,
        (row) =>
          scheduleCleanupRetry(row, "remove").pipe(
            Effect.andThen(cleanupTrackedCredential(row, "remove")),
            Effect.catch(() =>
              Effect.logWarning("Failed to clean up an unused Onshape credential.", {
                connectionId: row.connectionId,
              }),
            ),
          ),
        { discard: true },
      );
    },
  );

  /** Fails, without a call, while Onshape's last Retry-After for `route` has not passed. */
  const checkRemoteCooldown = Effect.fn("OnshapeConnections.checkRemoteCooldown")(function* (
    route: OnshapeRoute,
  ) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (blockedUntilMs[route] > nowMs) {
      return yield* new OnshapeRateLimitError({
        retryAfterSeconds: Math.ceil((blockedUntilMs[route] - nowMs) / 1_000),
      });
    }
    blockedUntilMs[route] = 0;
  });

  /** Turns an answer that is no success into its error. `route` is the one the call went by. */
  const checkResponse = Effect.fn("OnshapeConnections.checkResponse")(function* (
    response: OnshapeTransport.OnshapeTransportResponse,
    route: OnshapeRoute,
  ) {
    if (response.status >= 200 && response.status < 300) return;
    if (response.status === 401) return yield* new OnshapeInvalidCredentialsError();
    if (response.status === 403) return yield* new OnshapeInsufficientPermissionsError();
    if (response.status === 402) return yield* new OnshapeAnnualQuotaExceededError();
    if (response.status >= 300 && response.status < 400) return yield* new OnshapeRedirectError();
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(response.retryAfter);
      if (retryAfterSeconds !== undefined) {
        blockedUntilMs[route] = Math.max(
          blockedUntilMs[route],
          DateTime.toEpochMillis(yield* DateTime.now) + retryAfterSeconds * 1_000,
        );
      }
      return yield* new OnshapeRateLimitError(
        retryAfterSeconds === undefined ? {} : { retryAfterSeconds },
      );
    }
    return yield* new OnshapeNetworkError();
  });

  /**
   * Claim a call in one write so concurrent syncs cannot both spend the last one.
   * Refund unbilled requests even when interrupted, but only in the year of the reservation.
   */
  const reserveCall = Effect.fn("OnshapeConnections.reserveCall")(function* (
    connectionId: OnshapeConnectionId | null,
  ) {
    // A new connection has no row yet. Creation counts its verification as call one.
    if (connectionId === null) return null;
    const year = yield* currentYear;
    const reserved = yield* sql`
      UPDATE onshape_connections
      SET api_calls_used = CASE WHEN api_calls_year = ${year} THEN api_calls_used + 1 ELSE 1 END,
          api_calls_year = ${year}
      WHERE connection_id = ${connectionId}
        AND (api_calls_year <> ${year} OR api_calls_used < api_call_limit)
      RETURNING connection_id
    `.pipe(Effect.mapError(() => persistenceError("reserve-api-call")));
    if (reserved.length === 0) {
      const row = yield* getRow(connectionId, "reserve-api-call");
      if (Option.isNone(row)) return yield* new OnshapeConnectionNotFoundError({ connectionId });
      return yield* new OnshapeApiBudgetError({
        connectionId,
        connectionName: row.value.name,
        ...apiUsageOf(row.value, year),
      });
    }
    const refund = sql`
      UPDATE onshape_connections SET api_calls_used = api_calls_used - 1
      WHERE connection_id = ${connectionId} AND api_calls_year = ${year} AND api_calls_used > 0
    `.pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.logWarning("Could not refund an unbilled Onshape API call.")),
    );
    return { refund };
  });

  /** Remembers that a tab was refused the documents of a read. See `BROWSER_REFUSAL_MEMORY_MS`. */
  const rememberBrowserRefusal = Effect.fn("OnshapeConnections.rememberBrowserRefusal")(function* (
    path: string,
    query: string,
  ) {
    if (!(yield* RemembersBrowserRefusals)) return;
    const refusal = {
      untilMs: DateTime.toEpochMillis(yield* DateTime.now) + BROWSER_REFUSAL_MEMORY_MS,
      changes: yield* browserSession.changes,
    };
    for (const documentId of documentsOf(path, query)) browserRefusals.set(documentId, refusal);
  });

  /** Whether a tab was refused one of a read's documents, and that still counts. */
  const refusedThroughBrowser = Effect.fn("OnshapeConnections.refusedThroughBrowser")(function* (
    path: string,
    query: string,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const changes = yield* browserSession.changes;
    let refused = false;
    for (const documentId of documentsOf(path, query)) {
      const refusal = browserRefusals.get(documentId);
      if (refusal === undefined) continue;
      if (refusal.untilMs > nowMs && refusal.changes === changes) refused = true;
      else browserRefusals.delete(documentId);
    }
    return refused;
  });

  const request = Effect.fn("OnshapeConnections.request")(function* <E = never, R = never>(
    connectionId: OnshapeConnectionId | null,
    host: string,
    access: OnshapeAccess,
    path: string,
    query: string,
    responseType?: "json" | "binary",
    beforeChunk?: (receivedBytes: number) => Effect.Effect<void, E, R>,
    body?: string,
    bulkExport?: boolean,
  ) {
    let guardFailure: Option.Option<E> = Option.none();
    yield* checkRemoteCooldown(access.kind);
    const headers =
      access.kind === "browser-session"
        ? { "Content-Type": VERIFY_CONTENT_TYPE }
        : yield* signer.sign({
            accessKeyId: access.credentials.accessKeyId,
            secretKey: access.credentials.secretKey,
            method: body === undefined ? "GET" : "POST",
            nonce: yield* crypto.randomUUIDv4.pipe(
              Effect.map((uuid) => uuid.replaceAll("-", "")),
              Effect.mapError(() => new OnshapeNetworkError()),
            ),
            date: DateTime.toDateUtc(yield* DateTime.now).toUTCString(),
            contentType: VERIFY_CONTENT_TYPE,
            path,
            query,
          });
    let billed = false;
    const send = () =>
      (access.kind === "browser-session" ? browserSession : transport).execute({
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body }),
        url: `${host}${path}${query ? `?${query}` : ""}`,
        headers: {
          ...headers,
          Accept:
            responseType === "binary"
              ? "application/octet-stream, model/gltf-binary, model/gltf+json"
              : "application/json",
        },
        ...(responseType ? { responseType } : {}),
        ...(bulkExport ? { bulkExport } : {}),
        // Onshape bills every 2xx and 3xx response, including download redirects, even when
        // reading its body fails afterward.
        onResponse: (status) => {
          billed = status >= 200 && status < 400;
          return billed
            ? Effect.flatMap(CadProgressReporter, (reporter) => reporter.apiCall)
            : Effect.void;
        },
        ...(beforeChunk
          ? {
              beforeChunk: (receivedBytes: number) =>
                beforeChunk(receivedBytes).pipe(
                  Effect.mapError((error) => {
                    guardFailure = Option.some(error);
                    return new OnshapeTransport.OnshapeTransportFailure();
                  }),
                ),
            }
          : {}),
      });
    const response = yield* Effect.acquireUseRelease(
      reserveCall(connectionId),
      () =>
        send().pipe(
          Effect.mapError((error) =>
            Option.isSome(guardFailure)
              ? guardFailure.value
              : error.reason
                ? new OnshapeResponseError({ reason: error.reason })
                : new OnshapeNetworkError(),
          ),
        ),
      (reservation) => (billed || !reservation ? Effect.void : reservation.refund),
    );
    // Onshape refused the tab's user this document. See `BROWSER_REFUSAL_MEMORY_MS`.
    if (access.kind === "browser-session" && (response.status === 401 || response.status === 403))
      yield* rememberBrowserRefusal(path, query);
    if (responseType !== "binary" || response.status !== 307)
      yield* checkResponse(response, access.kind);
    return response;
  });

  const verify = Effect.fn("OnshapeConnections.verify")(function* (
    connectionId: OnshapeConnectionId | null,
    host: string,
    credentials: StoredCredentials,
  ) {
    yield* checkRemoteCooldown("api-key");
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    while (
      verificationAttempts.length > 0 &&
      (verificationAttempts[0] ?? nowMs) <= nowMs - VERIFICATION_WINDOW_MS
    ) {
      verificationAttempts.shift();
    }
    if (verificationAttempts.length >= VERIFICATION_LIMIT_PER_WINDOW) {
      const retryAt = (verificationAttempts[0] ?? nowMs) + VERIFICATION_WINDOW_MS;
      return yield* new OnshapeVerificationThrottledError({
        retryAfterSeconds: Math.max(0, Math.ceil((retryAt - nowMs) / 1_000)),
      });
    }
    verificationAttempts.push(nowMs);

    // New keys are always checked against Onshape itself, never through a browser session.
    yield* request(connectionId, host, { kind: "api-key", credentials }, VERIFY_PATH, VERIFY_QUERY);
  });

  /** The host and the way to Onshape of the connection a read names. */
  const resolveAccess = Effect.fn("OnshapeConnections.resolveAccess")(function* (
    input: OnshapeReadRequest,
  ) {
    // These routes are supplied by server adapters, never an RPC or agent argument.
    const validTarget = yield* Effect.try({
      try: () => {
        const url = new URL(
          `${input.path}${input.query ? `?${input.query}` : ""}`,
          ONSHAPE_PUBLIC_STACK_ORIGIN,
        );
        return (
          input.path.startsWith(`${ONSHAPE_API_BASE_PATH}/`) &&
          url.origin === ONSHAPE_PUBLIC_STACK_ORIGIN &&
          url.pathname === input.path &&
          url.hash === "" &&
          url.search === (input.query ? `?${input.query}` : "")
        );
      },
      catch: () => new OnshapeNetworkError(),
    });
    if (!validTarget) return yield* new OnshapeNetworkError();
    const host = yield* normalizeHost(input.host);
    const kind = onshapeAccessKind(input.connectionId);
    // Outside the lock below, which making the built-in connection's row takes itself.
    if (kind === "browser-session" && !(yield* browserSessionReady))
      return yield* new OnshapeConnectionNotFoundError({ connectionId: input.connectionId });
    const access = yield* mutationLock.withPermits(1)(
      Effect.gen(function* (): Effect.fn.Return<OnshapeAccess, OnshapeConnectionError> {
        const existing = yield* getRow(input.connectionId, "list").pipe(
          Effect.mapError(() => new OnshapeNetworkError()),
        );
        if (Option.isNone(existing)) {
          return yield* new OnshapeConnectionNotFoundError({ connectionId: input.connectionId });
        }
        if (existing.value.host !== host) return yield* new OnshapeInvalidHostError();
        if (kind === "browser-session") return { kind };
        const stored = yield* secretStore
          .get(secretName(input.connectionId, existing.value.credentialRevision))
          .pipe(Effect.mapError(() => new OnshapeInvalidCredentialsError()));
        if (Option.isNone(stored)) return yield* new OnshapeInvalidCredentialsError();
        const text = yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(stored.value),
          catch: () => new OnshapeInvalidCredentialsError(),
        });
        const credentials = yield* decodeStoredCredentials(text).pipe(
          Effect.mapError(() => new OnshapeInvalidCredentialsError()),
        );
        return { kind: "api-key", credentials };
      }),
    );
    return { host, access };
  });

  const readJson: OnshapeConnectionsShape["readJson"] = Effect.fn("OnshapeConnections.readJson")(
    function* (input) {
      // The one POST is an export, which creates an external file only. The same rule is
      // checked again where a browser tab makes the call (`allowedOnshapeCall`).
      if (input.method === "POST" && !allowedOnshapeExport(input.path, input.body))
        return yield* new OnshapeNetworkError();
      const { host, access } = yield* resolveAccess(input);
      const body =
        input.method === "POST"
          ? yield* encodeRequestBody(input.body).pipe(
              Effect.mapError(() => new OnshapeNetworkError()),
            )
          : undefined;
      return (yield* request(
        input.connectionId,
        host,
        access,
        input.path,
        input.query,
        "json",
        undefined,
        body,
      )).body;
    },
  );

  const readBinary = Effect.fn("OnshapeConnections.readBinary")(function* <E = never, R = never>(
    input: OnshapeBinaryReadRequest<E, R>,
  ): Effect.fn.Return<OnshapeBinaryReadResult, OnshapeConnectionError | E, R> {
    const { host, access } = yield* resolveAccess(input);
    let url = new URL(`${host}${input.path}${input.query ? `?${input.query}` : ""}`);
    const visited = new Set([url.href]);
    for (let redirects = 0; ; redirects++) {
      yield* checkRemoteCooldown(access.kind);
      if (input.beforeRequest) yield* input.beforeRequest;
      const response = yield* request(
        input.connectionId,
        url.origin,
        access,
        url.pathname,
        url.search.slice(1),
        "binary",
        input.beforeChunk,
        undefined,
        input.bulkExport,
      );
      if (response.status !== 307) {
        if (response.status !== 200 || response.bytes === undefined)
          return yield* new OnshapeNetworkError();
        return { bytes: response.bytes, contentType: response.contentType ?? null };
      }
      if (redirects >= MAX_ONSHAPE_DOWNLOAD_REDIRECTS || !response.location) {
        return yield* new OnshapeRedirectError();
      }
      const next = yield* Effect.try({
        try: () => {
          const location = response.location!;
          const target = new URL(location, url);
          if (
            location.includes("#") ||
            Array.from(location).some(
              (character) => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f,
            ) ||
            target.protocol !== "https:" ||
            !target.hostname.endsWith(".onshape.com") ||
            target.port !== "" ||
            target.username !== "" ||
            target.password !== "" ||
            target.hash !== "" ||
            visited.has(target.href)
          )
            throw new Error("invalid redirect");
          return target;
        },
        catch: () => new OnshapeRedirectError(),
      });
      visited.add(next.href);
      url = next;
    }
  });

  yield* Effect.forever(
    Effect.sleep("30 seconds").pipe(Effect.andThen(retryPendingCleanup())),
  ).pipe(Effect.forkScoped);

  yield* sweepPendingCredentials().pipe(
    Effect.catch(() => Effect.logWarning("Failed to sweep unused Onshape credentials.")),
  );

  /**
   * Whether `connectionId` is one a user saved and may change. The built-in browser session
   * connection is not: it has no key to replace, and removing it would break its projects.
   */
  const checkSaved = (connectionId: OnshapeConnectionId) =>
    isBrowserSessionConnectionId(connectionId)
      ? Effect.fail(new OnshapeBuiltInConnectionError())
      : Effect.void;

  /**
   * Creates the row of the built-in browser session connection, so projects can name it and its
   * calls are counted. It has no secret, so no credential cleanup can ever break it. It is not
   * verified here, because a signed-out tab fails each call anyway. Its limit is the maximum:
   * Onshape does not count a browser session's calls against a yearly API allowance.
   */
  const ensureBrowserSessionConnection = Effect.fn(
    "OnshapeConnections.ensureBrowserSessionConnection",
  )(function* () {
    const existing = yield* getRow(BROWSER_SESSION_ONSHAPE_CONNECTION_ID, "create");
    if (Option.isSome(existing)) return;
    // A connection saved before the name was reserved may hold it. Names are unique.
    let name = BROWSER_SESSION_CONNECTION_NAME;
    for (let suffix = 2; yield* nameExists(name, "create"); suffix++)
      name = `${BROWSER_SESSION_CONNECTION_NAME} ${suffix}`;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const updatedAt = yield* nextUpdatedAt(yield* getCatalogUpdatedAt("create"));
    yield* sql
      .withTransaction(
        insertConnection(
          {
            connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
            name,
            host: ONSHAPE_PUBLIC_STACK_ORIGIN,
            credentialRevision: BROWSER_SESSION_CREDENTIAL_REVISION,
            verifiedAt: createdAt,
            createdAt,
            updatedAt,
            apiCallsYear: yield* currentYear,
            apiCallsUsed: 0,
            apiCallLimit: MAX_ONSHAPE_YEARLY_API_LIMIT,
          },
          "create",
        ).pipe(Effect.andThen(setCatalogUpdatedAt(updatedAt, "create"))),
      )
      .pipe(Effect.mapError(() => persistenceError("create")));
  });

  /**
   * Whether the built-in connection can be used now: the server holds a relay, and the
   * connection has its row. The row is made here, the first time a relay is seen, because relays
   * register while the server runs. It is never removed, so it is looked for once.
   */
  let browserSessionRowExists = false;
  const browserSessionReady = Effect.gen(function* () {
    if (!(yield* browserSession.available)) return false;
    if (browserSessionRowExists) return true;
    return yield* mutationLock
      .withPermits(1)(ensureBrowserSessionConnection())
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            browserSessionRowExists = true;
          }),
        ),
        Effect.as(true),
        Effect.catch(() =>
          Effect.logWarning("Failed to create the browser session connection.").pipe(
            Effect.as(false),
          ),
        ),
      );
  });

  /**
   * The API-key connection an operation falls back to: the one the project saved, or for a
   * project on the built-in connection the only saved connection for `host`. Otherwise how many
   * there are to choose from.
   */
  const fallbackKey = Effect.fn("OnshapeConnections.fallbackKey")(function* (
    connectionId: OnshapeConnectionId,
    host: string,
  ) {
    if (onshapeAccessKind(connectionId) === "api-key") return Result.succeed(connectionId);
    const rows = yield* queryRows("list").pipe(Effect.mapError(() => new OnshapeNetworkError()));
    const saved = rows.flatMap((row) =>
      row.connectionId !== BROWSER_SESSION_ONSHAPE_CONNECTION_ID && row.host === host
        ? [OnshapeConnectionId.make(row.connectionId)]
        : [],
    );
    const only = saved.length === 1 ? saved[0] : undefined;
    return only === undefined
      ? Result.fail(saved.length === 0 ? ("none" as const) : ("several" as const))
      : Result.succeed(only);
  });

  const begin: OnshapeConnectionsShape["begin"] = Effect.fn("OnshapeConnections.begin")(
    function* (input) {
      const reporter = yield* CadProgressReporter;
      const host = yield* normalizeHost(input.host);
      const key = yield* fallbackKey(input.connectionId, host);
      const started = (connectionId: OnshapeConnectionId, body: unknown) =>
        reporter
          .route({ route: onshapeAccessKind(connectionId), connectionId })
          .pipe(Effect.as({ connectionId, body }));

      let refusal = Option.none<OnshapeConnectionError>();
      // A tab that was refused this document part way through an earlier operation is left out
      // while a key can read it: that operation failed, and this one would fail the same way.
      const leaveTabOut =
        Result.isSuccess(key) && (yield* refusedThroughBrowser(input.path, input.query));
      // A relay serves the public stack only (`allowedOnshapeCall`).
      if (host === ONSHAPE_PUBLIC_STACK_ORIGIN && !leaveTabOut && (yield* browserSessionReady)) {
        const viaTab = { ...input, connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID };
        // What the tab is asked counts for the operation only if it then runs through the tab.
        let asked = 0;
        const attempt = yield* Effect.gen(function* () {
          // Asked only when a key could be used instead. With none, the operation's own failure
          // is what tells the user to sign in.
          if (Result.isSuccess(key)) {
            const session = yield* request(
              viaTab.connectionId,
              host,
              { kind: "browser-session" },
              SESSION_PATH,
              "",
            ).pipe(
              // A tab that does not answer in time cannot, for this operation.
              Effect.timeoutOrElse({
                duration: SESSION_CHECK_DEADLINE,
                orElse: () => Effect.fail(new OnshapeNetworkError()),
              }),
            );
            if (session.status !== 200) return yield* new OnshapeInvalidCredentialsError();
          }
          return yield* readJson(viaTab);
        }).pipe(
          Effect.provideService(CadProgressReporter, {
            ...reporter,
            apiCall: Effect.sync(() => {
              asked++;
            }),
          }),
          Effect.provideService(RemembersBrowserRefusals, false),
          Effect.result,
        );
        if (Result.isSuccess(attempt)) {
          for (let counted = 0; counted < asked; counted++) yield* reporter.apiCall;
          return yield* started(viaTab.connectionId, attempt.success);
        }
        refusal = Option.some(attempt.failure);
      }
      if (Result.isSuccess(key))
        return yield* started(
          key.success,
          yield* readJson({ ...input, connectionId: key.success }),
        );
      // A project saved on the built-in connection, with no one key to use instead. What the
      // browser side answered says what to do there: sign in, or open the document. An answer
      // that is no more than "could not reach Onshape" does not.
      if (Option.isSome(refusal) && refusal.value._tag !== "OnshapeNetworkError")
        return yield* refusal.value;
      return yield* new OnshapeApiKeyRequiredError({ saved: key.failure });
    },
  );

  const list: OnshapeConnectionsShape["list"] = Effect.fn("OnshapeConnections.list")(function* () {
    // The browser session row outlives the relays it needs: hide it without one.
    const browserSessionListed = yield* browserSessionReady;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = (yield* queryRows("list")).filter(
            (row) =>
              row.connectionId !== BROWSER_SESSION_ONSHAPE_CONNECTION_ID || browserSessionListed,
          );
          const connections = yield* Effect.forEach(rows, (row) => decodeSummary(row, "list"));
          const catalogUpdatedAt = yield* getCatalogUpdatedAt("list");
          return { connections, catalogUpdatedAt };
        }),
      )
      .pipe(Effect.mapError(() => persistenceError("list")));
  });

  /** Saves a new connection: its credentials in the secret store, then its row. */
  const storeConnection = Effect.fn("OnshapeConnections.storeConnection")(function* (
    row: ConnectionRow,
    credentials: StoredCredentials,
  ) {
    const { connectionId, credentialRevision } = row;
    const blob = { connectionId, credentialRevision };
    let committed = false;
    yield* Effect.gen(function* () {
      yield* trackCredential(blob, "cleanup_pending", "create");
      yield* secretStore
        .create(secretName(connectionId, credentialRevision), encodeCredentials(credentials))
        .pipe(Effect.mapError(() => persistenceError("create")));

      yield* Effect.uninterruptible(
        sql
          .withTransaction(
            insertConnection(row, "create").pipe(
              Effect.andThen(trackCredential(blob, "active", "create")),
              Effect.andThen(setCatalogUpdatedAt(row.updatedAt, "create")),
            ),
          )
          .pipe(
            Effect.mapError(() => persistenceError("create")),
            Effect.tap(() => Effect.sync(() => (committed = true))),
          ),
      );
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && !committed
          ? scheduleCleanupRetry(blob, "create").pipe(
              Effect.andThen(cleanupTrackedCredential(blob, "create")),
              Effect.ignore,
              Effect.uninterruptible,
            )
          : Effect.void,
      ),
    );
  });

  const create: OnshapeConnectionsShape["create"] = Effect.fn("OnshapeConnections.create")(
    function* (input) {
      return yield* mutationLock.withPermits(1)(
        Effect.gen(function* () {
          const host = yield* normalizeHost(input.host);
          if (isReservedName(input.name) || (yield* nameExists(input.name, "create"))) {
            return yield* new OnshapeConnectionConflictError();
          }
          const credentials: StoredCredentials = {
            version: CREDENTIAL_VERSION,
            accessKeyId: input.accessKeyId,
            secretKey: input.secretKey,
          };
          yield* verify(null, host, credentials);
          const connectionId = yield* crypto.randomUUIDv4.pipe(
            Effect.map(OnshapeConnectionId.make),
            Effect.mapError(() => persistenceError("create")),
          );
          const credentialRevision = yield* crypto.randomUUIDv4.pipe(
            Effect.map((uuid) => uuid.replaceAll("-", "")),
            Effect.mapError(() => persistenceError("create")),
          );
          const verifiedAt = DateTime.formatIso(yield* DateTime.now);
          const updatedAt = yield* nextUpdatedAt(yield* getCatalogUpdatedAt("create"));
          const row: ConnectionRow = {
            connectionId,
            name: input.name,
            host,
            credentialRevision,
            verifiedAt,
            createdAt: verifiedAt,
            updatedAt,
            // The verification call above is the connection's first billed call.
            apiCallsYear: yield* currentYear,
            apiCallsUsed: 1,
            apiCallLimit: DEFAULT_ONSHAPE_YEARLY_API_LIMIT,
          };
          yield* storeConnection(row, credentials);
          return yield* decodeSummary(row, "create");
        }),
      );
    },
  );

  const rename: OnshapeConnectionsShape["rename"] = Effect.fn("OnshapeConnections.rename")(
    function* (input) {
      return yield* mutationLock.withPermits(1)(
        Effect.gen(function* () {
          yield* checkSaved(input.connectionId);
          const existing = yield* getRow(input.connectionId, "rename");
          if (Option.isNone(existing)) {
            return yield* new OnshapeConnectionNotFoundError({ connectionId: input.connectionId });
          }
          if (
            isReservedName(input.name) ||
            (yield* nameExists(input.name, "rename", input.connectionId))
          ) {
            return yield* new OnshapeConnectionConflictError();
          }
          const updatedAt = yield* nextUpdatedAt(yield* getCatalogUpdatedAt("rename"));
          yield* sql
            .withTransaction(
              sql`
                UPDATE onshape_connections
                SET name = ${input.name}, updated_at = ${updatedAt}
                WHERE connection_id = ${input.connectionId}
              `.pipe(Effect.andThen(setCatalogUpdatedAt(updatedAt, "rename"))),
            )
            .pipe(Effect.mapError(() => persistenceError("rename")));
          return yield* decodeSummary({ ...existing.value, name: input.name, updatedAt }, "rename");
        }),
      );
    },
  );

  const setApiLimit: OnshapeConnectionsShape["setApiLimit"] = Effect.fn(
    "OnshapeConnections.setApiLimit",
  )(function* (input) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        yield* checkSaved(input.connectionId);
        const existing = yield* getRow(input.connectionId, "set-api-limit");
        if (Option.isNone(existing)) {
          return yield* new OnshapeConnectionNotFoundError({ connectionId: input.connectionId });
        }
        const updatedAt = yield* nextUpdatedAt(yield* getCatalogUpdatedAt("set-api-limit"));
        yield* sql
          .withTransaction(
            sql`
              UPDATE onshape_connections
              SET api_call_limit = ${input.limit}, updated_at = ${updatedAt}
              WHERE connection_id = ${input.connectionId}
            `.pipe(Effect.andThen(setCatalogUpdatedAt(updatedAt, "set-api-limit"))),
          )
          .pipe(Effect.mapError(() => persistenceError("set-api-limit")));
        return yield* decodeSummary(
          { ...existing.value, apiCallLimit: input.limit, updatedAt },
          "set-api-limit",
        );
      }),
    );
  });

  const apiUsage: OnshapeConnectionsShape["apiUsage"] = Effect.fn("OnshapeConnections.apiUsage")(
    function* (connectionId) {
      const row = yield* getRow(connectionId, "list");
      if (Option.isNone(row)) return yield* new OnshapeConnectionNotFoundError({ connectionId });
      return apiUsageOf(row.value, yield* currentYear);
    },
  );

  const replaceCredentials: OnshapeConnectionsShape["replaceCredentials"] = Effect.fn(
    "OnshapeConnections.replaceCredentials",
  )(function* (input) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        yield* checkSaved(input.connectionId);
        const existing = yield* getRow(input.connectionId, "replace-credentials");
        if (Option.isNone(existing)) {
          return yield* new OnshapeConnectionNotFoundError({ connectionId: input.connectionId });
        }
        const host = yield* normalizeHost(input.host);
        const credentials: StoredCredentials = {
          version: CREDENTIAL_VERSION,
          accessKeyId: input.accessKeyId,
          secretKey: input.secretKey,
        };
        yield* verify(input.connectionId, host, credentials);
        const credentialRevision = yield* crypto.randomUUIDv4.pipe(
          Effect.map((uuid) => uuid.replaceAll("-", "")),
          Effect.mapError(() => persistenceError("replace-credentials")),
        );
        const verifiedAt = DateTime.formatIso(yield* DateTime.now);
        const updatedAt = yield* nextUpdatedAt(yield* getCatalogUpdatedAt("replace-credentials"));
        const candidate = { connectionId: input.connectionId, credentialRevision };
        const previous = {
          connectionId: input.connectionId,
          credentialRevision: existing.value.credentialRevision,
        };

        yield* trackCredential(previous, "active", "replace-credentials");
        let committed = false;
        yield* Effect.gen(function* () {
          yield* trackCredential(candidate, "cleanup_pending", "replace-credentials");
          yield* secretStore
            .create(
              secretName(input.connectionId, credentialRevision),
              encodeCredentials(credentials),
            )
            .pipe(Effect.mapError(() => persistenceError("replace-credentials")));

          yield* Effect.uninterruptible(
            sql
              .withTransaction(
                trackCredential(previous, "cleanup_pending", "replace-credentials").pipe(
                  Effect.andThen(trackCredential(candidate, "active", "replace-credentials")),
                  Effect.andThen(
                    sql`
                      UPDATE onshape_connections
                      SET host = ${host}, credential_revision = ${credentialRevision},
                          verified_at = ${verifiedAt}, updated_at = ${updatedAt}
                      WHERE connection_id = ${input.connectionId}
                    `.pipe(
                      Effect.andThen(setCatalogUpdatedAt(updatedAt, "replace-credentials")),
                      Effect.mapError(() => persistenceError("replace-credentials")),
                    ),
                  ),
                ),
              )
              .pipe(
                Effect.mapError(() => persistenceError("replace-credentials")),
                Effect.tap(() => Effect.sync(() => (committed = true))),
                Effect.tap(() => scheduleCleanupRetry(previous, "replace-credentials")),
              ),
          );
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit) && !committed
              ? scheduleCleanupRetry(candidate, "replace-credentials").pipe(
                  Effect.andThen(cleanupTrackedCredential(candidate, "replace-credentials")),
                  Effect.ignore,
                  Effect.uninterruptible,
                )
              : Effect.void,
          ),
        );
        yield* cleanupTrackedCredential(previous, "replace-credentials").pipe(
          Effect.catch(() =>
            Effect.logWarning("Failed to clean up a superseded Onshape credential.", {
              connectionId: input.connectionId,
            }),
          ),
        );
        // Reread the row: verification just counted a call on it.
        const updated = yield* getRow(input.connectionId, "replace-credentials");
        return yield* decodeSummary(
          {
            ...(Option.isSome(updated) ? updated.value : existing.value),
            host,
            credentialRevision,
            verifiedAt,
            updatedAt,
          },
          "replace-credentials",
        );
      }),
    );
  });

  const remove: OnshapeConnectionsShape["remove"] = Effect.fn("OnshapeConnections.remove")(
    function* (input) {
      return yield* mutationLock.withPermits(1)(
        Effect.gen(function* () {
          yield* checkSaved(input.connectionId);
          const existing = yield* getRow(input.connectionId, "remove");
          if (Option.isNone(existing)) {
            return yield* new OnshapeConnectionNotFoundError({ connectionId: input.connectionId });
          }
          const updatedAt = yield* nextUpdatedAt(yield* getCatalogUpdatedAt("remove"));
          const active = {
            connectionId: input.connectionId,
            credentialRevision: existing.value.credentialRevision,
          };
          yield* trackCredential(active, "active", "remove");
          const tracked = yield* sql<CredentialBlobRow>`
            SELECT
              connection_id AS "connectionId",
              credential_revision AS "credentialRevision"
            FROM onshape_credential_blobs
            WHERE connection_id = ${input.connectionId}
          `.pipe(Effect.mapError(() => persistenceError("remove")));

          yield* Effect.uninterruptible(
            sql
              .withTransaction(
                sql`
                  UPDATE onshape_credential_blobs
                  SET state = 'cleanup_pending'
                  WHERE connection_id = ${input.connectionId}
                `.pipe(
                  Effect.andThen(sql`
                    DELETE FROM onshape_connections
                    WHERE connection_id = ${input.connectionId}
                  `),
                  Effect.andThen(setCatalogUpdatedAt(updatedAt, "remove")),
                ),
              )
              .pipe(
                Effect.mapError(() => persistenceError("remove")),
                Effect.tap(() =>
                  Effect.forEach(tracked, (blob) => scheduleCleanupRetry(blob, "remove"), {
                    discard: true,
                  }),
                ),
              ),
          );
          yield* Effect.forEach(
            tracked,
            (blob) =>
              cleanupTrackedCredential(blob, "remove").pipe(
                Effect.catch(() =>
                  Effect.logWarning("Failed to clean up a removed Onshape credential.", {
                    connectionId: input.connectionId,
                  }),
                ),
              ),
            { discard: true },
          );
          return { connectionId: input.connectionId, updatedAt };
        }),
      );
    },
  );

  // After every helper above exists: this runs while the service is being built. A server its
  // host started holds a relay from the first moment, so its built-in connection is there for the
  // first client.
  yield* browserSessionReady;

  return OnshapeConnections.of({
    begin,
    list,
    create,
    rename,
    setApiLimit,
    apiUsage,
    replaceCredentials,
    remove,
    readJson,
    readBinary,
  });
});

/**
 * Test seam: callers may provide deterministic signer and transport services, and the browser
 * session through `OnshapeTransport.OnshapeBrowserSession`.
 */
export const layer = Layer.effect(OnshapeConnections, make);

/**
 * With the process's transports. `OnshapeBrowserSession` is passed on, because the route that
 * registers relays (`sessionRelayHttp.ts`) needs the same one this module reads through.
 */
export const layerLive = layer.pipe(
  Layer.provide(OnshapeRequestSigner.layer),
  Layer.provideMerge(OnshapeTransport.layerBrowserSession),
  // Last, so the browser session relays through the same direct transport.
  Layer.provide(OnshapeTransport.layer),
);
