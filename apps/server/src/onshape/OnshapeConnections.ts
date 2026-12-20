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
  DEFAULT_ONSHAPE_YEARLY_API_LIMIT,
  OnshapeConnectionSummary,
  OnshapeInsufficientPermissionsError,
  OnshapeInvalidCredentialsError,
  OnshapeInvalidHostError,
  OnshapeNetworkError,
  OnshapeResponseError,
  OnshapeRateLimitError,
  OnshapeRedirectError,
  OnshapeVerificationThrottledError,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { CadProgressReporter } from "../cad/CadOperationProgress.ts";
import { MAX_ONSHAPE_DOWNLOAD_REDIRECTS, ONSHAPE_API_BASE_PATH } from "./OnshapeApiPolicy.ts";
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

export interface OnshapeConnectionsShape {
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
  let remoteBlockedUntilMs = 0;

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

  const checkRemoteCooldown = Effect.fn("OnshapeConnections.checkRemoteCooldown")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (remoteBlockedUntilMs > nowMs) {
      return yield* new OnshapeRateLimitError({
        retryAfterSeconds: Math.ceil((remoteBlockedUntilMs - nowMs) / 1_000),
      });
    }
    remoteBlockedUntilMs = 0;
  });

  /**
   * Maps a non-2xx response to its typed error. `verifying` marks the connection check (`verify`,
   * the only request to VERIFY_PATH with VERIFY_QUERY), where a 403 means the key lacks read
   * access. On any other read a 403 means this account cannot open the document the read names.
   */
  const checkResponse = Effect.fn("OnshapeConnections.checkResponse")(function* (
    response: OnshapeTransport.OnshapeTransportResponse,
    verifying: boolean,
  ) {
    if (response.status >= 200 && response.status < 300) return;
    if (response.status === 401) return yield* new OnshapeInvalidCredentialsError();
    if (response.status === 403)
      return yield* new OnshapeInsufficientPermissionsError(
        verifying ? {} : { refused: "document" },
      );
    if (response.status === 402) return yield* new OnshapeAnnualQuotaExceededError();
    if (response.status >= 300 && response.status < 400) return yield* new OnshapeRedirectError();
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(response.retryAfter);
      if (retryAfterSeconds !== undefined) {
        remoteBlockedUntilMs = Math.max(
          remoteBlockedUntilMs,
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

  const request = Effect.fn("OnshapeConnections.request")(function* <E = never, R = never>(
    connectionId: OnshapeConnectionId | null,
    host: string,
    credentials: StoredCredentials,
    path: string,
    query: string,
    responseType?: "json" | "binary",
    beforeChunk?: (receivedBytes: number) => Effect.Effect<void, E, R>,
    body?: string,
    bulkExport?: boolean,
  ) {
    let guardFailure: Option.Option<E> = Option.none();
    yield* checkRemoteCooldown();
    const nonce = yield* crypto.randomUUIDv4.pipe(
      Effect.map((uuid) => uuid.replaceAll("-", "")),
      Effect.mapError(() => new OnshapeNetworkError()),
    );
    const date = DateTime.toDateUtc(yield* DateTime.now).toUTCString();
    const headers = yield* signer.sign({
      accessKeyId: credentials.accessKeyId,
      secretKey: credentials.secretKey,
      method: body === undefined ? "GET" : "POST",
      nonce,
      date,
      contentType: VERIFY_CONTENT_TYPE,
      path,
      query,
    });
    let billed = false;
    const send = () =>
      transport.execute({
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
    if (responseType !== "binary" || response.status !== 307)
      yield* checkResponse(response, path === VERIFY_PATH && query === VERIFY_QUERY);
    return response;
  });

  const verify = Effect.fn("OnshapeConnections.verify")(function* (
    connectionId: OnshapeConnectionId | null,
    host: string,
    credentials: StoredCredentials,
  ) {
    yield* checkRemoteCooldown();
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

    yield* request(connectionId, host, credentials, VERIFY_PATH, VERIFY_QUERY);
  });

  const readCredentials = Effect.fn("OnshapeConnections.readCredentials")(function* (
    input: OnshapeReadRequest,
  ) {
    // These routes are supplied by server adapters, never an RPC or agent argument.
    const validTarget = yield* Effect.try({
      try: () => {
        const url = new URL(
          `${input.path}${input.query ? `?${input.query}` : ""}`,
          "https://cad.onshape.com",
        );
        return (
          input.path.startsWith(`${ONSHAPE_API_BASE_PATH}/`) &&
          url.origin === "https://cad.onshape.com" &&
          url.pathname === input.path &&
          url.hash === "" &&
          url.search === (input.query ? `?${input.query}` : "")
        );
      },
      catch: () => new OnshapeNetworkError(),
    });
    if (!validTarget) return yield* new OnshapeNetworkError();
    const host = yield* normalizeHost(input.host);
    const credentials = yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* getRow(input.connectionId, "list").pipe(
          Effect.mapError(() => new OnshapeNetworkError()),
        );
        if (Option.isNone(existing)) {
          return yield* new OnshapeConnectionNotFoundError({ connectionId: input.connectionId });
        }
        if (existing.value.host !== host) return yield* new OnshapeInvalidHostError();
        const stored = yield* secretStore
          .get(secretName(input.connectionId, existing.value.credentialRevision))
          .pipe(Effect.mapError(() => new OnshapeInvalidCredentialsError()));
        if (Option.isNone(stored)) return yield* new OnshapeInvalidCredentialsError();
        const text = yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(stored.value),
          catch: () => new OnshapeInvalidCredentialsError(),
        });
        return yield* decodeStoredCredentials(text).pipe(
          Effect.mapError(() => new OnshapeInvalidCredentialsError()),
        );
      }),
    );
    return { host, credentials };
  });

  const readJson: OnshapeConnectionsShape["readJson"] = Effect.fn("OnshapeConnections.readJson")(
    function* (input) {
      // Export jobs create external files only; this adapter never edits the source document.
      if (
        input.method === "POST" &&
        (!/^\/api\/v17\/(?:assemblies|partstudios)\/d\/[a-f0-9]{24}\/[wv]\/[a-f0-9]{24}\/e\/[a-f0-9]{24}\/(?:export\/gltf|translations)$/.test(
          input.path,
        ) ||
          (input.path.endsWith("/translations") && input.body.formatName !== "3MF") ||
          input.body.storeInDocument !== false ||
          input.body.notifyUser !== false)
      )
        return yield* new OnshapeNetworkError();
      const { host, credentials } = yield* readCredentials(input);
      const body =
        input.method === "POST"
          ? yield* encodeRequestBody(input.body).pipe(
              Effect.mapError(() => new OnshapeNetworkError()),
            )
          : undefined;
      return (yield* request(
        input.connectionId,
        host,
        credentials,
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
    const { host, credentials } = yield* readCredentials(input);
    let url = new URL(`${host}${input.path}${input.query ? `?${input.query}` : ""}`);
    const visited = new Set([url.href]);
    for (let redirects = 0; ; redirects++) {
      yield* checkRemoteCooldown();
      if (input.beforeRequest) yield* input.beforeRequest;
      const response = yield* request(
        input.connectionId,
        url.origin,
        credentials,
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

  const list: OnshapeConnectionsShape["list"] = Effect.fn("OnshapeConnections.list")(function* () {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* queryRows("list");
          const connections = yield* Effect.forEach(rows, (row) => decodeSummary(row, "list"));
          const catalogUpdatedAt = yield* getCatalogUpdatedAt("list");
          return { connections, catalogUpdatedAt };
        }),
      )
      .pipe(Effect.mapError(() => persistenceError("list")));
  });

  const create: OnshapeConnectionsShape["create"] = Effect.fn("OnshapeConnections.create")(
    function* (input) {
      return yield* mutationLock.withPermits(1)(
        Effect.gen(function* () {
          const host = yield* normalizeHost(input.host);
          if (yield* nameExists(input.name, "create")) {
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
                    Effect.andThen(setCatalogUpdatedAt(updatedAt, "create")),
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
          return yield* decodeSummary(row, "create");
        }),
      );
    },
  );

  const rename: OnshapeConnectionsShape["rename"] = Effect.fn("OnshapeConnections.rename")(
    function* (input) {
      return yield* mutationLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* getRow(input.connectionId, "rename");
          if (Option.isNone(existing)) {
            return yield* new OnshapeConnectionNotFoundError({ connectionId: input.connectionId });
          }
          if (yield* nameExists(input.name, "rename", input.connectionId)) {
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

  return OnshapeConnections.of({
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

/** Test seam: callers may provide deterministic signer and transport services. */
export const layer = Layer.effect(OnshapeConnections, make);

export const layerLive = layer.pipe(
  Layer.provide(OnshapeRequestSigner.layer),
  Layer.provide(OnshapeTransport.layer),
);
