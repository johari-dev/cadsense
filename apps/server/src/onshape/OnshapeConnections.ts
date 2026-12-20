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
  OnshapeBuiltInConnectionError,
  type OnshapeAccount,
  OnshapeRoute,
  OnshapeFallbackReason,
  type OnshapeProjectSource,
  isOnshapeConnectionError,
  onshapeProjectAccess,
  ONSHAPE_ACCESS_MODE_KINDS,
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
import { CadProgressReporter, type OnshapeOperationRoute } from "../cad/CadOperationProgress.ts";
import {
  decideAccess,
  type OnshapeAccess,
  type OnshapeAccessAsk,
  type OnshapeAccessChoice,
  type OnshapeAccessKind,
  type OnshapeAccessUnavailable,
  type OnshapeBinaryReadResult,
  type OnshapeOperation,
  type OnshapeOperationBinaryRead,
  type OnshapeOperationRead,
} from "./OnshapeAccess.ts";
import { MAX_ONSHAPE_DOWNLOAD_REDIRECTS } from "./OnshapeApiPolicy.ts";
import { BROWSER_SESSION_ACCESS_KIND, makeBrowserAccessKind } from "./OnshapeBrowserAccess.ts";
import * as OnshapeRequestSigner from "./OnshapeRequestSigner.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";

const CREDENTIAL_VERSION = 1 as const;
const VERIFY_PATH = `${ONSHAPE_API_BASE_PATH}/documents`;
const VERIFY_QUERY = "limit=1";
const REQUEST_CONTENT_TYPE = "application/json";
const VERIFICATION_WINDOW_MS = 60_000;
const VERIFICATION_LIMIT_PER_WINDOW = 5;

const StoredCredentials = Schema.Struct({
  version: Schema.Literal(CREDENTIAL_VERSION),
  accessKeyId: OnshapeAccessKeyId,
  secretKey: OnshapeSecretKey,
});
type StoredCredentials = typeof StoredCredentials.Type;

export const API_KEY_ACCESS_KIND = "api-key";
/**
 * How long a document stays off an access after Onshape refused it that access's account part way
 * through an operation, while the project allows another access instead. Only for the holder that
 * was refused (`OnshapeAccess.holder`): the same browser, signed in as the same account. Twelve
 * hours, about a working day:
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
 * while `begin` tries an access for an operation's first read: a refusal there sends that one
 * operation on by itself, and the next operation asks again.
 */
const RemembersRefusals = Context.Reference<boolean>(
  "@cadsense/server/onshape/OnshapeConnections/RemembersRefusals",
  { defaultValue: () => true },
);
/**
 * Kinds of access beyond the two built in (the browser session and an API key), which `begin` can
 * choose by name. None in production. A test provides one to prove the seam.
 */
export const OnshapeExtraAccessKinds = Context.Reference<ReadonlyArray<OnshapeAccessKind>>(
  "@cadsense/server/onshape/OnshapeConnections/OnshapeExtraAccessKinds",
  { defaultValue: () => [] },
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
const isRoute = Schema.is(OnshapeRoute);
const isFallbackReason = Schema.is(OnshapeFallbackReason);
const isTransportFailure = Schema.is(OnshapeTransport.OnshapeTransportFailure);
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

/**
 * An operation's first read, a GET on `host`, and the accesses the project allows it, in the order
 * it prefers them (`onshapeAccessOrder`).
 */
export interface OnshapeOperationStartInput extends OnshapeOperationRead {
  readonly host: string;
  readonly order: ReadonlyArray<OnshapeAccessChoice>;
}

/**
 * The accesses a project's operations may run on, in the order the project prefers them: what the
 * user chose (`onshapeProjectAccess`). A key is used only when the project names it.
 */
export const onshapeAccessOrder = (
  source: Pick<OnshapeProjectSource, "connectionId" | "accessMode" | "host">,
): ReadonlyArray<OnshapeAccessChoice> => {
  const access = onshapeProjectAccess(source);
  // Every kind but the browser reads with the connection the project names.
  return ONSHAPE_ACCESS_MODE_KINDS[access.mode].map((kind) =>
    kind === BROWSER_SESSION_ACCESS_KIND || !("connectionId" in access)
      ? { kind }
      : { kind, connectionId: access.connectionId },
  );
};

/**
 * Saved Onshape connections, and every operation on a project's document. An operation (a
 * catalog refresh, a sync) starts with `begin`, which chooses the access it runs on and makes its
 * first read there; every later read goes through the handle it returns:
 *
 *   const operation = yield* connections.begin({
 *     host: source.host, order: onshapeAccessOrder(source), ...firstRead,
 *   });
 *   yield* operation.readJson(nextRead);   // and every later read, on that access only
 *
 * The accesses are adapters at a seam (`OnshapeAccess.ts`): the browser session
 * (`OnshapeBrowserAccess.ts`) and an API key (`makeKeyAccess`, here). What `begin` does:
 *
 * - It goes through the project's order. Each kind offers an access (`open`), perhaps with a
 *   doubt (a signed-out tab), and `decideAccess` says what a doubt means: try the next access,
 *   use this one anyway, or fail.
 * - The first read is the last check: an access that cannot make it is judged the same way.
 * - The access is fixed for the operation. A read through it never falls back to another: the
 *   fetch profiles differ (see `sourceGeometry`), and the browser's would spend hundreds of metered
 *   calls on a key. An operation whose access fails mid-way fails, and the next one decides again.
 * - Calls are counted where the access's `meter` says, never elsewhere: a tab's on the built-in
 *   connection, a key's on that key. `begin` tells the running operation which access it runs on
 *   (`CadProgressReporter.route`), and counts for it only calls on that access.
 * - Onshape limits each kind of access by itself. After a 429 with Retry-After an access of that
 *   kind makes no call until that time has passed, and other kinds go on.
 * - An access that passes those checks can still be refused a later read: a tab's user may view a
 *   shared document and not export it. Such an operation fails, and without more the next one
 *   would pick the tab and fail again, for good. So a read Onshape refuses (401 or 403) part way
 *   is remembered for its document and the access's holder (`OnshapeAccess.holder`: for a
 *   browser, that browser's relay and the account signed in there), and `begin` passes over an
 *   access offered to that same holder while the project allows another, for
 *   `BROWSER_REFUSAL_MEMORY_MS` or until the set of relays changes. It learns the holder from
 *   the offer, so the browser is still asked who is signed in (one unmetered call), and another
 *   account, or another browser, is asked again. With nothing after it the access is still
 *   tried: its refusal is what the user must see. Nothing else is remembered. A 404, a 5xx, a timeout and a browser with no tab are no
 *   refusals of the account: the code cannot tell a 404 from a failed network call once it is an
 *   `OnshapeNetworkError`, callers carry on after one (the BOM read), and a key gets the same 404
 *   for a part that is gone.
 *
 * The built-in connection exists only while the server holds a browser session relay. Without one
 * it is absent from `list`. It is never a saved connection, so `rename`, `setApiLimit`,
 * `replaceCredentials` and `remove` fail for it with `OnshapeBuiltInConnectionError`. Its name is
 * reserved: `create` and `rename` answer `OnshapeConnectionConflictError` for it.
 */
export interface OnshapeConnectionsShape {
  readonly begin: (
    input: OnshapeOperationStartInput,
  ) => Effect.Effect<OnshapeOperation, OnshapeConnectionError>;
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
  const extraKinds = yield* OnshapeExtraAccessKinds;
  /**
   * Until when Onshape asked for no more calls (a 429 with Retry-After), for each kind of access.
   * They are apart: Onshape limits a browser session and an API key separately, so a limit on the
   * tab, which reads 16 studios at a time, must not stop a key, nor a key's limit the tab.
   */
  const blockedUntilMs = new Map<string, number>();
  /**
   * Documents Onshape refused an access part way through an operation, by access kind, holder
   * (`OnshapeAccess.holder`: for a browser its relay and account) and document id: until when
   * that is remembered, the browser session's change count it was learned under, and the account
   * it was refused.
   */
  const refusals = new Map<
    string,
    { readonly untilMs: number; readonly changes: number; readonly account: OnshapeAccount | null }
  >();
  const refusalKey = (access: Pick<OnshapeAccess, "kind" | "holder">, documentId: string) =>
    JSON.stringify([access.kind, access.holder, documentId]);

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

  /** Fails, without a call, while Onshape's last Retry-After for `kind` has not passed. */
  const checkRemoteCooldown = Effect.fn("OnshapeConnections.checkRemoteCooldown")(function* (
    kind: string,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const until = blockedUntilMs.get(kind) ?? 0;
    if (until > nowMs)
      return yield* new OnshapeRateLimitError({
        retryAfterSeconds: Math.ceil((until - nowMs) / 1_000),
        ...(isRoute(kind) ? { route: kind } : {}),
      });
    blockedUntilMs.delete(kind);
  });

  /** Turns an answer that is no success into its error. `kind` is the access it went by. */
  const checkResponse = Effect.fn("OnshapeConnections.checkResponse")(function* (
    response: OnshapeTransport.OnshapeTransportResponse,
    kind: string,
  ) {
    if (response.status >= 200 && response.status < 300) return;
    if (response.status === 401) return yield* new OnshapeInvalidCredentialsError();
    if (response.status === 403) return yield* new OnshapeInsufficientPermissionsError();
    if (response.status === 402) return yield* new OnshapeAnnualQuotaExceededError();
    if (response.status >= 300 && response.status < 400) return yield* new OnshapeRedirectError();
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(response.retryAfter);
      if (retryAfterSeconds !== undefined)
        blockedUntilMs.set(
          kind,
          Math.max(
            blockedUntilMs.get(kind) ?? 0,
            DateTime.toEpochMillis(yield* DateTime.now) + retryAfterSeconds * 1_000,
          ),
        );
      return yield* new OnshapeRateLimitError({
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        ...(isRoute(kind) ? { route: kind } : {}),
      });
    }
    return yield* new OnshapeNetworkError();
  });

  /**
   * Records one call Onshape bills: in the connection's yearly count, and in the running CAD
   * operation's progress. A connection still being created has no row yet, so `create` counts its
   * verification call itself.
   */
  const countApiCall = Effect.fn("OnshapeConnections.countApiCall")(function* (
    connectionId: OnshapeConnectionId | null,
  ) {
    yield* (yield* CadProgressReporter).apiCall;
    if (connectionId === null) return;
    const year = yield* currentYear;
    // A failed count must not fail the Onshape read it describes, which was already paid for.
    yield* sql`
      UPDATE onshape_connections
      SET api_calls_used = CASE WHEN api_calls_year = ${year} THEN api_calls_used + 1 ELSE 1 END,
          api_calls_year = ${year}
      WHERE connection_id = ${connectionId}
    `.pipe(Effect.catch(() => Effect.logWarning("Could not count an Onshape API call.")));
  });

  /**
   * The budget error of a connection whose calls this year have reached its limit, as its row
   * says now. One read; contacts no one.
   */
  const budgetSpent = Effect.fn("OnshapeConnections.budgetSpent")(function* (
    connectionId: OnshapeConnectionId,
  ) {
    const row = yield* getRow(connectionId, "list").pipe(
      Effect.mapError(() => new OnshapeNetworkError()),
    );
    if (Option.isNone(row)) return yield* new OnshapeConnectionNotFoundError({ connectionId });
    const usage = apiUsageOf(row.value, yield* currentYear);
    return new OnshapeApiBudgetError({
      connectionId,
      connectionName: row.value.name,
      host: row.value.host,
      ...usage,
    });
  });

  /**
   * Fails with `OnshapeApiBudgetError`, and makes no call, when `meter` is a budget its
   * connection has spent this year. `begin` asks it before it chooses an access.
   */
  const checkBudget = Effect.fn("OnshapeConnections.checkBudget")(function* (
    meter: OnshapeAccess["meter"],
  ) {
    if (meter === null || !meter.budget) return;
    const spent = yield* budgetSpent(meter.connectionId);
    if (spent.used >= spent.limit) return yield* spent;
  });

  /**
   * Reserves one call on a budget: raises the connection's yearly count by one if, and only if,
   * that keeps it within the limit, in one statement, so operations running at once cannot spend
   * past the limit together. A call Onshape then does not bill gives its reservation back
   * (`release`). Fails with `OnshapeApiBudgetError` when there is none left.
   */
  const reserveCall = Effect.fn("OnshapeConnections.reserveCall")(function* (
    connectionId: OnshapeConnectionId,
  ) {
    const year = yield* currentYear;
    const reserved = yield* sql<{ readonly connectionId: string }>`
      UPDATE onshape_connections
      SET api_calls_used = CASE WHEN api_calls_year = ${year} THEN api_calls_used + 1 ELSE 1 END,
          api_calls_year = ${year}
      WHERE connection_id = ${connectionId}
        AND CASE WHEN api_calls_year = ${year} THEN api_calls_used ELSE 0 END < api_call_limit
      RETURNING connection_id AS "connectionId"
    `.pipe(Effect.mapError(() => new OnshapeNetworkError()));
    if (reserved.length === 0) {
      const spent = yield* budgetSpent(connectionId);
      return yield* spent;
    }
    return {
      release: sql`
        UPDATE onshape_connections
        SET api_calls_used = api_calls_used - 1
        WHERE connection_id = ${connectionId}
          AND api_calls_year = ${year}
          AND api_calls_used > 0
      `.pipe(
        Effect.asVoid,
        Effect.catch(() => Effect.logWarning("Could not give back an Onshape API call.")),
      ),
    };
  });

  /** Whether `error` is Onshape refusing an access's account a document. */
  const isRefusal = (error: { readonly _tag: string }) =>
    error._tag === "OnshapeInvalidCredentialsError" ||
    error._tag === "OnshapeInsufficientPermissionsError" ||
    error._tag === "OnshapeBrowserRefusedError";

  /** Remembers that `access` was refused the documents of a read. See `BROWSER_REFUSAL_MEMORY_MS`. */
  const rememberRefusal = Effect.fn("OnshapeConnections.rememberRefusal")(function* (
    access: OnshapeAccess,
    path: string,
    query: string,
  ) {
    if (!(yield* RemembersRefusals)) return;
    const refusal = {
      untilMs: DateTime.toEpochMillis(yield* DateTime.now) + BROWSER_REFUSAL_MEMORY_MS,
      changes: yield* browserSession.changes,
      account: access.account,
    };
    for (const documentId of documentsOf(path, query))
      refusals.set(refusalKey(access, documentId), refusal);
  });

  /**
   * Whether Onshape refused `access`'s holder one of a read's documents, and that still counts:
   * the refusal, with the account it was refused, or none.
   */
  const refusedBefore = Effect.fn("OnshapeConnections.refusedBefore")(function* (
    access: OnshapeAccess,
    path: string,
    query: string,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const changes = yield* browserSession.changes;
    let found: Option.Option<{ readonly account: OnshapeAccount | null }> = Option.none();
    for (const documentId of documentsOf(path, query)) {
      const key = refusalKey(access, documentId);
      const refusal = refusals.get(key);
      if (refusal === undefined) continue;
      if (refusal.untilMs > nowMs && refusal.changes === changes) found = Option.some(refusal);
      else refusals.delete(key);
    }
    return found;
  });

  /**
   * One call through `access`, as every call of this module is made: held back while Onshape's
   * Retry-After for its kind runs, counted where its meter says when Onshape bills it, and failed
   * with the error its status means. A refusal (401 or 403) is remembered for the documents of the
   * read. A binary read's 307 is answered as it is, for `readBinary` to follow.
   */
  const request = Effect.fn("OnshapeConnections.request")(
    function* <E = never, R = never>(
      access: OnshapeAccess,
      url: URL,
      options: {
        readonly responseType?: "json" | "binary";
        readonly beforeChunk?: (receivedBytes: number) => Effect.Effect<void, E, R>;
        readonly body?: string;
        readonly bulkExport?: boolean;
      } = {},
    ) {
      let guardFailure: Option.Option<E> = Option.none();
      const { responseType, beforeChunk, body, bulkExport } = options;
      yield* checkRemoteCooldown(access.kind);
      const { meter } = access;
      // A budget's call is counted when it is reserved, before it is sent.
      const reservation = meter?.budget ? yield* reserveCall(meter.connectionId) : null;
      let billed = false;
      const response = yield* access
        .send({
          method: body === undefined ? "GET" : "POST",
          ...(body === undefined ? {} : { body }),
          url: url.href,
          headers: {
            "Content-Type": REQUEST_CONTENT_TYPE,
            Accept:
              responseType === "binary"
                ? "application/octet-stream, model/gltf-binary, model/gltf+json"
                : "application/json",
          },
          ...(responseType ? { responseType } : {}),
          ...(bulkExport ? { bulkExport } : {}),
          // Onshape bills every 2xx and 3xx response, including download redirects, even when
          // reading its body fails afterward.
          onResponse: (status: number) => {
            if (status < 200 || status >= 400) return Effect.void;
            billed = true;
            return countApiCall(reservation === null ? (meter?.connectionId ?? null) : null);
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
        })
        .pipe(
          Effect.mapError((error) =>
            Option.isSome(guardFailure)
              ? guardFailure.value
              : isTransportFailure(error)
                ? error.reason
                  ? new OnshapeResponseError({ reason: error.reason })
                  : new OnshapeNetworkError()
                : error,
          ),
          // A reserved call Onshape did not bill (no answer, or an error status) is given back.
          Effect.onExit(() => (reservation === null || billed ? Effect.void : reservation.release)),
        );
      if (responseType !== "binary" || response.status !== 307)
        yield* checkResponse(response, access.kind);
      return response;
    },
    (effect, access, url, _options) =>
      effect.pipe(
        Effect.tapError((error) =>
          isOnshapeConnectionError(error) && isRefusal(error)
            ? rememberRefusal(access, url.pathname, url.search.slice(1))
            : Effect.void,
        ),
      ),
  );

  /** An API key's access: each call signed with `credentials` and sent straight to Onshape. */
  const makeKeyAccess = (
    meter: OnshapeAccess["meter"],
    credentials: StoredCredentials,
  ): OnshapeAccess => ({
    kind: API_KEY_ACCESS_KIND,
    account: null,
    holder: JSON.stringify([meter?.connectionId ?? null]),
    meter,
    fetchProfile: "metered",
    send: (outgoing) =>
      Effect.gen(function* () {
        const url = new URL(outgoing.url);
        const signed = yield* signer.sign({
          accessKeyId: credentials.accessKeyId,
          secretKey: credentials.secretKey,
          method: outgoing.method,
          nonce: yield* crypto.randomUUIDv4.pipe(
            Effect.map((uuid) => uuid.replaceAll("-", "")),
            Effect.mapError(() => new OnshapeNetworkError()),
          ),
          date: DateTime.toDateUtc(yield* DateTime.now).toUTCString(),
          contentType: REQUEST_CONTENT_TYPE,
          path: url.pathname,
          query: url.search.slice(1),
        });
        return yield* transport.execute({
          ...outgoing,
          headers: { ...outgoing.headers, ...signed },
        });
      }),
  });

  const verify = Effect.fn("OnshapeConnections.verify")(function* (
    connectionId: OnshapeConnectionId | null,
    host: string,
    credentials: StoredCredentials,
  ) {
    yield* checkRemoteCooldown(API_KEY_ACCESS_KIND);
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
    yield* request(
      makeKeyAccess(connectionId === null ? null : { connectionId, budget: false }, credentials),
      new URL(`${host}${VERIFY_PATH}?${VERIFY_QUERY}`),
      {},
    );
  });

  /**
   * The address of one read on `host`. These reads are made by server code, never an RPC or agent
   * argument, and must name an API path and nothing else.
   */
  const readUrl = Effect.fn("OnshapeConnections.readUrl")(function* (
    host: string,
    read: OnshapeOperationRead,
  ) {
    const url = yield* Effect.try({
      try: () => new URL(`${read.path}${read.query ? `?${read.query}` : ""}`, host),
      catch: () => new OnshapeNetworkError(),
    });
    if (
      !read.path.startsWith(`${ONSHAPE_API_BASE_PATH}/`) ||
      url.origin !== host ||
      url.pathname !== read.path ||
      url.hash !== "" ||
      url.search !== (read.query ? `?${read.query}` : "")
    )
      return yield* new OnshapeNetworkError();
    return url;
  });

  /**
   * A saved API-key connection's name and credentials, for `host`. Fails when the connection is
   * gone, is for another host, or its credentials cannot be read.
   */
  const loadCredentials = Effect.fn("OnshapeConnections.loadCredentials")(function* (
    connectionId: OnshapeConnectionId,
    host: string,
  ) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* (): Effect.fn.Return<
        { readonly name: string; readonly credentials: StoredCredentials },
        OnshapeConnectionError
      > {
        const existing = yield* getRow(connectionId, "list").pipe(
          Effect.mapError(() => new OnshapeNetworkError()),
        );
        if (Option.isNone(existing) || isBrowserSessionConnectionId(connectionId))
          return yield* new OnshapeConnectionNotFoundError({ connectionId });
        if (existing.value.host !== host) return yield* new OnshapeInvalidHostError();
        const stored = yield* secretStore
          .get(secretName(connectionId, existing.value.credentialRevision))
          .pipe(Effect.mapError(() => new OnshapeInvalidCredentialsError()));
        if (Option.isNone(stored)) return yield* new OnshapeInvalidCredentialsError();
        const text = yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(stored.value),
          catch: () => new OnshapeInvalidCredentialsError(),
        });
        const credentials = yield* decodeStoredCredentials(text).pipe(
          Effect.mapError(() => new OnshapeInvalidCredentialsError()),
        );
        return { name: existing.value.name, credentials };
      }),
    );
  });

  /** The operation handle for `access` on `host`, whose first read answered `body`. */
  const operationOn = (access: OnshapeAccess, host: string, body: unknown): OnshapeOperation => ({
    body,
    fetchProfile: access.fetchProfile,
    readJson: Effect.fn("OnshapeOperation.readJson")(function* (read) {
      // The one POST is an export, which creates an external file only. The same rule is
      // checked again where a browser tab makes the call (`allowedOnshapeCall`).
      if (read.method === "POST" && !allowedOnshapeExport(read.path, read.body))
        return yield* new OnshapeNetworkError();
      const url = yield* readUrl(host, read);
      const body =
        read.method === "POST"
          ? yield* encodeRequestBody(read.body).pipe(
              Effect.mapError(() => new OnshapeNetworkError()),
            )
          : undefined;
      return (yield* request(access, url, {
        responseType: "json",
        ...(body === undefined ? {} : { body }),
      })).body;
    }),
    readBinary: Effect.fn("OnshapeOperation.readBinary")(function* <E = never, R = never>(
      read: OnshapeOperationBinaryRead<E, R>,
    ): Effect.fn.Return<OnshapeBinaryReadResult, OnshapeConnectionError | E, R> {
      let url = yield* readUrl(host, read);
      const visited = new Set([url.href]);
      for (let redirects = 0; ; redirects++) {
        yield* checkRemoteCooldown(access.kind);
        if (read.beforeRequest) yield* read.beforeRequest;
        const response = yield* request(access, url, {
          responseType: "binary",
          ...(read.beforeChunk ? { beforeChunk: read.beforeChunk } : {}),
          ...(read.bulkExport ? { bulkExport: read.bulkExport } : {}),
        });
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
    }),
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

  /** An API key: the saved connection the choice names, signed, counted on that connection. */
  const keyKind: OnshapeAccessKind = {
    kind: API_KEY_ACCESS_KIND,
    open: Effect.fn("OnshapeConnections.openKey")(function* (choice, { host }) {
      if (choice.connectionId === undefined)
        return yield* new OnshapeConnectionNotFoundError({
          connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
        });
      const { name, credentials } = yield* loadCredentials(choice.connectionId, host);
      return {
        // An operation's calls on a key spend its yearly limit, which the server enforces.
        access: makeKeyAccess(
          { connectionId: choice.connectionId, name, budget: true },
          credentials,
        ),
        doubt: null,
      };
    }),
  };
  /** Every kind `begin` can choose, by name. */
  const kinds = new Map(
    [
      makeBrowserAccessKind({ session: browserSession, ready: browserSessionReady }),
      keyKind,
      ...extraKinds,
    ].map((kind) => [kind.kind, kind]),
  );

  /** Why an access's first read failed, for `decideAccess`. */
  const doubtOf = (error: OnshapeConnectionError): OnshapeAccessUnavailable => {
    switch (error._tag) {
      case "OnshapeRateLimitError":
        return "rate-limited";
      case "OnshapeApiBudgetError":
        return "over-budget";
      case "OnshapeInvalidCredentialsError":
      case "OnshapeInsufficientPermissionsError":
      case "OnshapeBrowserRefusedError":
        return "refused";
      case "OnshapeBrowserUnavailableError":
        return error.reason === "gone"
          ? "gone"
          : error.reason === "wrong-user"
            ? "account-changed"
            : error.reason;
      case "OnshapeResponseError":
        return error.reason === "no-browser-tab" ? "no-tab" : "failed";
      default:
        return "failed";
    }
  };

  const begin: OnshapeConnectionsShape["begin"] = Effect.fn("OnshapeConnections.begin")(
    function* (input) {
      const reporter = yield* CadProgressReporter;
      const host = yield* normalizeHost(input.host);
      const first = yield* readUrl(host, input);
      const { order } = input;
      const ask: OnshapeAccessAsk = (access, read) =>
        Effect.flatMap(readUrl(host, read), (url) =>
          request(access, url, { responseType: "json" }),
        );
      let fallback: OnshapeOperationRoute["fallback"];

      for (const [index, choice] of order.entries()) {
        const hasNext = index < order.length - 1;
        const kind = kinds.get(choice.kind);
        if (kind === undefined)
          return yield* Effect.die(new Error(`No Onshape access kind "${choice.kind}".`));
        /** Records that the operation passed over this access, of any kind, for `reason`. */
        const passOver = (reason: OnshapeAccessUnavailable, account: OnshapeAccount | null) => {
          if (isFallbackReason(reason))
            fallback = {
              from: choice.kind,
              reason,
              ...(account === null || (reason !== "refused-before" && reason !== "refused")
                ? {}
                : { account }),
            };
        };
        // What an access is asked counts for the operation only if it then runs on it.
        let asked = 0;
        const attempt = yield* Effect.gen(function* (): Effect.fn.Return<
          | { readonly step: "served"; readonly access: OnshapeAccess; readonly body: unknown }
          | {
              readonly step: "next";
              readonly reason: OnshapeAccessUnavailable;
              readonly account: OnshapeAccount | null;
            }
          | {
              readonly step: "fail";
              readonly error: OnshapeConnectionError;
              readonly chosen: boolean;
              /** Where the access's calls would have counted, when it got that far. */
              readonly meter: OnshapeAccess["meter"];
            },
          never
        > {
          const opened = yield* kind.open(choice, { host, ask }).pipe(Effect.result);
          // A connection that is gone, or for another host, fails before anything is chosen.
          if (Result.isFailure(opened))
            return { step: "fail", error: opened.failure, chosen: false, meter: null };
          const offer = opened.success;
          const meter = offer.access?.meter ?? null;
          // Onshape refused the access's holder (this browser, as this account) the document
          // part way through an earlier operation. Another holder is asked again.
          if (offer.access !== null) {
            const before = yield* refusedBefore(offer.access, input.path, input.query);
            if (Option.isSome(before) && decideAccess("refused-before", hasNext) === "next")
              return { step: "next", reason: "refused-before", account: before.value.account };
          }
          if (offer.doubt !== null) {
            const step = decideAccess(offer.doubt.reason, hasNext);
            if (step === "next")
              return { step, reason: offer.doubt.reason, account: offer.access?.account ?? null };
            if (step === "fail" || offer.access === null)
              return { step: "fail", error: offer.doubt.error, chosen: false, meter };
          }
          if (offer.access === null)
            return { step: "fail", error: offer.doubt.error, chosen: false, meter };
          const access = offer.access;
          // A wait Onshape asked of this kind, or a spent budget, fails the operation before the
          // access is chosen: the next operation may choose it, or another, once that changes.
          const waiting = yield* checkRemoteCooldown(access.kind).pipe(
            Effect.andThen(checkBudget(access.meter)),
            Effect.result,
          );
          if (Result.isFailure(waiting))
            return { step: "fail", error: waiting.failure, chosen: false, meter };
          // Chosen: what fails from here on is this access's, and the outcome says so.
          const route = isRoute(access.kind) ? access.kind : undefined;
          yield* reporter.route({
            chosen: true,
            ...(route === undefined ? {} : { route }),
            connectionId: access.meter?.connectionId ?? null,
            ...(access.meter?.name === undefined ? {} : { connectionName: access.meter.name }),
            ...(access.account === null ? {} : { account: access.account }),
            ...(fallback === undefined ? {} : { fallback }),
          });
          const answer = yield* request(access, first, { responseType: "json" }).pipe(
            Effect.result,
          );
          if (Result.isSuccess(answer))
            return { step: "served", access, body: answer.success.body };
          const reason = doubtOf(answer.failure);
          return decideAccess(reason, hasNext) === "next"
            ? { step: "next", reason, account: access.account }
            : { step: "fail", error: answer.failure, chosen: true, meter };
        }).pipe(
          Effect.provideService(CadProgressReporter, {
            ...reporter,
            apiCall: Effect.sync(() => {
              asked++;
            }),
          }),
          Effect.provideService(RemembersRefusals, false),
        );
        if (attempt.step === "next") {
          passOver(attempt.reason, attempt.account);
          continue;
        }
        // The calls of the access the operation ran on, or failed on, are the operation's.
        if (attempt.step === "served" || attempt.chosen)
          for (let counted = 0; counted < asked; counted++) yield* reporter.apiCall;
        if (attempt.step === "fail") {
          // Failed before it was chosen: the outcome still names its connection and why the
          // accesses before it were passed over, and says nothing ran (`chosen` false). An
          // operation that chose an access before reports it again, so it is not blamed.
          const connectionId = attempt.meter?.connectionId ?? choice.connectionId ?? null;
          if (!attempt.chosen && (fallback !== undefined || connectionId !== null))
            yield* reporter.route({
              chosen: false,
              connectionId,
              ...(attempt.meter?.name === undefined ? {} : { connectionName: attempt.meter.name }),
              ...(fallback === undefined ? {} : { fallback }),
            });
          return yield* attempt.error;
        }
        return operationOn(attempt.access, host, attempt.body);
      }
      // The last access is never passed over (`decideAccess` "use" or "fail" with nothing
      // after it), so only an empty order gets here.
      return yield* new OnshapeNetworkError();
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
